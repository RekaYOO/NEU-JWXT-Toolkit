"""Generic cache refresh, job and revision-event APIs."""

from __future__ import annotations

from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query

from backend.app.dependencies import (
    _cache_coordinator,
    _cache_registry,
    _cache_store,
    get_auth_generation,
    require_cached_auth_identity,
)
from backend.core.auth import NEUAuthClient
from backend.core.cache.models import RefreshStatus, utc_now
from backend.app.client_snapshot import cache_events_snapshot


router = APIRouter()
PUBLIC_RESOURCES = frozenset((
    "scores", "academic-report", "research-training", "festival-activities",
    "avatar", "system-messages", "experiment-courses",
))
def _account(auth: NEUAuthClient) -> str:
    account = str(getattr(auth, "username", "") or "")
    if not account:
        raise HTTPException(status_code=401, detail="无法确认当前登录账号")
    return account


def _job_response(job) -> dict:
    return {
        "job_id": job.job_id,
        "resource": job.key.resource,
        "variant": job.key.variant,
        "status": job.status.value,
        "reason": job.reason,
        "created_at": job.created_at.isoformat(),
        "updated_at": job.updated_at.isoformat(),
        "previous_revision": job.previous_revision,
        "revision": job.revision,
        "changed": job.changed,
        "diff": dict(job.changes),
        "error_kind": job.error_kind,
        **({"auth_scope": "cxcy"} if job.key.resource == "festival-activities" else {}),
    }


@router.post("/cache/refresh/{resource}")
def refresh_cache_resource(
    resource: str,
    variant: str = Query("default", min_length=1, max_length=128),
    force: bool = Query(False),
    reason: Literal["page_swr", "manual"] = Query("page_swr"),
    auth: NEUAuthClient = Depends(require_cached_auth_identity),
):
    if resource not in PUBLIC_RESOURCES:
        raise HTTPException(status_code=404, detail="未知或不可直接刷新的缓存资源")
    if variant != "default":
        raise HTTPException(status_code=400, detail="该资源不支持自定义缓存变体")
    account = _account(auth)
    try:
        submission = _cache_coordinator.submit(
            account_id=account,
            resource=resource,
            variant=variant,
            identity_epoch=get_auth_generation(),
            force=force,
            reason="manual" if force or reason == "manual" else "page_swr",
        )
    except (KeyError, ValueError) as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    response = {
        "status": submission.status.value,
        "resource": submission.key.resource,
        "variant": submission.key.variant,
        "job_id": submission.job_id,
        "revision": submission.revision,
        "is_stale": submission.is_stale,
        **({"auth_scope": "cxcy"} if resource == "festival-activities" else {}),
    }
    if submission.status == RefreshStatus.THROTTLED:
        entry = _cache_store.get(submission.key)
        response["error_kind"] = (
            entry.last_error_kind if entry is not None else "recent_failure"
        )
        if entry is not None and entry.last_attempt_at is not None:
            elapsed = utc_now() - entry.last_attempt_at
            response["retry_after_seconds"] = max(
                1,
                int(
                    (
                        _cache_coordinator.failure_backoff - elapsed
                    ).total_seconds()
                ),
            )
        else:
            response["retry_after_seconds"] = int(
                _cache_coordinator.failure_backoff.total_seconds()
            )
    return response


@router.get("/cache/jobs/{job_id}")
def get_cache_job(
    job_id: str,
    auth: NEUAuthClient = Depends(require_cached_auth_identity),
):
    return read_cache_job(job_id, auth)


def read_cache_job(job_id, auth, resource=None):
    job = _cache_coordinator.get_job(job_id)
    if job is None or job.key.account_id != _account(auth) or (resource and job.key.resource != resource):
        raise HTTPException(status_code=404, detail="缓存任务不存在")
    return _job_response(job)


@router.get("/cache/events")
def get_cache_events(
    after: Optional[int] = Query(None, ge=0),
    limit: int = Query(100, ge=1, le=200),
    auth: NEUAuthClient = Depends(require_cached_auth_identity),
):
    account = _account(auth)
    return cache_events_snapshot(account, after, limit=limit)
