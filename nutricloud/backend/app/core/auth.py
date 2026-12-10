"""NutriCloud — Production Firebase JWT Middleware (backend/app/core/auth.py)"""

from __future__ import annotations

import logging
import os
from threading import Lock
from typing import Any

import firebase_admin
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from firebase_admin import auth as fb_auth
from starlette.concurrency import run_in_threadpool

logger = logging.getLogger("nutricloud.auth")

_init_lock = Lock()
_bearer = HTTPBearer(auto_error=False)
_TOKEN_ERRORS = (
    fb_auth.ExpiredIdTokenError,
    fb_auth.RevokedIdTokenError,
    fb_auth.InvalidIdTokenError,
    ValueError,
)


def _verify_sync(token: str) -> dict[str, Any]:
    """Thread-safe Firebase Admin init (local credentials or Cloud Run ADC) + JWT verify."""
    if not firebase_admin._apps:
        with _init_lock:
            if not firebase_admin._apps:
                project_id = (
                    os.getenv("FIREBASE_PROJECT_ID")
                    or os.getenv("GOOGLE_CLOUD_PROJECT")
                    or ""
                ).strip()
                firebase_admin.initialize_app(
                    options={"projectId": project_id} if project_id else None
                )
    return fb_auth.verify_id_token(token)


async def verify_firebase_token(
    creds: HTTPAuthorizationCredentials | None = Depends(_bearer),
) -> dict[str, Any]:
    """Validates `Authorization: Bearer <Firebase JWT>` and returns `{uid, email}`."""
    if not creds or creds.scheme.lower() != "bearer" or not creds.credentials.strip():
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing or invalid Authorization Bearer token.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    try:
        decoded = await run_in_threadpool(_verify_sync, creds.credentials.strip())
    except _TOKEN_ERRORS as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Session expired or invalid token. Please sign in again.",
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc
    except Exception as exc:
        logger.exception("Firebase token verification failed")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service unavailable.",
        ) from exc

    uid = decoded.get("uid")
    if not uid:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Token is missing a valid user ID.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    return {"uid": uid, "email": decoded.get("email", "")}