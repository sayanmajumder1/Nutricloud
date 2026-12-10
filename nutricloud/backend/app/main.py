"""
============================================================================
NutriCloud — FastAPI Application Entrypoint (Cloud Run Production)
Path: backend/app/main.py
Responsibilities:
  - Structured logging with per-request correlation IDs across all services
  - Lifespan startup/shutdown warmup (Firebase, Gemini, Vision, Speech, Red Flags)
  - Pure ASGI guard middleware (413 payload cap, latency, security headers)
  - CORS, GZip compression, and non-duplicating API router mounting
  - Global exception handlers matching service ValueError/RuntimeError contracts
  - Cloud Run liveness (/health) and deep dependency readiness (/ready) probes
============================================================================
"""

from __future__ import annotations

import asyncio
import contextvars
import logging
import os
import re
import time
import uuid
from contextlib import asynccontextmanager
from typing import Any

import firebase_admin
from fastapi import FastAPI, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from .core import auth as auth_module
from .core.config import settings
from .api.routes import router as api_router
from .services.gemini_service import is_gemini_configured
from .schemas.nutrition import is_red_flags_ready
from .services.speech_service import is_speech_client_ready
from .services.vision_service import is_vision_client_ready

# ============================================================================
# SECTION 1: REQUEST-CORRELATED LOGGING CONFIGURATION
# ============================================================================
_request_id_ctx: contextvars.ContextVar[str] = contextvars.ContextVar("request_id", default="-")
_SAFE_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")

# Overhead allowance for multipart/form-data boundaries & fields above raw media cap
MULTIPART_OVERHEAD_BYTES = 2 * 1024 * 1024
QUIET_ACCESS_PATHS = frozenset({"/health", "/healthz", "/ready", "/readyz"})


class _RequestIdFilter(logging.Filter):
    """Injects the active request_id into every nutricloud.* log record."""

    def filter(self, record: logging.LogRecord) -> bool:
        record.request_id = _request_id_ctx.get("-")
        return True


def _configure_logging() -> None:
    level_name = str(getattr(settings, "log_level", os.getenv("LOG_LEVEL", "INFO"))).upper()
    level = getattr(logging, level_name, logging.INFO)

    formatter = logging.Formatter(
        fmt="%(asctime)s %(levelname)s [%(name)s] [req=%(request_id)s] %(message)s",
        datefmt="%Y-%m-%dT%H:%M:%S%z",
    )

    root_logger = logging.getLogger()
    if not root_logger.handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(formatter)
        handler.addFilter(_RequestIdFilter())
        root_logger.addHandler(handler)
    else:
        for handler in root_logger.handlers:
            handler.setFormatter(formatter)
            if not any(isinstance(f, _RequestIdFilter) for f in handler.filters):
                handler.addFilter(_RequestIdFilter())

    root_logger.setLevel(level)
    logging.getLogger("nutricloud").setLevel(level)
    logging.getLogger("uvicorn.access").setLevel(logging.WARNING)


_configure_logging()
logger = logging.getLogger("nutricloud.main")


# ============================================================================
# SECTION 2: DEFENSIVE SETTINGS & READINESS HELPERS
# ============================================================================
def _get_env_name() -> str:
    return str(
        getattr(settings, "environment", None)
        or getattr(settings, "env", None)
        or os.getenv("ENVIRONMENT", "production")
    ).strip().lower()


def _is_production() -> bool:
    return _get_env_name() in {"prod", "production"}


def _get_app_title() -> str:
    return str(getattr(settings, "app_name", "NutriCloud API"))


def _get_app_version() -> str:
    return str(getattr(settings, "app_version", "1.0.0"))


def _get_api_prefix() -> str:
    raw = str(getattr(settings, "api_prefix", "/api")).strip()
    if not raw or raw == "/":
        return ""
    return "/" + raw.strip("/")


def _resolve_cors_origins() -> list[str]:
    """Reads allowed CORS origins from settings or env, supporting list or CSV."""
    raw = (
        getattr(settings, "cors_origins", None)
        or getattr(settings, "allowed_origins", None)
        or os.getenv("CORS_ORIGINS", "")
    )
    if isinstance(raw, (list, tuple, set)):
        origins = [str(item).strip().rstrip("/") for item in raw if str(item).strip()]
    elif isinstance(raw, str) and raw.strip():
        origins = [item.strip().rstrip("/") for item in raw.split(",") if item.strip()]
    else:
        origins = []

    if origins:
        return origins

    # Safe local defaults when CORS_ORIGINS is not explicitly configured
    return [
        "http://localhost:3000",
        "http://localhost:5173",
        "http://localhost:5500",
        "http://127.0.0.1:5500",
        "http://127.0.0.1:8000",
    ]


def _get_max_request_bytes() -> int:
    max_img = int(getattr(settings, "max_image_bytes", 4 * 1024 * 1024))
    max_aud = int(getattr(settings, "max_audio_bytes", 5 * 1024 * 1024))
    return max(max_img, max_aud) + MULTIPART_OVERHEAD_BYTES


def _init_and_check_firebase() -> bool:
    """Ensures Firebase Admin SDK is initialized and reports readiness safely."""
    try:
        for fn_name in ("init_firebase", "initialize_firebase", "_init_firebase", "get_firebase_app"):
            init_fn = getattr(auth_module, fn_name, None)
            if callable(init_fn):
                init_fn()
                break
        if not firebase_admin._apps:
            project_id = getattr(settings, "firebase_project_id", None) or os.getenv("GOOGLE_CLOUD_PROJECT")
            options = {"projectId": project_id} if project_id else None
            firebase_admin.initialize_app(options=options)
        return bool(firebase_admin._apps)
    except Exception as exc:
        logger.warning("firebase_readiness_warning err=%s", exc)
        return bool(firebase_admin._apps)


async def _collect_dependency_status() -> dict[str, bool]:
    """Runs lightweight client & red_flags.json readiness probes in parallel."""
    firebase_ok, vision_ok, speech_ok, rules_ok = await asyncio.gather(
        asyncio.to_thread(_init_and_check_firebase),
        asyncio.to_thread(is_vision_client_ready),
        asyncio.to_thread(is_speech_client_ready),
        asyncio.to_thread(is_red_flags_ready),
    )
    return {
        "firebase_auth": bool(firebase_ok),
        "gemini": bool(is_gemini_configured()),
        "vision_ocr": bool(vision_ok),
        "speech_to_text": bool(speech_ok),
        "red_flags_rules": bool(rules_ok),
    }


# ============================================================================
# SECTION 3: PURE ASGI REQUEST GUARD MIDDLEWARE (ZERO MULTIPART BUFFERING)
# ============================================================================
class RequestGuardMiddleware:
    """
    Production ASGI middleware:
      1. Propagates or generates X-Request-ID and binds it to logging context.
      2. Enforces hard Content-Length ceiling (413) before body allocation.
      3. Appends X-Request-ID, X-Process-Time-Ms, and strict security headers.
      4. Emits concise structured HTTP access logs.
    """

    def __init__(self, app: ASGIApp, max_body_bytes: int) -> None:
        self.app = app
        self.max_body_bytes = max_body_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers_map = {k.lower(): v for k, v in scope.get("headers", [])}
        raw_req_id = headers_map.get(b"x-request-id", b"").decode("latin-1").strip()
        req_id = raw_req_id if _SAFE_REQUEST_ID_RE.match(raw_req_id) else uuid.uuid4().hex[:16]

        scope.setdefault("state", {})["request_id"] = req_id
        token = _request_id_ctx.set(req_id)
        start = time.perf_counter()
        status_code = 500
        method = scope.get("method", "GET")
        path = scope.get("path", "/")

        try:
            # Fast pre-buffer rejection for oversized uploads
            raw_cl = headers_map.get(b"content-length")
            if raw_cl is not None:
                try:
                    content_length = int(raw_cl.decode("ascii"))
                except ValueError:
                    content_length = -1

                if content_length < 0 or content_length > self.max_body_bytes:
                    status_code = status.HTTP_413_REQUEST_ENTITY_TOO_LARGE
                    limit_mb = round(self.max_body_bytes / (1024 * 1024), 1)
                    resp = JSONResponse(
                        status_code=status_code,
                        content={
                            "detail": f"Request payload exceeds the maximum limit of {limit_mb} MB.",
                            "error_code": "payload_too_large",
                            "request_id": req_id,
                        },
                        headers={"X-Request-ID": req_id},
                    )
                    await resp(scope, receive, send)
                    return

            async def send_wrapper(message: Message) -> None:
                nonlocal status_code
                if message["type"] == "http.response.start":
                    status_code = int(message["status"])
                    elapsed_ms = int((time.perf_counter() - start) * 1000)

                    hdrs = list(message.get("headers", []))
                    hdrs.extend([
                        (b"x-request-id", req_id.encode("ascii")),
                        (b"x-process-time-ms", str(elapsed_ms).encode("ascii")),
                        (b"x-content-type-options", b"nosniff"),
                        (b"x-frame-options", b"DENY"),
                        (b"referrer-policy", b"strict-origin-when-cross-origin"),
                        (b"permissions-policy", b"camera=(), microphone=(), geolocation=()"),
                    ])
                    if path.startswith("/api"):
                        hdrs.append((b"cache-control", b"no-store"))
                    message["headers"] = hdrs
                await send(message)

            await self.app(scope, receive, send_wrapper)

        finally:
            elapsed_ms = int((time.perf_counter() - start) * 1000)
            log_fn = logger.debug if (path in QUIET_ACCESS_PATHS and status_code < 400) else logger.info
            log_fn(
                "http_request method=%s path=%s status=%d ms=%d",
                method,
                path,
                status_code,
                elapsed_ms,
            )
            _request_id_ctx.reset(token)


# ============================================================================
# SECTION 4: APPLICATION LIFESPAN (STARTUP WARMUP & GRACEFUL SHUTDOWN)
# ============================================================================
@asynccontextmanager
async def lifespan(app: FastAPI):
    env_name = _get_env_name()
    deps = await _collect_dependency_status()
    app.state.startup_dependencies = deps

    logger.info(
        "nutricloud_startup env=%s version=%s model=%s deps=%s",
        env_name,
        _get_app_version(),
        getattr(settings, "gemini_model", "unconfigured"),
        deps,
    )
    if not all(deps.values()):
        missing = [name for name, ready in deps.items() if not ready]
        logger.warning("nutricloud_partial_readiness unready=%s", ",".join(missing))

    yield

    logger.info("nutricloud_shutdown env=%s", env_name)


# ============================================================================
# SECTION 5: FASTAPI APPLICATION FACTORY & MIDDLEWARE STACK
# ============================================================================
def _extract_request_id(request: Request) -> str:
    return getattr(request.state, "request_id", None) or _request_id_ctx.get("-")


def create_app() -> FastAPI:
    docs_enabled = bool(getattr(settings, "enable_docs", not _is_production()))

    app = FastAPI(
        title=_get_app_title(),
        version=_get_app_version(),
        description="NutriCloud AI Backend — Cloud Vision OCR, Gemini Plate Analysis & Speech-to-Text Meal Logging.",
        lifespan=lifespan,
        docs_url="/docs" if docs_enabled else None,
        redoc_url="/redoc" if docs_enabled else None,
        openapi_url="/openapi.json" if docs_enabled else None,
    )

    # 1. Response compression for JSON payloads >= 1 KB
    app.add_middleware(GZipMiddleware, minimum_size=1024)

    # 2. Request guard (ID correlation, 413 pre-check, security headers, access log)
    app.add_middleware(RequestGuardMiddleware, max_body_bytes=_get_max_request_bytes())

    # 3. CORS middleware (added last so it wraps outermost, including error responses)
    cors_origins = _resolve_cors_origins()
    has_wildcard = "*" in cors_origins
    app.add_middleware(
        CORSMiddleware,
        allow_origins=cors_origins,
        allow_credentials=not has_wildcard,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type", "X-Request-ID", "Accept"],
        expose_headers=["X-Request-ID", "X-Process-Time-Ms"],
        max_age=600,
    )

    # ------------------------------------------------------------------------
    # GLOBAL EXCEPTION HANDLERS (UNIFORM ENVELOPE + SERVICE ERROR MAPPING)
    # ------------------------------------------------------------------------
    @app.exception_handler(StarletteHTTPException)
    async def http_exception_handler(request: Request, exc: StarletteHTTPException) -> JSONResponse:
        req_id = _extract_request_id(request)
        return JSONResponse(
            status_code=exc.status_code,
            content={
                "detail": exc.detail,
                "error_code": f"http_{exc.status_code}",
                "request_id": req_id,
            },
            headers=exc.headers,
        )

    @app.exception_handler(RequestValidationError)
    async def validation_exception_handler(request: Request, exc: RequestValidationError) -> JSONResponse:
        req_id = _extract_request_id(request)
        sanitized_errors = [
            {
                "field": ".".join(str(part) for part in err.get("loc", ())),
                "message": str(err.get("msg", "Invalid value")),
            }
            for err in exc.errors()
        ]
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={
                "detail": "Request validation failed.",
                "error_code": "validation_error",
                "errors": sanitized_errors,
                "request_id": req_id,
            },
        )

    @app.exception_handler(ValueError)
    async def value_error_handler(request: Request, exc: ValueError) -> JSONResponse:
        req_id = _extract_request_id(request)
        logger.warning("domain_validation_error path=%s err=%s", request.url.path, exc)
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={
                "detail": str(exc) or "Invalid input provided.",
                "error_code": "unprocessable_input",
                "request_id": req_id,
            },
        )

    @app.exception_handler(RuntimeError)
    async def runtime_error_handler(request: Request, exc: RuntimeError) -> JSONResponse:
        req_id = _extract_request_id(request)
        logger.error("upstream_service_error path=%s err=%s", request.url.path, exc)
        return JSONResponse(
            status_code=status.HTTP_502_BAD_GATEWAY,
            content={
                "detail": "An upstream AI or cloud service is temporarily unavailable. Please retry shortly.",
                "error_code": "upstream_unavailable",
                "request_id": req_id,
            },
        )

    @app.exception_handler(Exception)
    async def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
        req_id = _extract_request_id(request)
        logger.exception("unhandled_server_error path=%s err=%s", request.url.path, exc)
        return JSONResponse(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            content={
                "detail": "An unexpected internal server error occurred.",
                "error_code": "internal_server_error",
                "request_id": req_id,
            },
        )

    # ------------------------------------------------------------------------
    # SYSTEM, LIVENESS & READINESS ROUTES (CLOUD RUN PROBES)
    # ------------------------------------------------------------------------
    @app.get("/", tags=["System"])
    async def root() -> dict[str, Any]:
        payload: dict[str, Any] = {
            "service": _get_app_title(),
            "version": _get_app_version(),
            "status": "running",
        }
        if docs_enabled:
            payload["docs"] = "/docs"
        return payload

    @app.get("/health", tags=["System"])
    @app.get("/healthz", include_in_schema=False)
    async def liveness_probe() -> dict[str, str]:
        """Fast zero-dependency Cloud Run liveness check."""
        return {"status": "ok"}

    @app.get("/ready", tags=["System"])
    @app.get("/readyz", include_in_schema=False)
    async def readiness_probe() -> JSONResponse:
        """Verifies Firebase, Gemini, Cloud Vision, Cloud Speech & red_flags.json readiness."""
        deps = await _collect_dependency_status()
        is_ready = all(deps.values())
        return JSONResponse(
            status_code=status.HTTP_200_OK if is_ready else status.HTTP_503_SERVICE_UNAVAILABLE,
            content={
                "status": "ready" if is_ready else "degraded",
                "dependencies": deps,
            },
        )

    # ------------------------------------------------------------------------
    # MOUNT NUTRICLOUD API ROUTER (PREVENT DOUBLE PREFIXES)
    # ------------------------------------------------------------------------
    api_prefix = _get_api_prefix()
    if getattr(api_router, "prefix", ""):
        app.include_router(api_router)
    else:
        app.include_router(api_router, prefix=api_prefix)

    return app


app = create_app()


# ============================================================================
# SECTION 6: LOCAL DEVELOPMENT ENTRYPOINT (CLOUD RUN USES UVICORN/GUNICORN)
# ============================================================================
if __name__ == "__main__":
    import uvicorn

    port = int(os.getenv("PORT", "8080"))
    uvicorn.run(
        "app.main:app",
        host="0.0.0.0",
        port=port,
        reload=not _is_production(),
        proxy_headers=True,
        forwarded_allow_ips="*",
    )
