"""
============================================================================
NutriCloud — Production FastAPI Routes
Path: backend/app/routes.py
Endpoints:
  - GET  /api/health        (API-level health check for frontend / Cloud Run)
  - POST /api/scan-label    (Cloud Vision OCR + red_flags.json Allergen Verdict)
  - POST /api/analyze-meal  (Gemini Vision Plate Macro Analyzer)
  - POST /api/log-voice     (Cloud Speech-to-Text + Gemini Voice Parser)
============================================================================
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import time
from typing import Any, Callable, Literal

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile, status
from pydantic import BaseModel, ConfigDict, Field, field_validator
from starlette.concurrency import run_in_threadpool

from ..core.auth import verify_firebase_token
from ..core.config import settings


from ..services.gemini_service import analyze_meal_plate
from ..services.speech_service import parse_voice_meal
from ..services.vision_service import scan_food_label

logger = logging.getLogger("nutricloud.routes")

# Every route defined below is automatically mounted under /api (e.g., /api/scan-label).
router = APIRouter(prefix="/api", tags=["NutriCloud AI"])


# ============================================================================
# SECTION 1: PRODUCTION LIMITS & ALLOWED MEDIA TYPES
# ============================================================================
# FIX 3: Pull limits from settings (config.py / .env) instead of hardcoding values.
# This keeps middleware (main.py), routes (routes.py), and Cloud Run env vars in sync.
MAX_IMAGE_BYTES = settings.max_image_bytes          # Default: 4 MB
MAX_AUDIO_BYTES = settings.max_audio_bytes          # Default: 2 MB (~15s voice clip)
MAX_ALLERGENS = settings.max_allergens              # Default: 20 (matches firestore.rules)
UPSTREAM_TIMEOUT_SEC = settings.upstream_timeout_sec  # Default: 30s timeout guard
READ_CHUNK_SIZE = 256 * 1024                        # Read uploads in 256 KB RAM chunks

# FIX 4: Removed image/heic and image/heif so ALLOWED_IMAGE_MIMES matches _detect_image_magic().
ALLOWED_IMAGE_MIMES = frozenset({
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/webp",
})

# Browser MediaRecorder outputs WebM/OGG on Chrome/Firefox and MP4/M4A on Safari/iOS.
ALLOWED_AUDIO_MIMES = frozenset({
    "audio/webm",
    "audio/ogg",
    "audio/wav",
    "audio/x-wav",
    "audio/mp4",
    "audio/m4a",
    "audio/x-m4a",
    "audio/mpeg",
    "audio/aac",
    "audio/flac",
    "video/webm",  # Chrome/Edge sometimes tag audio-only MediaRecorder blobs as video/webm
})


# ============================================================================
# SECTION 2: PYDANTIC V2 RESPONSE SCHEMAS (MATCHING frontend/js/main.js)
# ============================================================================
# Helper to safely convert messy AI numbers (like "420.7" or None) into integers
# clamped strictly inside Firestore's allowed bounds so validation never crashes with 500.
def _clamp_int(value: Any, low: int, high: int) -> int:
    try:
        num = int(round(float(value)))
    except (TypeError, ValueError):
        return low
    return max(low, min(high, num))


class HealthResponse(BaseModel):
    status: Literal["ok"] = "ok"
    service: str = "nutricloud-api"
    timestamp: int


class LabelFlag(BaseModel):
    model_config = ConfigDict(extra="ignore")  # Silently drop any unexpected extra keys

    name: str = Field(..., min_length=1, max_length=100)
    severity: Literal["red", "yellow"] = "yellow"
    reason: str = Field(..., min_length=1, max_length=240)


class ScanLabelResponse(BaseModel):
    model_config = ConfigDict(extra="ignore")

    status: Literal["red", "yellow", "green"]
    title: str = Field(..., min_length=1, max_length=120)
    subtitle: str = Field(default="", max_length=240)
    flags: list[LabelFlag] = Field(default_factory=list, max_length=30)
    raw_text: str = Field(default="", max_length=10000)


class AnalyzeMealResponse(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: str = Field(..., min_length=1, max_length=160)
    kcal: int = Field(..., ge=0, le=10000)
    protein: int = Field(..., ge=0, le=1000)
    carbs: int = Field(..., ge=0, le=1000)
    fat: int = Field(..., ge=0, le=1000)
    swaps: list[str] = Field(default_factory=list, max_length=5)

    @field_validator("name", mode="before")
    @classmethod
    def sanitize_name(cls, v: Any) -> str:
        text = str(v or "Analyzed Meal").strip()
        return text[:160] or "Analyzed Meal"

    # FIX 5: Clamp BOTH min and max bounds so AI outliers never trigger a 500 response error.
    @field_validator("kcal", mode="before")
    @classmethod
    def clamp_kcal(cls, v: Any) -> int:
        return _clamp_int(v, 0, 10000)

    @field_validator("protein", "carbs", "fat", mode="before")
    @classmethod
    def clamp_macro(cls, v: Any) -> int:
        return _clamp_int(v, 0, 1000)

    @field_validator("swaps", mode="before")
    @classmethod
    def sanitize_swaps(cls, v: Any) -> list[str]:
        if not isinstance(v, list):
            return []
        cleaned = [str(item).strip()[:180] for item in v if str(item).strip()]
        return cleaned[:5]


class VoiceMealItem(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: str = Field(..., min_length=1, max_length=160)
    kcal: int = Field(..., ge=0, le=10000)
    protein: int = Field(..., ge=0, le=1000)
    carbs: int = Field(..., ge=0, le=1000)
    fat: int = Field(..., ge=0, le=1000)

    @field_validator("name", mode="before")
    @classmethod
    def sanitize_item_name(cls, v: Any) -> str:
        text = str(v or "Food Item").strip()
        return text[:160] or "Food Item"

    @field_validator("kcal", mode="before")
    @classmethod
    def clamp_item_kcal(cls, v: Any) -> int:
        return _clamp_int(v, 0, 10000)

    @field_validator("protein", "carbs", "fat", mode="before")
    @classmethod
    def clamp_item_macro(cls, v: Any) -> int:
        return _clamp_int(v, 0, 1000)


class LogVoiceResponse(BaseModel):
    model_config = ConfigDict(extra="ignore")

    transcript: str = Field(default="", max_length=1000)
    items: list[VoiceMealItem] = Field(default_factory=list, max_length=25)


# ============================================================================
# SECTION 3: MEDIA, FORM & EXECUTION HELPERS (RAM-ONLY — NO DISK WRITES)
# ============================================================================
def _normalize_mime(content_type: str | None) -> str:
    """Strips codec suffixes like 'audio/webm;codecs=opus' -> 'audio/webm'."""
    if not content_type:
        return ""
    return content_type.split(";", 1)[0].strip().lower()


def _detect_image_magic(data: bytes) -> str | None:
    """
    Inspects the file's leading binary signature ('magic bytes') rather than trusting
    the filename or Content-Type header, blocking renamed/spoofed non-image uploads.
    """
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


async def _read_upload_bounded(
    upload: UploadFile,
    max_bytes: int,
    media_label: str,
) -> bytes:
    """
    Streams an uploaded file into RAM in 256 KB chunks and aborts immediately with 413
    if it crosses max_bytes—even if the client sent a chunked transfer without Content-Length.
    """
    chunks: list[bytes] = []
    total = 0

    try:
        while True:
            chunk = await upload.read(READ_CHUNK_SIZE)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                max_mb = max_bytes / (1024 * 1024)
                raise HTTPException(
                    status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                    detail=f"{media_label} exceeds the {max_mb:.1f} MB maximum size limit.",
                )
            chunks.append(chunk)
    finally:
        # Always release the temporary UploadFile handle, even when raising an error.
        await upload.close()

    data = b"".join(chunks)
    if not data:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Uploaded {media_label.lower()} file is empty.",
        )
    return data


def _parse_allergens(raw_allergens: str | None) -> list[str]:
    """
    Accepts allergens from FormData as either a JSON array ('["Palm Oil", "Gluten"]')
    or a comma-separated string ('Palm Oil, Gluten'), deduplicates them, and caps at MAX_ALLERGENS.
    """
    if not raw_allergens or not raw_allergens.strip():
        return []

    raw = raw_allergens.strip()
    parsed: list[Any]
    if raw.startswith("["):
        try:
            loaded = json.loads(raw)
            if not isinstance(loaded, list):
                raise ValueError("Allergens JSON must be a list.")
            parsed = loaded
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid allergens format. Expected JSON string array or comma-separated text.",
            ) from exc
    else:
        parsed = raw.split(",")

    seen: set[str] = set()
    cleaned: list[str] = []
    for item in parsed:
        label = str(item).strip()[:50]
        key = label.lower()
        if label and key not in seen:
            seen.add(key)
            cleaned.append(label)
        if len(cleaned) >= MAX_ALLERGENS:
            break
    return cleaned


async def _invoke_service(
    service_fn: Callable[..., Any],
    *args: Any,
    timeout_sec: float = UPSTREAM_TIMEOUT_SEC,
    **kwargs: Any,
) -> Any:
    """
    Executes a service function safely:
      - Async functions are awaited directly.
      - Sync GCP SDK functions (Vision/Speech/Gemini) are offloaded via run_in_threadpool
        so they never freeze FastAPI's async event loop for other concurrent users.
      - Enforces a hard timeout (504) and maps ValueError -> 422 and unexpected errors -> 502.
    """
    try:
        if inspect.iscoroutinefunction(service_fn):
            coro = service_fn(*args, **kwargs)
        else:
            coro = run_in_threadpool(service_fn, *args, **kwargs)
        return await asyncio.wait_for(coro, timeout=timeout_sec)
    except asyncio.TimeoutError as exc:
        logger.error("Upstream AI service timed out: %s", service_fn.__name__)
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail="AI processing took too long. Please retry with a smaller or clearer capture.",
        ) from exc
    except HTTPException:
        raise
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc) or "Could not extract valid nutrition data from the uploaded file.",
        ) from exc
    except Exception as exc:
        logger.exception("Upstream AI service failure in %s", service_fn.__name__)
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Upstream AI service is temporarily unavailable. Please try again shortly.",
        ) from exc


# ============================================================================
# SECTION 4: API ENDPOINTS
# ============================================================================
@router.get(
    "/health",
    response_model=HealthResponse,
    summary="API-level health check",
)
async def health_check() -> HealthResponse:
    # Works alongside main.py's root /health and /ready probes.
    return HealthResponse(timestamp=int(time.time()))


@router.post(
    "/scan-label",
    response_model=ScanLabelResponse,
    summary="Scan packaged food label for allergens and hidden additives",
)
async def scan_label_endpoint(
    file: UploadFile = File(..., description="Food ingredients label photo (JPG, PNG, WebP, max 4 MB)"),
    allergens: str = Form(default="[]", description="JSON array or comma-separated user allergen watchlist"),
    # Depends(verify_firebase_token) blocks unauthenticated requests with 401 before reading the file.
    user: dict[str, Any] = Depends(verify_firebase_token),
) -> ScanLabelResponse:
    start = time.perf_counter()

    # Step 1: Reject obvious bad MIME types before reading bytes into RAM.
    declared_mime = _normalize_mime(file.content_type)
    if declared_mime and declared_mime not in ALLOWED_IMAGE_MIMES:
        await file.close()
        raise HTTPException(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            detail="Unsupported image type. Upload a JPG, PNG, or WebP photo.",
        )

    # Step 2: Parse watchlist allergens and stream image bytes within the 4 MB ceiling.
    active_allergens = _parse_allergens(allergens)
    image_bytes = await _read_upload_bounded(file, MAX_IMAGE_BYTES, "Label image")

    # Step 3: Verify real binary image signature (prevents spoofed files).
    verified_mime = _detect_image_magic(image_bytes)
    if not verified_mime:
        raise HTTPException(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            detail="File content is not a valid JPG, PNG, or WebP image.",
        )

    # Step 4: Run Cloud Vision OCR + red_flags.json evaluation off the main event loop.
    result = await _invoke_service(
        scan_food_label,
        image_bytes=image_bytes,
        mime_type=verified_mime,
        active_allergens=active_allergens,
    )

    elapsed_ms = int((time.perf_counter() - start) * 1000)
    logger.info(
        "scan_label ok uid=%s bytes=%d allergens=%d ms=%d",
        user.get("uid", "unknown"),
        len(image_bytes),
        len(active_allergens),
        elapsed_ms,
    )
    return ScanLabelResponse.model_validate(result)


@router.post(
    "/analyze-meal",
    response_model=AnalyzeMealResponse,
    summary="Estimate meal calories, macros, and healthier swaps from a plate photo",
)
async def analyze_meal_endpoint(
    file: UploadFile = File(..., description="Meal plate photo (JPG, PNG, WebP, max 4 MB)"),
    user: dict[str, Any] = Depends(verify_firebase_token),
) -> AnalyzeMealResponse:
    start = time.perf_counter()

    declared_mime = _normalize_mime(file.content_type)
    if declared_mime and declared_mime not in ALLOWED_IMAGE_MIMES:
        await file.close()
        raise HTTPException(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            detail="Unsupported image type. Upload a JPG, PNG, or WebP meal photo.",
        )

    image_bytes = await _read_upload_bounded(file, MAX_IMAGE_BYTES, "Meal image")

    verified_mime = _detect_image_magic(image_bytes)
    if not verified_mime:
        raise HTTPException(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            detail="File content is not a valid JPG, PNG, or WebP image.",
        )

    # Calls Gemini Vision JSON mode to estimate dish name, calories, macros, and swaps.
    result = await _invoke_service(
        analyze_meal_plate,
        image_bytes=image_bytes,
        mime_type=verified_mime,
    )

    elapsed_ms = int((time.perf_counter() - start) * 1000)
    logger.info(
        "analyze_meal ok uid=%s bytes=%d ms=%d",
        user.get("uid", "unknown"),
        len(image_bytes),
        elapsed_ms,
    )
    return AnalyzeMealResponse.model_validate(result)


@router.post(
    "/log-voice",
    response_model=LogVoiceResponse,
    summary="Transcribe a 15-second voice clip and parse meal items with macros",
)
async def log_voice_endpoint(
    file: UploadFile = File(..., description="Audio recording clip (WebM/OGG/WAV/MP4, max 2 MB)"),
    user: dict[str, Any] = Depends(verify_firebase_token),
) -> LogVoiceResponse:
    start = time.perf_counter()

    normalized_mime = _normalize_mime(file.content_type) or "audio/webm"
    if normalized_mime not in ALLOWED_AUDIO_MIMES:
        await file.close()
        raise HTTPException(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            detail=f"Unsupported audio format '{normalized_mime}'. Record using WebM, OGG, WAV, or MP4.",
        )

    audio_bytes = await _read_upload_bounded(file, MAX_AUDIO_BYTES, "Voice clip")

    # Runs Cloud Speech-to-Text (with Gemini audio fallback) and parses individual food items.
    result = await _invoke_service(
        parse_voice_meal,
        audio_bytes=audio_bytes,
        mime_type=normalized_mime,
    )

    elapsed_ms = int((time.perf_counter() - start) * 1000)
    logger.info(
        "log_voice ok uid=%s mime=%s bytes=%d ms=%d",
        user.get("uid", "unknown"),
        normalized_mime,
        len(audio_bytes),
        elapsed_ms,
    )
    return LogVoiceResponse.model_validate(result)
