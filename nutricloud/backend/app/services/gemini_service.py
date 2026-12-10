"""
============================================================================
NutriCloud — Unified Gemini AI Service (Vision, Voice & Smart Swaps)
Path: backend/app/services/gemini_services.py
Capabilities:
  - analyze_meal_plate()         : Multimodal plate photo -> macros + swaps
  - parse_transcript_to_meals()  : Spoken text -> structured meal items
  - parse_audio_to_meals()       : Direct audio clip -> transcript + items
  - suggest_label_alternatives() : Flagged label ingredients -> cleaner swaps
============================================================================
"""

from __future__ import annotations

import json
import logging
import random
import re
import time
from threading import Lock
from typing import Any, TypeVar

from google import genai
from google.genai import errors as genai_errors
from google.genai import types
from pydantic import BaseModel, Field, ValidationError

from ..core.config import settings
from ..schemas.nutrition import sanitize_meal_item

logger = logging.getLogger("nutricloud.gemini")

TModel = TypeVar("TModel", bound=BaseModel)

# ============================================================================
# SECTION 1: RETRY, TOKEN & PAYLOAD GUARDRAILS
# ============================================================================
MAX_RETRIES = 2
BASE_BACKOFF_SEC = 0.75
MAX_TRANSCRIPT_CHARS = 1200
MAX_LABEL_TEXT_CHARS = 4000
MAX_VOICE_ITEMS = 25

RETRYABLE_HTTP_CODES = frozenset({408, 429, 500, 502, 503, 504})

NUTRITIONIST_SYSTEM_INSTRUCTION = (
    "You are NutriCloud's clinical nutrition analyst. "
    "Estimate realistic serving sizes, calories (kcal), and macronutrients (protein, carbs, fat in grams) "
    "accurately across both international and regional cuisines (including Indian home-cooked and packaged foods). "
    "Use standard USDA / IFCT reference nutrition values. "
    "Never invent food when none is present, never output markdown, and strictly follow the requested JSON schema."
)


# ============================================================================
# SECTION 2: STRICT GEMINI RESPONSE SCHEMAS (NO OPTIONAL/UNION AMBIGUITY)
# ============================================================================
class _GeminiPlateOutput(BaseModel):
    is_food: bool = Field(description="True only if recognizable food or drink appears in the photo.")
    error_reason: str = Field(description="Short user-facing reason if is_food is false, else empty string.")
    name: str = Field(description="Concise descriptive meal title, max 60 characters.")
    kcal: int = Field(description="Estimated total calories for the visible portion.")
    protein: int = Field(description="Estimated protein in grams.")
    carbs: int = Field(description="Estimated carbohydrates in grams.")
    fat: int = Field(description="Estimated total fat in grams.")
    swaps: list[str] = Field(description="2 to 3 brief, practical healthier swap tips.")


class _GeminiMealItem(BaseModel):
    name: str = Field(description="Food or drink item with portion size (e.g., '2 boiled eggs').")
    kcal: int = Field(description="Estimated calories for this item.")
    protein: int = Field(description="Estimated protein in grams.")
    carbs: int = Field(description="Estimated carbohydrates in grams.")
    fat: int = Field(description="Estimated fat in grams.")


class _GeminiTranscriptOutput(BaseModel):
    items: list[_GeminiMealItem] = Field(description="All distinct foods/drinks mentioned in the transcript.")


class _GeminiAudioOutput(BaseModel):
    transcript: str = Field(description="Accurate plain-text transcription of the spoken meal log.")
    items: list[_GeminiMealItem] = Field(description="All distinct foods/drinks mentioned in the audio.")


class _GeminiSwapOutput(BaseModel):
    swaps: list[str] = Field(description="Up to 3 realistic healthier product or ingredient alternatives.")


# ============================================================================
# SECTION 3: PROMPTS
# ============================================================================
_PLATE_PROMPT = """
Analyze this meal photo carefully.
1. First verify whether recognizable food or beverage is clearly visible. If not, set is_food=false and explain briefly in error_reason.
2. Identify the meal and estimate realistic portion calories (kcal) and macros (protein, carbs, fat in grams).
3. Ensure calories align with macros using Atwater math (~4 kcal/g protein & carbs, ~9 kcal/g fat).
4. Provide 2 to 3 concise, actionable healthier swaps (max 120 chars each) tailored to this specific dish.
""".strip()

_TRANSCRIPT_PROMPT = """
Extract every distinct food or beverage item mentioned in the meal transcript below.
- Preserve quantities/portions in each item name (e.g., "1 bowl dal", "2 whole wheat rotis").
- Estimate realistic calories (kcal) and macros (protein, carbs, fat in grams) for each item.
- Ignore filler words and non-food chatter. Return an empty items list if no food is mentioned.

Transcript:
""".strip()

_AUDIO_PROMPT = """
Listen to this short spoken meal log (max 15 seconds).
1. Transcribe the spoken words cleanly into transcript.
2. Extract every distinct food or beverage item with its portion size into items.
3. Estimate realistic calories (kcal) and macros (protein, carbs, fat in grams) for each item.
4. If the clip is silent or mentions no food, return an empty transcript or empty items list.
""".strip()

_LABEL_SWAPS_PROMPT = """
A user scanned a packaged food label and flagged specific unwanted ingredients.
Suggest up to 3 practical, healthier everyday alternatives (max 120 chars each) that avoid the flagged ingredients.
""".strip()


# ============================================================================
# SECTION 4: THREAD-SAFE CLIENT SINGLETON & RETRY EXECUTION ENGINE
# ============================================================================
_client_lock = Lock()
_cached_client: genai.Client | None = None
_cached_api_key: str = "<<API_KEY>>"


def _get_client() -> genai.Client:
    """Returns a thread-safe cached Gemini client bound to settings.gemini_api_key."""
    global _cached_client, _cached_api_key

    api_key = settings.gemini_api_key.strip()
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY is not configured in the backend environment.")

    if _cached_client is not None and _cached_api_key == api_key:
        return _cached_client

    with _client_lock:
        if _cached_client is None or _cached_api_key != api_key:
            _cached_client = genai.Client(api_key=api_key)
            _cached_api_key = api_key
        return _cached_client


def _is_retryable_error(exc: Exception) -> bool:
    """Determines whether a Gemini failure is transient and safe to retry."""
    if isinstance(exc, genai_errors.APIError):
        return exc.code in RETRYABLE_HTTP_CODES
    return isinstance(exc, (TimeoutError, ConnectionError))


def _strip_code_fences(raw_text: str) -> str:
    """Removes accidental ```json ... ``` wrappers if returned by a model."""
    text = (raw_text or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.IGNORECASE)
        text = re.sub(r"\s*```$", "", text)
    return text.strip()


def _extract_response_text(response: Any) -> str:
    """Safely extracts response text and raises clear errors on safety blocks."""
    text = getattr(response, "text", None)
    if text and text.strip():
        return text

    candidates = getattr(response, "candidates", None) or []
    if candidates:
        finish_reason = str(getattr(candidates[0], "finish_reason", "") or "")
        if "SAFETY" in finish_reason.upper():
            raise ValueError("Content could not be analyzed due to AI safety filters. Try a clearer food capture.")

    raise ValueError("AI model returned an empty response. Please try again.")


def _generate_structured(
    *,
    operation: str,
    contents: Any,
    schema: type[TModel],
    temperature: float = 0.2,
    max_output_tokens: int = 1024,
) -> TModel:
    """
    Calls Gemini in strict JSON schema mode with bounded retries,
    latency/token logging, and Pydantic validation.
    """
    client = _get_client()
    model_name = settings.gemini_model
    config = types.GenerateContentConfig(
        system_instruction=NUTRITIONIST_SYSTEM_INSTRUCTION,
        response_mime_type="application/json",
        response_schema=schema,
        temperature=temperature,
        max_output_tokens=max_output_tokens,
    )

    last_exc: Exception | None = None
    start = time.perf_counter()

    for attempt in range(MAX_RETRIES + 1):
        try:
            response = client.models.generate_content(
                model=model_name,
                contents=contents,
                config=config,
            )

            raw_text = _strip_code_fences(_extract_response_text(response))
            parsed_json = json.loads(raw_text)
            validated = schema.model_validate(parsed_json)

            usage = getattr(response, "usage_metadata", None)
            elapsed_ms = int((time.perf_counter() - start) * 1000)
            logger.info(
                "gemini_ok op=%s model=%s attempt=%d ms=%d prompt_tok=%s out_tok=%s",
                operation,
                model_name,
                attempt + 1,
                elapsed_ms,
                getattr(usage, "prompt_token_count", "n/a"),
                getattr(usage, "candidates_token_count", "n/a"),
            )
            return validated

        except (json.JSONDecodeError, ValidationError) as exc:
            logger.warning("gemini_schema_parse_failed op=%s err=%s", operation, exc)
            raise ValueError("Could not parse structured nutrition data from AI output. Please retry.") from exc

        except ValueError:
            raise

        except Exception as exc:
            last_exc = exc
            if attempt < MAX_RETRIES and _is_retryable_error(exc):
                sleep_sec = (BASE_BACKOFF_SEC * (2 ** attempt)) + random.uniform(0.05, 0.25)
                logger.warning(
                    "gemini_retry op=%s attempt=%d/%d sleep=%.2fs err=%s",
                    operation,
                    attempt + 1,
                    MAX_RETRIES,
                    sleep_sec,
                    exc,
                )
                time.sleep(sleep_sec)
                continue

            logger.error("gemini_failed op=%s model=%s err=%s", operation, model_name, exc)
            raise RuntimeError(f"Gemini {operation} request failed.") from exc

    raise RuntimeError(f"Gemini {operation} failed after retries.") from last_exc


# ============================================================================
# SECTION 5: PUBLIC PRODUCTION SERVICE FUNCTIONS
# ============================================================================
def analyze_meal_plate(image_bytes: bytes, mime_type: str) -> dict[str, Any]:
    """
    Analyzes a meal plate photograph and returns Firestore-safe calories,
    macros, and healthier swaps matching AnalyzeMealResponse in routes.py.
    """
    if not image_bytes:
        raise ValueError("Meal image payload is empty.")

    result = _generate_structured(
        operation="analyze_meal_plate",
        contents=[
            types.Part.from_bytes(data=image_bytes, mime_type=mime_type),
            _PLATE_PROMPT,
        ],
        schema=_GeminiPlateOutput,
        temperature=0.2,
        max_output_tokens=768,
    )

    if not result.is_food:
        reason = result.error_reason.strip() or "No recognizable food or drink detected in this photo."
        raise ValueError(reason)

    normalized = sanitize_meal_item(
        {
            "name": result.name,
            "kcal": result.kcal,
            "protein": result.protein,
            "carbs": result.carbs,
            "fat": result.fat,
            "swaps": result.swaps,
        },
        source="photo",
    )

    return {
        "name": normalized.name,
        "kcal": normalized.kcal,
        "protein": normalized.protein,
        "carbs": normalized.carbs,
        "fat": normalized.fat,
        "swaps": normalized.swaps,
    }


def parse_transcript_to_meals(transcript: str) -> list[dict[str, Any]]:
    """
    Converts a Cloud Speech-to-Text transcript into sanitized meal items
    matching VoiceMealItem in routes.py.
    """
    cleaned = (transcript or "").strip()[:MAX_TRANSCRIPT_CHARS]
    if not cleaned:
        raise ValueError("Voice transcript is empty.")

    result = _generate_structured(
        operation="parse_transcript_to_meals",
        contents=f"{_TRANSCRIPT_PROMPT}\n{cleaned}",
        schema=_GeminiTranscriptOutput,
        temperature=0.1,
        max_output_tokens=1024,
    )

    sanitized_items: list[dict[str, Any]] = []
    for raw_item in result.items[:MAX_VOICE_ITEMS]:
        meal = sanitize_meal_item(raw_item.model_dump(), source="voice")
        sanitized_items.append({
            "name": meal.name,
            "kcal": meal.kcal,
            "protein": meal.protein,
            "carbs": meal.carbs,
            "fat": meal.fat,
        })

    return sanitized_items


def parse_audio_to_meals(audio_bytes: bytes, mime_type: str) -> dict[str, Any]:
    """
    Direct multimodal audio transcription and meal extraction.
    Used for Safari audio/mp4 clips or as a fallback when Cloud Speech-to-Text
    returns an empty transcript. Matches LogVoiceResponse in routes.py.
    """
    if not audio_bytes:
        raise ValueError("Voice recording payload is empty.")

    result = _generate_structured(
        operation="parse_audio_to_meals",
        contents=[
            types.Part.from_bytes(data=audio_bytes, mime_type=mime_type),
            _AUDIO_PROMPT,
        ],
        schema=_GeminiAudioOutput,
        temperature=0.1,
        max_output_tokens=1024,
    )

    transcript = result.transcript.strip()[:1000]
    sanitized_items: list[dict[str, Any]] = []
    for raw_item in result.items[:MAX_VOICE_ITEMS]:
        meal = sanitize_meal_item(raw_item.model_dump(), source="voice")
        sanitized_items.append({
            "name": meal.name,
            "kcal": meal.kcal,
            "protein": meal.protein,
            "carbs": meal.carbs,
            "fat": meal.fat,
        })

    if not transcript and not sanitized_items:
        raise ValueError("No spoken food items were detected. Please speak clearly and try again.")

    return {
        "transcript": transcript,
        "items": sanitized_items,
    }


def suggest_label_alternatives(
    raw_label_text: str,
    flagged_ingredients: list[str],
) -> list[str]:
    """
    Optional helper for Tab 2 (Label Scanner): returns up to 3 healthier
    everyday alternatives when red/yellow ingredients are detected.
    """
    cleaned_label = (raw_label_text or "").strip()[:MAX_LABEL_TEXT_CHARS]
    flags = [f.strip()[:60] for f in flagged_ingredients if f and f.strip()][:10]
    if not cleaned_label or not flags:
        return []

    prompt = (
        f"{_LABEL_SWAPS_PROMPT}\n\n"
        f"Flagged ingredients: {', '.join(flags)}\n"
        f"Scanned label text:\n{cleaned_label}"
    )

    result = _generate_structured(
        operation="suggest_label_alternatives",
        contents=prompt,
        schema=_GeminiSwapOutput,
        temperature=0.3,
        max_output_tokens=384,
    )
    return [swap.strip()[:180] for swap in result.swaps if swap.strip()][:3]


def is_gemini_configured() -> bool:
    """Lightweight non-billable readiness check for health diagnostics."""
    return bool(settings.gemini_api_key.strip())
