"""Read-only access to locally cached academic data without a NEU session."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Query

from backend.app.dependencies import (
    _cache_coordinator,
    _cache_registry,
    _cache_store,
    _report_storage,
    _storage,
    get_gpa_policy,
)
from backend.app.schemas import (
    AcademicReportResponse,
    CourseScoreDetailResponse,
    CourseScoreModel,
    ResearchCacheResponse,
    FestivalActivitiesResponse,
    ScoresResponse,
)
from backend.core.cache import CacheKey
from backend.core.cache.resources import score_detail_variant
from backend.app.presenters import (
    festival_cache_response,
    research_cache_response,
    score_model,
)
from backend.app.cache_support import read_cache_offline


router = APIRouter()


def _research_cache_response(account, entry, **kwargs):
    """Compatibility seam for existing tests; not shared across routers."""
    return research_cache_response(_research_storage, account, entry, **kwargs)


_plugin_available = lambda _resource: True
_plugin_resources = lambda: ()


def configure_plugin_availability(availability, resources):
    global _plugin_available, _plugin_resources
    _plugin_available = availability
    _plugin_resources = resources


def _offline_account() -> str | None:
    account = _cache_store.latest_account_for(
        (
            "scores",
            "academic-report",
            "research-training",
            "experiment-courses",
            *(["festival-activities"] if _plugin_available("festival-activities") else []),
            "system-messages",
            *_plugin_resources(),
        )
    )
    if account:
        return account
    score_data = _storage.load_scores_with_meta()
    report_data = _report_storage.load_report() or {}
    legacy_account = (
        (score_data.get("meta") or {}).get("username")
        or report_data.get("username")
        or ""
    )
    return str(legacy_account) or None


def offline_account() -> str | None:
    return _offline_account()


def _plugin_cache_available(account: str, resource: str) -> bool:
    try:
        return _compatible(read_cache_offline(account, resource)[0], resource)
    except KeyError:
        return False


def _offline_status() -> dict:
    account = _offline_account()
    if account:
        score_entry, _ = read_cache_offline(account, "scores")
        report_entry, _ = read_cache_offline(account, "academic-report")
        research_entry, _ = read_cache_offline(account, "research-training")
        festival_entry, _ = read_cache_offline(account, "festival-activities") if _plugin_available("festival-activities") else (None, False)
        messages_entry, _ = read_cache_offline(account, "system-messages")
        has_scores = _compatible(score_entry, "scores")
        has_report = _compatible(report_entry, "academic-report")
        has_research = _compatible(research_entry, "research-training")
        has_festival = _compatible(festival_entry, "festival-activities")
        has_messages = _compatible(messages_entry, "system-messages")
        resources = [
            resource
            for resource, available in (
                ("scores", has_scores),
                ("academic-report", has_report),
                ("research-training", has_research),
                ("festival-activities", has_festival),
                ("system-messages", has_messages),
            )
            if available
        ]
        plugin_resources = [resource for resource in _plugin_resources() if _plugin_cache_available(account, resource)]
        resources.extend(plugin_resources)
        return {
            "available": bool(resources),
            "has_scores": has_scores,
            "has_report": has_report,
            "has_research": has_research,
            "has_system_messages": has_messages,
            "resources": resources,
            "plugin_resources": plugin_resources,
            "username": account,
            "read_only": True,
        }
    score_data = _storage.load_scores_with_meta()
    report_data = _report_storage.load_report() or {}
    has_scores = bool(score_data.get("scores"))
    has_report = bool(report_data.get("report"))
    username = (
        (score_data.get("meta") or {}).get("username")
        or report_data.get("username")
        or ""
    )
    return {
        "available": has_scores or has_report,
        "has_scores": has_scores,
        "has_report": has_report,
        "has_research": False,
        "has_system_messages": False,
        "resources": [
            resource
            for resource, available in (
                ("scores", has_scores),
                ("academic-report", has_report),
            )
            if available
        ],
        "username": str(username),
        "read_only": True,
    }


def _compatible(entry, resource: str) -> bool:
    if entry is None:
        return False
    spec = _cache_registry.get(resource)
    return (
        entry.schema_version == spec.schema_version
        and entry.revision_algorithm_version == spec.revision_algorithm_version
        and entry.payload_type == spec.payload_type
        and spec.offline_readable
    )


def _offline_entry(resource: str):
    account = _offline_account()
    if not account:
        return None, None
    entry, stale = read_cache_offline(account, resource)
    return (entry, stale) if _compatible(entry, resource) else (None, None)


@router.get("/status")
def offline_status():
    return _offline_status()


@router.get("/scores", response_model=ScoresResponse)
def offline_scores():
    entry, stale = _offline_entry("scores")
    if entry:
        scores = entry.payload.get("scores") or []
        models = [score_model(score) for score in scores]
        summary = get_gpa_policy().summarize(entry.key.account_id, scores)
        return ScoresResponse(
            total_courses=len(models),
            overall_gpa=entry.payload.get("overall_gpa"),
            calculated_gpa=summary["average"] or 0,
            gpa_policy=summary["policy"],
            source="offline",
            is_fresh=False,
            last_update=entry.saved_at,
            cache=entry.metadata(is_stale=bool(stale)),
            scores=models,
        )
    local = _storage.load_scores_with_meta()
    scores = local.get("scores") or []
    if not scores:
        raise HTTPException(status_code=404, detail="本地没有已保存的成绩数据")

    score_models = [
        CourseScoreModel(
            name=score.name,
            code=score.code,
            score=score.score,
            score_value=score.get_score_value(),
            gpa=score.gpa,
            credit=score.credit,
            term=score.term,
            term_display=score.term_display,
            course_type=score.course_type,
            course_category=score.course_category,
            general_category=score.general_category,
            exam_type=score.exam_type,
            exam_status=score.exam_status,
            course_nature=score.course_nature,
            is_passed=score.is_passed,
        )
        for score in scores
    ]
    summary = get_gpa_policy().summarize(
        str((local.get("meta") or {}).get("username") or ""), [vars(score) for score in scores],
    )
    return ScoresResponse(
        total_courses=len(scores),
        overall_gpa=(local.get("meta") or {}).get("overall_gpa"),
        calculated_gpa=summary["average"] or 0,
        gpa_policy=summary["policy"],
        source="offline",
        is_fresh=False,
        last_update=_storage.get_last_update_time(),
        scores=score_models,
    )


@router.get("/gpa-policy")
def offline_gpa_policy():
    account = _offline_account()
    if not account:
        raise HTTPException(status_code=404, detail="本地没有账号数据")
    return get_gpa_policy().context(account)


@router.get("/system-messages")
def offline_system_messages():
    entry, stale = _offline_entry("system-messages")
    if not entry:
        raise HTTPException(status_code=404, detail="本地没有系统消息缓存")
    return {
        "messages": entry.payload.get("messages") or [],
        "source": "offline",
        "is_fresh": False,
        "cache": entry.metadata(is_stale=bool(stale)),
    }


@router.get("/scores/details", response_model=CourseScoreDetailResponse)
def offline_score_details(
    course_code: str = Query(..., min_length=1, max_length=128),
    term: str = Query(..., min_length=1, max_length=64),
):
    account = _offline_account()
    if not account:
        raise HTTPException(status_code=404, detail="本地没有可用的成绩账号")
    entry = _cache_store.get(CacheKey(
        account,
        "score-details",
        score_detail_variant(course_code, term),
    ))
    if not _compatible(entry, "score-details") or not isinstance(entry.payload, dict):
        raise HTTPException(status_code=404, detail="本地没有该课程的分项成绩缓存")
    return CourseScoreDetailResponse(
        course_code=course_code,
        term=term,
        score=str(entry.payload.get("score") or ""),
        grade_point=str(entry.payload.get("grade_point") or ""),
        pass_=entry.payload.get("pass"),
        item_scores=entry.payload.get("item_scores") or [],
        cached_at=entry.saved_at,
        is_stale=False,
        cache=entry.metadata(is_stale=False),
    )


@router.get("/academic-report", response_model=AcademicReportResponse)
def offline_academic_report():
    entry, stale = _offline_entry("academic-report")
    if entry:
        report = entry.payload
        return AcademicReportResponse(
            student_name=report.get("student_name", ""),
            student_id=report.get("student_id", ""),
            grade=report.get("grade", ""),
            college=report.get("college", ""),
            major=report.get("major", ""),
            class_name=report.get("class_name", ""),
            expected_graduation=report.get("expected_graduation", ""),
            program_code=report.get("program_code", ""),
            program_name=report.get("program_name", ""),
            calculated_time=report.get("calculated_time", ""),
            credit_summary=report.get("credit_summary", {}),
            categories=report.get("categories", []),
            outside_courses=report.get("outside_courses", []),
            source="offline",
            is_fresh=False,
            last_update=entry.saved_at.isoformat(),
            cache=entry.metadata(is_stale=bool(stale)),
        )
    local = _report_storage.load_report() or {}
    report = local.get("report")
    if not report:
        raise HTTPException(status_code=404, detail="本地没有已保存的培养计划数据")

    return AcademicReportResponse(
        student_name=report.get("student_name", ""),
        student_id=report.get("student_id", ""),
        grade=report.get("grade", ""),
        college=report.get("college", ""),
        major=report.get("major", ""),
        class_name=report.get("class_name", ""),
        expected_graduation=report.get("expected_graduation", ""),
        program_code=report.get("program_code", ""),
        program_name=report.get("program_name", ""),
        calculated_time=report.get("calculated_time", ""),
        credit_summary=report.get("credit_summary", {
            "total_required": 0,
            "total_passed": 0,
            "total_selected": 0,
            "total_earned": 0,
            "total_remaining": 0,
            "completion_rate": 0,
        }),
        categories=report.get("categories", []),
        outside_courses=report.get("outside_courses", []),
        source="offline",
        is_fresh=False,
        last_update=local.get("saved_at"),
    )


@router.get("/research-training", response_model=ResearchCacheResponse)
def offline_research_training():
    account = _offline_account()
    entry, stale = _offline_entry("research-training")
    if not account or not entry:
        raise HTTPException(
            status_code=404,
            detail="本地没有已保存的科研训练数据",
        )
    return _research_cache_response(
        account,
        entry,
        is_stale=bool(stale),
    )


@router.get("/experiment-courses")
def offline_experiment_courses():
    account = _offline_account()
    entry, stale = read_cache_offline(account, "experiment-courses") if account else (None, False)
    if not account or not entry:
        raise HTTPException(status_code=404, detail="本地没有已保存的实验选课数据")
    payload = entry.payload if isinstance(entry.payload, dict) else {}
    courses = payload.get("courses") or []
    return {
        "available": True,
        "username": account,
        "term": str(payload.get("term") or ""),
        "courses": courses,
        "selected_results": payload.get("selected_results") or [],
        "total": len(courses),
        "cache": entry.metadata(is_stale=bool(stale)),
    }


@router.get("/festival-activities", response_model=FestivalActivitiesResponse)
def offline_festival_activities():
    account = _offline_account()
    entry, stale = _offline_entry("festival-activities")
    if not account or not entry:
        raise HTTPException(status_code=404, detail="本地没有已保存的四节活动数据")
    return festival_cache_response(account, entry, bool(stale), source="offline")
