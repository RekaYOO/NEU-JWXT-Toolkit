import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Badge, Button, Card, Checkbox, Descriptions, Empty, Input, InputNumber, Modal,
  Pagination, Segmented, Select, Space, Spin, Tabs, Tag, Tooltip, Typography, message,
} from 'antd';
import {
  ArrowLeftOutlined, CalendarOutlined, CheckCircleOutlined,
  BookOutlined,
  DeleteOutlined, ImportOutlined, PlusOutlined,
  PauseCircleOutlined, PlayCircleOutlined, ReloadOutlined, RobotOutlined,
  SearchOutlined, ShoppingCartOutlined, SwapOutlined,
} from '@ant-design/icons';
import { useNavigate, useParams } from 'react-router-dom';
import {
  actionJwxkAutomationTask, applyJwxkWeights, cancelJwxkWeightApplication, createJwxkAutomationTask,
  checkJwxkCatalogEligibility,
  deselectJwxkCourse, getJwxkCatalogDetail, getJwxkCatalogFilterOptions,
  getJwxkSelected, getJwxkStatus, getJwxkWeightBudget,
  getJwxkWeightConfig, reloginJwxk,
  listJwxkAutomationTasks, planJwxkWeights, previewJwxkPlan, readJwxkPlan,
  saveJwxkPlan, searchJwxkCatalog, selectJwxkCourse,
} from '../services/api';
import TimetablePage from './TimetablePage';
import SchedulePreviewControls from '../components/SchedulePreviewControls';
import { ServiceAuthNotice, ServiceWebVPNLogin } from '../components/ServiceConnection';
import {
  applyCatalogDisplayLayout,
  catalogAvailabilityRequestMode,
  catalogAvailabilityRemoteFilters,
  catalogGroupLiveStats,
  catalogGroupsForDisplay,
  courseHasExperiment,
  createCatalogDisplayLayout,
  extendCatalogDisplayLayout,
  filterAcademicPlanGapsForBatch,
  findExactSelectionClassRecord,
  findMatchingSelectionRecord,
  immediateSelectionConflictMap,
  isCrossCampusCourse,
  isGeneralElectiveCategory,
  isCurrentBatchSelectionRecord,
  academicPlanSelectionRecords,
  matchAcademicGapCatalogFilters,
  mergeCatalogRefreshPreservingOrder,
  mergeCatalogFilterLayers,
  mergeSelectionConflictMatches,
  patchCatalogSelection,
  removeSelectionRecord,
  removeCourseFromSelectionConflictMap,
  sameSelectionCourse,
  selectionCapacityLabel,
  selectionConflictMatchReferencesCourse,
  selectionParticipantCount,
  selectionParticipantLabel,
  selectionTimeConflictStatus,
  selectionTimetableMetadata,
  selectedExperimentSchedules,
  summarizeSelectionConflictsByClass,
  toggleCatalogPreviewCourse,
  reconcileUngroupedWeightPlan,
  UNGROUPED_WEIGHT_GROUP_ID,
  UNGROUPED_WEIGHT_GROUP_NAME,
  uniqueDisplayLabels,
  upsertSelectionRecord,
} from '../utils/jwxkSchedule';
import {
  isRealJwxkTeachingClassType,
  jwxkScheduleOverlayMeta,
  jwxkSelectionMode,
} from '../utils/jwxkModes';
import {
  collectAcademicPlanDeficits,
  getAcademicRuleDeficitText,
  overlayExternalSelectedCourses,
} from '../utils/academicReport';
import { useCachedResource } from '../resources/ResourceStore';
import CourseOutlineDrawer from '../components/CourseOutlineDrawer';
import './CourseSelectionPage.css';

const { Paragraph, Text, Title } = Typography;
const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const CATALOG_CAPACITY_REFRESH_MS = 30_000;
const PlanManagementSlot = ({ render }) => render();
const TASK_STATUS_REFRESH_MS = 1_000;
const preserveEqualSnapshot = (previous, next) => (
  JSON.stringify(previous) === JSON.stringify(next) ? previous : next
);
const formatTaskTimestamp = value => value
  ? new Date(value).toLocaleString('zh-CN', { hour12: false })
  : '尚未执行';
const taskStatusMeta = status => ({
  running: { label: '运行中', color: 'processing' },
  waiting: { label: '等待并自动重试', color: 'processing' },
  success: { label: '已完成', color: 'success' },
  failed: { label: '未达目标', color: 'error' },
  needs_review: { label: '待人工核验', color: 'warning' },
  paused: { label: '已暂停', color: 'default' },
  cancelled: { label: '已取消', color: 'default' },
  draft: { label: '草稿', color: 'default' },
}[status] || { label: status || '草稿', color: 'default' });
const candidateStatusMeta = status => ({
  data_unknown: { label: '数据未确认', color: 'warning' },
  eligibility_unknown: { label: '可选性待核验', color: 'warning' },
  conflict_unknown: { label: '冲突待核验', color: 'warning' },
  full: { label: '已确认满员', color: 'error' },
  unavailable: { label: '官方不可选', color: 'error' },
  race_lost: { label: '被他人抢先', color: 'error' },
  submitting: { label: '正在提交', color: 'processing' },
  verifying: { label: '等待官方确认', color: 'processing' },
  mutation_uncertain: { label: '提交待核验', color: 'warning' },
  response_unknown: { label: '官方结果待识别', color: 'warning' },
  module_limit: { label: '模块门数或学分已达上限', color: 'warning' },
  auth_required: { label: '等待登录恢复', color: 'warning' },
  rate_limited: { label: '请求退避中', color: 'warning' },
  needs_review: { label: '需要人工核验', color: 'warning' },
  complete: { label: '组目标已完成', color: 'success' },
  exhausted: { label: '候选均已明确失败', color: 'default' },
}[status] || { label: status || '等待检查', color: 'default' });
const pollingModeLabel = mode => ({
  opening_burst: '开放首轮（1 秒）',
  vacancy_watch: '空位追踪（≥15 秒）',
  weight_rebalance: '权重重算',
}[mode] || mode || '等待启动');
export const taskStartActionLabel = (task = {}) => {
  const isSwap = task.task_type === 'vacancy_swap';
  const isWeight = task.task_type === 'weight_strategy';
  if (['paused', 'needs_review'].includes(task.status)) {
    return isWeight ? '继续实时策略' : isSwap ? '继续追踪空位' : '继续抢课任务';
  }
  return isWeight ? '启动实时策略' : isSwap ? '开始追踪空位' : '启动全部方案组';
};
export const hasLiveAutomationTask = (tasks = []) => (
  (tasks || []).some(task => ['running', 'waiting'].includes(task?.status))
);
const modelForecastText = item => {
  if (item?.forecast_status === 'scope_mismatch') return '市场口径与年级人数不匹配，三种终局人数暂不可区分';
  if (item?.forecast_status === 'flat_current') return '当前数据下三种情景均回落为实时人数';
  const forecast = item?.forecast_participants || {};
  return ['conservative', 'neutral', 'aggressive'].every(key => Number.isFinite(Number(forecast[key])))
    ? `预计人数：保守 ${Number(forecast.conservative).toFixed(1)} · 中性 ${Number(forecast.neutral).toFixed(1)} · 激进 ${Number(forecast.aggressive).toFixed(1)}`
    : '';
};
const COURSE_SCOPE_LABELS = {
  ALL: '所有课程', ROUND: '本轮课程', TJKC: '任务推荐班课程',
  FANKC: '培养方案内课', FAWKC: '培养方案外课程', XGKC: '通识选修课',
  CXKC: '重修课程', TYKC: '体育项目', FXKC: '辅修课程', ALLKC: '全校课程查询',
  BYKC: '本研课程', ZYNKC: '专业内课程',
};
const FILTER_LABELS = {
  courseNature: '课程性质', courseCategory: '课程类别',
  generalElectiveCategory: '通识选修课类别', campus: '校区',
  department: '开课单位', startSection: '开始节次', endSection: '结束节次',
};

const classScheduleText = course => (course.schedules || []).map(item => (
  `${item.week_text || (item.weeks || []).join('、') + ((item.weeks || []).length ? '周' : '') || '周次待定'} · 周${WEEKDAYS[(item.weekday || 1) - 1] || '-'} · ${item.start_section || '-'}-${item.end_section || '-'}节`
)).join('；') || '时间待定';

const courseCategoryLabel = course => (
  course.normalized_course_category
  || course.course_category
  || course.course_categories?.[0]
  || '课程类别待定'
);

const realTeachingClassType = (course = {}, scope = '') => {
  const candidates = [
    course.teaching_class_type,
    ...(course.source_scopes || []),
    scope,
  ];
  return candidates.find(isRealJwxkTeachingClassType) || '';
};
const invalidAutomationCourses = items => (items || []).filter(
  item => !isRealJwxkTeachingClassType(item.teaching_class_type),
);

export const clearExperimentSelectionsForClasses = (classIds, source = {}) => {
  const removed = new Set((classIds || []).map(value => String(value)));
  return Object.fromEntries(Object.entries(source || {}).filter(([classId]) => (
    !removed.has(String(classId))
  )));
};

const planItem = (group, course, scope, planGroup) => ({
  plan_group_id: planGroup.group_id,
  plan_group_name: planGroup.name,
  plan_group_target_count: planGroup.target_count,
  group_id: group.group_id,
  course_code: course.course_code,
  course_name: course.course_name,
  class_id: course.class_id,
  class_number: course.class_number,
  teaching_class_type: realTeachingClassType(course, scope),
  teacher: course.teacher,
  location: course.location,
  campus: course.campus,
  campus_name: course.campus_name,
  course_nature: course.course_nature || group.course_nature,
  exam_type: course.exam_type || group.exam_type,
  score_scale: course.score_scale || group.score_scale,
  course_category: course.course_category || group.course_category,
  total_capacity: course.total_capacity,
  capacity: course.capacity,
  selected_count: course.selected_count,
  first_choice_count: course.first_choice_count,
  weight_participant_count: course.weight_participant_count,
  market_participant_count: course.market_participant_count,
  market_participant_label: course.market_participant_label,
  market_capacity_label: course.market_capacity_label,
  has_experiment: courseHasExperiment(course),
  experiment_hours: course.experiment_hours,
  experiment_schedules: course.experiment_schedules || [],
  utility: 5,
  schedules: course.schedules || [],
});

export const scheduleOverlayForCourse = (item, layer, idPrefix, selectionTypeCode = '') => {
  const experimentMeetings = selectedExperimentSchedules(
    item, item.selected_experiment_schedule_ids,
  ).map(meeting => ({ ...meeting, is_experiment_preview: true }));
  return [...(item.schedules || []), ...experimentMeetings].map((meeting, index) => ({
    ...meeting,
    ...selectionTimetableMetadata(item),
    id: `${idPrefix}-${item.class_id}-${meeting.schedule_id || index}`,
    meeting_id: `${idPrefix}-${item.class_id}-${meeting.schedule_id || index}`,
    source_id: item.class_id,
    course_name: meeting.is_experiment_preview
      ? `${item.course_name} · ${meeting.project_name || '实验'}`
      : item.course_name,
    course_code: item.course_code,
    teaching_class_id: item.class_id,
    teaching_class_type: item.teaching_class_type,
    weekday: Number(meeting.weekday || 0),
    start_section: Number(meeting.start_section || 0),
    end_section: Number(meeting.end_section || meeting.start_section || 0),
    weeks: Array.isArray(meeting.weeks) ? meeting.weeks.map(Number).filter(Number.isFinite) : [],
    recurrence_unknown: Boolean(meeting.recurrence_unknown || !meeting.weeks?.length),
    location: meeting.location || item.location || '',
    campus: meeting.campus_name || item.campus_name || meeting.campus || item.campus || '',
    teachers: (meeting.teacher || item.teacher) ? [meeting.teacher || item.teacher] : [],
    classes: item.class_number ? [item.class_number] : [],
    course_type: meeting.is_experiment_preview ? '实验' : item.course_nature || '',
    tags: [
      jwxkScheduleOverlayMeta(layer, selectionTypeCode).label,
      ...(meeting.is_experiment_preview ? ['实验预览'] : []),
    ],
    title_details: [meeting.raw_text, item.official_schedule].filter(Boolean),
    color: jwxkScheduleOverlayMeta(layer, selectionTypeCode).color,
    layer,
    selection_type_code: selectionTypeCode,
  }));
};

const mergedFilterOptions = (loaded = [], values = []) => {
  const result = new Map((loaded || []).map(item => [String(item.value), item]));
  values.filter(Boolean).forEach(value => {
    const key = String(value);
    if (!result.has(key)) result.set(key, { value: key, label: key });
  });
  return [...result.values()].sort((left, right) => left.label.localeCompare(right.label, 'zh-CN'));
};

const mergedCampusFilterOptions = (loaded = [], candidates = []) => {
  const result = new Map((loaded || []).map(item => [String(item.value), item]));
  const knownLabels = new Set([...result.values()].map(item => String(item.label)));
  (candidates || []).forEach(candidate => {
    const value = String(candidate?.value || '').trim();
    const rawLabel = String(candidate?.label || value).trim();
    const label = /^[A-Za-z0-9_-]+$/.test(rawLabel) ? '其他校区' : rawLabel;
    if (!value || knownLabels.has(label)) return;
    if (!result.has(value)) result.set(value, { value, label });
    knownLabels.add(label);
  });
  return [...result.values()].sort((left, right) => left.label.localeCompare(right.label, 'zh-CN'));
};

const courseScopeLabel = value => COURSE_SCOPE_LABELS[value]
  || (/^[A-Z0-9_]+$/.test(String(value || '')) ? '其他课程' : value)
  || '其他课程';
const batchScopeOptions = batch => {
  const options = [
    { code: 'ALL', name: '所有课程' },
    { code: 'ROUND', name: '本轮课程' },
    ...(batch?.menus || []),
  ];
  return [...new Map(options.map(item => {
    const code = String(item?.code || item?.teachingClassType || '').trim();
    const officialName = String(item?.name || item?.displayName || '').trim();
    return [code, { code, name: officialName || courseScopeLabel(code) }];
  }).filter(([code]) => code)).values()];
};
export const isHumanitiesElectiveSelectionBatch = (batch = {}) => {
  const labels = [
    batch?.name, batch?.batch_name, batch?.batchName,
    batch?.selection_type, batch?.selection_type_name,
    batch?.selectionType, batch?.selectionTypeName,
    batch?.tactic_name, batch?.tacticName,
    batch?.metadata?.name, batch?.metadata?.batch_name,
  ].filter(Boolean).map(value => String(value).replace(/\s+/g, ''));
  return labels.some(label => (
    label.includes('人文')
      && label.includes('选修')
      // Different years use different official suffixes: e.g. “选课”,
      // “补选”, or “课程”. Keep the gate specific to humanities electives
      // without requiring one exact round-name template.
      && (label.includes('选课') || label.includes('补选') || label.includes('课程'))
  ));
};

export const filterCatalogGroupsByOnlineMode = (groups = [], mode = 'all') => {
  if (!mode || mode === 'all') return groups;
  const isOnline = course => String(course?.course_name || '').includes('在线式');
  return (groups || []).map(group => {
    const classes = Array.isArray(group.classes) ? group.classes : [];
    if (!classes.length) {
      return (mode === 'online') === isOnline(group) ? group : null;
    }
    const matches = classes.filter(course => (mode === 'online') === isOnline({
      ...group,
      ...course,
      course_name: course.course_name || group.course_name,
    }));
    return matches.length ? { ...group, classes: matches, class_count: matches.length } : null;
  }).filter(Boolean);
};
const displayCampusName = value => (/^[A-Za-z0-9_-]+$/.test(String(value || '')) ? '其他校区' : value);

const EMPTY_CATALOG_FILTERS = Object.freeze({
  courseNature: '', courseCategory: '', generalElectiveCategory: '',
  campus: '', department: '', startSection: '', endSection: '',
});

const CATALOG_SPECIAL_FILTER_OPTIONS = [
  { label: '不上早八', description: '排除包含第 1 节的教学班', value: 'no_first' },
  { label: '不上晚十', description: '排除包含第 12 节的教学班', value: 'no_twelfth' },
  { label: '不上实验', description: '排除含实验教学或实验课表的课程', value: 'no_experiment' },
];

const cleanCatalogFilters = value => Object.fromEntries(
  Object.keys(EMPTY_CATALOG_FILTERS).map(key => [key, String(value?.[key] || '').trim()]),
);

const mergedCategoryFilterOptions = (loaded = [], values = []) => {
  const normalize = value => ['通识选修类', '通识选修课', '通识选修课程']
    .includes(String(value || '').trim()) ? '通识选修' : String(value || '').trim();
  const normalizedLoaded = (loaded || []).map(item => {
    const value = normalize(typeof item === 'string' ? item : item.value);
    return { value, label: value };
  }).filter(item => item.value);
  return mergedFilterOptions(normalizedLoaded, values.map(normalize));
};

const mergeEligibilityResults = (groups, results = []) => {
  const resultMap = new Map(results.map(item => [item.class_id, item]));
  return groups.map(group => {
    const classes = (group.classes || []).map(course => {
      const result = resultMap.get(course.class_id);
      return result ? {
        ...course,
        eligibility_status: result.status,
        eligibility_reason: result.reason || '',
      } : course;
    });
    return {
      ...group,
      classes,
      selectable_count: classes.filter(course => (
        course.eligibility_status === 'selectable' && !course.full && !course.restricted
      )).length,
      eligibility_pending_count: classes.filter(course => course.eligibility_status === 'unknown').length,
    };
  });
};

const selectionScheduleFromRecords = (courses, selectionTypeCode) => {
  const current = (courses || []).filter(
    course => isCurrentBatchSelectionRecord(course, selectionTypeCode),
  );
  return {
  source: 'selected_records_fallback',
  source_label: '根据官方已选记录生成',
  courses: current,
  meetings: current.flatMap(course => (course.schedules || []).map((meeting, index) => ({
    ...meeting,
    candidate_id: `${course.class_id || course.course_code}:${index}`,
    course_code: course.course_code || '',
    course_name: course.course_name || '',
    teaching_class_id: course.class_id || '',
  }))),
  };
};

export const selectionRecordsFromResponse = (result, selectionTypeCode = '') => {
  const confirmed = (result?.selected || []).map(item => ({
    ...item, selection_record_type: 'selected',
  }));
  const volunteered = (result?.volunteered || []).map(item => ({
    ...item, selection_record_type: 'volunteered',
  }));
  const mergedByIdentity = new Map();
  [...confirmed, ...volunteered].forEach(item => {
    const identity = item.class_id || `${item.course_code}:${item.course_name}`;
    const previous = mergedByIdentity.get(identity);
    if (
      !previous
      || (!isCurrentBatchSelectionRecord(previous, selectionTypeCode)
        && isCurrentBatchSelectionRecord(item, selectionTypeCode))
    ) {
      mergedByIdentity.set(identity, item);
    }
  });
  const merged = [...mergedByIdentity.values()];
  return {
    confirmed: confirmed.filter(item => isCurrentBatchSelectionRecord(item, selectionTypeCode)),
    volunteered: volunteered.filter(item => isCurrentBatchSelectionRecord(item, selectionTypeCode)),
    merged,
  };
};

const CourseSelectionWorkspacePage = () => {
  const { batchCode } = useParams();
  const navigate = useNavigate();
  // The report is independent of JWXK. Its refresh must not gate or reset
  // the catalog, saved plan, or selected results.
  const academicReportResource = useCachedResource('academic-report', { autoRefresh: false });
  const requestGeneration = useRef(0);
  const workspaceGeneration = useRef(0);
  const planSaveQueue = useRef(Promise.resolve());
  const planRevision = useRef({ value: undefined });
  const filterOptionsPromiseRef = useRef(null);
  const catalogRef = useRef(null);
  const scheduleRef = useRef(null);
  const courseCardRefs = useRef(new Map());
  const courseClassRefs = useRef(new Map());
  const focusInProgressRef = useRef(false);
  const capacityRefreshInFlightRef = useRef(false);
  const selectedMarketRefreshInFlightRef = useRef(false);
  const tasksRefreshInFlightRef = useRef(false);
  const taskAttentionTimerRef = useRef(null);
  const catalogDetailGenerationRef = useRef(0);
  const campusDefaultAppliedRef = useRef(false);
  const campusFilterTouchedRef = useRef(false);
  const selectedRef = useRef([]);
  const catalogDisplayLayoutRef = useRef({ signature: '', layout: [] });
  const [status, setStatus] = useState(null);
  const [connectionBusy, setConnectionBusy] = useState(false);
  const serviceLogin = useRef(null);
  useEffect(() => {
    const receive = event => {
      const next = event.detail;
      setStatus(previous => ({ ...next, batches: next.batches?.length ? next.batches : previous?.batches || [] }));
      if (next.service_auth_state === 'interaction_required') serviceLogin.current?.continuePending();
    };
    const refresh = () => getJwxkStatus().then(next => receive({ detail: next })).catch(() => {});
    window.addEventListener('neu-jwxk-connection-status', receive);
    window.addEventListener('neu-auth-recovered', refresh);
    return () => {
      window.removeEventListener('neu-jwxk-connection-status', receive);
      window.removeEventListener('neu-auth-recovered', refresh);
    };
  }, []);
  const [localBatch, setLocalBatch] = useState(null);
  const [savedTermCode, setSavedTermCode] = useState('');
  const [view, setView] = useState('catalog');
  const [scope, setScope] = useState('ALL');
  const [scopeOptions, setScopeOptions] = useState([]);
  const [availability, setAvailability] = useState('all');
  const [weekday, setWeekday] = useState('all');
  const [weekdayDraft, setWeekdayDraft] = useState('all');
  const [timeSlot, setTimeSlot] = useState(null);
  const [catalogFilters, setCatalogFilters] = useState({ ...EMPTY_CATALOG_FILTERS });
  const [planGapFilters, setPlanGapFilters] = useState({ ...EMPTY_CATALOG_FILTERS });
  const [filterDraft, setFilterDraft] = useState(catalogFilters);
  const [specialFilters, setSpecialFilters] = useState([]);
  const [specialFiltersDraft, setSpecialFiltersDraft] = useState([]);
  const [onlineMode, setOnlineMode] = useState('all');
  const [onlineModeDraft, setOnlineModeDraft] = useState('all');
  const [filterOptions, setFilterOptions] = useState(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterLoading, setFilterLoading] = useState(false);
  const [keywordDraft, setKeywordDraft] = useState('');
  const [keyword, setKeyword] = useState('');
  const [groups, setGroups] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [catalogError, setCatalogError] = useState('');
  const [capacityRefreshing, setCapacityRefreshing] = useState(false);
  const [marketDataUpdatedAt, setMarketDataUpdatedAt] = useState(null);
  const [actionLoading, setActionLoading] = useState('');
  const [pendingVerificationClassIds, setPendingVerificationClassIds] = useState([]);
  const [eligibilityLoading, setEligibilityLoading] = useState([]);
  const [plan, setPlan] = useState([]);
  const [planGroupConfigs, setPlanGroupConfigs] = useState([]);
  const experimentSelectionsRef = useRef({});
  const [experimentSelections, setExperimentSelections] = useState({});
  const [taskGroupIds, setTaskGroupIds] = useState([]);
  const [conflicts, setConflicts] = useState({});
  const [conflictPreviewState, setConflictPreviewState] = useState({ status: 'idle', message: '' });
  const conflictPreviewGenerationRef = useRef(0);
  const [selected, setSelected] = useState([]);
  const [confirmedSelected, setConfirmedSelected] = useState([]);
  const [schedule, setSchedule] = useState(null);
  const [tasks, setTasks] = useState([]);
  const [tasksRefreshing, setTasksRefreshing] = useState(false);
  const [taskActionLoading, setTaskActionLoading] = useState('');
  const hasLiveTasks = hasLiveAutomationTask(tasks);
  const [attentionTaskId, setAttentionTaskId] = useState('');
  const [expandedGroupId, setExpandedGroupId] = useState('');
  const [catalogPreviewClasses, setCatalogPreviewClasses] = useState([]);
  const [personalCourses, setPersonalCourses] = useState([]);
  const [personalScheduleReady, setPersonalScheduleReady] = useState(false);
  const [timetableRefreshSignal, setTimetableRefreshSignal] = useState(0);
  const [weightPlan, setWeightPlan] = useState(null);
  const [selectionSetupOpen, setSelectionSetupOpen] = useState(false);
  const [weightSetupOpen, setWeightSetupOpen] = useState(false);
  const [weightBuilding, setWeightBuilding] = useState(false);
  const [gradeSizeDraft, setGradeSizeDraft] = useState(5000);
  const [focusedGroupId, setFocusedGroupId] = useState('');
  const [selectedRefreshing, setSelectedRefreshing] = useState(false);
  const [planAssignment, setPlanAssignment] = useState(null);
  const [assignmentGroupId, setAssignmentGroupId] = useState('');
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupTargetCount, setNewGroupTargetCount] = useState(1);
  const [groupEditor, setGroupEditor] = useState(null);
  const [groupEditorSaving, setGroupEditorSaving] = useState(false);
  const [activePlanGroupId, setActivePlanGroupId] = useState('');
  const [weightImportOpen, setWeightImportOpen] = useState(false);
  const [weightImportLoading, setWeightImportLoading] = useState(false);
  const [weightImportCandidates, setWeightImportCandidates] = useState([]);
  const [weightImportAssignments, setWeightImportAssignments] = useState({});
  const [planRemoval, setPlanRemoval] = useState(null);
  const [planRemovalAction, setPlanRemovalAction] = useState('');
  const [selectedLoaded, setSelectedLoaded] = useState(false);
  const [planLoaded, setPlanLoaded] = useState(false);
  const [vacancySwapTarget, setVacancySwapTarget] = useState(null);
  const [vacancyDropIds, setVacancyDropIds] = useState([]);
  const [activePlanGapId, setActivePlanGapId] = useState('');
  const [activePlanGapLabel, setActivePlanGapLabel] = useState('');
  const [activePlanGapCategoryMatched, setActivePlanGapCategoryMatched] = useState(true);
  const [catalogDetail, setCatalogDetail] = useState(null);
  const [catalogDetailTab, setCatalogDetailTab] = useState('detail');
  const remoteAvailability = catalogAvailabilityRequestMode(availability);
  const effectiveCatalogFilters = useMemo(() => mergeCatalogFilterLayers(
    catalogFilters, planGapFilters, Object.keys(EMPTY_CATALOG_FILTERS),
  ), [catalogFilters, planGapFilters]);

  const remoteBatch = useMemo(
    () => (status?.batches || []).find(item => item.code === batchCode),
    [status, batchCode],
  );
  const batch = remoteBatch || localBatch;
  useEffect(() => {
    if (isHumanitiesElectiveSelectionBatch(batch)) return;
    setOnlineMode('all');
    setOnlineModeDraft('all');
  }, [
    batch?.batchName,
    batch?.batch_name,
    batch?.code,
    batch?.metadata?.batch_name,
    batch?.metadata?.name,
    batch?.name,
    batch?.selectionType,
    batch?.selectionTypeName,
    batch?.selection_type,
    batch?.selection_type_name,
    batch?.tacticName,
    batch?.tactic_name,
  ]);
  useEffect(() => {
    if (view !== 'plan') return;
    setView('catalog');
  }, [view]);
  const academicPlanSelected = useMemo(() => academicPlanSelectionRecords(
    selected, batch?.selection_type_code,
  ), [batch?.selection_type_code, selected]);
  const academicPlanProjection = useMemo(() => overlayExternalSelectedCourses(
    academicReportResource.data?.categories || [],
    academicPlanSelected,
  ), [academicPlanSelected, academicReportResource.data]);
  const academicPlanGaps = useMemo(() => collectAcademicPlanDeficits(
    academicPlanProjection.categories, undefined, { actionableOnly: true },
  ), [academicPlanProjection.categories]);
  const visibleAcademicPlanGaps = useMemo(
    () => filterAcademicPlanGapsForBatch(academicPlanGaps, batch),
    [academicPlanGaps, batch],
  );
  const termCode = batch?.term_code || savedTermCode || '';
  const planGroups = useMemo(() => {
    const configured = Object.fromEntries(planGroupConfigs.map(group => [group.group_id, { ...group, id: group.group_id, items: [] }]));
    const grouped = plan.reduce((result, item) => {
    const key = item.plan_group_id || item.course_code || item.group_id;
    if (!result[key]) result[key] = {
      id: key,
      group_id: key,
      name: item.plan_group_name || item.course_name,
      target_count: item.plan_group_target_count || 1,
      items: [],
    };
    result[key].items.push(item);
    return result;
    }, configured);
    return Object.values(grouped).map(group => ({
      ...group,
      target_count: Math.max(1, Number(group.target_count || 1)),
      items: [...group.items].sort((a, b) => (
        Number(b.utility || 5) - Number(a.utility || 5)
        || String(a.course_code || a.class_id || '').localeCompare(String(b.course_code || b.class_id || ''))
      )),
    }));
  }, [plan, planGroupConfigs]);
  const activePlanGroup = useMemo(
    () => planGroups.find(group => group.group_id === activePlanGroupId) || planGroups[0] || null,
    [activePlanGroupId, planGroups],
  );
  useEffect(() => {
    if (!planGroups.length) {
      setActivePlanGroupId('');
      return;
    }
    if (!planGroups.some(group => group.group_id === activePlanGroupId)) {
      setActivePlanGroupId(planGroups[0].group_id);
    }
  }, [activePlanGroupId, planGroups]);
  const selectedByCourseCode = useMemo(() => new Map(
    selected.filter(item => (
      item.course_code && isCurrentBatchSelectionRecord(item, batch?.selection_type_code)
    )).map(item => [String(item.course_code).toUpperCase(), item]),
  ), [batch?.selection_type_code, selected]);
  const selectedByClassId = useMemo(() => new Map(
    selected.filter(item => (
      item.class_id && isCurrentBatchSelectionRecord(item, batch?.selection_type_code)
    )).map(item => [String(item.class_id), item]),
  ), [batch?.selection_type_code, selected]);
  const volunteeredCourseCodes = useMemo(() => new Set(
    selected
      .filter(item => (
        item.selection_record_type === 'volunteered'
        && isCurrentBatchSelectionRecord(item, batch?.selection_type_code)
      ))
      .map(item => String(item.course_code || '').trim().toUpperCase())
      .filter(Boolean),
  ), [batch?.selection_type_code, selected]);
  const volunteeredClassIds = useMemo(() => new Set(
    selected
      .filter(item => (
        item.selection_record_type === 'volunteered'
        && isCurrentBatchSelectionRecord(item, batch?.selection_type_code)
      ))
      .map(item => String(item.class_id || '').trim())
      .filter(Boolean),
  ), [batch?.selection_type_code, selected]);
  const orderedSelected = useMemo(() => [...selected].sort((left, right) => (
    Number(isCurrentBatchSelectionRecord(right, batch?.selection_type_code))
    - Number(isCurrentBatchSelectionRecord(left, batch?.selection_type_code))
  )), [selected, batch?.selection_type_code]);
  const catalogDisplaySignature = useMemo(() => JSON.stringify({
    batchCode, page, keyword, scope, availability, weekday, timeSlot, onlineMode,
    filters: effectiveCatalogFilters,
    specialFilters,
  }), [availability, batchCode, effectiveCatalogFilters, keyword, onlineMode, page, scope, specialFilters, timeSlot, weekday]);
  const visibleGroups = useMemo(() => {
    const onlineFilteredGroups = isHumanitiesElectiveSelectionBatch(batch)
      ? filterCatalogGroupsByOnlineMode(groups, onlineMode)
      : groups;
    const currentlyMatching = catalogGroupsForDisplay(onlineFilteredGroups, {
      availability, weekday, specialFilters,
    });
    const previousLayout = catalogDisplayLayoutRef.current;
    const layout = previousLayout.signature === catalogDisplaySignature
      ? extendCatalogDisplayLayout(previousLayout.layout, currentlyMatching)
      : createCatalogDisplayLayout(currentlyMatching);
    catalogDisplayLayoutRef.current = { signature: catalogDisplaySignature, layout };
    return applyCatalogDisplayLayout(onlineFilteredGroups, layout);
  }, [availability, batch, catalogDisplaySignature, groups, onlineMode, specialFilters, weekday]);

  const fetchEligibility = async (classIds, config = {}) => {
    const ids = [...new Set(classIds.filter(Boolean))];
    if (!ids.length) return [];
    setEligibilityLoading(previous => [...new Set([...previous, ...ids])]);
    try {
      const results = [];
      for (let index = 0; index < ids.length; index += 50) {
        const response = await checkJwxkCatalogEligibility(batchCode, ids.slice(index, index + 50), config);
        results.push(...(response.results || []));
      }
      return results;
    } finally {
      setEligibilityLoading(previous => previous.filter(value => !ids.includes(value)));
    }
  };

  const verifyEligibility = async classIds => {
    try {
      const results = await fetchEligibility(classIds);
      setGroups(previous => mergeEligibilityResults(previous, results));
      return results;
    } catch (error) {
      message.error(error.message || '核验教学班可选性失败');
      return [];
    }
  };

  const loadCatalog = async (
    targetPage = 1,
    targetKeyword = keyword,
    targetScope = scope,
    targetTimeSlot = timeSlot,
    targetFilters = effectiveCatalogFilters,
    targetWeekday = weekday,
    options = {},
  ) => {
    const silent = Boolean(options.silent);
    const skipLocal = Boolean(options.skipLocal);
    if (silent && capacityRefreshInFlightRef.current && !options.verifyEligibility) return;
    const generation = ++requestGeneration.current;
    if (silent) {
      capacityRefreshInFlightRef.current = generation;
      setCapacityRefreshing(true);
    } else {
      setLoading(true);
      setCatalogError('');
    }
    try {
      const safeFilters = cleanCatalogFilters(targetFilters);
      const safeScope = /^[A-Z0-9_]+$/.test(String(targetScope || '')) ? String(targetScope) : 'ALL';
      const safeCampus = String(safeFilters.campus || '').trim();
      const safeTimeSlot = targetTimeSlot
        && Number(targetTimeSlot.weekday) >= 1 && Number(targetTimeSlot.weekday) <= 7
        && Number(targetTimeSlot.section) >= 1 && Number(targetTimeSlot.section) <= 30
        ? { weekday: Number(targetTimeSlot.weekday), section: Number(targetTimeSlot.section) }
        : null;
      const remoteFilters = {
        ...(targetWeekday !== 'all' ? { SKXQ: targetWeekday } : {}),
        ...catalogAvailabilityRemoteFilters(remoteAvailability),
        ...(safeFilters.courseNature ? { KCXZ: safeFilters.courseNature } : {}),
        ...(safeFilters.courseCategory ? { KCLB: safeFilters.courseCategory } : {}),
        ...(safeFilters.generalElectiveCategory ? { XGXKLB: safeFilters.generalElectiveCategory } : {}),
        ...(safeFilters.department ? { KKDW: safeFilters.department } : {}),
        ...(safeFilters.startSection ? { KSJC: safeFilters.startSection } : {}),
        ...(safeFilters.endSection ? { JSJC: safeFilters.endSection } : {}),
      };
      const payload = {
        batch_code: batchCode, page_number: targetPage, page_size: 20,
        keyword: String(targetKeyword || '').trim(), scope: safeScope, campus: safeCampus,
        order_by: '', filters: remoteFilters, time_slot: safeTimeSlot,
        online_mode: isHumanitiesElectiveSelectionBatch(batch) ? onlineMode : 'all',
      };
      const applyResult = result => {
        const nextGroups = result.groups || [];
        setGroups(previous => silent
          ? mergeCatalogRefreshPreservingOrder(previous, nextGroups)
          : nextGroups);
        setTotal(result.total || 0); setPage(targetPage);
        setScope(result.scope || targetScope);
        if (result.scope_options?.length) setScopeOptions(result.scope_options);
        return nextGroups;
      };
      if (!silent && !skipLocal) {
        try {
          const localResult = await searchJwxkCatalog({ ...payload, local_only: true });
          if (generation !== requestGeneration.current) return [];
          const canUseLocalCatalog = localResult.cache_hit
            && (onlineMode === 'all' || localResult.catalog_complete);
          if (canUseLocalCatalog) {
            const localGroups = applyResult(localResult);
            setLoading(false);
            window.setTimeout(() => {
              if (generation === requestGeneration.current) {
                void loadCatalog(
                  targetPage, targetKeyword, targetScope, targetTimeSlot,
                  targetFilters, targetWeekday, { silent: true, skipLocal: true, verifyEligibility: true },
                );
              }
            }, 0);
            return localGroups;
          }
        } catch (_error) {
          // 本地目录不可用时继续读取学校数据；首屏行为与首次使用保持兼容。
        }
      }
      const result = await searchJwxkCatalog(
        { ...payload, local_only: false },
        silent ? { skipAuthRedirect: true } : {},
      );
      if (generation !== requestGeneration.current) return;
      const nextGroups = applyResult(result);
      setCatalogError('');
      setMarketDataUpdatedAt(new Date());
      if (!silent) setLoading(false);
      if (silent && !options.verifyEligibility) return nextGroups;
      const classIds = nextGroups.flatMap(group => (
        group.classes || []
      ).map(course => course.class_id)).filter(Boolean);
      try {
        const eligibility = await fetchEligibility(classIds, silent ? { skipAuthRedirect: true } : {});
        if (generation !== requestGeneration.current) return;
        setGroups(previous => mergeEligibilityResults(previous, eligibility));
      } catch (error) {
        if (generation === requestGeneration.current) {
          setCatalogError(error.message || '核验本页教学班可选性失败');
        }
      }
      return nextGroups;
    } catch (error) {
      if (generation === requestGeneration.current) {
        setCatalogError(error.message || '读取课程目录失败');
      }
      return [];
    } finally {
      if (silent && capacityRefreshInFlightRef.current === generation) {
        capacityRefreshInFlightRef.current = false;
        setCapacityRefreshing(false);
      } else if (generation === requestGeneration.current) {
        setLoading(false);
      }
    }
  };

  const commitSelectedRecords = records => {
    selectedRef.current = records;
    setSelected(records);
    setSchedule(selectionScheduleFromRecords(records, batch?.selection_type_code));
  };

  const removeSelectedCourseLocally = course => {
    const nextSelected = removeSelectionRecord(selectedRef.current, course);
    commitSelectedRecords(nextSelected);
    setConfirmedSelected(previous => removeSelectionRecord(previous, course));
    setGroups(previous => patchCatalogSelection(previous, course, {
      selected: false, selectedRecords: nextSelected,
    }));
    setPersonalCourses(previous => removeSelectionRecord(previous, course));
    setConflicts(previous => removeCourseFromSelectionConflictMap(previous, course));
  };

  const upsertSelectedCourseLocally = (record, { confirmed = false } = {}) => {
    const nextSelected = upsertSelectionRecord(selectedRef.current, record);
    commitSelectedRecords(nextSelected);
    setConfirmedSelected(previous => confirmed
      ? upsertSelectionRecord(previous, record)
      : removeSelectionRecord(previous, record));
    setGroups(previous => patchCatalogSelection(previous, record, {
      selected: true,
      devotedWeight: record.devoted_weight ?? null,
      selectedRecords: nextSelected,
    }));
  };

  const refreshSelectionSnapshotInBackground = (delay = 0) => {
    window.setTimeout(() => {
      // An existing 30-second market refresh may already own the request. The
      // selected result will still be updated by that request, so timetable
      // reconciliation must not depend on this call returning a new payload.
      void loadSelected({ silent: true, includeMarket: true }).finally(() => {
        setTimetableRefreshSignal(value => value + 1);
      });
    }, delay);
  };

  const loadSelected = async ({ silent = false, propagateError = false, includeMarket = false } = {}) => {
    if (includeMarket && selectedMarketRefreshInFlightRef.current) return null;
    if (includeMarket) selectedMarketRefreshInFlightRef.current = true;
    if (silent) setSelectedRefreshing(true);
    else setLoading(true);
    try {
      const result = await getJwxkSelected(
        batchCode,
        { ...(silent ? { skipAuthRedirect: true } : {}), includeMarket },
      );
      const { confirmed, merged } = selectionRecordsFromResponse(
        result, batch?.selection_type_code,
      );
      setConfirmedSelected(confirmed);
      commitSelectedRecords(merged);
      setGroups(previous => patchCatalogSelection(previous, {}, { selectedRecords: merged }));
      setSelectedLoaded(true);
      if (includeMarket) setMarketDataUpdatedAt(new Date());
      return merged;
    } catch (error) {
      if (!silent) message.error(error.message || '读取已选结果失败');
      if (propagateError) throw error;
      return null;
    } finally {
      if (includeMarket) selectedMarketRefreshInFlightRef.current = false;
      if (silent) setSelectedRefreshing(false);
      else setLoading(false);
    }
  };

  const verifyDeselectedCourse = async (course, { optimisticRemoved = false } = {}) => {
    const generation = workspaceGeneration.current;
    setPendingVerificationClassIds(previous => [...new Set([...previous, course.class_id])]);
    try {
      let matched = null;
      let lastError = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await new Promise(resolve => window.setTimeout(resolve, attempt === 0 ? 250 : 1200));
        try {
          const result = await getJwxkSelected(batchCode, {
            includeMarket: false, skipAuthRedirect: true,
          });
          const snapshot = selectionRecordsFromResponse(result, batch?.selection_type_code);
          if (generation !== workspaceGeneration.current) return;
          matched = findMatchingSelectionRecord(snapshot.merged, course);
          lastError = null;
          if (!matched) {
            if (!optimisticRemoved) {
              removeSelectedCourseLocally(course);
              setTimetableRefreshSignal(value => value + 1);
            }
            return;
          }
        } catch (error) {
          lastError = error;
        }
      }
      if (generation !== workspaceGeneration.current) return;
      if (matched) {
        if (optimisticRemoved) {
          upsertSelectedCourseLocally(matched, {
            confirmed: matched.selection_record_type === 'selected',
          });
          message.warning(`后台核验发现“${course.course_name}”仍在官方结果中，已恢复本地显示`);
        } else {
          message.info(`“${course.course_name}”仍在官方处理中，稍后会继续按实时结果更新`);
        }
      } else if (lastError) {
        message.warning('退选已收到官方成功响应，但后台结果暂时无法读取；前台不会因此阻塞');
      }
    } finally {
      if (generation === workspaceGeneration.current) {
        setPendingVerificationClassIds(previous => previous.filter(value => value !== course.class_id));
      }
    }
  };

  const loadTasks = async ({ silent = false } = {}) => {
    if (silent && tasksRefreshInFlightRef.current) return;
    const generation = workspaceGeneration.current;
    if (silent) {
      tasksRefreshInFlightRef.current = true;
      setTasksRefreshing(true);
    }
    try {
      const result = await listJwxkAutomationTasks(batchCode);
      if (generation === workspaceGeneration.current) {
        const nextTasks = result.tasks || [];
        setTasks(previous => preserveEqualSnapshot(previous, nextTasks));
      }
    }
    catch (error) {
      if (!silent) message.error(error.message || '读取自动任务失败');
    } finally {
      if (silent) {
        tasksRefreshInFlightRef.current = false;
        if (generation === workspaceGeneration.current) setTasksRefreshing(false);
      }
    }
  };

  const runTaskAction = async (task, action) => {
    const actionKey = `${task.task_id}:${action}`;
    if (action === 'start' && attentionTaskId === task.task_id) {
      if (taskAttentionTimerRef.current) window.clearTimeout(taskAttentionTimerRef.current);
      taskAttentionTimerRef.current = null;
      setAttentionTaskId('');
    }
    setTaskActionLoading(actionKey);
    try {
      const updated = await actionJwxkAutomationTask(task.task_id, action);
      setTasks(previous => action === 'cancel'
        ? previous.filter(item => item.task_id !== task.task_id)
        : previous.map(item => item.task_id === task.task_id ? { ...item, ...updated } : item));
      if (action === 'start') message.success('任务已启动，页面将实时显示后台执行进度');
      if (action === 'pause') message.success('任务已暂停');
      if (action === 'check_now') {
        message.success(task.task_type === 'weight_strategy'
          ? '已请求立即检查；满足学校端最小间隔后重新计算并按安全流程执行策略'
          : task.task_type === 'vacancy_swap'
            ? '已请求立即检查空位；不会绕过未核验退课或学校端最小请求间隔'
            : '已请求立即检查；不会绕过待核验提交或学校端最小请求间隔');
      }
      await loadTasks({ silent: true });
    } catch (error) {
      message.error(error.message || '更新自动任务失败');
    } finally {
      setTaskActionLoading('');
    }
  };

  useEffect(() => {
    const generation = ++workspaceGeneration.current;
    ++requestGeneration.current;
    setStatus(null);
    setLocalBatch(null);
    setScopeOptions([]);
    setSavedTermCode('');
    setPlan([]);
    setPlanGroupConfigs([]);
    experimentSelectionsRef.current = {};
    setExperimentSelections({});
    setTaskGroupIds([]);
    setSelected([]);
    selectedRef.current = [];
    setConfirmedSelected([]);
    setSchedule(null);
    setTasks([]);
    setTasksRefreshing(false);
    setTaskActionLoading('');
    setAttentionTaskId('');
    if (taskAttentionTimerRef.current) window.clearTimeout(taskAttentionTimerRef.current);
    taskAttentionTimerRef.current = null;
    tasksRefreshInFlightRef.current = false;
    setGroups([]);
    setCatalogError('');
    setCapacityRefreshing(false);
    setMarketDataUpdatedAt(null);
    setPendingVerificationClassIds([]);
    capacityRefreshInFlightRef.current = false;
    selectedMarketRefreshInFlightRef.current = false;
    setFilterOptions(null);
    setFilterLoading(false);
    filterOptionsPromiseRef.current = null;
    campusDefaultAppliedRef.current = false;
    campusFilterTouchedRef.current = false;
    setCatalogFilters({ ...EMPTY_CATALOG_FILTERS });
    setSpecialFilters([]);
    setPlanGapFilters({ ...EMPTY_CATALOG_FILTERS });
    setTotal(0);
    setPage(1);
    setExpandedGroupId('');
    catalogDisplayLayoutRef.current = { signature: '', layout: [] };
    setCatalogPreviewClasses([]);
    setConflicts({});
    setConflictPreviewState({ status: 'idle', message: '' });
    setPersonalCourses([]);
    setPersonalScheduleReady(false);
    setPlanAssignment(null);
    setActivePlanGroupId('');
    setGroupEditor(null);
    setWeightImportOpen(false);
    setWeightImportLoading(false);
    setWeightImportCandidates([]);
    setWeightImportAssignments({});
    setPlanRemoval(null);
    setPlanRemovalAction('');
    setSelectedLoaded(false);
    setPlanLoaded(false);
    setVacancySwapTarget(null);
    setVacancyDropIds([]);
    setActivePlanGapId('');
    setActivePlanGapLabel('');
    setActivePlanGapCategoryMatched(true);
    catalogDetailGenerationRef.current += 1;
    setCatalogDetail(null);
    setCatalogDetailTab('detail');
    setWeightPlan(null);
    setSelectionSetupOpen(false);
    setWeightSetupOpen(false);
    setGradeSizeDraft(null);
    setFocusedGroupId('');
    setSelectedRefreshing(false);
    planSaveQueue.current = Promise.resolve();
    planRevision.current = { value: undefined };
    setScope('ALL');
    readJwxkPlan(batchCode).then(saved => {
      if (generation !== workspaceGeneration.current || saved.batch_code !== batchCode) return;
      planRevision.current.value = saved.revision;
      const savedItems = (saved.items || []).map(item => {
        const planGroupId = item.plan_group_id || item.group_id || item.course_code || item.class_id;
        return planGroupId ? { ...item, plan_group_id: planGroupId } : item;
      });
      const savedGroups = saved.groups?.length ? saved.groups : Object.values(savedItems.reduce((result, item) => {
        const groupId = item.plan_group_id || item.course_code || item.class_id;
        if (groupId && !result[groupId]) result[groupId] = {
          group_id: groupId,
          name: item.plan_group_name || item.course_name || '方案组',
          target_count: item.plan_group_target_count || 1,
        };
        return result;
      }, {}));
      setPlan(savedItems); setPlanGroupConfigs(savedGroups);
      const savedExperimentSelections = saved.experiment_selections || {};
      experimentSelectionsRef.current = savedExperimentSelections;
      setExperimentSelections(savedExperimentSelections);
      setTaskGroupIds(savedGroups.map(group => group.group_id).filter(
        groupId => groupId !== UNGROUPED_WEIGHT_GROUP_ID,
      ));
      setSavedTermCode(saved.term_code || '');
      setLocalBatch(saved.batch || null);
      const savedScopeOptions = batchScopeOptions(saved.batch);
      if (savedScopeOptions.length > 2) setScopeOptions(savedScopeOptions);
      setPlanLoaded(true);
    }).catch(error => {
      if (generation === workspaceGeneration.current) {
        message.error(error.message || '读取本地选课数据失败');
      }
    });
    getJwxkStatus().then(nextStatus => {
      if (generation !== workspaceGeneration.current) return;
      setStatus(nextStatus);
      if (nextStatus.service_auth_state === 'interaction_required') serviceLogin.current?.continuePending();
      const nextBatch = (nextStatus.batches || []).find(item => item.code === batchCode);
      const nextScopeOptions = batchScopeOptions(nextBatch);
      if (nextScopeOptions.length > 2) setScopeOptions(nextScopeOptions);
    }).catch(error => message.warning(error.message || '暂时无法刷新选课轮次状态，已继续显示本地数据'));
    getJwxkSelected(batchCode, { includeMarket: false }).then(result => {
      if (generation !== workspaceGeneration.current) return;
      const { confirmed, merged } = selectionRecordsFromResponse(
        result, batch?.selection_type_code,
      );
      setConfirmedSelected(confirmed);
      commitSelectedRecords(merged);
      setGroups(previous => patchCatalogSelection(previous, {}, { selectedRecords: merged }));
      setSelectedLoaded(true);
    }).catch(() => {
      // 已选结果暂不可用时仍允许浏览目录；后端提交前仍会执行同课程代码防重。
    });
    return () => {
      if (taskAttentionTimerRef.current) window.clearTimeout(taskAttentionTimerRef.current);
      taskAttentionTimerRef.current = null;
      if (workspaceGeneration.current === generation) {
        ++workspaceGeneration.current;
        ++requestGeneration.current;
      }
    };
  }, [batchCode]);

  useEffect(() => {
    const homeCampus = String(status?.current_campus || '').trim();
    if (!homeCampus || campusDefaultAppliedRef.current || campusFilterTouchedRef.current) return;
    campusDefaultAppliedRef.current = true;
    setCatalogFilters(previous => previous.campus
      ? previous
      : { ...previous, campus: homeCampus });
  }, [batchCode, status?.current_campus]);

  useEffect(() => {
    if (focusInProgressRef.current) return undefined;
    const timer = window.setTimeout(() => {
      loadCatalog(1, keyword, scope, timeSlot, effectiveCatalogFilters, weekday);
    }, 80);
    return () => window.clearTimeout(timer);
  }, [batchCode, effectiveCatalogFilters, keyword, onlineMode, remoteAvailability, scope, timeSlot, weekday]);

  useEffect(() => {
    if (!batch || batch.state !== 'active' || view !== 'catalog' || loading) return undefined;
    const refreshCapacity = () => {
      if (document.visibilityState !== 'visible') return;
      loadCatalog(
        page, keyword, scope, timeSlot, effectiveCatalogFilters, weekday,
        { silent: true },
      );
    };
    const timer = window.setInterval(refreshCapacity, CATALOG_CAPACITY_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [batch, effectiveCatalogFilters, keyword, loading, onlineMode, page, remoteAvailability, scope, timeSlot, view, weekday]);

  const ensureCatalogFilterOptions = async () => {
    if (filterOptions) return filterOptions;
    if (filterOptionsPromiseRef.current) return filterOptionsPromiseRef.current;
    const generation = workspaceGeneration.current;
    const targetBatchCode = batchCode;
    setFilterLoading(true);
    const operation = (async () => {
      const result = await getJwxkCatalogFilterOptions(targetBatchCode);
      if (generation !== workspaceGeneration.current || targetBatchCode !== batchCode) return result;
      setFilterOptions(result);
      if (result.scopes?.length) setScopeOptions(result.scopes);
      return result;
    })();
    filterOptionsPromiseRef.current = operation;
    try { return await operation; }
    finally {
      if (filterOptionsPromiseRef.current === operation) {
        filterOptionsPromiseRef.current = null;
        setFilterLoading(false);
      }
    }
  };

  const openCatalogFilters = async () => {
    setFilterDraft(catalogFilters);
    setWeekdayDraft(weekday);
    setSpecialFiltersDraft(specialFilters);
    setOnlineModeDraft(onlineMode);
    setFilterOpen(true);
    try { await ensureCatalogFilterOptions(); }
    catch (error) { message.error(error.message || '读取课程筛选项失败'); }
  };

  const effectiveFilterOptions = useMemo(() => ({
    course_natures: mergedFilterOptions(filterOptions?.course_natures, groups.map(group => group.course_nature)),
    course_categories: mergedCategoryFilterOptions(
      filterOptions?.course_categories,
      groups.flatMap(group => [
        group.normalized_course_category,
        ...(group.course_categories || []),
        group.course_category,
      ]),
    ),
    general_elective_categories: mergedFilterOptions(
      filterOptions?.general_elective_categories,
      groups.map(group => group.general_elective_category),
    ),
    campuses: mergedCampusFilterOptions([
      ...(filterOptions?.campuses || []),
      ...(status?.current_campus ? [{ value: status.current_campus, label: status.current_campus_name || status.current_campus }] : []),
    ], groups.flatMap(group => (group.classes || []).flatMap(course => [
      { value: course.campus, label: course.campus_name || course.campus },
      ...(course.schedules || []).map(item => ({ value: item.campus, label: item.campus_name || item.campus })),
    ]))),
    departments: mergedFilterOptions(filterOptions?.departments, groups.map(group => group.department)),
    sections: filterOptions?.sections || Array.from({ length: 30 }, (_, index) => ({ value: String(index + 1), label: `第${index + 1}节` })),
  }), [filterOptions, groups, status]);
  const campusOptionMap = useMemo(() => new Map(
    effectiveFilterOptions.campuses.flatMap(item => [
      [String(item.value), item.label], [String(item.label), item.label],
    ]),
  ), [effectiveFilterOptions.campuses]);
  const campusLabel = value => campusOptionMap.get(String(value || '')) || displayCampusName(String(value || ''));
  const courseCampusLabel = course => uniqueDisplayLabels([
    course?.campus_name || course?.campus,
    ...(course?.schedules || []).map(meeting => meeting?.campus_name || meeting?.campus),
  ], campusLabel).join('、') || '另一校区';
  const courseIsCrossCampus = course => isCrossCampusCourse(
    course, status?.current_campus, status?.current_campus_name,
  );
  const filterValueLabel = (key, value) => {
    if (key === 'campus') return campusLabel(value);
    if (key === 'startSection' || key === 'endSection') return `第${value}节`;
    return value;
  };

  useEffect(() => {
    if (view === 'selected') {
      loadSelected({ silent: selected.length > 0, includeMarket: false }).then(result => {
        if (result) loadSelected({ silent: true, includeMarket: true });
      });
    }
    if (view === 'tasks') loadTasks();
  }, [view]);

  useEffect(() => {
    if (view !== 'tasks') return undefined;
    if (!hasLiveTasks) return undefined;
    const refresh = () => {
      if (document.visibilityState === 'visible') loadTasks({ silent: true });
    };
    const timer = window.setInterval(refresh, TASK_STATUS_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [batchCode, hasLiveTasks, view]);

  useEffect(() => {
    if (!batch || batch.state !== 'active' || view !== 'selected') return undefined;
    const refresh = () => {
      if (document.visibilityState === 'visible') {
        loadSelected({ silent: true, includeMarket: true });
      }
    };
    const timer = window.setInterval(refresh, CATALOG_CAPACITY_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [batch, view]);

  const savePlan = async (
    next,
    nextGroups = planGroupConfigs,
    nextExperimentSelections = experimentSelectionsRef.current,
  ) => {
    const targetBatchCode = batchCode;
    const targetTermCode = termCode || 'unknown';
    const targetRevision = planRevision.current;
    setPlan(next); setPlanGroupConfigs(nextGroups);
    experimentSelectionsRef.current = nextExperimentSelections;
    setExperimentSelections(nextExperimentSelections);
    const operation = planSaveQueue.current.then(() => saveJwxkPlan({
      batch_code: targetBatchCode,
      term_code: targetTermCode,
      groups: nextGroups,
      items: next,
      experiment_selections: nextExperimentSelections,
      ...(Number.isInteger(targetRevision.value) ? { revision: targetRevision.value } : {}),
    })).then(saved => {
      targetRevision.value = saved?.revision;
      return saved;
    });
    planSaveQueue.current = operation.catch(() => undefined);
    try { await operation; return true; }
    catch (error) { message.error(error.message || '保存方案失败'); return false; }
  };

  const savePlanAfterRemovingClasses = (next, nextGroups, removedClassIds) => savePlan(
    next,
    nextGroups,
    clearExperimentSelectionsForClasses(removedClassIds),
  );

  useEffect(() => {
    if (!selectedLoaded || !planLoaded || batch?.selection_type_code !== '04') return;
    const reconciled = reconcileUngroupedWeightPlan(
      selected, plan, planGroupConfigs, batch.selection_type_code,
    );
    if (reconciled.changed) void savePlan(reconciled.items, reconciled.groups);
  }, [batch?.selection_type_code, plan, planGroupConfigs, planLoaded, selected, selectedLoaded]);

  const openPlanAssignment = (group, course) => {
    const duplicate = selectedByCourseCode.get(String(course.course_code || '').toUpperCase());
    const existingItem = plan.find(item => item.class_id === course.class_id);
    if (existingItem && existingItem.plan_group_id !== UNGROUPED_WEIGHT_GROUP_ID) {
      const existingGroup = planGroupConfigs.find(
        item => item.group_id === existingItem.plan_group_id,
      );
      message.info(`这个教学班已在方案组“${existingGroup?.name || existingItem.plan_group_name || '方案组'}”中`);
      return;
    }
    setPlanAssignment({ group, course, duplicateSelection: duplicate || null, existingItem: existingItem || null });
    setAssignmentGroupId(
      planGroupConfigs.find(group => group.group_id !== UNGROUPED_WEIGHT_GROUP_ID)?.group_id
      || '__new__',
    );
    setNewGroupName('');
    setNewGroupTargetCount(1);
  };

  const confirmPlanAssignment = async () => {
    if (!planAssignment) return;
    let nextGroups = planGroupConfigs;
    let targetGroup = planGroupConfigs.find(group => group.group_id === assignmentGroupId);
    if (assignmentGroupId === '__new__') {
      if (!newGroupName.trim()) throw new Error('请填写方案组名称');
      targetGroup = {
        group_id: `group_${Date.now().toString(36)}`,
        name: newGroupName.trim(),
        target_count: Number(newGroupTargetCount || 1),
      };
      nextGroups = [...planGroupConfigs, targetGroup];
    }
    if (!targetGroup) throw new Error('请选择方案组');
    const next = planAssignment.existingItem
      ? plan.map(item => item.class_id === planAssignment.course.class_id ? {
        ...item,
        plan_group_id: targetGroup.group_id,
        plan_group_name: targetGroup.name,
        plan_group_target_count: targetGroup.target_count,
      } : item)
      : [...plan, planItem(
        planAssignment.group,
        planAssignment.course,
        scope,
        targetGroup,
      )];
    await savePlan(next, nextGroups);
    setCatalogPreviewClasses(previous => previous.filter(
      item => item.class_id !== planAssignment.course.class_id,
    ));
    setPlanAssignment(null);
    message.success(planAssignment.existingItem
      ? `已从“未分组”整理到“${targetGroup.name}”`
      : `已加入方案组“${targetGroup.name}”`);
  };

  const saveGroupEditor = async () => {
    if (!groupEditor?.name?.trim()) throw new Error('请填写方案组名称');
    if (groupEditor.group_id === UNGROUPED_WEIGHT_GROUP_ID) {
      throw new Error('“未分组”由当前已投课程自动维护，不能编辑');
    }
    const normalized = {
      group_id: groupEditor.group_id || `group_${Date.now().toString(36)}`,
      name: groupEditor.name.trim(),
      target_count: Number(groupEditor.target_count || 1),
    };
    const exists = planGroupConfigs.some(group => group.group_id === normalized.group_id);
    const nextGroups = exists
      ? planGroupConfigs.map(group => group.group_id === normalized.group_id ? normalized : group)
      : [...planGroupConfigs, normalized];
    const nextItems = plan.map(item => item.plan_group_id === normalized.group_id ? {
      ...item,
      plan_group_name: normalized.name,
      plan_group_target_count: normalized.target_count,
    } : item);
    setGroupEditorSaving(true);
    try {
      await savePlan(nextItems, nextGroups);
      setTaskGroupIds(previous => previous.includes(normalized.group_id) || exists
        ? previous.filter(groupId => nextGroups.some(group => group.group_id === groupId))
        : [...previous, normalized.group_id]);
      setActivePlanGroupId(normalized.group_id);
      setGroupEditor(null);
      message.success(exists ? '方案组已更新' : '方案组已创建');
    } finally {
      setGroupEditorSaving(false);
    }
  };

  const openWeightImport = async () => {
    const targetGroups = planGroupConfigs.filter(
      group => group.group_id !== UNGROUPED_WEIGHT_GROUP_ID,
    );
    if (!targetGroups.length) {
      message.warning('请先新建一个普通方案组，再整理未分组课程');
      return;
    }
    setWeightImportLoading(true);
    try {
      const latest = await loadSelected({ silent: true, propagateError: true, includeMarket: false });
      const reconciled = reconcileUngroupedWeightPlan(
        latest || selectedRef.current, plan, planGroupConfigs, batch?.selection_type_code,
      );
      if (reconciled.changed) await savePlan(reconciled.items, reconciled.groups);
      const candidates = reconciled.items.filter(
        item => item.plan_group_id === UNGROUPED_WEIGHT_GROUP_ID,
      );
      setWeightImportCandidates(candidates);
      setWeightImportAssignments(Object.fromEntries(
        candidates.map(course => [String(course.class_id), '']),
      ));
      setWeightImportOpen(true);
    } catch (error) {
      message.error(error.message || '刷新当前已投课程失败');
    } finally {
      setWeightImportLoading(false);
    }
  };

  const confirmWeightImport = async () => {
    const targetGroups = new Map(planGroupConfigs
      .filter(group => group.group_id !== UNGROUPED_WEIGHT_GROUP_ID)
      .map(group => [group.group_id, group]));
    const assignments = new Map(Object.entries(weightImportAssignments)
      .filter(([, groupId]) => targetGroups.has(groupId)));
    if (!assignments.size) {
      message.info('请至少为一门课程选择目标方案组');
      return;
    }
    let movedCount = 0;
    const nextItems = plan.map(item => {
      if (item.plan_group_id !== UNGROUPED_WEIGHT_GROUP_ID) return item;
      const targetGroupId = assignments.get(String(item.class_id || ''));
      const targetGroup = targetGroups.get(targetGroupId);
      if (!targetGroup) return item;
      movedCount += 1;
      return {
        ...item,
        plan_group_id: targetGroup.group_id,
        plan_group_name: targetGroup.name,
        plan_group_target_count: targetGroup.target_count,
      };
    });
    if (!movedCount) {
      message.info('未分组中没有可整理的课程');
      return;
    }
    await savePlan(nextItems, planGroupConfigs);
    setWeightImportOpen(false);
    message.success(`已整理 ${movedCount} 门已投权课程`);
  };

  const conflictCandidates = useMemo(() => [
    ...plan,
    ...catalogPreviewClasses.filter(preview => (
      !plan.some(item => item.class_id === preview.class_id)
    )),
  ], [catalogPreviewClasses, plan]);

  const previewConflicts = async ({ silent = false } = {}) => {
    const generation = ++conflictPreviewGenerationRef.current;
    if (!silent) setConflictPreviewState({ status: 'loading', message: '正在根据当前个人课表检查方案课程…' });
    const meetings = conflictCandidates.flatMap(item => (item.schedules || []).map((meeting, index) => ({
      ...meeting, candidate_id: `${item.class_id}:${index}`, source_id: item.class_id,
      course_code: item.course_code, course_name: item.course_name,
      teaching_class_id: item.class_id, location: meeting.location || item.location,
      campus: meeting.campus_name || item.campus_name || meeting.campus || item.campus,
    })));
    if (!meetings.length || !termCode) {
      if (generation === conflictPreviewGenerationRef.current) {
        setConflicts({});
        if (!silent) setConflictPreviewState({ status: 'empty', message: '当前没有可核验的课程时间，暂时无法判断冲突。' });
      }
      return;
    }
    try {
      const result = await previewJwxkPlan({ batch_code: batchCode, term_code: termCode, meetings });
      if (generation !== conflictPreviewGenerationRef.current) return;
      const map = {};
      (result.results || []).forEach(item => {
        const classId = String(item.candidate_id).split(':')[0];
        const previous = map[classId];
        const rank = { clear: 0, unknown: 1, conflict: 2 };
        map[classId] = !previous || rank[item.status] > rank[previous.status]
          ? item
          : { ...previous, matches: [...(previous.matches || []), ...(item.matches || [])] };
      });
      setConflicts(map);
      if (!silent) {
        const conflictCount = Object.values(map).filter(item => selectionTimeConflictStatus(item) === 'conflict').length;
        setConflictPreviewState({
          status: conflictCount ? 'warning' : 'success',
          message: conflictCount
            ? `已完成核验，发现 ${conflictCount} 门课程存在时间冲突。`
            : '已完成核验，当前方案课程没有发现时间冲突。',
        });
      }
    } catch (error) {
      if (!silent) {
        const messageText = error.message || '课表冲突检测失败';
        setConflictPreviewState({ status: 'error', message: messageText });
        message.error(messageText);
      }
    }
  };

  useEffect(() => {
    const timer = window.setTimeout(() => previewConflicts({ silent: true }), 260);
    return () => window.clearTimeout(timer);
  }, [conflictCandidates, personalCourses, personalScheduleReady, termCode]);

  const manualSelect = (group, course) => {
    const duplicate = selectedByCourseCode.get(String(course.course_code || '').toUpperCase());
    if (duplicate) {
      message.warning(`已选课程中已有“${duplicate.course_name || course.course_name}”，不能重复选择`);
      return;
    }
    const mutationClassType = realTeachingClassType(course, scope);
    if (!mutationClassType) {
      message.warning('该教学班目前只有“全校课程查询”来源，无法确认真实提交类型，请从本轮课程类别重新打开后再试');
      return;
    }
    let weight = 5;
    let minimumWeight = 5;
    let maximumWeight = 150;
    let weightBudget = null;
    const renderContent = ({ loading = false, loadError = '', budgetInsufficient = false } = {}) => (
      <div className="jwxk-manual-selection-confirm">
        <Paragraph>{course.teacher || '教师待定'} · {classScheduleText(course)} · {course.location || '地点待定'}</Paragraph>
        {courseIsCrossCampus(course) && <Alert
          type="warning"
          showIcon
          message="这是跨校区教学班"
          description={`你的校区为${status?.current_campus_name || '当前校区'}，该教学班在${courseCampusLabel(course)}上课，请确认通勤安排后再提交。`}
        />}
        {batch?.selection_type_code === '04' && (
          <>
            {loading && <div className="jwxk-manual-weight-loading"><Spin size="small" /><Text type="secondary">正在读取官方剩余权重…</Text></div>}
            {loadError && <Alert type="error" showIcon message="剩余权重读取失败" description={loadError} />}
            {weightBudget && <Alert
              type={budgetInsufficient ? 'warning' : 'info'}
              showIcon
              message={`当前剩余权重 ${weightBudget.remaining} 点`}
              description={budgetInsufficient
                ? `低于官方最低投放值 ${minimumWeight} 点，当前暂时无法投权。`
                : `本次可投 ${minimumWeight}–${maximumWeight} 点，官方步长 ${Number(weightBudget.step || 1)} 点。`}
            />}
            <label className="jwxk-manual-weight-field"><span>本次投放权重</span><InputNumber
              min={minimumWeight}
              max={Math.max(minimumWeight, maximumWeight)}
              step={Number(weightBudget?.step || 1)}
              defaultValue={weight}
              disabled={!weightBudget}
              onChange={value => { weight = Number(value || 0); }}
              addonAfter="点"
            /></label>
          </>
        )}
      </div>
    );
    const dialog = Modal.confirm({
      title: `确认选择“${course.course_name}”吗？`,
      content: renderContent({ loading: batch?.selection_type_code === '04' }),
      okText: batch?.selection_type_code === '04' ? '确认投权' : '确认选课', cancelText: '取消',
      okButtonProps: { disabled: batch?.selection_type_code === '04' },
      onOk: async () => {
        if (batch?.selection_type_code === '04') {
          if (!Number.isInteger(weight) || weight < minimumWeight || weight > maximumWeight) {
            message.error(`权重必须是 ${minimumWeight}–${maximumWeight} 的整数`);
            return Promise.reject(new Error('invalid weight'));
          }
        } else {
          weight = null;
        }
        const key = course.class_id; setActionLoading(key);
        try {
          const result = await selectJwxkCourse({ batch_code: batchCode, teaching_class_type: mutationClassType, class_id: course.class_id, course_code: course.course_code, weight, confirm_risk: true, preflight_verified: course.eligibility_status === 'selectable' });
          if (!result.success) {
            message.warning(result.message || '官方没有受理本次提交');
            return;
          }
          message[result.queued ? 'info' : 'success'](
            result.queued
              ? (result.message || '已提交至官方队列，后台将继续核验')
              : (result.message || (batch?.selection_type_code === '04' ? '投权成功' : '选课成功')),
          );
          if (!result.queued) {
            const volunteered = batch?.selection_type_code === '04';
            upsertSelectedCourseLocally({
              ...course,
              selected: true,
              selection_type_code: batch?.selection_type_code || '',
              selection_record_type: volunteered ? 'volunteered' : 'selected',
              current_batch_record: true,
              operation_allowed: true,
              operation_block_reason: '',
              record_batch_code: batchCode,
              record_term_code: termCode,
              selection_source: volunteered
                ? (course.teaching_class_type === 'XGKC' ? 'xgxkyx' : 'fakcyx')
                : 'yxkcyx',
              devoted_weight: volunteered ? weight : null,
            }, { confirmed: !volunteered });
            setTimetableRefreshSignal(value => value + 1);
          }
          refreshSelectionSnapshotInBackground(result.queued ? 0 : 250);
        } catch (error) {
          message.error(error.message || '提交失败');
        } finally { setActionLoading(''); }
      },
    });
    if (batch?.selection_type_code === '04') {
      getJwxkWeightBudget(batchCode).then(result => {
        weightBudget = result;
        minimumWeight = Number(result.minimum || 5);
        maximumWeight = Math.min(150, Number(result.remaining || 0));
        weight = Math.min(maximumWeight, Math.max(minimumWeight, weight));
        const unavailable = maximumWeight < minimumWeight;
        dialog.update({
          content: renderContent({ budgetInsufficient: unavailable }),
          okButtonProps: { disabled: unavailable },
        });
      }).catch(error => {
        dialog.update({
          content: renderContent({ loadError: error.message || '请稍后重试' }),
          okButtonProps: { disabled: true },
        });
      });
    }
  };

  const verifyThenSelect = async (group, course) => {
    if (course.eligibility_status === 'unavailable') {
      message.warning(course.eligibility_reason || '当前轮次不可选择这个教学班');
      return;
    }
    let verifiedCourse = course;
    if (course.eligibility_status !== 'selectable') {
      const [result] = await verifyEligibility([course.class_id]);
      if (!result) return;
      verifiedCourse = {
        ...course,
        eligibility_status: result.status,
        eligibility_reason: result.reason || '',
      };
      if (result.status === 'unavailable') {
        message.warning(result.reason || '当前轮次不可选择这个教学班');
        return;
      }
      if (result.status !== 'selectable') {
        message.warning(result.reason || '官方暂未返回明确的可选结果');
        return;
      }
    }
    manualSelect(group, verifiedCourse);
  };

  const performDeselect = async course => {
    setActionLoading(course.class_id);
    try {
      const result = await deselectJwxkCourse({
        batch_code: batchCode, class_id: course.class_id,
        selection_source: course.selection_source || '', confirm_risk: true,
      });
      if (!result.success) {
        message.warning(result.message || '官方没有受理本次退选');
        return false;
      }
      if (!result.queued) {
        removeSelectedCourseLocally(course);
        window.setTimeout(() => {
          setTimetableRefreshSignal(value => value + 1);
        }, 0);
      }
      message[result.queued ? 'info' : 'success'](
        result.queued ? (result.message || '退选已进入官方队列') : (result.message || '退选成功'),
      );
      void verifyDeselectedCourse(course, { optimisticRemoved: !result.queued });
      return true;
    } finally {
      setActionLoading('');
    }
  };

  const confirmDeselect = course => {
    if (!isCurrentBatchSelectionRecord(course, batch?.selection_type_code)) {
      message.warning('这不是当前轮次的课程记录，不能在本轮执行退选');
      return;
    }
    Modal.confirm({
      title: `确认退选“${course.course_name}”吗？`,
      content: batch?.selection_type_code === '04' && course.selection_record_type === 'volunteered'
        ? `当前投入 ${course.devoted_weight ?? 0} 点权重。退选确认后，官方通常会返还本轮投入的权重。`
        : '官方明确返回成功后会立即从当前页面移除，后台再静默核验最终结果。',
      okButtonProps: { danger: true },
      okText: '确认退选',
      cancelText: '取消',
      onOk: () => performDeselect(course),
    });
  };

  const requestPlanItemRemoval = item => {
    // 这里只能按教学班精确匹配。一个课程代码可能在方案中保存多个备选班，
    // 移除未投的备选班绝不能误撤回同课程另一个教学班的官方权重。
    const selectedRecord = findExactSelectionClassRecord(selectedRef.current, item)
      || (item.selection_record_type === 'volunteered' ? item : null);
    const isCurrentWeight = batch?.selection_type_code === '04'
      && selectedRecord?.selection_record_type === 'volunteered'
      && isCurrentBatchSelectionRecord(selectedRecord, batch.selection_type_code);
    if (!isCurrentWeight) {
      void savePlanAfterRemovingClasses(
        plan.filter(row => row.class_id !== item.class_id),
        planGroupConfigs,
        [item.class_id],
      );
      return;
    }
    setPlanRemoval({ item, selectedRecord });
  };

  const removePlanItemOnly = async () => {
    if (!planRemoval) return;
    const { item } = planRemoval;
    setPlanRemovalAction('only');
    try {
      const saved = await savePlanAfterRemovingClasses(
        plan.filter(row => row.class_id !== item.class_id),
        planGroupConfigs,
        [item.class_id],
      );
      if (!saved) return;
      message.success(`已将“${item.course_name}”移出当前方案组，官方投权保持不变`);
      setPlanRemoval(null);
    } finally {
      setPlanRemovalAction('');
    }
  };

  const removePlanItemAndDeselect = async () => {
    if (!planRemoval) return;
    const { item, selectedRecord } = planRemoval;
    setPlanRemovalAction('deselect');
    try {
      const deselected = await performDeselect(selectedRecord);
      const saved = await savePlanAfterRemovingClasses(
        plan.filter(row => row.class_id !== item.class_id),
        planGroupConfigs,
        [item.class_id],
      );
      if (!deselected) {
        message.warning(`“${item.course_name}”已移出当前方案组，但官方投权未撤回；课程将保留在“未分组”中`);
      } else if (!saved) {
        message.warning('官方退选已经处理，但方案变更未能持久化；请刷新后确认方案状态');
      }
      setPlanRemoval(null);
    } finally {
      setPlanRemovalAction('');
    }
  };

  const adjustCourseWeight = (group, course, selectedRecord) => {
    if (!isCurrentBatchSelectionRecord(selectedRecord, batch?.selection_type_code)) {
      message.warning('这不是当前轮次的投权记录，不能在本轮调整权重');
      return;
    }
    const mutationType = realTeachingClassType(
      course, realTeachingClassType(selectedRecord, scope),
    );
    if (!mutationType) {
      message.error('该教学班缺少真实可提交课程类型，不能先退选再重新投权');
      return;
    }
    const oldWeight = Number(selectedRecord.devoted_weight || 0);
    let budget = null;
    let minimum = 5;
    let step = 1;
    let maximum = 150;
    let nextWeight = Math.max(minimum, oldWeight || minimum);
    const renderAdjustment = ({ loading = false, error = '' } = {}) => (
      <div className="jwxk-adjust-weight">
        <Alert
          type="warning"
          showIcon
          message="官方没有原地修改权重接口"
          description="确认后将先退选当前教学班；官方明确返回退选成功后立即按新权重重新投放，最终结果继续在后台核验。"
        />
        <div><span>当前权重</span><b>{oldWeight || '未返回'} 点</b></div>
        <div>
          <span>调整后权重</span>
          <InputNumber
            min={minimum}
            max={maximum}
            step={step}
            defaultValue={nextWeight}
            disabled={loading || Boolean(error)}
            onChange={value => { nextWeight = Number(value || 0); }}
            addonAfter="点"
          />
        </div>
        {loading && <Text type="secondary"><Spin size="small" /> 正在读取官方剩余权重…</Text>}
        {error && <Alert type="error" showIcon message="剩余权重读取失败" description={error} />}
        {budget && <Text type="secondary">可用上限 {maximum} 点（当前剩余 {budget.remaining} + 本课程退选后预计返还 {oldWeight}）</Text>}
      </div>
    );
    const dialog = Modal.confirm({
      title: `调整“${group.course_name}”的权重`,
      width: 560,
      content: renderAdjustment({ loading: true }),
      okText: '确认退选并重投',
      cancelText: '取消',
      okButtonProps: { disabled: true },
      onOk: async () => {
        if (!budget) return Promise.reject(new Error('budget pending'));
        if (!Number.isInteger(nextWeight) || nextWeight < minimum || nextWeight > maximum || (nextWeight - minimum) % step) {
          message.error(`权重需在 ${minimum}-${maximum} 之间，并按 ${step} 点递增`);
          return Promise.reject(new Error('invalid weight'));
        }
        if (nextWeight === oldWeight) {
          message.info('新权重与当前权重相同，无需调整');
          return;
        }
        setActionLoading(course.class_id);
        try {
          const removed = await deselectJwxkCourse({
            batch_code: batchCode, class_id: selectedRecord.class_id, selection_source: selectedRecord.selection_source || '', confirm_risk: true,
          });
          if (!removed.success) {
            message.warning(removed.message || '退选未成功，未执行重新投权');
            return;
          }
          let removalConfirmed = removed.success && !removed.queued;
          for (let attempt = 0; !removalConfirmed && attempt < 3; attempt += 1) {
            await new Promise(resolve => window.setTimeout(resolve, attempt === 0 ? 200 : 500));
            const result = await getJwxkSelected(batchCode, { includeMarket: false });
            const remaining = [...(result.selected || []), ...(result.volunteered || [])];
            removalConfirmed = !remaining.some(item => item.class_id === selectedRecord.class_id);
          }
          if (!removalConfirmed) {
            message.warning('退选已提交，但官方尚未确认移除；为避免重复占用权重，本次没有继续重投，请刷新后重试调整。');
            void verifyDeselectedCourse(selectedRecord);
            return;
          }
          removeSelectedCourseLocally(selectedRecord);
          const reapplied = await selectJwxkCourse({
            batch_code: batchCode,
            teaching_class_type: mutationType,
            class_id: course.class_id,
            course_code: course.course_code || group.course_code,
            weight: nextWeight,
            confirm_risk: true,
            preflight_verified: true,
          });
          if (!reapplied.success) {
            message.warning(reapplied.message || '重新投权失败');
            return;
          }
          message[reapplied.queued ? 'info' : 'success'](
            reapplied.queued
              ? `已按 ${nextWeight} 点提交至官方队列，后台将继续核验`
              : `已按 ${nextWeight} 点重新投放`,
          );
          refreshSelectionSnapshotInBackground();
        } finally {
          setActionLoading('');
        }
      },
    });
    getJwxkWeightBudget(batchCode).then(result => {
      budget = result;
      minimum = Number(budget.minimum || 5);
      step = Number(budget.step || 1);
      maximum = Math.min(150, Number(budget.remaining || 0) + oldWeight);
      nextWeight = Math.min(maximum, Math.max(minimum, oldWeight || minimum));
      if (maximum < minimum) {
        dialog.update({
          content: renderAdjustment({ error: `当前可用权重不足，至少需要 ${minimum} 点` }),
          okButtonProps: { disabled: true },
        });
        return;
      }
      dialog.update({
        content: renderAdjustment(),
        okButtonProps: { disabled: false },
      });
    }).catch(error => {
      dialog.update({
        content: renderAdjustment({ error: error.message || '请稍后重试' }),
        okButtonProps: { disabled: true },
      });
    });
  };

  const weightModelItems = () => plan.map(item => {
    const existing = selectedByCourseCode.get(String(item.course_code || '').toUpperCase());
    return {
      ...item,
      utility: Number(item.utility || 5),
      course_already_selected: Boolean(existing),
      devoted_weight: existing?.devoted_weight ?? item.devoted_weight,
    };
  });

  const openWeightPlanner = async () => {
    try {
      const saved = await getJwxkWeightConfig(termCode, batchCode);
      if (saved.pending_application) {
        setWeightPlan(saved.pending_application);
        return;
      }
      if (!plan.length || !planGroups.length) return message.warning('请先配置方案组候选课程');
      setGradeSizeDraft(saved.grade_size || 5000);
      // Each opening starts from the least surprising choice: include every
      // currently available plan group, then let the user narrow it here.
      setTaskGroupIds(planGroupConfigs
        .map(group => group.group_id)
        .filter(groupId => groupId !== UNGROUPED_WEIGHT_GROUP_ID));
      setWeightSetupOpen(true);
    } catch (error) {
      message.error(error.message || '读取策略配置失败');
    }
  };

  const buildWeightPlan = async () => {
    if (!gradeSizeDraft) return message.warning('请填写年级人数');
    const selectedGroupSet = new Set(taskGroupIds);
    const selectedGroups = planGroupConfigs.filter(group => selectedGroupSet.has(group.group_id));
    const selectedItems = weightModelItems().filter(item => selectedGroupSet.has(item.plan_group_id));
    if (!selectedGroups.length || !selectedItems.length) return message.warning('请至少选择一个包含候选课程的方案组');
    setWeightBuilding(true);
    try {
      const result = await planJwxkWeights({
        batch_code: batchCode,
        term_code: termCode,
        grade_size: Number(gradeSizeDraft),
        groups: selectedGroups,
        items: selectedItems,
      });
      setWeightPlan(result);
      setWeightSetupOpen(false);
    } catch (error) {
      message.error(error.message || '生成投权方案失败');
    } finally {
      setWeightBuilding(false);
    }
  };

  const applyWeights = () => {
    const items = weightPlan?.items || [];
    const used = items.reduce((sum, item) => sum + Number(item.weight || 0), 0);
    if (!items.length) return message.warning('当前策略没有可提交的课程');
    if (used > Number(weightPlan?.budget || 0)) return message.error(`当前方案使用 ${used} 点，超过官方剩余权重 ${weightPlan?.budget || 0}`);
    if (items.some(item => !(item.withdraw_only && Number(item.weight) === 0) && Number(item.weight || 0) < Number(weightPlan?.minimum || 5))) return message.error('存在低于官方最低值的课程权重');
    return Modal.confirm({
      title: '确认批量投放权重？', width: 620,
      content: <div>{items.map(item => <p key={item.class_id}><b>{item.course_name}</b> · {item.teacher || '教师待定'} · {item.withdraw_only ? '仅撤回原志愿，本次不再投放' : `${item.weight} 点`}{item.reapply_required && !item.withdraw_only ? `（先撤回当前 ${item.current_weight ?? '-'} 点，再重新投放）` : ''}</p>)}</div>,
      okText: '确认并逐项提交', cancelText: '取消',
      onOk: async () => {
        const result = await applyJwxkWeights({ batch_code: batchCode, term_code: termCode, items });
        if (result.completed) {
          message.success('投权方案已全部完成，官方结果已确认');
          setWeightPlan(null);
        } else {
          message.warning('批量投权已停止，方案已保留；再次确认将继续核验，不重复提交已发送操作');
          setWeightPlan(previous => previous ? { ...previous, recovery: true } : previous);
        }
        refreshSelectionSnapshotInBackground();
      },
    });
  };

  const submitWeightStrategyTask = async replaceExisting => {
    if (batch?.selection_type_code !== '04') return message.error('策略投权只适用于权重选课轮次');
    const gradeSize = Number(gradeSizeDraft) || 5000;
    if (!gradeSizeDraft) setGradeSizeDraft(gradeSize);
    const selectedGroupSet = new Set(taskGroupIds);
    const selectedGroups = planGroupConfigs.filter(group => selectedGroupSet.has(group.group_id));
    const selectedItems = plan.filter(item => selectedGroupSet.has(item.plan_group_id));
    if (!selectedGroups.length || !selectedItems.length) return message.warning('请至少选择一个包含候选课程的方案组');
    const invalid = invalidAutomationCourses(selectedItems);
    if (invalid.length) {
      return message.error(`以下课程缺少真实可提交类型：${invalid.map(item => item.course_name || item.course_code).join('、')}`);
    }
    try {
      const created = await createJwxkAutomationTask({
        batch_code: batchCode,
        term_code: termCode,
        name: `${selectedGroups.length} 个方案组实时策略投权`,
        task_type: 'weight_strategy',
        start_at: batch?.begin_time || '',
        end_at: batch?.end_time || '',
        poll_seconds: 30,
        rebalance_seconds: 1800,
        replace_existing: Boolean(replaceExisting),
        grade_size: gradeSize,
        groups: selectedGroups,
        items: selectedItems.map(item => {
          const { priority: _legacyPriority, ...withoutPriority } = item;
          return { ...withoutPriority, utility: Number(item.utility || 5) };
        }),
      });
      setWeightSetupOpen(false);
      setWeightPlan(null);
      setView('tasks');
      await loadTasks();
      const createdTaskId = String(created?.task_id || '');
      if (createdTaskId) {
        if (taskAttentionTimerRef.current) window.clearTimeout(taskAttentionTimerRef.current);
        setAttentionTaskId(createdTaskId);
        taskAttentionTimerRef.current = window.setTimeout(() => {
          setAttentionTaskId(current => current === createdTaskId ? '' : current);
          taskAttentionTimerRef.current = null;
        }, 3200);
      }
      message.success(replaceExisting ? '已覆盖原策略投权任务，请点击高亮的“启动实时策略”开始执行' : '实时策略任务已创建，请点击高亮的“启动实时策略”开始执行');
    } catch (error) {
      if (error?.response?.status === 409 || /已经存在策略投权任务/.test(error?.message || '')) {
        message.warning('本轮已有策略投权任务，请确认覆盖后再试');
      } else {
        message.error(error.message || '创建实时策略投权任务失败');
      }
    }
  };

  const createWeightStrategyTask = () => {
    const existing = tasks.find(task => (
      task.task_type === 'weight_strategy' && task.batch_code === batchCode
      && task.status !== 'cancelled' && task.desired_state !== 'cancelled'
    ));
    if (existing) {
      return Modal.confirm({
        title: '本轮已有策略投权任务',
        content: '策略投权任务只能保留一个。确认覆盖后，旧任务会停止并由当前选中的方案组、意愿值和年级人数重新创建。',
        okText: '确认覆盖',
        cancelText: '保留原任务',
        okButtonProps: { danger: true },
        onOk: () => submitWeightStrategyTask(true),
      });
    }
    return submitWeightStrategyTask(false);
  };

  const submitSelectionTask = async replaceExisting => {
    if (batch?.selection_type_code !== '02') return message.error('自动抢课只适用于抢选轮次');
    const selectedGroupSet = new Set(taskGroupIds);
    const selectedGroups = planGroupConfigs.filter(group => selectedGroupSet.has(group.group_id));
    const selectedItems = plan.filter(item => selectedGroupSet.has(item.plan_group_id));
    if (!selectedItems.length || !selectedGroups.length) return message.warning('请至少选择一个包含候选课程的方案组');
    const invalidGroup = selectedGroups.map(group => ({ ...group, items: selectedItems.filter(item => item.plan_group_id === group.group_id) })).find(group => (
      new Set(group.items.map(item => item.course_code || item.class_id)).size < group.target_count
    ));
    if (invalidGroup) {
      message.error(`方案组“${invalidGroup.name}”的不同候选课程少于目标门数`);
      return;
    }
    const invalid = invalidAutomationCourses(selectedItems);
    if (invalid.length) {
      message.error(`以下课程缺少真实可提交类型：${invalid.map(item => item.course_name || item.course_code).join('、')}`);
      return;
    }
    try {
      await createJwxkAutomationTask({
        batch_code: batchCode, term_code: termCode,
        name: `${selectedGroups.length} 个方案组自动抢课`,
        task_type: 'selection',
        start_at: batch?.begin_time || '', end_at: batch?.end_time || '',
        poll_seconds: 15, replace_existing: Boolean(replaceExisting),
        groups: selectedGroups, items: selectedItems,
      });
      setSelectionSetupOpen(false);
      await loadTasks();
      message.success('自动抢课任务已创建为草稿，请在任务页明确点击启动');
      setView('tasks');
    } catch (error) { message.error(error.message || '创建自动任务失败'); }
  };

  const createTask = () => {
    const existing = tasks.find(task => (
      task.task_type === 'selection' && task.batch_code === batchCode
      && task.status !== 'cancelled' && task.desired_state !== 'cancelled'
    ));
    if (!existing) return submitSelectionTask(false);
    return Modal.confirm({
      title: '本轮已有自动抢课任务',
      content: '确认覆盖后，旧任务会停止，并使用当前勾选的方案组、目标门数和意愿值重新创建草稿。',
      okText: '确认覆盖',
      cancelText: '保留原任务',
      okButtonProps: { danger: true },
      onOk: () => submitSelectionTask(true),
    });
  };

  const openSelectionTaskSetup = () => {
    setTaskGroupIds(planGroupConfigs
      .filter(group => group.group_id !== UNGROUPED_WEIGHT_GROUP_ID)
      .map(group => group.group_id));
    setSelectionSetupOpen(true);
  };

  const openVacancySwap = course => {
    if (!selected.length) {
      message.warning('当前没有可配置为自动退选的已选课程');
      return;
    }
    setVacancySwapTarget(course);
    setVacancyDropIds([]);
  };

  const createVacancySwapTask = async () => {
    if (batch?.selection_type_code !== '02') return message.error('空位追踪只适用于抢选轮次');
    if (!vacancySwapTarget || !vacancyDropIds.length) return;
    const dropCourses = selected.filter(item => vacancyDropIds.includes(item.class_id));
    const groupId = `swap_${Date.now().toString(36)}`;
    const courseRef = item => ({
      class_id: item.class_id,
      course_code: item.course_code,
      course_name: item.course_name || '',
      teaching_class_type: realTeachingClassType(item),
      teacher: item.teacher || '',
    });
    const refs = [courseRef(vacancySwapTarget), ...dropCourses.map(courseRef)];
    const invalid = invalidAutomationCourses(refs);
    if (invalid.length) {
      message.error(`以下课程缺少真实可提交类型：${invalid.map(item => item.course_name || item.course_code).join('、')}`);
      return;
    }
    try {
      await createJwxkAutomationTask({
        batch_code: batchCode,
        term_code: termCode,
        name: `空位追踪 · ${vacancySwapTarget.course_name}`,
        task_type: 'vacancy_swap',
        groups: [],
        items: [],
        swap_groups: [{
          group_id: groupId,
          name: vacancySwapTarget.course_name,
          target: courseRef(vacancySwapTarget),
          drop_courses: dropCourses.map(courseRef),
        }],
        start_at: '', end_at: '', poll_seconds: 15,
      });
      setVacancySwapTarget(null);
      setVacancyDropIds([]);
      await loadTasks();
      setView('tasks');
      message.success('空位追踪组已创建；需要手动点击开始后才会执行');
    } catch (error) {
      message.error(error.message || '创建空位追踪组失败');
    }
  };

  const planScheduleOverlay = useMemo(
    () => plan
      .filter(item => !selected.some(selectedCourse => (
        isCurrentBatchSelectionRecord(selectedCourse, batch?.selection_type_code)
        && selectedCourse.selection_record_type === 'selected'
        && sameSelectionCourse(selectedCourse, item)
      )))
      .flatMap(item => scheduleOverlayForCourse({
        ...item,
        selected_experiment_schedule_ids: experimentSelections[item.class_id] || [],
      }, 'candidate', 'jwxk-plan', batch?.selection_type_code)),
    [batch?.selection_type_code, experimentSelections, plan, selected],
  );
  const previewScheduleOverlay = useMemo(() => (
    catalogPreviewClasses
      .filter(preview => !plan.some(item => item.class_id === preview.class_id))
      .flatMap(item => scheduleOverlayForCourse({
        ...item,
        selected_experiment_schedule_ids: experimentSelections[item.class_id] || [],
      }, 'preview', 'jwxk-preview', batch?.selection_type_code))
  ), [batch?.selection_type_code, catalogPreviewClasses, experimentSelections, plan]);
  const selectedScheduleOverlay = useMemo(() => (
    (schedule?.courses || [])
      .filter(item => (
        isCurrentBatchSelectionRecord(item, batch?.selection_type_code)
        &&
        !(item.selection_record_type === 'volunteered'
          && plan.some(planItem => sameSelectionCourse(planItem, item)))
        && (
          item.selection_record_type === 'volunteered'
          || !personalCourses.some(personal => sameSelectionCourse(personal, item))
        )
      ))
      .flatMap(item => scheduleOverlayForCourse(
         {
           ...item,
           experiment_schedules: plan.find(planItem => sameSelectionCourse(planItem, item))?.experiment_schedules
             || item.experiment_schedules || [],
           selected_experiment_schedule_ids: experimentSelections[item.class_id] || [],
         },
         item.selection_record_type === 'volunteered' ? 'pending' : 'selected',
         'jwxk-selected',
         batch?.selection_type_code,
       ))
  ), [batch?.selection_type_code, experimentSelections, personalCourses, plan, schedule]);
  const candidateScheduleOverlay = useMemo(
    () => [...planScheduleOverlay, ...previewScheduleOverlay],
    [planScheduleOverlay, previewScheduleOverlay],
  );
  const catalogCourses = useMemo(() => groups.flatMap(group => (
    (group.classes || []).map(course => ({
      ...course,
      course_name: course.course_name || group.course_name,
      course_code: course.course_code || group.course_code,
    }))
  )), [groups]);
  const catalogScheduleOverlay = useMemo(
    () => catalogCourses.flatMap(item => scheduleOverlayForCourse({
      ...item,
      selected_experiment_schedule_ids: experimentSelections[item.class_id] || [],
    }, 'preview', 'jwxk-catalog', batch?.selection_type_code)),
    [batch?.selection_type_code, catalogCourses, experimentSelections],
  );
  const savedExperimentPreviewOverlay = useMemo(() => catalogCourses
    .filter(item => (
      experimentSelections[item.class_id]?.length
      && !plan.some(planItem => planItem.class_id === item.class_id)
      && !catalogPreviewClasses.some(preview => preview.class_id === item.class_id)
    ))
    .flatMap(item => scheduleOverlayForCourse({
      ...item,
      schedules: [],
      selected_experiment_schedule_ids: experimentSelections[item.class_id],
    }, 'preview', 'jwxk-saved-experiment', batch?.selection_type_code)), [
      batch?.selection_type_code, catalogCourses, catalogPreviewClasses,
      experimentSelections, plan,
    ]);
  const catalogMeetingConflictMap = useMemo(
    () => immediateSelectionConflictMap(
      [...personalCourses, ...planScheduleOverlay],
      catalogScheduleOverlay,
    ),
    [catalogScheduleOverlay, personalCourses, planScheduleOverlay],
  );
  const catalogClassConflictMap = useMemo(
    () => summarizeSelectionConflictsByClass(
      catalogCourses.map(course => ({
        ...course,
        meetings: catalogScheduleOverlay.filter(meeting => meeting.source_id === course.class_id),
      })),
      catalogMeetingConflictMap,
      { baselineReady: personalScheduleReady },
    ),
    [catalogCourses, catalogMeetingConflictMap, catalogScheduleOverlay, personalScheduleReady],
  );
  const planMeetingConflictMap = useMemo(
    () => immediateSelectionConflictMap(personalCourses, planScheduleOverlay),
    [personalCourses, planScheduleOverlay],
  );
  const planClassConflictMap = useMemo(
    () => summarizeSelectionConflictsByClass(
      plan.map(item => ({
        ...item,
        meetings: planScheduleOverlay.filter(meeting => meeting.source_id === item.class_id),
      })),
      planMeetingConflictMap,
      { baselineReady: personalScheduleReady },
    ),
    [personalScheduleReady, plan, planMeetingConflictMap, planScheduleOverlay],
  );
  const combinedPlanConflictMap = useMemo(() => {
    const rank = { clear: 0, unknown: 1, conflict: 2 };
    return Object.fromEntries(plan.map(item => {
      const local = planClassConflictMap[item.class_id];
      const remote = conflicts[item.class_id];
      if (!local) return [item.class_id, remote];
      if (!remote) return [item.class_id, local];
      const localStatus = selectionTimeConflictStatus(local);
      const remoteStatus = selectionTimeConflictStatus(remote);
      const status = rank[localStatus] >= rank[remoteStatus] ? localStatus : remoteStatus;
      return [item.class_id, {
        ...local,
        status,
        reason: status === 'unknown'
          ? (local.reason || remote.reason || '')
          : '',
        matches: mergeSelectionConflictMatches([
          ...(local.matches || []), ...(remote.matches || []),
        ]),
      }];
    }).filter(([, value]) => value));
  }, [conflicts, plan, planClassConflictMap]);
  const checkConnection = async (relogin = false) => {
    if (connectionBusy) return;
    const generation = workspaceGeneration.current;
    setConnectionBusy(true);
    try {
      const next = await (relogin ? reloginJwxk() : getJwxkStatus());
      if (workspaceGeneration.current !== generation) return;
      setStatus(previous => ({ ...next, batches: next.service_authenticated ? next.batches : previous?.batches || [] }));
      if (next.service_auth_state === 'interaction_required') await serviceLogin.current?.continuePending();
    } catch (error) {
      if (workspaceGeneration.current === generation) message.error(error.message || '暂时无法核验选课连接');
    } finally {
      setConnectionBusy(false);
    }
  };
  const refreshCurrentWorkspace = () => {
    if (view === 'catalog') {
      // The catalog and the embedded personal timetable are separate cache
      // resources. Refreshing only the catalog used to leave conflict badges
      // stuck at their initial "pending" state.
      setTimetableRefreshSignal(value => value + 1);
      return loadCatalog(page);
    }
    if (view === 'selected') return loadSelected({ includeMarket: true });
    return loadTasks();
  };
  const catalogStatsGroups = useMemo(() => (
    isHumanitiesElectiveSelectionBatch(batch)
      ? filterCatalogGroupsByOnlineMode(groups, onlineMode)
      : groups
  ), [batch, groups, onlineMode]);
  const catalogGroupLiveStatsMap = useMemo(() => new Map(catalogStatsGroups.map(group => [
    group.group_id,
    catalogGroupLiveStats(group, catalogClassConflictMap, batch?.selection_type_code),
  ])), [batch?.selection_type_code, catalogClassConflictMap, catalogStatsGroups]);
  const allScheduleOverlay = useMemo(
    () => [...selectedScheduleOverlay, ...candidateScheduleOverlay, ...savedExperimentPreviewOverlay],
    [candidateScheduleOverlay, savedExperimentPreviewOverlay, selectedScheduleOverlay],
  );
  const immediateConflictMap = useMemo(() => {
    const displayedCourses = [...personalCourses, ...allScheduleOverlay];
    // Every meeting currently visible in the selection timetable participates
    // on both sides. This includes manually volunteered courses outside plan
    // groups and gives both the conflicting and conflicted cards red/details.
    return immediateSelectionConflictMap(displayedCourses, displayedCourses);
  }, [allScheduleOverlay, personalCourses]);
  const overlayConflictMap = useMemo(() => {
    const result = { ...immediateConflictMap };
    const displayedCourses = [...personalCourses, ...allScheduleOverlay];
    candidateScheduleOverlay.forEach(meeting => {
      const realtime = conflicts[meeting.source_id || meeting.teaching_class_id];
      if (realtime) {
        const local = result[meeting.meeting_id] || { status: 'clear', matches: [] };
        const visibleRealtime = {
          ...realtime,
          matches: (realtime.matches || []).filter(match => (
            displayedCourses.some(course => selectionConflictMatchReferencesCourse(match, course))
          )),
        };
        const realtimeStatus = visibleRealtime.matches.length
          ? selectionTimeConflictStatus(visibleRealtime)
          : 'clear';
        const rank = { clear: 0, unknown: 1, conflict: 2 };
        result[meeting.meeting_id] = {
          ...visibleRealtime,
          status: rank[realtimeStatus] > rank[local.status] ? realtimeStatus : local.status,
          matches: mergeSelectionConflictMatches([
            ...(local.matches || []), ...(visibleRealtime.matches || []),
          ]),
        };
      }
    });
    return result;
  }, [allScheduleOverlay, candidateScheduleOverlay, conflicts, immediateConflictMap, personalCourses]);

  const handleSlotSelect = slot => {
    setTimeSlot(previous => (
      previous?.weekday === slot.weekday && previous?.section === slot.section ? null : slot
    ));
    setView('catalog');
    setPage(1);
    window.setTimeout(() => catalogRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
  };

  const focusPlanCourse = async item => {
    const query = String(item.course_code || item.course_name || '').trim();
    if (!query) return;
    focusInProgressRef.current = true;
    setView('catalog');
    setScope('ALL');
    setAvailability('all');
    setWeekday('all');
    setTimeSlot(null);
    setCatalogFilters({ ...EMPTY_CATALOG_FILTERS });
    setSpecialFilters([]);
    setPlanGapFilters({ ...EMPTY_CATALOG_FILTERS });
    setActivePlanGapId('');
    setActivePlanGapLabel('');
    setActivePlanGapCategoryMatched(true);
    setKeywordDraft(query);
    setKeyword(query);
    setPage(1);
    let loaded;
    try {
      loaded = await loadCatalog(
        1, query, 'ALL', null, { ...EMPTY_CATALOG_FILTERS }, 'all',
      );
    } finally {
      focusInProgressRef.current = false;
    }
    const normalizedCode = String(item.course_code || '').trim().toUpperCase();
    const normalizedName = String(item.course_name || '').trim().replace(/\s+/g, '');
    const target = (loaded || []).find(group => (
      (normalizedCode && String(group.course_code || '').trim().toUpperCase() === normalizedCode)
      || (!normalizedCode && String(group.course_name || '').trim().replace(/\s+/g, '') === normalizedName)
    ));
    if (!target) {
      message.warning('当前轮次目录未找到该课程，方案中的记录已保留');
      return;
    }
    setExpandedGroupId(target.group_id);
    setFocusedGroupId(target.group_id);
    window.setTimeout(() => {
      (courseClassRefs.current.get(item.class_id)
        || courseCardRefs.current.get(target.group_id))
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 80);
    window.setTimeout(() => setFocusedGroupId(previous => (
      previous === target.group_id ? '' : previous
    )), 1800);
  };

  const toggleCatalogPreview = (group, course) => {
    const active = catalogPreviewClasses.some(item => item.class_id === course.class_id);
    const candidate = {
      ...course,
      ...selectionTimetableMetadata(course, group),
      course_name: group.course_name,
      course_code: group.course_code,
      catalog_group_id: group.group_id,
    };
    setCatalogPreviewClasses(previous => toggleCatalogPreviewCourse(previous, candidate));
    if (!active) {
      window.setTimeout(() => {
        scheduleRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 40);
    }
  };

  const cancelCatalogPreviewFromSchedule = course => {
    setCatalogPreviewClasses(previous => previous.filter(
      item => item.class_id !== course.class_id,
    ));
    setView('catalog');
    if (course.catalog_group_id) {
      setExpandedGroupId(course.catalog_group_id);
      setFocusedGroupId(course.catalog_group_id);
    }
    window.setTimeout(() => {
      (courseClassRefs.current.get(course.class_id)
        || courseCardRefs.current.get(course.catalog_group_id))
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 80);
    window.setTimeout(() => setFocusedGroupId(previous => (
      previous === course.catalog_group_id ? '' : previous
    )), 1800);
  };

  const applyAcademicPlanGap = async gap => {
    const gapId = gap.wid || gap.path || gap.name;
    if (activePlanGapId === gapId) {
      setActivePlanGapId('');
      setActivePlanGapLabel('');
      setActivePlanGapCategoryMatched(true);
      setPlanGapFilters({ ...EMPTY_CATALOG_FILTERS });
      return;
    }
    let loadedOptions = filterOptions;
    try { loadedOptions = await ensureCatalogFilterOptions(); }
    catch (error) {
      // The category names already present in the plan and visible catalog are
      // still useful as a graceful fallback when the official dictionary is unavailable.
    }
    const matched = matchAcademicGapCatalogFilters(gap, {
      course_categories: mergedCategoryFilterOptions(
        loadedOptions?.course_categories,
        groups.flatMap(group => [
          group.normalized_course_category,
          ...(group.course_categories || []),
          group.course_category,
        ]),
      ),
      course_natures: mergedFilterOptions(
        loadedOptions?.course_natures,
        groups.map(group => group.course_nature),
      ),
      general_elective_categories: mergedFilterOptions(
        loadedOptions?.general_elective_categories,
        groups.map(group => group.general_elective_category),
      ),
    });
    if (!matched.courseCategory && !matched.courseNature && !matched.generalElectiveCategory) {
      message.warning('这个培养计划类别暂时无法对应到本轮课程分类');
      return;
    }
    const nextFilters = {
      courseNature: matched.courseNature,
      courseCategory: matched.courseCategory,
      generalElectiveCategory: matched.generalElectiveCategory,
      campus: '', department: '', startSection: '', endSection: '',
    };
    setActivePlanGapId(gapId);
    setActivePlanGapLabel(gap.name || gap.originalName || gap.path || '培养计划缺口');
    setActivePlanGapCategoryMatched(Boolean(matched.gapCategoryMatched));
    setPlanGapFilters(nextFilters);
    setExpandedGroupId('');
    setView('catalog');
    setPage(1);
    window.setTimeout(() => catalogRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
  };

  const toggleCourseGroup = group => {
    const opening = expandedGroupId !== group.group_id;
    setExpandedGroupId(opening ? group.group_id : '');
    if (opening) {
      verifyEligibility((group.classes || [])
        .filter(course => course.eligibility_status === 'unknown')
        .map(course => course.class_id));
    }
  };

  const showCatalogDetail = async (group, course) => {
    const generation = catalogDetailGenerationRef.current + 1;
    catalogDetailGenerationRef.current = generation;
    setCatalogDetailTab('detail');
    setCatalogDetail({ group, course, courseDetail: null, classDetail: course, loading: true, error: '' });
    try {
      const detail = await getJwxkCatalogDetail({
        batch_code: batchCode,
        teaching_class_type: course.teaching_class_type || scope,
        course_code: course.course_code || group.course_code,
        class_id: course.class_id,
      });
      if (catalogDetailGenerationRef.current !== generation) return;
      const courseDetail = detail.course || {};
      const classDetail = detail.teaching_class || course;
      setGroups(previous => previous.map(item => item.group_id === group.group_id ? {
        ...item,
        ...Object.fromEntries(Object.entries(courseDetail).filter(([, value]) => (
          value !== '' && value != null && (!Array.isArray(value) || value.length)
        ))),
        classes: (item.classes || []).map(value => (
          value.class_id === classDetail.class_id ? { ...value, ...classDetail } : value
        )),
      } : item));
      setCatalogDetail({
        group, course, courseDetail, classDetail,
        programs: detail.programs || [],
        programsLoaded: Boolean(detail.programs_loaded),
        loading: false, error: '',
      });
    } catch (error) {
      if (catalogDetailGenerationRef.current !== generation) return;
      setCatalogDetail(previous => previous ? {
        ...previous, loading: false, error: error.message || '请稍后重试',
      } : previous);
    }
  };

  const openExperimentSelection = (group, course) => {
    if (!courseHasExperiment(course)) return;
    void showCatalogDetail(group, course);
  };

  const resolvePreviewDetail = useCallback(async meeting => {
    if (!meeting.layer || !meeting.teaching_class_id) return {};
    const detail = await getJwxkCatalogDetail({
      batch_code: batchCode,
      teaching_class_type: meeting.teaching_class_type || scope,
      course_code: meeting.course_code,
      class_id: meeting.teaching_class_id,
    });
    return selectionTimetableMetadata(detail.course || {}, meeting);
  }, [batchCode, scope]);

  const closeCatalogDetail = () => {
    catalogDetailGenerationRef.current += 1;
    setCatalogDetail(null);
    setCatalogDetailTab('detail');
  };

  const updateExperimentSelection = async (projectName, scheduleId) => {
    const classId = String(catalogDetail?.classDetail?.class_id || '');
    if (!classId) return;
    const schedules = catalogDetail.classDetail.experiment_schedules || [];
    const projectScheduleIds = new Set(schedules
      .filter(item => (item.project_name || '未命名实验') === projectName)
      .map(item => String(item.schedule_id || '')));
    const retained = (experimentSelectionsRef.current[classId] || [])
      .filter(value => !projectScheduleIds.has(String(value)));
    const selectedIds = scheduleId ? [...retained, String(scheduleId)] : retained;
    const nextSelections = { ...experimentSelectionsRef.current };
    if (selectedIds.length) nextSelections[classId] = selectedIds;
    else delete nextSelections[classId];

    const enrichedCourse = {
      ...catalogDetail.group,
      ...catalogDetail.course,
      ...catalogDetail.courseDetail,
      ...catalogDetail.classDetail,
    };
    const nextPlan = plan.map(item => item.class_id === classId
      ? { ...item, ...enrichedCourse, plan_group_id: item.plan_group_id }
      : item);
    if (scheduleId) {
      setCatalogPreviewClasses(previous => {
        const exists = previous.some(item => item.class_id === classId);
        return exists
          ? previous.map(item => item.class_id === classId ? { ...item, ...enrichedCourse } : item)
          : [...previous, enrichedCourse];
      });
    }
    await savePlan(nextPlan, planGroupConfigs, nextSelections);
  };

  const onlineFilterActive = isHumanitiesElectiveSelectionBatch(batch) && onlineMode !== 'all';
  const activeAdvancedFilters = Object.values(effectiveCatalogFilters).filter(Boolean).length
    + (weekday !== 'all' ? 1 : 0) + specialFilters.length + Number(onlineFilterActive);
  const moreFilterCount = Object.entries(effectiveCatalogFilters).filter(([key, value]) => (
    key !== 'campus' && Boolean(value)
  )).length + (weekday !== 'all' ? 1 : 0) + specialFilters.length + Number(onlineFilterActive);
  const catalog = (
    <Spin spinning={loading || (availability === 'selectable' && eligibilityLoading.length > 0)}>
      <div className="jwxk-catalog-layout is-plan-managing" ref={catalogRef}>
        <section>
          <div className="jwxk-search-row">
            <Input.Search
              allowClear
              enterButton="搜索"
              prefix={<SearchOutlined />}
              value={keywordDraft}
              onChange={event => setKeywordDraft(event.target.value)}
              onSearch={value => setKeyword(value.trim())}
              loading={loading}
              placeholder="输入完成后按回车或点击搜索"
            />
            <Select value={scope} options={scopeOptions.map(item => ({ value: item.code, label: item.name && item.name !== item.code ? item.name : courseScopeLabel(item.code) }))} onChange={setScope} />
            <Select value={availability} onChange={setAvailability} options={[{ value: 'all', label: '全部状态' }, { value: 'selectable', label: '本轮可选' }, { value: 'available', label: batch?.selection_type_code === '04' ? '当前未超容量' : '仍有余量' }, { value: 'conflict_free', label: '官方未标冲突' }, { value: 'selected', label: '已经选择' }]} />
            <Select
              allowClear
              value={catalogFilters.campus || undefined}
              onChange={value => {
                campusFilterTouchedRef.current = true;
                campusDefaultAppliedRef.current = true;
                setCatalogFilters(previous => ({ ...previous, campus: value || '' }));
              }}
              options={effectiveFilterOptions.campuses}
              placeholder="全部校区"
            />
            <Button onClick={openCatalogFilters} loading={filterLoading}>更多筛选{moreFilterCount ? ` ${moreFilterCount}` : ''}</Button>
          </div>
          {batch?.state === 'active' && (
            <div className="jwxk-capacity-refresh-status">
              <Badge status={capacityRefreshing ? 'processing' : 'success'} />
              <Text type="secondary">
                {capacityRefreshing ? '正在更新学校端人数数据' : `${batch?.selection_type_code === '04' ? '已投注人数与可选容量' : '已选人数与容量'}每 30 秒静默更新`}
                {marketDataUpdatedAt ? ` · 最近更新 ${marketDataUpdatedAt.toLocaleTimeString('zh-CN', { hour12: false })}` : ''}
              </Text>
            </div>
          )}
          {(timeSlot || activeAdvancedFilters || activePlanGapId) && (
            <div className="jwxk-active-filters">
              {timeSlot && <Tag closable onClose={() => setTimeSlot(null)} color="blue">周{WEEKDAYS[timeSlot.weekday - 1]} · 覆盖第{timeSlot.section}节</Tag>}
              {weekday !== 'all' && <Tag closable onClose={() => setWeekday('all')}>星期 · 周{WEEKDAYS[Number(weekday) - 1]}</Tag>}
              {specialFilters.map(value => {
                const label = CATALOG_SPECIAL_FILTER_OPTIONS.find(option => option.value === value)?.label || value;
                return <Tag key={`special-filter-${value}`} closable onClose={() => setSpecialFilters(previous => previous.filter(item => item !== value))}>特殊筛选 · {label}</Tag>;
              })}
              {onlineFilterActive && <Tag closable onClose={() => setOnlineMode('all')}>在线课 · {onlineMode === 'online' ? '在线式' : '线下课'}</Tag>}
              {Object.entries(catalogFilters).filter(([, value]) => value).map(([key, value]) => (
                <Tag key={`manual-${key}`} closable onClose={() => { if (key === 'campus') { campusFilterTouchedRef.current = true; campusDefaultAppliedRef.current = true; } setCatalogFilters(previous => ({ ...previous, [key]: '' })); }}>{FILTER_LABELS[key]} · {filterValueLabel(key, value)}</Tag>
              ))}
              {activePlanGapId && (
                <Tooltip title="这是你选择的培养计划缺口；其后的紫色标签是本轮课程目录实际可执行的映射条件">
                  <Tag color={activePlanGapCategoryMatched ? 'purple' : 'warning'} closable onClose={() => { setActivePlanGapId(''); setActivePlanGapLabel(''); setActivePlanGapCategoryMatched(true); setPlanGapFilters({ ...EMPTY_CATALOG_FILTERS }); }}>培养计划缺口 · {activePlanGapLabel || '当前类别'}{activePlanGapCategoryMatched ? '' : ' · 本轮无对应分类'}</Tag>
                </Tooltip>
              )}
              {activePlanGapId && Object.entries(planGapFilters).filter(([key, value]) => value && !catalogFilters[key]).map(([key, value]) => (
                <Tag color="purple" key={`plan-${key}`} closable onClose={() => { setActivePlanGapId(''); setActivePlanGapLabel(''); setActivePlanGapCategoryMatched(true); setPlanGapFilters({ ...EMPTY_CATALOG_FILTERS }); }}>培养计划 · {FILTER_LABELS[key]} · {filterValueLabel(key, value)}</Tag>
              ))}
              {!activePlanGapCategoryMatched && activePlanGapId && (
                <Alert
                  className="jwxk-plan-gap-mapping-warning"
                  type="warning"
                  showIcon
                  message={`本轮课程目录没有“${activePlanGapLabel}”这一细分类`}
                  description="当前只能按下方显示的上级条件检索；如果课程列表为空，表示本轮没有提供对应课程，不是筛选加载失败。"
                />
              )}
              <Button type="link" size="small" onClick={() => { campusFilterTouchedRef.current = true; campusDefaultAppliedRef.current = true; setActivePlanGapId(''); setActivePlanGapLabel(''); setActivePlanGapCategoryMatched(true); setPlanGapFilters({ ...EMPTY_CATALOG_FILTERS }); setTimeSlot(null); setWeekday('all'); setSpecialFilters([]); setCatalogFilters({ ...EMPTY_CATALOG_FILTERS }); }}>清除筛选</Button>
            </div>
          )}
          <div className="jwxk-group-list">
            {visibleGroups.map(group => {
              const expanded = expandedGroupId === group.group_id;
              const liveStats = catalogGroupLiveStatsMap.get(group.group_id) || {
                conflict_free_count: 0,
                all_classes_conflict: false,
                available_count: 0,
              };
              const hasVolunteeredClass = volunteeredCourseCodes.has(
                String(group.course_code || '').trim().toUpperCase(),
              ) || (group.classes || []).some(course => (
                volunteeredClassIds.has(String(course.class_id || '').trim())
                || volunteeredCourseCodes.has(
                  String(course.course_code || '').trim().toUpperCase(),
                )
              ));
              const groupHasExperiment = courseHasExperiment(group)
                || (group.classes || []).some(courseHasExperiment);
              return (
                <Card
                  key={group.group_id}
                  ref={node => {
                    if (node) courseCardRefs.current.set(group.group_id, node);
                    else courseCardRefs.current.delete(group.group_id);
                  }}
                  className={`jwxk-course-group${expanded ? ' is-expanded' : ''}${focusedGroupId === group.group_id ? ' is-focused' : ''}${hasVolunteeredClass ? ' has-volunteered-class' : ''}${liveStats.all_classes_conflict ? ' has-all-conflicts' : ''}`}
                  role="button"
                  tabIndex={0}
                  aria-expanded={expanded}
                  onClick={() => toggleCourseGroup(group)}
                  onKeyDown={event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      toggleCourseGroup(group);
                    }
                  }}
                >
                  <div className="jwxk-course-group__head">
                    <div className="jwxk-course-group__main">
                      <Space wrap>
                        {uniqueDisplayLabels(group.source_tags, courseScopeLabel).map(label => (
                          <Tag color={label === '培养方案内课' ? 'blue' : 'default'} key={label}>{label}</Tag>
                        ))}
                        {(group.normalized_course_category || group.course_category) && <Tag color="geekblue">类别 · {group.normalized_course_category || group.course_category}</Tag>}
                        {group.course_nature && <Tag>性质 · {group.course_nature}</Tag>}
                        {groupHasExperiment && <Tag color="purple">含实验</Tag>}
                      </Space>
                      <div className="jwxk-course-group__title-row">
                        <Title level={4}>{group.course_name}</Title>
                        <div className="jwxk-course-group__facts">
                          <span>成绩分制 <b>{group.score_scale || '待确认'}</b></span>
                          <span>学分 <b>{group.credits || '-'}</b></span>
                          <span>学院 <b>{group.department || '待定'}</b></span>
                          <span>考试类型 <b>{group.exam_type || '待确认'}</b></span>
                          {group.general_elective_category && <span>通识类别 <b>{group.general_elective_category}</b></span>}
                          {(group.campuses || []).length > 0 && <span>校区 <b>{group.campuses.map(campusLabel).join('、')}</b></span>}
                        </div>
                      </div>
                      <Text type="secondary">{group.course_code || '课程代码待定'}</Text>
                    </div>
                    <Badge count={group.class_count} overflowCount={99} />
                  </div>
                  <div className="jwxk-course-group__stats">
                    <span>{liveStats.conflict_free_count} 个无时间冲突教学班</span>
                    <span>{liveStats.available_count} 个有容量教学班</span>
                    <b>{expanded ? '收起教学班' : '比较教学班'}</b>
                  </div>
                  {expanded && (
                    <div className="jwxk-inline-classes" onClick={event => event.stopPropagation()}>
                      {(group.classes || []).map(course => {
                        // The local map is built from the embedded, current-term
                        // personal timetable. A stale server preview must not
                        // hide a completed local time check.
                        const conflict = catalogClassConflictMap[course.class_id] || conflicts[course.class_id];
                        const conflictStatus = selectionTimeConflictStatus(conflict);
                        const scheduleMissing = conflict?.reason === 'course_schedule_missing';
                        const crossCampus = courseIsCrossCampus(course);
                        const officialConflictUnclassified = Boolean(
                          course.conflict && conflictStatus !== 'conflict' && !crossCampus,
                        );
                        const duplicate = selectedByCourseCode.get(String(course.course_code || group.course_code || '').toUpperCase())
                          || (course.course_already_selected ? { course_name: group.course_name } : null);
                        const selectedRecord = selectedByClassId.get(String(course.class_id));
                        const selectedRecordIsCurrent = !selectedRecord
                          || isCurrentBatchSelectionRecord(selectedRecord, batch?.selection_type_code);
                        const inPlan = plan.some(item => item.class_id === course.class_id);
                        const manuallyPreviewed = catalogPreviewClasses.some(
                          item => item.class_id === course.class_id,
                        );
                        return (
                          <article
                            key={course.class_id}
                            ref={node => {
                              if (node) courseClassRefs.current.set(course.class_id, node);
                              else courseClassRefs.current.delete(course.class_id);
                            }}
                            className={`jwxk-inline-class${inPlan || manuallyPreviewed ? ' is-previewing' : ''}${conflictStatus === 'conflict' ? ' has-conflict' : ''}`}
                            tabIndex={0}
                          >
                            <div className="jwxk-inline-class__summary">
                              <strong>{course.teacher || '教师待定'}</strong>
                              <span>{classScheduleText(course)}</span>
                              <small>{selectionParticipantLabel(course, batch?.selection_type_code)} {selectionParticipantCount(course, batch?.selection_type_code) ?? '-'} / {selectionCapacityLabel(course, batch?.selection_type_code)} {course.capacity ?? '-'}</small>
                            </div>
                            <Space wrap className="jwxk-inline-class__states">
                              {course.full && <Tag>已满</Tag>}
                              {course.restricted && <Tag color="warning">受限</Tag>}
                              {course.eligibility_status === 'selectable' && <Tag color="success">本轮可选</Tag>}
                              {course.eligibility_status === 'unavailable' && (
                                <Tooltip title={course.eligibility_reason || '当前轮次不可选择'}><Tag color="error">本轮不可选</Tag></Tooltip>
                              )}
                              {course.eligibility_status === 'unknown' && <Tag>可选性待核验</Tag>}
                              {selectedRecord?.selection_record_type === 'volunteered' && <Tag color="purple">已投权 {selectedRecord.devoted_weight ?? 0} 点</Tag>}
                              {selectedRecord?.selection_record_type === 'selected' && <Tag color="blue">已选中</Tag>}
                              {selectedRecord && !selectedRecordIsCurrent && <Tag>非本轮课程</Tag>}
                              {duplicate && !selectedRecord && <Tag color="blue">同课程已选或已投</Tag>}
                              {conflictStatus === 'conflict' && <Tag color="error">时间冲突</Tag>}
                              {crossCampus && <Tooltip title={`你的校区为${status?.current_campus_name || '当前校区'}；该教学班在${courseCampusLabel(course)}上课。`}><Tag color="orange">跨校区</Tag></Tooltip>}
                              {officialConflictUnclassified && <Tooltip title={course.conflict_description || '官方只返回了冲突标记，未说明是时间、校区还是其他选课限制；本地时间核验不会因此标红。'}><Tag color="warning">官方冲突待确认</Tag></Tooltip>}
                              {conflictStatus === 'unknown' && <Tag color="warning">{scheduleMissing ? '未提供上课时间' : '时间待核验'}</Tag>}
                              {conflictStatus === 'clear' && <Tag color="success">时间无冲突</Tag>}
                            </Space>
                            <Space wrap className="jwxk-inline-class__actions">
                              <Button size="small" onClick={() => showCatalogDetail(group, course)}>查看详情</Button>
                              <Button
                                size="small"
                                disabled={inPlan}
                                onClick={() => toggleCatalogPreview(group, course)}
                              >{inPlan ? '已在方案课表中' : manuallyPreviewed ? '取消课表预览' : '在课表中预览'}</Button>
                              {courseHasExperiment(course) && <Button size="small" onClick={() => openExperimentSelection(group, course)}>
                                {experimentSelections[course.class_id]?.length ? '调整实验时间' : '选择实验时间'}
                              </Button>}
                              <Button size="small" onClick={() => openPlanAssignment(group, course)} icon={<ShoppingCartOutlined />}>加入方案组</Button>
                              {batch?.selection_type_code === '02' && course.full && !duplicate && <Button size="small" icon={<SwapOutlined />} onClick={() => openVacancySwap({ ...course, course_name: group.course_name, course_code: group.course_code })}>追踪空位换课</Button>}
                              {selectedRecord && selectedRecordIsCurrent && batch?.selection_type_code === '04' && selectedRecord.selection_record_type === 'volunteered' && (
                                <Button size="small" onClick={() => adjustCourseWeight(group, course, selectedRecord)}>调整权重</Button>
                              )}
                              {selectedRecord && selectedRecordIsCurrent && <Button danger size="small" loading={actionLoading === course.class_id} onClick={() => confirmDeselect(selectedRecord)}>退选</Button>}
                              {!selectedRecord && pendingVerificationClassIds.includes(course.class_id) && <Tag color="processing">等待官方结果确认</Tag>}
                              {!selectedRecord && <Tooltip title={duplicate ? `同课程已有“${duplicate.course_name || group.course_name}”` : pendingVerificationClassIds.includes(course.class_id) ? '本次提交正在核验，请勿重复操作' : !batch?.can_enter ? '当前不在选课时间内' : course.full ? '容量已满' : course.restricted ? '当前账号受限' : course.eligibility_status === 'unavailable' ? (course.eligibility_reason || '当前轮次不可选择') : ''}>
                                <Button
                                  type="primary"
                                  size="small"
                                  disabled={Boolean(duplicate) || pendingVerificationClassIds.includes(course.class_id) || !batch?.can_enter || course.full || course.restricted || course.has_test || course.eligibility_status === 'unavailable'}
                                  loading={actionLoading === course.class_id || eligibilityLoading.includes(course.class_id)}
                                  onClick={() => verifyThenSelect(group, course)}
                                ><CheckCircleOutlined />{course.eligibility_status === 'unknown'
                                  ? (batch?.selection_type_code === '04' ? '核验并投权' : '核验并选择')
                                  : batch?.selection_type_code === '04' ? '投放权重' : '立即选课'}</Button>
                              </Tooltip>}
                            </Space>
                            {course.has_test && <Alert type="warning" showIcon message="该课程需要配套实验班；当前不会在未选择实验班时直接提交。" />}
                          </article>
                        );
                      })}
                      <Button className="jwxk-collapse-classes" type="text" onClick={() => {
                        setExpandedGroupId('');
                      }}>收起教学班</Button>
                    </div>
                  )}
                </Card>
              );
            })}
          </div>
          {catalogError && <Alert type="warning" showIcon message={catalogError} action={<Button size="small" onClick={() => loadCatalog(page)}>重试</Button>} />}
          {!loading && !capacityRefreshing && !catalogError && !visibleGroups.length && <Empty description="当前条件下没有课程" />}
          {total > 20 && <Pagination current={page} total={total} pageSize={20} showSizeChanger={false} onChange={next => loadCatalog(next)} />}
        </section>
        <aside className="jwxk-plan-aside">
          <section className="jwxk-plan-gap-panel" aria-label="培养计划缺口">
            <div className="jwxk-plan-gap-panel__head">
              <span><BookOutlined /><b>培养计划缺口</b></span>
              {academicReportResource.data && <Tag>{visibleAcademicPlanGaps.length} 项</Tag>}
            </div>
            {academicReportResource.data?.program_name && <small className="jwxk-plan-gap-program">{academicReportResource.data.program_name}</small>}
            {academicReportResource.data && academicPlanSelected.length > 0 && (
              <small className="jwxk-plan-gap-program">
                已实时计入本轮{batch?.selection_type_code === '04' ? '已投权' : '已选'}的 {academicPlanProjection.matched.length} 门课程
                {academicPlanProjection.unmatched.length > 0 ? `；${academicPlanProjection.unmatched.length} 门因缺少可靠类别未计入` : ''}
              </small>
            )}
            {academicReportResource.loading && !academicReportResource.data && <div className="jwxk-plan-gap-loading"><Spin size="small" /><span>{['starting', 'queued', 'running'].includes(academicReportResource.syncState) ? '正在同步培养计划…' : '读取培养计划缓存…'}</span></div>}
            {visibleAcademicPlanGaps.map(gap => {
              const gapId = gap.wid || gap.path || gap.name;
              const unfinished = (gap.unfinished_courses || []).slice(0, 3).map(course => course.course_name).filter(Boolean);
              return (
                <button
                  type="button"
                  className={`jwxk-plan-gap${activePlanGapId === gapId ? ' is-active' : ''}`}
                  key={gapId}
                  onClick={() => applyAcademicPlanGap(gap)}
                >
                  <span><strong>{gap.name}</strong><Tag color={gap.requirement_type === 'elective' ? 'blue' : 'default'}>{gap.requirement_type === 'elective' ? '选修' : gap.requirement_type === 'required' ? '必修' : '综合'}</Tag></span>
                  <b>{getAcademicRuleDeficitText(gap)}</b>
                  {gap.external_selected_credits > 0 && <small>本轮实时{batch?.selection_type_code === '04' ? '投权课程' : '已选课程'}已抵扣 {gap.external_selected_credits} 学分</small>}
                  {unfinished.length > 0 && <small>待修：{unfinished.join('、')}{gap.unfinished_courses.length > unfinished.length ? ' 等' : ''}</small>}
                  <small>{gap.path || '点击按课程类别与性质查找'}</small>
                </button>
              );
            })}
            {academicReportResource.data && !visibleAcademicPlanGaps.length && <div className="jwxk-plan-gap-empty">当前轮次对应类型下没有待选缺口</div>}
            {!academicReportResource.data && !academicReportResource.loading && (
              <div className="jwxk-plan-gap-empty">
                <span>{academicReportResource.syncError || academicReportResource.error?.message || '尚未保存培养计划'}</span>
                <Button size="small" type="link" onClick={() => academicReportResource.refresh().catch(error => message.error(error.message || '培养计划更新失败'))}>现在加载</Button>
              </div>
            )}
            {academicReportResource.updateAvailable && <Button size="small" type="link" onClick={academicReportResource.applyAvailable}>使用刚更新的培养计划</Button>}
          </section>
          <PlanManagementSlot render={() => planSidebarPanel} />
        </aside>
      </div>
    </Spin>
  );

  const removePlanGroup = group => Modal.confirm({
    title: `删除方案组“${group.name}”？`,
    content: '组内候选课程也会一起移除，已绑定任务会同步失去这些候选。',
    okButtonProps: { danger: true },
    okText: '删除方案组',
    onOk: () => {
      const removedClassIds = group.items.map(item => item.class_id);
      setTaskGroupIds(previous => previous.filter(groupId => groupId !== group.group_id));
      return savePlanAfterRemovingClasses(
        plan.filter(item => item.plan_group_id !== group.group_id),
        planGroupConfigs.filter(item => item.group_id !== group.group_id),
        removedClassIds,
      );
    },
  });

  const beginGroupCreation = () => {
    setGroupEditor({ group_id: '', name: '', target_count: 1 });
  };
  const beginActiveGroupEdit = () => {
    if (!activePlanGroup || activePlanGroup.group_id === UNGROUPED_WEIGHT_GROUP_ID) return;
    setGroupEditor({
      group_id: activePlanGroup.group_id,
      name: activePlanGroup.name,
      target_count: activePlanGroup.target_count,
    });
  };
  const planSidebarPanel = <section className="jwxk-plan-panel is-managing">
    <header className="jwxk-plan-panel__head">
      <div><span className="jwxk-plan-eyebrow">当前轮次</span><strong>方案组</strong><small>在侧栏内切换方案组并直接管理候选课程</small></div>
      <div className="jwxk-plan-panel__head-actions"><Tag color={plan.length ? 'blue' : 'default'}>{plan.length} 门</Tag></div>
    </header>
    <div className="jwxk-plan-group-switcher">
      <Select
        className="jwxk-plan-group-select"
        value={activePlanGroup?.group_id}
        disabled={!planGroups.length || !!groupEditor}
        onChange={value => {
          setActivePlanGroupId(value);
          setGroupEditor(null);
        }}
        placeholder="尚未建立方案组"
        options={planGroups.map(group => ({
          value: group.group_id,
          label: `${group.name} · ${group.items.length} 项 / ${group.target_count} 门`,
        }))}
      />
      <Tooltip title="新建方案组"><Button aria-label="新建方案组" icon={<PlusOutlined />} onClick={beginGroupCreation} /></Tooltip>
    </div>
    {groupEditor && <section className="jwxk-plan-inline-editor" aria-label={groupEditor.group_id ? '编辑方案组' : '新建方案组'}>
      <div className="jwxk-plan-inline-editor__title"><strong>{groupEditor.group_id ? '编辑当前方案组' : '新建方案组'}</strong><Text type="secondary">保存后仍停留在当前侧栏</Text></div>
      <label><span>方案组名称</span><Input autoFocus value={groupEditor.name} onChange={event => setGroupEditor(previous => ({ ...previous, name: event.target.value }))} placeholder="例如：专业选修 A 组" maxLength={60} /></label>
      <label><span>目标门数</span><InputNumber min={1} max={20} value={groupEditor.target_count} onChange={value => setGroupEditor(previous => ({ ...previous, target_count: value || 1 }))} addonAfter="门" /></label>
      <div className="jwxk-plan-inline-editor__actions"><Button onClick={() => setGroupEditor(null)}>取消</Button><Button type="primary" loading={groupEditorSaving} disabled={!groupEditor.name.trim()} onClick={() => void saveGroupEditor().catch(error => message.error(error.message || '方案组保存失败'))}>保存</Button></div>
    </section>}
    {activePlanGroup && <button type="button" className="jwxk-plan-quick-summary" disabled={activePlanGroup.group_id === UNGROUPED_WEIGHT_GROUP_ID || !!groupEditor} onClick={beginActiveGroupEdit} title={activePlanGroup.group_id === UNGROUPED_WEIGHT_GROUP_ID ? '未分组由系统自动维护' : '点击修改方案组名称和目标'}>
      <div className="jwxk-plan-quick-summary__title"><strong>{activePlanGroup.name}</strong><span>{activePlanGroup.group_id === UNGROUPED_WEIGHT_GROUP_ID ? '已投课程保留组' : `目标 ${activePlanGroup.target_count} 门`}</span></div>
      <div className="jwxk-plan-progress"><span style={{ width: `${Math.min(100, (activePlanGroup.items.length / Math.max(1, activePlanGroup.target_count)) * 100)}%` }} /></div>
      <small>{activePlanGroup.group_id === UNGROUPED_WEIGHT_GROUP_ID ? '可以将课程分配到普通方案组' : activePlanGroup.items.length ? `按意愿值排序 · ${activePlanGroup.items.length} 个候选 · 点击修改` : '还没有候选课程 · 点击修改'}</small>
    </button>}
    <div className="jwxk-plan-management-toolbar">
      <div className="jwxk-plan-management-toolbar__primary">
        <Button icon={<CalendarOutlined />} loading={conflictPreviewState.status === 'loading'} onClick={() => void previewConflicts()}>检查冲突</Button>
        {batch?.selection_type_code === '04' && <Button icon={<ImportOutlined />} loading={weightImportLoading} onClick={openWeightImport}>整理未分组</Button>}
      </div>
      <Tooltip title={activePlanGroup?.group_id === UNGROUPED_WEIGHT_GROUP_ID ? '未分组由系统维护，不能删除' : '删除当前方案组'}><Button aria-label="删除当前方案组" danger icon={<DeleteOutlined />} disabled={!activePlanGroup || activePlanGroup.group_id === UNGROUPED_WEIGHT_GROUP_ID} onClick={() => removePlanGroup(activePlanGroup)} /></Tooltip>
    </div>
    {conflictPreviewState.status !== 'idle' && <Alert
      className="jwxk-plan-conflict-feedback"
      type={conflictPreviewState.status === 'error' ? 'error' : conflictPreviewState.status === 'warning' ? 'warning' : conflictPreviewState.status === 'success' ? 'success' : 'info'}
      showIcon
      message={conflictPreviewState.message}
    />}
    {activePlanGroup?.group_id === UNGROUPED_WEIGHT_GROUP_ID && <Alert type="info" showIcon message="未分组是权重轮次的保留组" description="可以把已投课程整理到普通方案组；该组不会默认参与策略投权。" />}
    {activePlanGroup ? <div className="jwxk-plan-editor-items">{activePlanGroup.items.map(item => {
      const conflict = combinedPlanConflictMap[item.class_id];
      const conflictStatus = selectionTimeConflictStatus(conflict);
      const scheduleMissing = conflict?.reason === 'course_schedule_missing';
      const hasExperiment = courseHasExperiment(item);
      return <article className="jwxk-plan-editor-item" key={item.class_id}>
        <div className="jwxk-plan-editor-item__body"><button type="button" className="jwxk-plan-course-link is-primary" onClick={() => focusPlanCourse(item)}>{item.course_name || item.course_code || '未命名课程'}</button><small>{item.course_code || '课程代码待定'} · {item.teacher || '教师待定'} · {classScheduleText(item)}</small><div className="jwxk-plan-editor-tags">{conflict && <Tag color={conflictStatus === 'conflict' ? 'error' : conflictStatus === 'unknown' ? 'warning' : 'success'}>{conflictStatus === 'conflict' ? '时间冲突' : conflictStatus === 'unknown' ? (scheduleMissing ? '时间待核验' : '待核验') : '无时间冲突'}</Tag>}{hasExperiment && <Tag color="purple">含实验</Tag>}{courseIsCrossCampus(item) && <Tag color="orange">跨校区</Tag>}</div></div>
        <div className={`jwxk-plan-editor-item__actions${hasExperiment ? ' has-experiment' : ''}`}>{hasExperiment && <Button size="small" onClick={() => openExperimentSelection({ group_id: item.group_id, course_code: item.course_code, course_name: item.course_name }, item)}>{experimentSelections[item.class_id]?.length ? '调整实验时间' : '选择实验时间'}</Button>}{activePlanGroup.group_id === UNGROUPED_WEIGHT_GROUP_ID ? <Button size="small" onClick={openWeightImport}>分配方案组</Button> : <><InputNumber min={1} max={10} value={item.utility || 5} onChange={value => savePlan(plan.map(row => row.class_id === item.class_id ? { ...row, utility: value || 5 } : row))} addonBefore="意愿" /><Button size="small" danger onClick={() => requestPlanItemRemoval(item)}>移出</Button></>}</div>
      </article>;
    })}{!activePlanGroup.items.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="从课程目录加入候选课程" />}</div> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚未建立方案组" />}
    <footer className="jwxk-plan-panel__footer">
      {batch?.selection_type_code !== '04' ? <Button type="primary" icon={<RobotOutlined />} disabled={!plan.length || !planGroups.length} onClick={openSelectionTaskSetup}>创建自动抢课任务</Button> : <Button type="primary" icon={<RobotOutlined />} onClick={openWeightPlanner}>策略投权</Button>}<Text type="secondary">修改会继续同步到已绑定任务。</Text>
    </footer>
  </section>;

  const selectedView = <Spin spinning={loading}><Alert type="info" showIcon message={schedule?.source_label || '官方实时选课结果'} description={<span>{selectedRefreshing ? '正在静默更新人数状态' : '人数状态每 30 秒静默更新'}{marketDataUpdatedAt ? ` · 最近更新 ${marketDataUpdatedAt.toLocaleTimeString('zh-CN', { hour12: false })}` : ''}</span>} /><div className="jwxk-selected-grid">{orderedSelected.map(course => {
    const participantCount = selectionParticipantCount(course, batch?.selection_type_code);
    const participantLabel = selectionParticipantLabel(course, batch?.selection_type_code);
    const capacity = course.capacity == null ? null : Number(course.capacity);
    const currentBatchRecord = isCurrentBatchSelectionRecord(course, batch?.selection_type_code);
    const delta = participantCount != null && capacity != null ? Number(participantCount) - capacity : null;
    const statusText = !currentBatchRecord
      ? '非本轮课程'
      : participantCount == null || capacity == null
      ? '人数待更新'
      : batch?.selection_type_code === '04'
        ? (delta > 0 ? `超过容量 ${delta} 人` : '当前在容量范围内')
        : (delta >= 0 ? '已满' : `剩余 ${Math.abs(delta)} 个名额`);
    const operationAllowed = course.operation_allowed ?? currentBatchRecord;
    const operationReason = course.operation_block_reason
      || (!currentBatchRecord ? '该记录不属于当前轮次，仅供查看。' : '');
    return <Card key={course.class_id}><Title level={5}>{course.course_name}</Title><Paragraph>{course.teacher || '教师待定'} · {course.location || '地点待定'}</Paragraph><Text type="secondary">{classScheduleText(course)}</Text><div className="jwxk-selected-market"><b>{participantLabel} {participantCount ?? '-'} / {selectionCapacityLabel(course, batch?.selection_type_code)} {capacity ?? '-'}</b><div className="jwxk-selected-badges">{batch?.selection_type_code === '04' && course.selection_record_type === 'volunteered' && currentBatchRecord && <Tag color="purple">当前投权 {course.devoted_weight ?? 0} 点</Tag>}<Tag color={!currentBatchRecord || participantCount == null || capacity == null ? 'default' : delta > 0 || (batch?.selection_type_code !== '04' && delta >= 0) ? 'warning' : 'success'}>{statusText}</Tag></div></div>{!operationAllowed && <Paragraph type="secondary">{operationReason || '该记录当前不可操作。'}</Paragraph>}{operationAllowed && <Space direction="vertical" style={{ width: '100%' }}>{batch?.selection_type_code === '04' && course.selection_record_type === 'volunteered' && <Button block onClick={() => adjustCourseWeight(course, course, course)}>调整权重</Button>}<Button danger block loading={actionLoading === course.class_id} onClick={() => confirmDeselect(course)}>退选</Button></Space>}</Card>;
  })}</div>{!selected.length && !loading && <Empty description={batch?.selection_type_code === '04' ? '当前轮次暂无投权记录' : '当前轮次暂无已选课程'} />}</Spin>;

  const taskView = <div className="jwxk-task-layout is-plan-managing"><div className="jwxk-task-list">
    <Alert
      type="info"
      showIcon
      message={<Space><Badge status={tasksRefreshing ? 'processing' : 'success'} />后台任务实时状态</Space>}
      description={hasLiveTasks
        ? '运行中的任务会每秒读取一次本地执行状态；学校端人数仍按任务自身的安全轮询间隔更新。关闭页面不会停止任务。'
        : '当前没有运行中的任务，不会持续读取任务状态；启动或继续任务后才会恢复实时状态更新。关闭页面不会停止任务。'}
    />
    {tasks.map(task => {
    const isSwap = task.task_type === 'vacancy_swap';
    const isWeight = task.task_type === 'weight_strategy';
    const entries = isSwap ? Object.entries(task.swap_results || {}) : Object.entries(task.group_results || {});
    const recommendationByClass = new Map((task.weight_status?.recommendation || []).map(item => [String(item.class_id), item]));
    const pendingDropClassIds = new Set((task.weight_status?.pending_drop || []).map(item => String(item.class_id || '')));
    const inflightWeight = task.weight_status?.inflight || null;
    const historyCourseByClass = new Map([
      ...(task.items || []),
      ...(task.swap_groups || []).flatMap(group => [group.target, ...(group.drop_courses || [])]),
    ].filter(Boolean).map(item => [String(item.class_id || ''), item]));
    const historyCourseLabel = result => {
      const course = historyCourseByClass.get(String(result.class_id || '')) || {};
      const name = result.course_name || course.course_name || '';
      const code = result.course_code || course.course_code || '';
      return [name, code].filter(Boolean).join('-') || result.class_id || '课程信息待确认';
    };
    const nextAttemptSeconds = task.next_attempt_at
      ? Math.max(0, Math.ceil((new Date(task.next_attempt_at).getTime() - Date.now()) / 1000))
      : null;
    const active = ['running', 'waiting'].includes(task.status);
    const execution = task.execution || {};
    const executionElapsedSeconds = execution.state === 'running' && execution.check_started_at
      ? Math.max(0, Math.round((Date.now() - new Date(execution.check_started_at).getTime()) / 1000))
      : execution.last_duration_ms != null ? Math.round(Number(execution.last_duration_ms) / 100) / 10 : null;
    const executionEvents = [...(execution.events || [])].slice(-5).reverse();
    const statusMeta = taskStatusMeta(task.status);
      return <Card key={task.task_id} className={active ? 'jwxk-task-card is-live' : 'jwxk-task-card'}>
        <div className="jwxk-task-head"><div><Title level={5}>{task.name}</Title><div className="jwxk-task-live-log"><Text type={execution.state === 'error' ? 'danger' : 'secondary'}>{task.message}</Text>{execution.state === 'running' && <small>当前阶段已执行 {executionElapsedSeconds ?? 0} 秒</small>}{executionEvents.length > 0 && <div className="jwxk-task-live-log__events">{executionEvents.map((event, index) => <span className={event.level === 'error' ? 'is-error' : ''} key={`${event.at || index}:${event.stage_code || ''}`}><time>{event.at ? new Date(event.at).toLocaleTimeString('zh-CN', { hour12: false }) : '--:--:--'}</time>{event.message}</span>)}</div>}</div></div><Tag color={statusMeta.color}>{statusMeta.label}</Tag></div>
        <div className="jwxk-task-runtime">
          <span><b>{task.attempt_count || 0}</b><small>检查次数</small></span>
          <span><b>{pollingModeLabel(task.polling_mode)}</b><small>当前轮询模式</small></span>
          <span><b>{task.poll_interval_seconds || task.poll_seconds || 15}s</b><small>学校端轮询</small></span>
          <span><b>{formatTaskTimestamp(task.last_attempt_at)}</b><small>最近检查</small></span>
          <span><b>{active && nextAttemptSeconds != null ? `${nextAttemptSeconds}s` : '-'}</b><small>预计下次检查</small></span>
          <span title={execution.last_error_message || ''}><b>{execution.stage || '尚未执行'}</b><small>{execution.last_error_message ? `最近错误：${execution.last_error_message}` : '当前执行阶段'}</small></span>
        </div>
        <div className="jwxk-task-groups">{entries.map(([groupId, result]) => {
      const group = isSwap
        ? (task.swap_groups || []).find(item => item.group_id === groupId)
        : (task.groups || []).find(item => item.group_id === groupId) || (task.items || []).find(item => (item.plan_group_id || item.course_code || item.class_id) === groupId);
      const groupItems = isSwap ? [group?.target].filter(Boolean) : (task.items || []).filter(item => (
        (item.plan_group_id || item.course_code || item.class_id) === groupId
      ));
      const currentCandidate = !isSwap && !isWeight
        ? groupItems.find(item => String(item.class_id || '') === String(result.current_class_id || ''))
        : null;
      const currentCandidateStatus = candidateStatusMeta(result.candidate_status);
      return <section className="jwxk-task-group" key={groupId}>
        <div className="jwxk-task-group-summary"><span>{group?.name || group?.plan_group_name || group?.course_name || groupId}{isSwap && group?.drop_courses?.length ? `（空位后退 ${group.drop_courses.map(item => item.course_name).join('、')}）` : ''}</span><Tag color={result.status === 'success' ? 'success' : result.status === 'needs_review' ? 'warning' : ['verifying', 'verifying_drop'].includes(result.status) ? 'processing' : 'default'}>{result.status === 'success' ? '已完成' : result.status === 'needs_review' ? '待核验' : result.status === 'verifying_drop' ? '确认退选中' : result.status === 'verifying' ? '确认选课中' : isSwap ? '追踪空位中' : '监测中'}</Tag>{!isSwap && <b>{result.success_count || 0}/{result.target_count || group?.target_count || 1} 门</b>}<small>{result.message}</small></div>
        {currentCandidate && <div className="jwxk-task-current-candidate">
          <span><b>{currentCandidate.course_name || currentCandidate.course_code}</b><small>{currentCandidate.course_code || '课程代码待定'} · {currentCandidate.class_number || currentCandidate.class_id} · 意愿值 {result.current_utility ?? currentCandidate.utility ?? 5}</small></span>
          <span><Tag color={currentCandidateStatus.color}>{currentCandidateStatus.label}</Tag><small>{result.last_participant_snapshot ? `已选人数 ${result.last_participant_snapshot.selected_count ?? '-'} / 容量 ${result.last_participant_snapshot.capacity ?? '-'}` : '人数与容量待检查'}</small></span>
          {(result.fallback_reason || result.pending_since || result.confirmation_deadline || result.data_updated_at) && <small>{result.fallback_reason ? `原因：${result.fallback_reason}` : '当前候选不会降级'}{result.pending_since ? ` · 等待始于 ${formatTaskTimestamp(result.pending_since)}` : ''}{result.confirmation_deadline ? ` · 核验截止 ${formatTaskTimestamp(result.confirmation_deadline)}` : ''}{result.data_updated_at ? ` · 数据更新 ${formatTaskTimestamp(result.data_updated_at)}` : ''}</small>}
        </div>}
        <div className="jwxk-task-courses">{groupItems.map(item => {
          const state = task.course_states?.[item.class_id] || {};
          const recommendation = recommendationByClass.get(String(item.class_id)) || {};
          const merged = { ...item, ...recommendation, ...state };
          const participantCount = selectionParticipantCount(merged, isWeight ? '04' : '02');
          const participantLabel = selectionParticipantLabel(merged, isWeight ? '04' : '02');
          const stateHasCurrentWeight = Object.prototype.hasOwnProperty.call(state, 'devoted_weight');
          const currentWeight = stateHasCurrentWeight
            ? state.devoted_weight
            : recommendation.current_weight ?? recommendation.devoted_weight ?? item.devoted_weight;
          const recommendedWeight = recommendation.weight;
          const classId = String(item.class_id || '');
          const inflightForCourse = String(inflightWeight?.class_id || '') === classId ? inflightWeight : null;
          const explicitAction = recommendation.action;
          const recommendationText = inflightForCourse?.action === 'drop'
            ? '正在撤回'
            : inflightForCourse?.action === 'add'
              ? `正在投放 ${inflightForCourse.weight ?? recommendedWeight ?? ''} 点`
              : pendingDropClassIds.has(classId) || explicitAction === 'drop'
                ? '建议撤回'
                : explicitAction === 'keep'
                  ? `保持 ${recommendedWeight ?? currentWeight} 点`
                  : explicitAction === 'change'
                    ? `调整为 ${recommendedWeight} 点`
                    : explicitAction === 'add'
                      ? `投放 ${recommendedWeight} 点`
                      : ['out', 'alternative'].includes(explicitAction)
                        ? '本轮不投'
                        : recommendation.class_id && recommendedWeight > 0
                          ? `${recommendedWeight} 点`
                          : execution.state === 'running'
                            ? '计算中'
                            : task.weight_status?.last_calculated_at ? '待重新计算' : '待计算';
          const classificationText = recommendation.classification === 'SAFE'
            ? '容量安全'
            : recommendation.classification === 'COMP'
              ? '竞争课程'
              : recommendation.classification === 'OUT'
                ? '未进入推荐组合'
                : recommendation.classification === 'SELECTED' ? '已形成选课结果' : '模型状态';
          const participantNumber = participantCount == null ? null : Number(participantCount);
          const capacityNumber = merged.capacity == null ? null : Number(merged.capacity);
          const capacityLabel = selectionCapacityLabel(merged, isWeight ? '04' : '02');
          const capacityDelta = participantNumber != null && capacityNumber != null
            ? participantNumber - capacityNumber : null;
          const capacityStatus = capacityDelta == null
            ? '人数待更新'
            : capacityDelta > 0
              ? `超过${capacityLabel} ${capacityDelta} 人`
              : capacityDelta === 0 ? `达到${capacityLabel}` : `${capacityLabel}尚余 ${Math.abs(capacityDelta)} 个`;
          const forecastText = modelForecastText(recommendation);
          const rates = recommendation.scenario_success_rates || {};
          const probabilityApplies = Number(recommendedWeight) > 0
            && !['drop', 'out', 'alternative'].includes(explicitAction);
          const hasProbability = probabilityApplies
            && ['conservative', 'neutral', 'aggressive']
              .every(key => Number.isFinite(Number(rates[key])));
          const probabilityText = hasProbability
            ? recommendation.forecast_status === 'scope_mismatch'
              ? '市场口径不匹配，情景区间暂不可区分'
              : `保守 ${(Number(rates.conservative) * 100).toFixed(1)}% · 激进 ${(Number(rates.aggressive) * 100).toFixed(1)}%`
            : explicitAction === 'alternative'
              ? '当前教学班不是推荐提交班'
              : ['drop', 'out'].includes(explicitAction) ? '本轮建议不投' : '生成策略后显示';
          return <div key={item.class_id} className={`jwxk-task-course-row${isWeight ? ' is-weight' : ''}`}>
            <span className="jwxk-task-course-name"><b>{item.course_name || item.course_code}</b><small>{item.course_code || item.class_id} · {item.teacher || '教师待定'}</small></span>
            <span className="jwxk-task-course-metric"><b>{participantCount ?? '-'}/{merged.capacity ?? '-'}</b><small>{participantLabel} / {capacityLabel}</small></span>
            {isWeight && <span className="jwxk-task-course-metric"><b>{currentWeight ?? '未投'}{currentWeight != null ? ' 点' : ''}</b><small>当前投权</small></span>}
            {isWeight && <span className="jwxk-task-course-metric" title={[recommendation.recommendation_reason, forecastText].filter(Boolean).join('\n')}><b>{recommendationText}</b><small>{classificationText}</small>{recommendation.recommendation_reason && <small>{recommendation.recommendation_reason}</small>}{forecastText && <small>{forecastText}</small>}</span>}
            {isWeight && <span className="jwxk-task-course-metric jwxk-task-course-probability" title="这是模型代理值，用于比较方案，不是官方录取概率"><b>{hasProbability ? `${(Number(rates.neutral) * 100).toFixed(1)}%` : '—'}</b><small>中性情景代理选中率</small><small>{probabilityText}</small></span>}
            <Tag className="jwxk-task-course-status" color={capacityDelta == null ? 'default' : capacityDelta >= 0 ? 'warning' : 'success'}>{capacityStatus}</Tag>
          </div>;
        })}</div>
      </section>;
    })}</div>
        {isWeight && <Text type="secondary">最近计算 {formatTaskTimestamp(task.weight_status?.last_calculated_at)} · 最近调整 {task.weight_status?.last_adjusted_at ? formatTaskTimestamp(task.weight_status.last_adjusted_at) : '暂无'}</Text>}
        {(task.results || []).length > 0 && <div className="jwxk-task-history"><Text strong>最近操作</Text>{[...(task.results || [])].slice(-5).reverse().map((result, index) => <div key={`${result.at || index}:${result.class_id || ''}`}><span>{result.action === 'weight_drop' ? '撤回权重' : result.action === 'weight_add' ? `投放 ${result.weight || ''} 点权重` : result.action === 'drop' ? '自动退选' : '提交选课'} · {historyCourseLabel(result)}</span><small>{result.message || `官方代码 ${result.code || '-'}`} · {formatTaskTimestamp(result.at)}</small></div>)}</div>}
        <Space wrap className="jwxk-task-actions"><Button type={isWeight && attentionTaskId === task.task_id ? 'primary' : 'default'} className={isWeight && attentionTaskId === task.task_id ? 'jwxk-start-strategy-attention' : ''} icon={<PlayCircleOutlined />} loading={taskActionLoading === `${task.task_id}:start`} disabled={active || ['success', 'failed', 'cancelled'].includes(task.status)} onClick={() => runTaskAction(task, 'start')}>{taskStartActionLabel(task)}</Button><Button type="primary" ghost icon={<ReloadOutlined />} loading={taskActionLoading === `${task.task_id}:check_now`} disabled={!active} onClick={() => runTaskAction(task, 'check_now')}>{isWeight ? '立即检查并执行策略' : isSwap ? '立即检查空位' : '立即检查'}</Button><Button icon={<PauseCircleOutlined />} loading={taskActionLoading === `${task.task_id}:pause`} disabled={!active} onClick={() => runTaskAction(task, 'pause')}>暂停</Button><Button danger loading={taskActionLoading === `${task.task_id}:cancel`} onClick={() => Modal.confirm({ title: '取消并删除这个任务？', content: '任务会立即停止，并从任务列表中移除。', okText: '取消任务', okButtonProps: { danger: true }, onOk: () => runTaskAction(task, 'cancel') })}>取消任务</Button></Space>
      </Card>;
  })}{!tasks.length && <Empty description={jwxkSelectionMode(batch?.selection_type_code).taskEmptyText} />}</div><aside className="jwxk-plan-aside jwxk-task-plan-aside"><PlanManagementSlot render={() => planSidebarPanel} /></aside></div>;

  const detailGroup = catalogDetail?.group || {};
  const detailCourse = catalogDetail?.courseDetail || detailGroup;
  const detailClass = catalogDetail?.classDetail || catalogDetail?.course || {};
  const detailTeacherText = (detailClass.teacher_details || []).map(item => (
    `${item.name}${item.title ? `（${item.title}）` : ''}`
  )).join('、') || detailClass.teacher_titles || detailClass.teacher || '教师待定';
  const detailCourseCode = detailCourse.course_code || detailGroup.course_code
    || catalogDetail?.course?.course_code || '';
  const detailCourseName = detailCourse.course_name || detailGroup.course_name
    || catalogDetail?.course?.course_name || '课程详情';
  const detailPrograms = catalogDetail?.programs || [];
  const detailExperimentGroups = Object.values((detailClass.experiment_schedules || []).reduce(
    (result, item) => {
      const name = item.project_name || '未命名实验';
      if (!result[name]) result[name] = { name, schedules: [] };
      result[name].schedules.push(item);
      return result;
    },
    {},
  ));
  const catalogDetailView = catalogDetail?.loading
    ? <div className="jwxk-detail-loading"><Spin /><span>正在读取课程与教学班详情…</span></div>
    : catalogDetail?.error
      ? <Alert type="error" showIcon message="详情读取失败" description={catalogDetail.error} action={<Button size="small" onClick={() => showCatalogDetail(detailGroup, catalogDetail.course)}>重试</Button>} />
      : (
        <div className="jwxk-class-detail">
          <Descriptions size="small" column={{ xs: 1, sm: 2 }} bordered title="课程信息">
            <Descriptions.Item label="课程代码">{detailCourseCode || '-'}</Descriptions.Item>
            <Descriptions.Item label="英文名称">{detailCourse.english_name || '-'}</Descriptions.Item>
            <Descriptions.Item label="学分 / 学时">{detailCourse.credits || detailGroup.credits || '-'} / {detailCourse.hours || detailGroup.hours || '-'}</Descriptions.Item>
            <Descriptions.Item label="开课学院">{detailCourse.department || detailGroup.department || '-'}</Descriptions.Item>
            <Descriptions.Item label="课程性质">{detailCourse.course_nature || detailGroup.course_nature || '-'}</Descriptions.Item>
            <Descriptions.Item label="课程类别">{(detailCourse.course_categories || detailGroup.course_categories || []).join('、') || detailCourse.course_category || detailGroup.course_category || '-'}</Descriptions.Item>
            {(detailCourse.general_elective_category || detailGroup.general_elective_category) && <Descriptions.Item label="通识选修课类别">{detailCourse.general_elective_category || detailGroup.general_elective_category}</Descriptions.Item>}
            {(detailClass.campus_name || detailClass.campus) && <Descriptions.Item label="校区">{campusLabel(detailClass.campus_name || detailClass.campus)}</Descriptions.Item>}
            <Descriptions.Item label="考试类型">{detailCourse.exam_type || detailGroup.exam_type || '-'}</Descriptions.Item>
            <Descriptions.Item label="成绩分制">{detailCourse.score_scale || detailGroup.score_scale || '-'}</Descriptions.Item>
            <Descriptions.Item label="所属方案" span={2}>
              {detailPrograms.length > 0
                ? <div className="jwxk-program-list">{detailPrograms.map(program => <span key={`${program.training_code}:${program.grade}:${program.program_name}:${program.module_name}`}><strong>{program.program_name}</strong><small>{[program.grade ? `${program.grade}级` : '', program.module_name, program.course_category, program.course_nature].filter(Boolean).join(' · ')}</small></span>)}</div>
                : catalogDetail?.programsLoaded ? '未返回所属方案' : '暂时无法读取所属方案'}
            </Descriptions.Item>
            {detailCourse.description && <Descriptions.Item label="课程简介" span={2}>{detailCourse.description}</Descriptions.Item>}
          </Descriptions>
          <Descriptions size="small" column={{ xs: 1, sm: 2 }} bordered title="教学班信息">
            <Descriptions.Item label="教学班">{detailClass.class_number || detailClass.class_id || '-'}</Descriptions.Item>
            <Descriptions.Item label="教师">{detailTeacherText}</Descriptions.Item>
            <Descriptions.Item label="教学形式">{detailClass.teaching_mode || '-'}</Descriptions.Item>
            <Descriptions.Item label={selectionParticipantLabel(detailClass, batch?.selection_type_code)}>{selectionParticipantCount(detailClass, batch?.selection_type_code) ?? '-'} / {selectionCapacityLabel(detailClass, batch?.selection_type_code)} {detailClass.capacity ?? '-'}</Descriptions.Item>
            <Descriptions.Item label="上课安排" span={2}>{classScheduleText(detailClass)}</Descriptions.Item>
            <Descriptions.Item label="地点" span={2}>{detailClass.location || '地点待定'}</Descriptions.Item>
            <Descriptions.Item label="面向班级" span={2}>{(detailClass.target_classes || []).join('、') || '-'}</Descriptions.Item>
            {detailClass.notice && <Descriptions.Item label="选课说明" span={2}>{detailClass.notice}</Descriptions.Item>}
            <Descriptions.Item label="官方完整安排" span={2}>{detailClass.official_schedule || '未提供'}</Descriptions.Item>
          </Descriptions>
          {(courseHasExperiment(detailClass) || detailExperimentGroups.length > 0) && <section className="jwxk-experiment-schedule">
            <div className="jwxk-experiment-schedule__head"><Text strong>实验课表</Text><Text type="secondary">所选时间会保存在当前轮次，并加入上方课表预览与冲突判断；这不会代替学校的正式实验选班。</Text></div>
            {detailExperimentGroups.length > 0 ? detailExperimentGroups.map(project => {
              const selectedId = (experimentSelections[detailClass.class_id] || []).find(id => (
                project.schedules.some(item => String(item.schedule_id) === String(id))
              ));
              return <label className="jwxk-experiment-project" key={project.name}><span><strong>{project.name}</strong><small>{project.schedules.length} 个可选时间</small></span><Select allowClear value={selectedId || undefined} placeholder="选择要预览的实验时间" onChange={value => void updateExperimentSelection(project.name, value)} options={project.schedules.map(item => ({ value: item.schedule_id, label: [item.raw_text || item.week_text, item.location, item.group_name, item.teacher].filter(Boolean).join(' · ') }))} /></label>;
            }) : <Alert type="info" showIcon message="学校标记了实验教学，但暂未提供可选择的实验时间。" />}
          </section>}
        </div>
      );

  const connectionNotice = <>
    {status?.service_auth_state && <ServiceAuthNotice status={status} busy={connectionBusy} onCheck={() => checkConnection()}
      onRelogin={() => checkConnection(true)} onRouteSettings={() => navigate('/course-selection')}
      onLogin={view => view === 'pending' ? serviceLogin.current?.continuePending() : serviceLogin.current?.open(view)} />}
    <ServiceWebVPNLogin ref={serviceLogin} service="jwxk" username={status?.current_user || ''}
      onAuthenticated={() => checkConnection()} onBlocked={() => setStatus(previous => ({
        ...previous, service_auth_state: 'campus_network_blocked',
        message: '校园网环境下学校 WebVPN 不可用，请返回轮次调整选课线路。',
      }))} />
  </>;
  if (!batch && status) return <main className="course-selection-page">
    {connectionNotice}
    {!status.service_auth_state || status.service_authenticated ? <Alert type="error" showIcon message="该轮次不存在或当前账号不可见" /> : null}
    <Button onClick={() => navigate('/course-selection')}>返回轮次</Button>
  </main>;

  return <main className="course-selection-page jwxk-workspace">
    <header className="jwxk-workspace-header"><Button className="jwxk-header-action jwxk-header-back" aria-label="返回选课轮次" icon={<ArrowLeftOutlined />} onClick={() => navigate('/course-selection')}>返回轮次</Button><div><Title level={3}>{batch?.name || '选课工作台'}</Title><Space wrap><Text type="secondary">{batch?.term_name} · {batch?.selection_type || '选课'} · 官方实时数据</Text>{batch?.allow_cross_campus && <Tag color="blue">允许跨校区选课</Tag>}</Space></div><Button className="jwxk-header-action jwxk-header-refresh" aria-label="刷新当前页面和动态人数" icon={<ReloadOutlined />} loading={view === 'catalog' ? capacityRefreshing : view === 'selected' ? selectedRefreshing : tasksRefreshing} onClick={refreshCurrentWorkspace}>{marketDataUpdatedAt ? `刷新 · ${marketDataUpdatedAt.toLocaleTimeString('zh-CN', { hour12: false })}` : '刷新 · 待更新'}</Button></header>
    <Alert type="info" showIcon message="提交后请在“已选结果”中确认最终状态。" />
    {connectionNotice}
    <section className="jwxk-live-schedule" ref={scheduleRef}>
      <div className="jwxk-live-schedule__head">
        <div><Title level={4}>选课课表</Title><Text type="secondary">紧凑显示当前课表与方案候选；空闲节次可直接反查可选课程，也可切换班级、教师和教室课表比较。</Text></div>
      </div>
      <SchedulePreviewControls
        courses={catalogPreviewClasses}
        courseKey={course => course.class_id}
        onCancel={cancelCatalogPreviewFromSchedule}
      />
      {termCode && <TimetablePage
        embedded
        preferredTermCode={termCode}
        initialViewMode="week"
        autoSelectCurrentWeekOnOpen
        overlayCourses={allScheduleOverlay}
        resolveCourseDetail={resolvePreviewDetail}
        presentation="selection"
        externalConflictMap={overlayConflictMap}
        refreshSignal={timetableRefreshSignal}
        onSlotSelect={handleSlotSelect}
        onPersonalCoursesChange={(courses, metadata = {}) => {
          // Ignore the last callback from a previously mounted term. Without
          // this guard, switching rounds can mark the new term as ready using
          // the old term's courses.
          if (!metadata.ready || metadata.termCode !== termCode) return;
          setPersonalCourses(courses);
          setPersonalScheduleReady(true);
        }}
      />}
    </section>
    <div className="jwxk-workspace-tabs"><Segmented block value={view === 'plan' ? 'catalog' : view} onChange={nextView => setView(nextView)} options={[{ label: '选课目录', value: 'catalog' }, { label: '已选结果', value: 'selected' }, { label: '自动任务', value: 'tasks' }]} /></div>
    {view === 'catalog' ? catalog : view === 'selected' ? selectedView : taskView}
    <Modal
      className="jwxk-catalog-detail-modal"
      title={`${detailCourseName} · ${detailClass.teacher || '教师待定'}`}
      open={Boolean(catalogDetail)}
      onCancel={closeCatalogDetail}
      footer={null}
      width={900}
      destroyOnClose
    >
      <Tabs
        activeKey={catalogDetailTab}
        onChange={setCatalogDetailTab}
        items={[
          { key: 'detail', label: '课程详情', children: catalogDetailView },
          {
            key: 'outline',
            label: '课程大纲',
            disabled: !detailCourseCode,
            children: <CourseOutlineDrawer
              embedded
              open={Boolean(catalogDetail) && catalogDetailTab === 'outline'}
              course={{ course_code: detailCourseCode, course_name: detailCourseName }}
            />,
          },
        ]}
      />
    </Modal>
    <Modal
      title="课程筛选"
      open={filterOpen}
      onCancel={() => setFilterOpen(false)}
      okText="应用筛选"
      cancelText="取消"
      onOk={() => {
        const nextFilters = cleanCatalogFilters(filterDraft);
        if (!isGeneralElectiveCategory(nextFilters.courseCategory)) {
          nextFilters.generalElectiveCategory = '';
        }
        setCatalogFilters(nextFilters);
        setWeekday(weekdayDraft);
        setSpecialFilters(specialFiltersDraft);
        setOnlineMode(isHumanitiesElectiveSelectionBatch(batch) ? onlineModeDraft : 'all');
        setFilterOpen(false);
      }}
      footer={(_, { OkBtn, CancelBtn }) => <><Button onClick={() => { setFilterDraft({ ...EMPTY_CATALOG_FILTERS }); setWeekdayDraft('all'); setSpecialFiltersDraft([]); setOnlineModeDraft('all'); }}>重置</Button><CancelBtn /><OkBtn /></>}
    >
      <div className="jwxk-filter-grid">
        <label><span>课程性质</span><Select allowClear value={filterDraft.courseNature || undefined} onChange={value => setFilterDraft(previous => ({ ...previous, courseNature: value || '' }))} options={effectiveFilterOptions.course_natures} placeholder={filterLoading ? '正在加载' : '全部性质'} /></label>
        <label><span>课程类别</span><Select allowClear value={filterDraft.courseCategory || undefined} onChange={value => setFilterDraft(previous => ({ ...previous, courseCategory: value || '', generalElectiveCategory: isGeneralElectiveCategory(value) ? previous.generalElectiveCategory : '' }))} options={effectiveFilterOptions.course_categories} placeholder={filterLoading ? '正在加载' : '全部类别'} /></label>
        {isGeneralElectiveCategory(filterDraft.courseCategory) && <label><span>通识选修课类别</span><Select showSearch allowClear optionFilterProp="label" value={filterDraft.generalElectiveCategory || undefined} onChange={value => setFilterDraft(previous => ({ ...previous, generalElectiveCategory: value || '' }))} options={effectiveFilterOptions.general_elective_categories} placeholder={filterLoading ? '正在加载' : '全部通识类别'} /></label>}
        {isHumanitiesElectiveSelectionBatch(batch) && <label><span>在线课</span><Select value={onlineModeDraft} onChange={setOnlineModeDraft} options={[{ value: 'all', label: '不限' }, { value: 'online', label: '在线式' }, { value: 'offline', label: '线下课' }]} /></label>}
        <label><span>星期</span><Select value={weekdayDraft} onChange={setWeekdayDraft} options={[{ value: 'all', label: '全部星期' }, ...WEEKDAYS.map((label, index) => ({ value: String(index + 1), label: `周${label}` }))]} /></label>
        <label><span>开课单位</span><Select showSearch allowClear optionFilterProp="label" value={filterDraft.department || undefined} onChange={value => setFilterDraft(previous => ({ ...previous, department: value || '' }))} options={effectiveFilterOptions.departments} placeholder={filterLoading ? '正在加载' : '全部单位'} /></label>
        <label><span>开始节次</span><Select allowClear value={filterDraft.startSection || undefined} onChange={value => setFilterDraft(previous => ({ ...previous, startSection: value || '' }))} options={effectiveFilterOptions.sections} placeholder="不限" /></label>
        <label><span>结束节次</span><Select allowClear value={filterDraft.endSection || undefined} onChange={value => setFilterDraft(previous => ({ ...previous, endSection: value || '' }))} options={effectiveFilterOptions.sections} placeholder="不限" /></label>
        <label className="jwxk-filter-grid__wide"><span>特殊筛选</span><Checkbox.Group className="jwxk-special-filter-group" value={specialFiltersDraft} onChange={setSpecialFiltersDraft}>{CATALOG_SPECIAL_FILTER_OPTIONS.map(option => <Checkbox key={option.value} value={option.value}><strong>{option.label}</strong><small>{option.description}</small></Checkbox>)}</Checkbox.Group></label>
      </div>
    </Modal>
    <Modal
      title={`“${planRemoval?.item?.course_name || '该课程'}”已经投放权重`}
      open={Boolean(planRemoval)}
      onCancel={() => { if (!planRemovalAction) setPlanRemoval(null); }}
      closable={!planRemovalAction}
      maskClosable={!planRemovalAction}
      footer={<>
        <Button disabled={Boolean(planRemovalAction)} onClick={() => setPlanRemoval(null)}>取消</Button>
        <Button loading={planRemovalAction === 'only'} disabled={planRemovalAction === 'deselect'} onClick={removePlanItemOnly}>仅移出方案组</Button>
        <Button danger type="primary" loading={planRemovalAction === 'deselect'} disabled={planRemovalAction === 'only'} onClick={removePlanItemAndDeselect}>移出并退选</Button>
      </>}
    >
      <Alert
        type="warning"
        showIcon
        message={`当前已投 ${planRemoval?.selectedRecord?.devoted_weight ?? 0} 点权重，是否同步从官方退选？`}
        description="选择“仅移出方案组”不会撤回官方投权，该课程会自动归入“未分组”；选择“移出并退选”会同时向官方提交退选，成功后更新已选结果、课表和冲突状态。"
      />
    </Modal>
    <Modal title={planAssignment?.existingItem ? '分配方案组' : '加入方案组'} open={!!planAssignment} onCancel={() => setPlanAssignment(null)} onOk={confirmPlanAssignment} okText={planAssignment?.existingItem ? '保存分组' : '加入方案组'} okButtonProps={{ disabled: assignmentGroupId === '__new__' && !newGroupName.trim() }}>
      <div className="jwxk-group-form">
        <Text strong>{planAssignment?.course?.course_name} · {planAssignment?.course?.teacher || '教师待定'}</Text>
        {planAssignment?.duplicateSelection && <Alert
          type="info"
          showIcon
          message={planAssignment.duplicateSelection.selection_record_type === 'volunteered' ? '这门课程当前已经投权' : '这门课程当前已经选中'}
          description={planAssignment?.existingItem ? '本次只调整它所属的方案组，不会再次向官方提交。' : '仍可作为方案候选保存，但手动选课或投权按钮会保持禁用，避免重复提交。'}
        />}
        <label><span>目标方案组</span><Select value={assignmentGroupId} onChange={setAssignmentGroupId} options={[...planGroupConfigs.filter(group => group.group_id !== UNGROUPED_WEIGHT_GROUP_ID).map(group => ({ value: group.group_id, label: `${group.name}（目标 ${group.target_count} 门）` })), { value: '__new__', label: '新建方案组' }]} /></label>
        {assignmentGroupId === '__new__' && <><label><span>方案组名称</span><Input value={newGroupName} onChange={event => setNewGroupName(event.target.value)} placeholder="例如：A 类课程" maxLength={60} /></label><label><span>需要选中</span><InputNumber min={1} max={20} value={newGroupTargetCount} onChange={value => setNewGroupTargetCount(value || 1)} addonAfter="门" /></label></>}
      </div>
    </Modal>
    <Modal
      title="整理未分组已投课程"
      open={weightImportOpen}
      onCancel={() => setWeightImportOpen(false)}
      onOk={confirmWeightImport}
      okText="保存分组"
      okButtonProps={{ disabled: !Object.values(weightImportAssignments).some(Boolean) }}
      width={720}
    >
      <div className="jwxk-group-form">
        <Alert type="info" showIcon message="把未分组课程分别整理到普通方案组" description="每门课程可以选择不同的目标组；暂不选择的课程会继续留在“未分组”。保存后，已绑定目标组的自动策略任务会沿用现有方案同步链路取得这些课程。" />
        {weightImportCandidates.length ? <div className="jwxk-weight-import-list">{weightImportCandidates.map(course => {
          const classId = String(course.class_id || '');
          return <div className="jwxk-weight-import-row" key={classId}>
            <span><strong>{course.course_name || course.course_code || '未命名课程'}</strong><small>{courseCategoryLabel(course)}</small></span>
            <Select
              allowClear
              value={weightImportAssignments[classId] || undefined}
              onChange={value => setWeightImportAssignments(previous => ({ ...previous, [classId]: value || '' }))}
              placeholder="选择目标方案组"
              options={planGroupConfigs.filter(group => group.group_id !== UNGROUPED_WEIGHT_GROUP_ID).map(group => ({ value: group.group_id, label: `${group.name}（目标 ${group.target_count} 门）` }))}
            />
          </div>;
        })}</div> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前没有未分组的已投课程" />}
      </div>
    </Modal>
    <Modal
      title={`追踪空位并换课${vacancySwapTarget ? ` · ${vacancySwapTarget.course_name}` : ''}`}
      open={!!vacancySwapTarget}
      onCancel={() => setVacancySwapTarget(null)}
      onOk={createVacancySwapTask}
      okText="创建追踪组"
      okButtonProps={{ disabled: !vacancyDropIds.length }}
      width={680}
    >
      <div className="jwxk-group-form">
        <Alert type="warning" showIcon message="检测到意向教学班出现空位后，系统会先提交所选课程的退选，再等待官方确认；确认退选后才提交意向课程。期间名额仍可能被其他人抢走，任何结果不明确都会停止并要求人工核验。" />
        <label><span>意向教学班</span><Input value={`${vacancySwapTarget?.course_name || ''} · ${vacancySwapTarget?.teacher || '教师待定'} · ${vacancySwapTarget?.class_number || vacancySwapTarget?.class_id || ''}`} disabled /></label>
        <label><span>出现空位后自动退选</span><Select mode="multiple" value={vacancyDropIds} onChange={setVacancyDropIds} placeholder="选择需要先退掉的已选课程" options={selected.filter(item => (
          item.course_code !== vacancySwapTarget?.course_code
          && (item.operation_allowed ?? isCurrentBatchSelectionRecord(item, '02'))
        )).map(item => ({ value: item.class_id, label: `${item.course_name} · ${item.teacher || '教师待定'}` }))} /></label>
        <Text type="secondary">可以为不同意向课程分别创建多个空位追踪组，它们会作为独立任务同时运行。</Text>
      </div>
    </Modal>
    <Modal
      title="创建自动抢课任务"
      open={selectionSetupOpen}
      className="jwxk-selection-task-modal"
      onCancel={() => setSelectionSetupOpen(false)}
      footer={<>
        <Button onClick={() => setSelectionSetupOpen(false)}>取消</Button>
        <Button type="primary" icon={<RobotOutlined />} disabled={!taskGroupIds.length} onClick={createTask}>创建任务草稿</Button>
      </>}
      width={760}
    >
      <div className="jwxk-group-form">
        <Alert
          type="info"
          showIcon
          message="选择本次自动抢课管理的方案组"
          description={`默认选择全部普通方案组。任务创建后不会访问学校系统，必须在“自动任务”中明确启动。${batch?.begin_time && Date.now() < new Date(batch.begin_time).getTime() ? '在轮次开放前启动会进入 1 秒开场模式；首轮未完成后切换为不少于 15 秒的空位追踪。' : '本轮已经开始，启动后直接使用不少于 15 秒的空位追踪模式。'}`}
        />
        <label>
          <span>参与自动抢课的方案组</span>
          <Checkbox.Group
            className="jwxk-weight-group-picker"
            value={taskGroupIds}
            onChange={setTaskGroupIds}
            options={planGroupConfigs
              .filter(group => group.group_id !== UNGROUPED_WEIGHT_GROUP_ID)
              .map(group => ({
                value: group.group_id,
                label: `${group.name}（目标 ${group.target_count} 门，${plan.filter(item => item.plan_group_id === group.group_id).length} 个候选）`,
              }))}
          />
        </label>
        <div className="jwxk-selection-task-preview-list">
          {planGroups.filter(group => taskGroupIds.includes(group.group_id)).map(group => (
            <section className="jwxk-selection-task-group-preview" key={group.group_id}>
              <div className="jwxk-task-group-summary">
                <span><strong>{group.name}</strong><small>{group.items.length} 项候选</small></span>
                <Tag>目标 {group.target_count} 门</Tag>
                <small>组内严格按意愿值从高到低处理；数据未知、登录恢复、限流或提交待核验时不会降级。</small>
              </div>
              {group.items.map(item => {
                const conflictResult = combinedPlanConflictMap[item.class_id];
                const conflict = selectionTimeConflictStatus(conflictResult);
                const scheduleMissing = conflictResult?.reason === 'course_schedule_missing';
                const typeValid = isRealJwxkTeachingClassType(item.teaching_class_type);
                const participants = selectionParticipantCount(item, batch?.selection_type_code);
                return <div className="jwxk-weight-import-row jwxk-selection-task-course" key={item.class_id}>
                  <span>
                    <strong>{item.course_name || item.course_code}</strong>
                    <small>意愿值 {item.utility || 5} · {item.class_number || item.class_id} · {courseCategoryLabel(item)}</small>
                    <small>{selectionParticipantLabel(item, batch?.selection_type_code)} {participants ?? '-'} / {selectionCapacityLabel(item, batch?.selection_type_code)} {item.capacity ?? '-'}</small>
                  </span>
                  <div className="jwxk-selection-task-course-tags">
                    <Tag color={typeValid ? 'success' : 'error'}>{typeValid ? item.teaching_class_type : '缺少真实提交类型'}</Tag>
                    {item.full && <Tag>已满员</Tag>}
                    {item.eligibility_status === 'unavailable' && <Tag color="error">官方不可选</Tag>}
                    {item.eligibility_status === 'unknown' && <Tag color="warning">可选性待核验</Tag>}
                    {conflict === 'conflict' && <Tag color="error">时间冲突</Tag>}
                    {conflict === 'unknown' && <Tag color="warning">{scheduleMissing ? '未提供上课时间' : '时间待核验'}</Tag>}
                    {courseIsCrossCampus(item) && <Tag color="orange">跨校区</Tag>}
                  </div>
                </div>;
              })}
            </section>
          ))}
        </div>
      </div>
    </Modal>
    <Modal title="为所选方案组配置策略投权" open={weightSetupOpen} onCancel={() => setWeightSetupOpen(false)} footer={<><Button onClick={() => setWeightSetupOpen(false)}>取消</Button><Button loading={weightBuilding} disabled={!taskGroupIds.length} onClick={buildWeightPlan}>生成所选组建议</Button><Button type="primary" icon={<RobotOutlined />} disabled={!taskGroupIds.length} onClick={createWeightStrategyTask}>为所选方案组创建策略投权</Button></>} width={620}>
      <div className="jwxk-group-form">
        <Alert type="info" showIcon message="选择本次策略需要管理的方案组" description="打开时默认选择全部普通方案组，“未分组”不会默认勾选，但可以手动加入本次策略。每个轮次只能运行一个策略投权任务，重复创建时会提示覆盖。任务创建后会绑定所选组；组内课程、目标门数或意愿值变化时，任务自动同步。" />
        <label><span>参与策略的方案组</span><Checkbox.Group className="jwxk-weight-group-picker" value={taskGroupIds} onChange={setTaskGroupIds} options={planGroupConfigs.map(group => ({ value: group.group_id, label: group.group_id === UNGROUPED_WEIGHT_GROUP_ID ? `${group.name}（${plan.filter(item => item.plan_group_id === group.group_id).length} 门已投课程，默认不选）` : `${group.name}（目标 ${group.target_count} 门，${plan.filter(item => item.plan_group_id === group.group_id).length} 个候选）` }))} /></label>
        <label><span>年级人数</span><InputNumber min={1} max={100000} value={gradeSizeDraft} onChange={setGradeSizeDraft} placeholder="默认 5000，用于估计当前轮次整体竞争热度" /></label>
        <Text type="secondary">模型只在所选方案组内满足目标并分配权重。每门课程的 1–10 分意愿值在方案组列表中修改；分数越高表示越重视该课程。</Text>
      </div>
    </Modal>
    <Modal title={weightPlan?.recovery ? '继续未完成的投权方案' : '策略投权建议'} open={!!weightPlan} onCancel={() => setWeightPlan(null)} onOk={applyWeights} okText={weightPlan?.recovery ? '继续核验并完成' : '确认并逐项提交'} width={760}>
      {weightPlan && <>
        <Alert type="info" showIcon
          message={weightPlan.recovery ? `恢复原方案，共 ${weightPlan.used} 点` : `本次可重分配 ${weightPlan.budget} 点，推荐使用 ${weightPlan.used} 点`}
          description={weightPlan.recovery
            ? '继续后先核验已发送步骤，再执行尚未发送的步骤。完成前保留原投权目标；关闭窗口不会取消已提交的操作。'
            : `官方当前剩余 ${weightPlan.official_remaining ?? weightPlan.budget} 点，可撤回并重分配 ${weightPlan.reclaimable_weight || 0} 点。最低投放 ${weightPlan.minimum}，步长 ${weightPlan.step}。需要调整的旧投权先逐门撤回并确认，再按建议值重新投放。概率为未校准的模型代理值，不代表真实录取概率。${weightPlan.approximate ? ' 当前为限时搜索得到的最佳可行解。' : ''}`} />
        {(weightPlan.warnings || []).map(value => <Alert key={value} type="warning" showIcon message={value} />)}
        {weightPlan.recovery && <Button onClick={() => Modal.confirm({
          title: '结束这份未完成的方案？',
          content: '已经确认的投权或撤回会保留，不会自动回退。仍有结果未知的操作时，需要先继续核验才能结束方案。',
          okText: '结束方案', cancelText: '保留方案',
          onOk: async () => {
            try {
              await cancelJwxkWeightApplication(batchCode);
              setWeightPlan(null);
              message.success('方案已结束，可重新生成建议；已确认的学校操作保持不变');
            } catch (error) {
              message.error(error.message || '暂时无法结束方案');
              throw error;
            }
          },
        })}>结束此方案并重新规划</Button>}
        <div className="jwxk-weight-groups">{(weightPlan.groups || []).map(group => <Tag key={group.group_id} color={group.satisfied ? 'success' : 'warning'}>{group.name} {group.selected_count}/{group.target_count}</Tag>)}</div>
        {(weightPlan.courses || []).map(item => <div className="jwxk-weight-row" key={item.class_id || item.course_id}>
          <span><b>{item.course_name || item.name}</b>
            {!weightPlan.recovery && <>
              <small>{item.teacher || '教师待定'} · 意愿 {item.utility} · {item.classification}</small>
              <small>{item.current_participant_label || '已投注人数'} {item.current_participant_count ?? item.weight_participant_count ?? '-'} / 可选容量 {item.current_capacity ?? item.capacity ?? '-'}</small>
              {item.reapply_required && <small>当前已投 {item.current_weight ?? '-'} 点，{item.withdraw_only ? '提交时仅撤回，本次不再投放' : '提交时将先撤回再重投'}</small>}
              <small>{modelForecastText(item) || '终局人数预测待计算'}</small>
              <small>代理值：保守 {(Number(item.scenario_success_rates?.conservative || 0) * 100).toFixed(1)}% · 中性 {(Number(item.scenario_success_rates?.neutral || 0) * 100).toFixed(1)}% · 激进 {(Number(item.scenario_success_rates?.aggressive || 0) * 100).toFixed(1)}%</small>
            </>}
            {item.recommendation_reason && <small>{item.recommendation_reason}</small>}
          </span>
          {item.weight > 0 && !item.already_selected ? <InputNumber disabled={Boolean(weightPlan.recovery)} aria-label={`${item.course_name || item.name}投权`} min={weightPlan.minimum} step={weightPlan.step} max={weightPlan.budget} value={weightPlan.items.find(row => row.class_id === item.class_id)?.weight ?? item.weight} onChange={value => setWeightPlan(previous => { const items = previous.items.map(row => row.class_id === item.class_id ? { ...row, weight: value || previous.minimum } : row); return { ...previous, items, used: items.reduce((sum, row) => sum + Number(row.weight || 0), 0) }; })} /> : <Tag>{item.already_selected ? '已形成最终选课结果' : item.withdraw_only ? '仅撤回原志愿' : '本次不投'}</Tag>}
        </div>)}
      </>}
    </Modal>
  </main>;
};

export default CourseSelectionWorkspacePage;
