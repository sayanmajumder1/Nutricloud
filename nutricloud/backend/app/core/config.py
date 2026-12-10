"""
============================================================================
NutriCloud — Centralized Production Configuration
Path: backend/app/core/config.py
============================================================================
"""

from __future__ import annotations

import json
import logging
import os
from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

logger = logging.getLogger("nutricloud.config")

BACKEND_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_ENV_FILE = BACKEND_ROOT / ".env"

DEFAULT_DEV_ORIGINS: tuple[str, ...] = (
    "http://localhost:3000",
    "http://localhost:5000",
    "http://localhost:5173",
    "http://localhost:5500",
    "http://127.0.0.1:5000",
    "http://127.0.0.1:5173",
    "http://127.0.0.1:5500",
)

_ENV_ALIASES: dict[str, str] = {
    "dev": "development",
    "local": "development",
    "development": "development",
    "stage": "staging",
    "staging": "staging",
    "prod": "production",
    "production": "production",
}


def _load_dotenv(env_path: Path = DEFAULT_ENV_FILE) -> None:
    """Loads local .env key/value pairs without overriding real OS/Cloud Run env vars."""
    if not env_path.is_file():
        return

    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[7:].strip()

        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()

        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]

        if key:
            os.environ.setdefault(key, value)


def _parse_str_list(raw: str | None, fallback: tuple[str, ...], strip_slash: bool = True) -> list[str]:
    """Parses a comma-separated string or JSON list from environment variables."""
    if not raw or not raw.strip():
        return list(fallback)

    clean_item = (lambda s: str(s).strip().rstrip("/")) if strip_slash else (lambda s: str(s).strip())
    text = raw.strip()

    if text.startswith("["):
        try:
            loaded = json.loads(text)
            if isinstance(loaded, list):
                cleaned = [clean_item(item) for item in loaded if clean_item(item)]
                return cleaned or list(fallback)
        except ValueError:
            pass

    cleaned = [clean_item(part) for part in text.split(",") if clean_item(part)]
    return cleaned or list(fallback)


def _parse_int(key: str, default: int) -> int:
    raw = os.getenv(key, "").strip()
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError:
        return default


def _parse_float(key: str, default: float) -> float:
    raw = os.getenv(key, "").strip()
    if not raw:
        return default
    try:
        return float(raw)
    except ValueError:
        return default


class Settings(BaseModel):
    """Immutable, validated runtime settings for NutriCloud FastAPI & Cloud Run."""

    model_config = ConfigDict(frozen=True)

    # Application & Runtime
    app_name: str = "NutriCloud API"
    app_version: str = "1.0.0"
    environment: Literal["development", "staging", "production"] = "development"
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"] = "INFO"
    port: int = Field(default=8080, ge=1, le=65535)

    # CORS Origins (Firebase Hosting + Local Dev)
    allowed_origins: list[str] = Field(default_factory=lambda: list(DEFAULT_DEV_ORIGINS))

    # Firebase & Google Cloud Project
    firebase_project_id: str = "nutricloud-431c2"
    google_cloud_project: str = ""
    google_application_credentials: str = ""

    # Gemini AI
    gemini_api_key: str = ""
    gemini_model: str = "gemini-2.5-flash"

    # Cloud Speech-to-Text
    speech_primary_language: str = "en-US"
    speech_alt_languages: list[str] = Field(default_factory=lambda: ["en-IN"])

    # Media Limits & Upstream Guards (Aligned with routes.py & firestore.rules)
    max_image_bytes: int = Field(default=4 * 1024 * 1024, ge=256 * 1024, le=10 * 1024 * 1024)
    max_audio_bytes: int = Field(default=2 * 1024 * 1024, ge=128 * 1024, le=10 * 1024 * 1024)
    max_allergens: int = Field(default=20, ge=1, le=50)
    upstream_timeout_sec: float = Field(default=30.0, ge=5.0, le=120.0)

    # Red Flags Ruleset (auto-discovers app/data/red_flags.json or data/red_flags.json if empty)
    red_flags_path: str = ""

    @field_validator("environment", mode="before")
    @classmethod
    def normalize_env(cls, value: str) -> str:
        text = str(value or "development").strip().lower()
        return _ENV_ALIASES.get(text, "development")

    @field_validator("log_level", mode="before")
    @classmethod
    def normalize_log_level(cls, value: str) -> str:
        text = str(value or "INFO").strip().upper()
        return text if text in ("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL") else "INFO"

    @property
    def is_production(self) -> bool:
        return self.environment == "production"

    @property
    def resolved_project_id(self) -> str:
        return self.firebase_project_id or self.google_cloud_project

    def validate_startup(self) -> None:
        """Runs non-secret startup checks so misconfigurations surface immediately on boot."""
        if not self.gemini_api_key:
            logger.warning("GEMINI_API_KEY is not set; /api/analyze-meal and /api/log-voice will fail until configured.")

        if self.google_application_credentials and not Path(self.google_application_credentials).is_file():
            logger.warning(
                "GOOGLE_APPLICATION_CREDENTIALS file not found at '%s'.",
                self.google_application_credentials,
            )

        if self.red_flags_path and not Path(self.red_flags_path).is_file():
            logger.warning(
                "RED_FLAGS_PATH file not found at '%s'; falling back to auto-discovery.",
                self.red_flags_path,
            )

        if self.is_production:
            if "*" in self.allowed_origins:
                raise RuntimeError("Wildcard '*' in ALLOWED_ORIGINS is not permitted when ENVIRONMENT=production.")
            if not self.resolved_project_id:
                logger.warning("FIREBASE_PROJECT_ID / GOOGLE_CLOUD_PROJECT is unset in production.")


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Loads .env once and returns a cached, immutable Settings singleton."""
    _load_dotenv()

    raw_origins = os.getenv("ALLOWED_ORIGINS") or os.getenv("CORS_ORIGINS")

    return Settings(
        app_name=os.getenv("APP_NAME", "NutriCloud API").strip() or "NutriCloud API",
        app_version=os.getenv("APP_VERSION", "1.0.0").strip() or "1.0.0",
        environment=os.getenv("ENVIRONMENT", "development"),
        log_level=os.getenv("LOG_LEVEL", "INFO"),
        port=_parse_int("PORT", 8080),
        allowed_origins=_parse_str_list(raw_origins, DEFAULT_DEV_ORIGINS, strip_slash=True),
        firebase_project_id=os.getenv("FIREBASE_PROJECT_ID", "").strip(),
        google_cloud_project=os.getenv("GOOGLE_CLOUD_PROJECT", "").strip(),
        google_application_credentials=os.getenv("GOOGLE_APPLICATION_CREDENTIALS", "").strip(),
        gemini_api_key=os.getenv("GEMINI_API_KEY", "").strip(),
        gemini_model=os.getenv("GEMINI_MODEL", "gemini-2.5-flash").strip() or "gemini-2.5-flash",
        speech_primary_language=os.getenv("SPEECH_PRIMARY_LANGUAGE", "en-US").strip() or "en-US",
        speech_alt_languages=_parse_str_list(os.getenv("SPEECH_ALT_LANGUAGES"), ("en-IN",), strip_slash=False),
        max_image_bytes=_parse_int("MAX_IMAGE_BYTES", 4 * 1024 * 1024),
        max_audio_bytes=_parse_int("MAX_AUDIO_BYTES", 2 * 1024 * 1024),
        max_allergens=_parse_int("MAX_ALLERGENS", 20),
        upstream_timeout_sec=_parse_float("UPSTREAM_TIMEOUT_SEC", 30.0),
        red_flags_path=os.getenv("RED_FLAGS_PATH", "").strip(),
    )


settings = get_settings()
