"""
============================================================================
NutriCloud — Production Cloud Vision OCR & Food Label Scanner Service
Path: backend/app/services/vision_services.py
Capabilities:
  - extract_label_text()     : Dense-text OCR (document_text_detection) with
                               retries, inline error checks & text cleanup
  - scan_food_label()        : Full Tab 2 pipeline (OCR -> nutrition.py verdict)
  - is_vision_client_ready() : Non-billable readiness check for diagnostics
============================================================================
"""

from __future__ import annotations

import logging
import random
import re
import time
from threading import Lock
from typing import Any

from google.api_core import exceptions as gcp_exceptions
from google.cloud import vision

from ..core.config import settings
from ..schemas.nutrition import evaluate_ingredient_text

logger = logging.getLogger("nutricloud.vision")

# ============================================================================
# SECTION 1: CONFIGURATION, RETRIES & TEXT GUARDRAILS
# ============================================================================
MAX_RETRIES = 2
BASE_BACKOFF_SEC = 0.6
VISION_RPC_TIMEOUT_SEC = 18.0
MIN_READABLE_CHARS = 3
MAX_RAW_TEXT_CHARS = 10_000
OCR_LANGUAGE_HINTS: tuple[str, ...] = ("en",)

RETRYABLE_GCP_ERRORS = (
    gcp_exceptions.ServiceUnavailable,
    gcp_exceptions.DeadlineExceeded,
    gcp_exceptions.ResourceExhausted,
    gcp_exceptions.InternalServerError,
    gcp_exceptions.Aborted,
)


# ============================================================================
# SECTION 2: THREAD-SAFE CLOUD VISION CLIENT SINGLETON
# ============================================================================
_client_lock = Lock()
_cached_vision_client: vision.ImageAnnotatorClient | None = None


def _get_vision_client() -> vision.ImageAnnotatorClient:
    """Returns a thread-safe cached Google Cloud Vision client."""
    global _cached_vision_client

    if _cached_vision_client is not None:
        return _cached_vision_client

    with _client_lock:
        if _cached_vision_client is None:
            _cached_vision_client = vision.ImageAnnotatorClient()
        return _cached_vision_client


def is_vision_client_ready() -> bool:
    """Attempts lightweight client initialization to verify GCP credentials."""
    try:
        _get_vision_client()
        return True
    except Exception:
        return False


# ============================================================================
# SECTION 3: IMAGE SIGNATURE, ALLERGEN & OCR TEXT SANITIZATION
# ============================================================================
def _is_valid_image_signature(image_bytes: bytes) -> bool:
    """Validates JPEG, PNG, or WebP magic bytes directly in RAM."""
    if image_bytes.startswith(b"\xff\xd8\xff"):
        return True
    if image_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
        return True
    if len(image_bytes) >= 12 and image_bytes[:4] == b"RIFF" and image_bytes[8:12] == b"WEBP":
        return True
    return False


def _sanitize_allergens(active_allergens: list[str] | None) -> list[str]:
    """Deduplicates and caps watchlist allergens to settings.max_allergens."""
    if not active_allergens:
        return []

    seen: set[str] = set()
    cleaned: list[str] = []
    for item in active_allergens:
        label = str(item or "").strip()[:50]
        key = label.lower()
        if label and key not in seen:
            seen.add(key)
            cleaned.append(label)
        if len(cleaned) >= settings.max_allergens:
            break
    return cleaned


def _clean_ocr_text(raw_text: str) -> str:
    """Normalizes OCR line breaks and strips non-printable control artifacts."""
    if not raw_text:
        return ""
    text = raw_text.replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"[^\S\n]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", text)
    return text.strip()[:MAX_RAW_TEXT_CHARS]


def _extract_response_text(response: Any) -> str:
    """Pulls dense text from full_text_annotation with text_annotations fallback."""
    full_annotation = getattr(response, "full_text_annotation", None)
    if full_annotation and getattr(full_annotation, "text", ""):
        return _clean_ocr_text(full_annotation.text)

    annotations = getattr(response, "text_annotations", None) or []
    if annotations and getattr(annotations[0], "description", ""):
        return _clean_ocr_text(annotations[0].description)

    return ""


# ============================================================================
# SECTION 4: PUBLIC PRODUCTION SERVICE FUNCTIONS
# ============================================================================
def extract_label_text(image_bytes: bytes, mime_type: str = "image/jpeg") -> str:
    """
    Runs Google Cloud Vision dense-text OCR (`document_text_detection`) on an
    in-memory label photo with bounded retries and inline Vision error handling.
    """
    _ = mime_type
    if not image_bytes:
        raise ValueError("Label image payload is empty.")
    if len(image_bytes) > settings.max_image_bytes:
        raise ValueError("Label image exceeds the maximum allowed byte size.")
    if not _is_valid_image_signature(image_bytes):
        raise ValueError("Unsupported or corrupted image file. Upload a valid JPG, PNG, or WebP photo.")

    client = _get_vision_client()
    vision_image = vision.Image(content=image_bytes)
    image_context = vision.ImageContext(language_hints=list(OCR_LANGUAGE_HINTS))

    last_exc: Exception | None = None
    start = time.perf_counter()

    for attempt in range(MAX_RETRIES + 1):
        try:
            # document_text_detection outperforms text_detection on dense nutrition labels
            response = client.document_text_detection(
                image=vision_image,
                image_context=image_context,
                timeout=VISION_RPC_TIMEOUT_SEC,
            )

            # Cloud Vision can return an inline RPC status error inside a 200 response
            if response.error and response.error.message:
                err_code = getattr(response.error, "code", 0)
                if err_code in (4, 8, 13, 14) and attempt < MAX_RETRIES:
                    sleep_sec = (BASE_BACKOFF_SEC * (2 ** attempt)) + random.uniform(0.05, 0.2)
                    logger.warning(
                        "vision_inline_retry code=%s attempt=%d/%d sleep=%.2fs msg=%s",
                        err_code,
                        attempt + 1,
                        MAX_RETRIES,
                        sleep_sec,
                        response.error.message,
                    )
                    time.sleep(sleep_sec)
                    continue
                raise RuntimeError(f"Cloud Vision OCR error: {response.error.message}")

            extracted = _extract_response_text(response)
            elapsed_ms = int((time.perf_counter() - start) * 1000)

            logger.info(
                "vision_ocr_ok bytes=%d attempt=%d ms=%d chars=%d",
                len(image_bytes),
                attempt + 1,
                elapsed_ms,
                len(extracted),
            )
            return extracted

        except gcp_exceptions.InvalidArgument as exc:
            logger.warning("vision_invalid_argument err=%s", exc)
            raise ValueError("Image could not be decoded by Cloud Vision. Try another photo.") from exc

        except RETRYABLE_GCP_ERRORS as exc:
            last_exc = exc
            if attempt < MAX_RETRIES:
                sleep_sec = (BASE_BACKOFF_SEC * (2 ** attempt)) + random.uniform(0.05, 0.2)
                logger.warning(
                    "vision_retry attempt=%d/%d sleep=%.2fs err=%s",
                    attempt + 1,
                    MAX_RETRIES,
                    sleep_sec,
                    exc,
                )
                time.sleep(sleep_sec)
                continue
            raise RuntimeError("Cloud Vision OCR timed out or is temporarily unavailable.") from exc

        except gcp_exceptions.GoogleAPICallError as exc:
            logger.error("vision_api_error err=%s", exc)
            raise RuntimeError("Cloud Vision API request failed.") from exc

    raise RuntimeError("Cloud Vision OCR failed after retries.") from last_exc


def scan_food_label(
    image_bytes: bytes,
    mime_type: str = "image/jpeg",
    active_allergens: list[str] | None = None,
) -> dict[str, Any]:
    """
    End-to-end packaged food label scanner matching ScanLabelResponse in routes.py.
    Extracts ingredient text via Cloud Vision and scores personal allergens and
    cautionary additives through nutrition.evaluate_ingredient_text().

    Returns:
      {
        "status": "red" | "yellow" | "green",
        "title": str,
        "subtitle": str,
        "flags": [{"name": str, "severity": "red" | "yellow", "reason": str}],
        "raw_text": str,
      }
    """
    start = time.perf_counter()
    cleaned_allergens = _sanitize_allergens(active_allergens)
    raw_text = extract_label_text(image_bytes=image_bytes, mime_type=mime_type)

    alnum_count = sum(1 for ch in raw_text if ch.isalnum())
    if alnum_count < MIN_READABLE_CHARS:
        raise ValueError(
            "No readable ingredients text was detected. Hold the camera closer in good lighting and try again."
        )

    verdict = evaluate_ingredient_text(raw_text, cleaned_allergens)
    elapsed_ms = int((time.perf_counter() - start) * 1000)

    logger.info(
        "scan_food_label_ok status=%s flags=%d allergens=%d ms=%d",
        verdict["status"],
        len(verdict["flags"]),
        len(cleaned_allergens),
        elapsed_ms,
    )
    return verdict
