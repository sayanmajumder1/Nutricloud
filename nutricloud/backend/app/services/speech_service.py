"""
============================================================================
NutriCloud — Production Speech-to-Text & Voice Meal Service
Path: backend/app/services/speech_service.py
Capabilities:
  - transcribe_audio()       : Cloud Speech-to-Text with WAV header & magic checks
  - parse_voice_meal()       : Primary Cloud Speech -> Gemini text parser, with
                               seamless Gemini direct-audio fallback (Safari MP4/AAC)
  - is_speech_client_ready() : Non-billable readiness check for diagnostics
============================================================================
"""

from __future__ import annotations

import io
import logging
import random
import re
import time
import wave
from dataclasses import dataclass
from threading import Lock
from typing import Any

from google.api_core import exceptions as gcp_exceptions
from google.cloud import speech

from ..core.config import settings
from .gemini_service import parse_audio_to_meals, parse_transcript_to_meals

logger = logging.getLogger("nutricloud.speech")

# ============================================================================
# SECTION 1: CONFIGURATION, RETRIES & DOMAIN PHRASE HINTS
# ============================================================================
MAX_RETRIES = 2
BASE_BACKOFF_SEC = 0.6
SPEECH_RPC_TIMEOUT_SEC = 18.0
MAX_TRANSCRIPT_CHARS = 1000
MAX_ALT_LANGUAGES = 3

RETRYABLE_GCP_ERRORS = (
    gcp_exceptions.ServiceUnavailable,
    gcp_exceptions.DeadlineExceeded,
    gcp_exceptions.ResourceExhausted,
    gcp_exceptions.InternalServerError,
    gcp_exceptions.Aborted,
)

# Domain hints improve Cloud Speech accuracy on nutrition units & regional dishes
NUTRITION_PHRASE_HINTS: tuple[str, ...] = (
    "roti", "chapati", "paratha", "dal", "paneer", "biryani", "poha", "idli",
    "dosa", "sambar", "upma", "khichdi", "rajma", "chole", "curd", "lassi",
    "boiled eggs", "omelette", "oatmeal", "whey protein", "brown rice",
    "grilled chicken", "avocado", "almonds", "peanut butter", "greek yogurt",
    "banana", "apple", "salad", "sandwich", "black coffee", "green tea",
    "bowl", "cup", "plate", "slice", "tablespoon", "grams", "ml", "kcal",
)

_Encoding = speech.RecognitionConfig.AudioEncoding


def _build_encoding_map() -> dict[str, Any]:
    """Maps normalized MIME types to Cloud Speech v1 AudioEncoding enums safely."""
    mapping: dict[str, Any] = {
        "audio/webm": _Encoding.WEBM_OPUS,
        "audio/ogg": _Encoding.OGG_OPUS,
        "audio/wav": _Encoding.LINEAR16,
        "audio/x-wav": _Encoding.LINEAR16,
        "audio/flac": _Encoding.FLAC,
    }
    mp3_enum = getattr(_Encoding, "MP3", None)
    if mp3_enum is not None:
        mapping["audio/mpeg"] = mp3_enum
    return mapping


MIME_TO_SPEECH_ENCODING = _build_encoding_map()

# Safari/iOS containers not natively decoded by Cloud Speech v1 -> route directly to Gemini
DIRECT_GEMINI_AUDIO_MIMES = frozenset({
    "audio/mp4",
    "audio/m4a",
    "audio/x-m4a",
    "audio/aac",
})


@dataclass(frozen=True)
class _AudioProbe:
    mime_type: str
    encoding: Any | None
    sample_rate_hz: int | None = None
    audio_channel_count: int | None = None


# ============================================================================
# SECTION 2: THREAD-SAFE CLOUD SPEECH CLIENT SINGLETON
# ============================================================================
_client_lock = Lock()
_cached_speech_client: speech.SpeechClient | None = None


def _get_speech_client() -> speech.SpeechClient:
    """Returns a thread-safe cached Google Cloud Speech-to-Text client."""
    global _cached_speech_client

    if _cached_speech_client is not None:
        return _cached_speech_client

    with _client_lock:
        if _cached_speech_client is None:
            _cached_speech_client = speech.SpeechClient()
        return _cached_speech_client


def is_speech_client_ready() -> bool:
    """Attempts lightweight client initialization to verify GCP credentials."""
    try:
        _get_speech_client()
        return True
    except Exception:
        return False


# ============================================================================
# SECTION 3: AUDIO PROBING, WAV HEADER INSPECTION & SANITIZATION
# ============================================================================
def _normalize_mime(mime_type: str | None) -> str:
    """Strips codec suffixes such as 'audio/webm;codecs=opus' -> 'audio/webm'."""
    if not mime_type:
        return "audio/webm"
    return mime_type.split(";", 1)[0].strip().lower() or "audio/webm"


def _inspect_wav_metadata(audio_bytes: bytes) -> tuple[int | None, int | None]:
    """Reads sample rate and channel count from a PCM WAV header safely."""
    try:
        with wave.open(io.BytesIO(audio_bytes), "rb") as wav_file:
            rate = wav_file.getframerate()
            channels = wav_file.getnchannels()
            return (
                rate if 8000 <= rate <= 48000 else None,
                channels if 1 <= channels <= 2 else None,
            )
    except Exception:
        return None, None


def _probe_audio(audio_bytes: bytes, declared_mime: str) -> _AudioProbe:
    """
    Reconciles declared MIME type against actual container magic bytes so
    mislabeled browser uploads still decode reliably.
    """
    mime = _normalize_mime(declared_mime)

    # Detect actual container signature when unambiguous
    if len(audio_bytes) >= 12 and audio_bytes[:4] == b"RIFF" and audio_bytes[8:12] == b"WAVE":
        rate, channels = _inspect_wav_metadata(audio_bytes)
        return _AudioProbe(
            mime_type="audio/wav",
            encoding=_Encoding.LINEAR16,
            sample_rate_hz=rate,
            audio_channel_count=channels,
        )

    if audio_bytes.startswith(b"fLaC"):
        return _AudioProbe(mime_type="audio/flac", encoding=_Encoding.FLAC)

    if audio_bytes.startswith(b"OggS"):
        return _AudioProbe(mime_type="audio/ogg", encoding=_Encoding.OGG_OPUS)

    if audio_bytes.startswith(b"\x1a\x45\xdf\xa3"):
        return _AudioProbe(mime_type="audio/webm", encoding=_Encoding.WEBM_OPUS)

    if len(audio_bytes) >= 12 and audio_bytes[4:8] == b"ftyp":
        return _AudioProbe(mime_type="audio/mp4", encoding=None)

    if mime in DIRECT_GEMINI_AUDIO_MIMES:
        return _AudioProbe(mime_type=mime, encoding=None)

    return _AudioProbe(mime_type=mime, encoding=MIME_TO_SPEECH_ENCODING.get(mime))


def _clean_transcript(text: str) -> str:
    """Normalizes whitespace and caps transcript length for downstream prompts."""
    return re.sub(r"\s+", " ", (text or "")).strip()[:MAX_TRANSCRIPT_CHARS]


def _build_recognition_config(probe: _AudioProbe) -> speech.RecognitionConfig:
    """Constructs Cloud Speech v1 RecognitionConfig aligned with config.py."""
    primary_lang = settings.speech_primary_language or "en-US"
    alt_langs = [
        lang
        for lang in settings.speech_alt_languages
        if lang and lang.lower() != primary_lang.lower()
    ][:MAX_ALT_LANGUAGES]

    config_kwargs: dict[str, Any] = {
        "encoding": probe.encoding,
        "language_code": primary_lang,
        "enable_automatic_punctuation": True,
        "speech_contexts": [
            speech.SpeechContext(phrases=list(NUTRITION_PHRASE_HINTS), boost=10.0)
        ],
    }

    if alt_langs:
        config_kwargs["alternative_language_codes"] = alt_langs

    # Sample rate & channel count are required for raw LINEAR16/WAV when known;
    # WebM/OGG/FLAC headers are auto-detected by Cloud Speech when omitted.
    if probe.sample_rate_hz:
        config_kwargs["sample_rate_hertz"] = probe.sample_rate_hz
    if probe.audio_channel_count and probe.audio_channel_count > 1:
        config_kwargs["audio_channel_count"] = probe.audio_channel_count

    return speech.RecognitionConfig(**config_kwargs)


# ============================================================================
# SECTION 4: PUBLIC PRODUCTION SERVICE FUNCTIONS
# ============================================================================
def transcribe_audio(audio_bytes: bytes, mime_type: str = "audio/webm") -> dict[str, Any]:
    """
    Transcribes a short audio clip (<= 15s) using Google Cloud Speech-to-Text
    with bounded exponential-backoff retries.

    Returns:
      {"transcript": str, "confidence": float, "language_code": str, "mime_type": str}
    """
    if not audio_bytes:
        raise ValueError("Voice recording payload is empty.")
    if len(audio_bytes) > settings.max_audio_bytes:
        raise ValueError("Voice recording exceeds the maximum allowed byte size.")

    probe = _probe_audio(audio_bytes, mime_type)
    if probe.encoding is None:
        raise ValueError(f"Encoding '{probe.mime_type}' is not supported by Cloud Speech v1.")

    client = _get_speech_client()
    recognition_audio = speech.RecognitionAudio(content=audio_bytes)
    recognition_config = _build_recognition_config(probe)

    last_exc: Exception | None = None
    start = time.perf_counter()

    for attempt in range(MAX_RETRIES + 1):
        try:
            response = client.recognize(
                config=recognition_config,
                audio=recognition_audio,
                timeout=SPEECH_RPC_TIMEOUT_SEC,
            )

            parts: list[str] = []
            confidences: list[float] = []
            detected_lang = settings.speech_primary_language

            for result in response.results:
                if not result.alternatives:
                    continue
                top = result.alternatives[0]
                segment = top.transcript.strip()
                if segment:
                    parts.append(segment)
                if top.confidence > 0:
                    confidences.append(float(top.confidence))
                if getattr(result, "language_code", ""):
                    detected_lang = result.language_code

            transcript = _clean_transcript(" ".join(parts))
            avg_confidence = round(sum(confidences) / len(confidences), 3) if confidences else 0.0
            elapsed_ms = int((time.perf_counter() - start) * 1000)

            logger.info(
                "speech_ok mime=%s bytes=%d attempt=%d ms=%d chars=%d conf=%.3f lang=%s",
                probe.mime_type,
                len(audio_bytes),
                attempt + 1,
                elapsed_ms,
                len(transcript),
                avg_confidence,
                detected_lang,
            )
            return {
                "transcript": transcript,
                "confidence": avg_confidence,
                "language_code": detected_lang,
                "mime_type": probe.mime_type,
            }

        except gcp_exceptions.InvalidArgument as exc:
            logger.warning("speech_invalid_argument mime=%s err=%s", probe.mime_type, exc)
            raise ValueError("Audio encoding could not be decoded by Cloud Speech.") from exc

        except RETRYABLE_GCP_ERRORS as exc:
            last_exc = exc
            if attempt < MAX_RETRIES:
                sleep_sec = (BASE_BACKOFF_SEC * (2 ** attempt)) + random.uniform(0.05, 0.2)
                logger.warning(
                    "speech_retry attempt=%d/%d sleep=%.2fs err=%s",
                    attempt + 1,
                    MAX_RETRIES,
                    sleep_sec,
                    exc,
                )
                time.sleep(sleep_sec)
                continue
            raise RuntimeError("Cloud Speech-to-Text timed out or is temporarily unavailable.") from exc

        except gcp_exceptions.GoogleAPICallError as exc:
            logger.error("speech_api_error err=%s", exc)
            raise RuntimeError("Cloud Speech-to-Text API request failed.") from exc

    raise RuntimeError("Cloud Speech-to-Text failed after retries.") from last_exc


def parse_voice_meal(audio_bytes: bytes, mime_type: str = "audio/webm") -> dict[str, Any]:
    """
    End-to-end voice meal logging pipeline matching LogVoiceResponse in routes.py:
      1. Path A: Cloud Speech-to-Text -> Gemini structured text meal parser.
      2. Path B: Seamless fallback to Gemini multimodal direct audio parsing
         (automatically used for Safari MP4/AAC, empty STT, or STT outages).

    Returns:
      {
        "transcript": str,
        "items": [{"name": str, "kcal": int, "protein": int, "carbs": int, "fat": int}]
      }
    """
    if not audio_bytes:
        raise ValueError("Voice recording payload is empty.")
    if len(audio_bytes) > settings.max_audio_bytes:
        raise ValueError("Voice recording exceeds the maximum allowed size.")

    start = time.perf_counter()
    probe = _probe_audio(audio_bytes, mime_type)
    transcript = ""
    fallback_reason = ""

    # Path A: Attempt Cloud Speech-to-Text when encoding is natively supported
    if probe.encoding is not None:
        try:
            stt_result = transcribe_audio(audio_bytes, probe.mime_type)
            transcript = stt_result["transcript"]
            if not transcript:
                fallback_reason = "empty_stt_transcript"
        except Exception as exc:
            fallback_reason = type(exc).__name__
            logger.warning(
                "speech_fallback_to_gemini mime=%s reason=%s",
                probe.mime_type,
                fallback_reason,
            )
    else:
        fallback_reason = f"direct_audio_mime:{probe.mime_type}"

    if transcript:
        items = parse_transcript_to_meals(transcript)
        elapsed_ms = int((time.perf_counter() - start) * 1000)
        logger.info(
            "voice_meal_ok path=cloud_speech items=%d ms=%d",
            len(items),
            elapsed_ms,
        )
        if not items:
            raise ValueError(
                f"Heard \"{transcript}\", but no recognizable food items were found. Try naming specific foods."
            )
        return {
            "transcript": transcript,
            "items": items,
        }

    # Path B: Gemini direct multimodal audio transcription & extraction
    result = parse_audio_to_meals(audio_bytes, probe.mime_type)
    elapsed_ms = int((time.perf_counter() - start) * 1000)
    logger.info(
        "voice_meal_ok path=gemini_direct_audio reason=%s items=%d ms=%d",
        fallback_reason or "fallback",
        len(result.get("items", [])),
        elapsed_ms,
    )
    return result
