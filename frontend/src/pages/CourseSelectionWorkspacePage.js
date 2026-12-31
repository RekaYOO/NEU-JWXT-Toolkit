import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Badge, Button, Card, Checkbox, Descriptions, Empty, Grid, Input, InputNumber, Modal,
  Pagination, Segmented, Select, Space, Spin, Tabs, Tag, Tooltip, Typography, message,
} from 'antd';
import {
  ArrowLeftOutlined, CalendarOutlined, CheckCircleOutlined,
  BookOutlined, DownOutlined,
  DeleteOutlined, EditOutlined, EnvironmentOutlined, PlusOutlined,
  ReloadOutlined, ThunderboltOutlined, UnorderedListOutlined,
  SearchOutlined, SwapOutlined, UserOutlined,
} from '@ant-design/icons';
import { retryDelay, selectionStatusFailure, useRoundTransition, useSelectionLive, useSelectionRecovery, useSelectionVisibility } from './selectionLive';
import SelectionCatalogFilters, {
  CatalogFilterTags, EMPTY_CATALOG_FILTERS, FILTER_LABELS, selectedSpecialFilters, WEEKDAYS,
} from './SelectionCatalogFilters';
import SelectionAutomationSettings from './SelectionAutomationSettings';
import useManualTaskReview from './useManualTaskReview';
import SelectionAutomationTask, { bidEstimate, bidModel, BidStepper, currentRate, groupGoalLabel, rankByChoice, StepButton, WeightEditor, WeightBudget, weightScopeLocked } from './SelectionAutomationTask';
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
  LAST_SECTION,
  sortCatalogByCredits,
  courseHasExperiment,
  createCatalogDisplayLayout,
  extendCatalogDisplayLayout,
  filterAcademicPlanGapsForBatch,
  findExactSelectionClassRecord,
  immediateSelectionConflictMap,
  isCrossCampusCourse,
  isCurrentBatchSelectionRecord,
  occupiesSelectionCourse,
  selectionResultMeta,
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
  selectionMeetingHasReliableTime,
  selectionParticipantCount,
  selectionParticipantLabel,
  selectionTimeConflictStatus,
  selectionTeacher, selectionTimetableMetadata,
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
  selectionConflictRule,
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
const CATALOG_CAPACITY_REFRESH_MS = 30_000;
const TASK_STATUS_REFRESH_MS = 1_000;
const preserveEqualSnapshot = (previous, next) => (
  JSON.stringify(previous) === JSON.stringify(next) ? previous : next
);
const isWeightTask = task => task.task_type === 'weight_strategy' && task.status !== 'cancelled';
const taskOrder = { needs_review: 0, running: 1, waiting: 1, draft: 2, paused: 2, success: 3, failed: 3 };

export const taskStartActionLabel = (task = {}) => {
  const isSwap = task.task_type === 'vacancy_swap';
  const isWeight = task.task_type === 'weight_strategy';
  if (['paused', 'needs_review'].includes(task.status)) {
    return isWeight ? '继续本轮投权' : isSwap ? '继续追踪空位' : '继续抢课任务';
  }
  return isWeight ? '启动本轮投权' : isSwap ? '开始追踪空位' : task.groups?.length > 1 ? '启动所选组' : '启动抢选';
};
export function taskRefreshDelay(tasks, now = Date.now()) {
  let delay = 0;
  for (const task of tasks || []) {
    if (!['running', 'waiting'].includes(task?.status)) continue;
    const waiting = task.weight_status?.next_rebalance_at || task.weight_status?.scheduled_at || task.weight_status?.round_end_at;
    if (task.manual_check_requested_at || (!waiting && !['scheduled', 'waiting_start'].includes(task.execution?.stage_code))) return TASK_STATUS_REFRESH_MS;
    const remaining = Date.parse(task.next_attempt_at) - now;
    if (!(remaining > TASK_STATUS_REFRESH_MS)) return TASK_STATUS_REFRESH_MS;
    delay = Math.min(delay || 2_147_483_647, remaining);
    // 仅刷新可见页面的本地任务快照，跟随其他设备上的暂停和改期。
    if (waiting) delay = Math.min(delay, 5_000);
  }
  return delay;
}
const COURSE_SCOPE_LABELS = {
  ALL: '所有课程', ROUND: '本轮课程', TJKC: '任务推荐班课程',
  FANKC: '培养方案内课', FAWKC: '培养方案外课程', XGKC: '通识选修课',
  CXKC: '重修课程', TYKC: '体育项目', FXKC: '辅修课程', ALLKC: '全校课程查询',
  BYKC: '本研课程', ZYNKC: '专业内课程',
};
const meetingWeeks = item => item.week_text || (item.weeks?.length ? item.weeks.join('、') + '周' : '周次待定');
const meetingTime = item => `周${WEEKDAYS[(item.weekday || 1) - 1] || '-'} · ${item.start_section || '-'}-${item.end_section || '-'}节`;
const classScheduleText = (course, separator = '；') => (course.schedules || []).map(item => (
  meetingWeeks(item) + ' · ' + meetingTime(item)
)).join(separator) || '时间待定';

const courseCategoryLabel = course => (
  course.normalized_course_category
  || course.course_category
  || course.course_categories?.[0]
  || '课程类别待定'
);

const teachingClassTypes = (course, scope) => [course.teaching_class_type, ...(course.source_scopes || []), scope];
const realTeachingClassType = (course = {}, scope = '') => (
  teachingClassTypes(course, scope).find(isRealJwxkTeachingClassType) || ''
);

// 全校课程可查详情。目录聚合范围 ALL、ROUND 不能用于查询具体教学班。
const detailScope = (course, scope) => teachingClassTypes(course, scope)
  .find(type => type === 'ALLKC' || isRealJwxkTeachingClassType(type));

// 详情只补充展示与实验安排，目录保留原来的查询来源、资格和选课状态。
const courseDetailFields = [
  'course_code', 'course_name', 'credits', 'hours', 'department', 'course_nature', 'course_category',
  'normalized_course_category', 'course_categories', 'general_elective_category_code', 'general_elective_category',
  'exam_type_code', 'exam_type', 'score_scale_code', 'score_scale', 'english_name', 'description',
];
const classDetailFields = [
  'class_number', 'teacher', 'teacher_details', 'teacher_titles', 'target_classes', 'teaching_mode',
  'location', 'campus', 'campus_name', 'notice',
  'has_experiment', 'experiment_hours', 'experiment_schedules',
];
const displayFields = (source, fields) => Object.fromEntries(fields.filter(key => {
  const value = source?.[key];
  return value != null && value !== '' && (!Array.isArray(value) || value.length);
}).map(key => [key, source[key]]));

const scheduleDetailFields = detail => ({
  ...selectionTimetableMetadata(detail.course || {}, detail.teaching_class || {}),
  teacher: selectionTeacher(detail.teaching_class || {}),
});

// 目录的课次负责时间核验，详情只给缺少课次的教学班补全可用时间。
function enrichCatalogClass(course, fields, detail) {
  const merged = { ...course, ...fields };
  if (!course.schedules?.some(selectionMeetingHasReliableTime) && detail?.schedules?.some(selectionMeetingHasReliableTime)) {
    merged.schedules = detail.schedules;
    merged.official_schedule = detail.official_schedule || course.official_schedule;
  }
  return merged;
}
function validateTaskCourses(items) {
  const invalid = items.filter(item => !isRealJwxkTeachingClassType(item.teaching_class_type));
  if (!invalid.length) return true;
  message.error('以下课程缺少真实可提交类型：' + invalid.map(item => item.course_name || item.course_code).join('、'));
  return false;
}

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
  credits: course.credits || group.credits,
  group_id: group.group_id,
  course_code: course.course_code,
  course_name: course.course_name,
  class_id: course.class_id,
  class_number: course.class_number,
  teaching_class_type: realTeachingClassType(course, scope),
  teacher: selectionTeacher(course),
  location: course.location,
  campus: course.campus,
  campus_name: course.campus_name,
  course_nature: course.course_nature || group.course_nature,
  exam_type: selectionTimetableMetadata(course, group).assessment_type,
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
    ...selectionTimetableMetadata(meeting, item),
    id: `${idPrefix}-${item.class_id}-${meeting.schedule_id || index}`,
    meeting_id: `${idPrefix}-${item.class_id}-${meeting.schedule_id || index}`,
    source_id: item.class_id,
    course_name: meeting.is_experiment_preview
      ? `${item.course_name} · ${meeting.project_name || '实验'}`
      : item.course_name,
    course_code: item.course_code,
    teaching_class_id: item.class_id,
    teaching_class_type: detailScope(item),
    weekday: Number(meeting.weekday || 0),
    start_section: Number(meeting.start_section || 0),
    end_section: Number(meeting.end_section || meeting.start_section || 0),
    weeks: Array.isArray(meeting.weeks) ? meeting.weeks.map(Number).filter(Number.isFinite) : [],
    recurrence_unknown: Boolean(meeting.recurrence_unknown || !meeting.weeks?.length),
    location: meeting.location || item.location || '',
    campus: meeting.campus_name || item.campus_name || meeting.campus || item.campus || '',
    teachers: [meeting.teacher || selectionTeacher(item)].filter(Boolean),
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

export const selectionRecordsFromResponse = (result, selectionTypeCode = '', previousRecords = []) => {
  const mode = selectionTypeCode || result?.selection_type_code;
  const weight = mode === '04';
  if (result?.selection_type_code && result.selection_type_code !== mode) {
    throw new Error('选课方式已变化，请刷新轮次');
  }
  const missingSelected = !Array.isArray(result?.selected) || result.unavailable_feeds?.includes('selected');
  const missingBids = !Array.isArray(result?.volunteered) || result.unavailable_feeds?.some(feed => feed === 'volunteered' || feed === 'general_volunteered');
  if (weight ? missingBids : missingSelected) {
    throw new Error('学校未完整返回本轮结果，请稍后刷新');
  }
  // 次要名单缺失时，保留上次读到的跨轮课程，仅供查看。
  const records = (type, missing) => missing
    ? previousRecords.filter(item => item.selection_record_type === type).map(readOnlyResult)
    : result[type].map(item => ({ ...item, selection_record_type: type }));
  const confirmed = records('selected', missingSelected);
  const volunteered = records('volunteered', missingBids);
  const mergedByIdentity = new Map();
  for (const item of [...confirmed, ...volunteered]) {
    // 抢选期间两个志愿接口也会返回已选名单的副本。
    if (item.selection_record_type === 'volunteered' && (item.record_selection_type_code === '02'
      || (!weight && item.record_selection_type_code !== '04'))) continue;
    const identity = item.class_id || `${item.course_code}:${item.course_name}`;
    const previous = mergedByIdentity.get(identity);
    if (!previous || (!isCurrentBatchSelectionRecord(previous, mode) && isCurrentBatchSelectionRecord(item, mode))) {
      mergedByIdentity.set(identity, item);
    }
  }
  const merged = [...mergedByIdentity.values()];
  return {
    warning: missingSelected ? '本学期已选名单暂时无法更新，请稍后刷新'
      : missingBids && volunteered.length ? '其他轮次志愿暂时无法更新，请稍后刷新' : '',
    confirmed: confirmed.filter(item => isCurrentBatchSelectionRecord(item, mode)),
    volunteered: volunteered.filter(item => isCurrentBatchSelectionRecord(item, mode)),
    merged,
  };
};

const readOnlyResult = item => ({ ...item, operation_allowed: false, check_original_bid: false });

const canDeselect = (item, batch) => Boolean(item?.class_id && batch)
  && batch.can_enter !== false
  && !['ended', 'not_started', 'unknown'].includes(batch.state)
  && (!batch.need_confirm || batch.confirmed)
  && item.record_batch_relation !== 'other_term'
  && (item.operation_allowed ?? isCurrentBatchSelectionRecord(item, batch.selection_type_code));

const sameResultSource = (a, b) => a && a.course_code === b.course_code && a.record_batch_code === b.record_batch_code
  && a.selection_source === b.selection_source && a.selection_record_type === b.selection_record_type;
const sameResult = (a, b) => sameResultSource(a, b) && a.devoted_weight === b.devoted_weight;
const scores = Array.from({ length: 10 }, (_, index) => index + 1);

const goalFields = group => {
  if (group.target_mode === 'all') return { target_mode: 'all' };
  if (group.target_mode === 'credits') return { target_mode: 'credits', target_credits: group.target_credits };
  return { target_count: group.target_count };
};

function planGroupOption(group, warning) {
  const goal = group.group_id === UNGROUPED_WEIGHT_GROUP_ID ? group.items.length + ' 个候选' : groupGoalLabel(group);
  return {
    value: group.group_id,
    title: group.name + ' · ' + goal,
    label: <span className="jwxk-plan-option"><span>{group.name}</span><span> · {goal}</span>{warning && <strong>冲突</strong>}</span>,
  };
}

const validGoal = group => group.target_mode === 'all' || (group.target_mode === 'credits'
  ? group.target_credits > 0 && group.target_credits <= 1000 && Number.isInteger(group.target_credits * 4)
  : group.target_count > 0 && group.target_count <= 20);

function displayCredits(value, { userTyping, input }) {
  if (userTyping) return input;
  return value == null || value === '' ? '' : String(Number(value));
}

function GroupGoal({ weight, group, onChange }) {
  const mode = group.target_mode || 'count';
  const credits = mode === 'credits';
  const key = credits ? 'target_credits' : 'target_count';
  const label = credits ? '目标学分' : '目标门数';
  const value = group[key];
  const step = credits ? 0.25 : 1;
  const maximum = credits ? 1000 : 20;
  const change = next => onChange({ ...group, [key]: next });
  const move = delta => {
    const round = delta > 0 ? Math.floor : Math.ceil;
    change(round((value || 0) / step) * step + delta);
  };
  return <div className="jwxk-goal">
    {weight && <Segmented block value={mode} options={[
      { value: 'count', label: '按门数' }, { value: 'credits', label: '按学分' }, { value: 'all', label: '全选' },
    ]} onChange={target_mode => onChange({ ...group, target_mode })} />}
    {mode === 'all' ? <Text type="secondary">每门都投，同课号只投一个班。</Text> : <div className="jwxk-goal-value">
      <span>{label}</span>
      <div className="bid-stepper">
        <StepButton label={'减少' + label} delta={value > step && -step} onStep={move}>−</StepButton>
        <InputNumber key={key} aria-label={label} controls={false} min={step} max={maximum}
          inputMode={credits ? 'decimal' : 'numeric'} precision={credits ? undefined : 0} step={step} value={value}
          formatter={credits ? displayCredits : undefined}
          onFocus={event => event.target.select()} onChange={change} />
        <StepButton label={'增加' + label} delta={(!value || value < maximum) && step} onStep={move}>+</StepButton>
      </div>
    </div>}
    {credits && !validGoal(group) && <Text type="danger" role="alert">请输入 0.25 的正整数倍</Text>}
  </div>;
}

function PreferencePicker({ item, compact, disabled, onChange }) {
  const value = Number(item.utility) || 5;
  const label = [item.course_name, item.class_number || item.class_id, '意愿'].join(' ');
  const drag = useRef(null);
  const [offset, setOffset] = useState(0);
  const choose = next => {
    const score = Math.max(1, Math.min(10, Math.round(next)));
    if (!disabled && score !== value) onChange(score);
  };
  if (!compact) return <div className="jwxk-utility" role="radiogroup" aria-label={label}>
    <span>意愿</span>
    {scores.map(score => <label key={score}>
      <input type="radio" name={'utility-' + item.class_id} value={score} checked={value === score}
        disabled={disabled} onChange={() => choose(score)} />
      <span>{score}</span>
    </label>)}
  </div>;

  // 以一格为单位跟手移动，松手只保存一次。纵向滚动由弹窗接管。
  const position = Math.max(1, Math.min(10, value + offset));
  const reset = () => { drag.current = null; setOffset(0); };
  return <div className="preference-row"><span>意愿值</span>
    <div className="preference-wheel" role="slider" tabIndex={disabled ? -1 : 0} aria-label={label}
      aria-disabled={disabled} aria-valuemin={1} aria-valuemax={10} aria-valuenow={Math.round(position)}
      onKeyDown={event => {
        const next = { ArrowLeft: value - 1, ArrowDown: value - 1, ArrowRight: value + 1, ArrowUp: value + 1, Home: 1, End: 10 }[event.key];
        if (next == null) return;
        event.preventDefault();
        choose(next);
      }}
      onPointerDown={event => {
        if (disabled || !event.isPrimary || event.button !== 0) return;
        const box = event.currentTarget.getBoundingClientRect();
        drag.current = { x: event.clientX, left: box.left, step: box.width / 3 };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        if (drag.current && event.isPrimary) setOffset((drag.current.x - event.clientX) / drag.current.step);
      }}
      onLostPointerCapture={reset}
      onPointerUp={event => {
        if (!drag.current || !event.isPrimary) return;
        const { x, left, step } = drag.current;
        const dx = x - event.clientX;
        choose(value + (Math.abs(dx) < 6 ? Math.floor((x - left) / step) - 1 : dx / step));
        reset();
      }}>
      <div aria-hidden="true" style={{ transform: 'translateX(' + (2 - position) * 100 + '%)', transition: offset ? 'none' : undefined }}>
        {scores.map(score => <span key={score} className={score === Math.round(position) ? 'is-current' : ''}>{score}</span>)}
      </div>
    </div>
  </div>;
}

const workspaceTitles = { catalog: '选课目录', selected: '已选结果', tasks: '自动任务' };
const workspaceIcons = { catalog: BookOutlined, selected: CheckCircleOutlined, tasks: ThunderboltOutlined };
const canSwap = item => isCurrentBatchSelectionRecord(item, '02') && item.operation_allowed !== false;

const courseActionProps = (busy, course, adjust = false) => ({
  loading: busy === (adjust ? 'adjust:' : '') + course.class_id,
  disabled: Boolean(busy),
});

function SelectionResults({ listRef, selected, batch, batches, busy, refreshing, error, onAdjust, onDrop, task, showAll, model }) {
  const mode = batch?.selection_type_code;
  const titles = {
    current: mode === '04' ? '本轮权重选课' : '本轮抢选', other: '其他轮次',
    unknown: '未注明轮次', other_term: '其他学期',
  };
  const targets = new Set([
    ...(task?.items || []).map(item => item.class_id),
    ...(task?.swap_groups || []).map(group => group.target?.class_id),
    ...Object.values(task?.group_results || {}).flatMap(group => group.confirmed_class_ids || []),
  ].filter(Boolean));
  const results = selected.map(course => {
    const meta = selectionResultMeta(course, mode);
    const removable = canDeselect(course, batch);
    let weightBatch;
    if (meta.bid && meta.current && removable) weightBatch = batch;
    if (meta.bid && meta.relation === 'other' && (removable || course.check_original_bid)) {
      weightBatch = batches?.find(row => row.code === course.record_batch_code && row.term_code === batch?.term_code
        && row.selection_type_code === '04' && row.can_enter && row.state === 'active' && (!row.need_confirm || row.confirmed));
    }
    return { course, ...meta, removable, weightBatch };
  })
    .filter(row => !task || (row.current && targets.has(row.course.class_id)));
  return <div ref={listRef} className="jwxk-results">
    {task && <header><b>{task.groups?.length === 1 ? task.groups[0].name : task.name} · 任务关联课程</b><Button type="link" onClick={showAll}>显示全部结果</Button></header>}
    {error && <Alert showIcon type="warning" message={error} />}
    {Object.entries(titles).map(([relation, title]) => {
      const rows = results.filter(row => row.relation === relation);
      const primary = relation === 'current';
      if (!primary && !rows.length) return null;
      return <section key={relation} aria-label={title}>
        <header>
          <h3>{title}</h3>
          {(!error || rows.length > 0) && <span>{rows.length} 门</span>}
          {primary && !error && batch?.state === 'active' && <span>{refreshing && !rows.length ? '更新中…' : mode === '04' ? '每 5 秒核对投点' : '每 30 秒更新'}</span>}
          {primary && batch?.state === 'not_started' && <span>尚未开始</span>}
        </header>
        {primary && !rows.length && !error && <div className="jwxk-results-empty">
          {task ? '最新名单中未找到本任务的教学班' : mode === '04' ? '本轮暂无投权记录' : '本轮暂无已选课程'}
        </div>}
        {rows.length > 0 && <div className="jwxk-result-cards">
          {rows.map(({ course, status, market, availability, bid, current, removable, weightBatch }) => (
            <article key={course.class_id || course.course_code} className="jwxk-result-card">
              <div className="jwxk-result-heading">
                <h4>{course.course_name}</h4>
                <span className={bid ? 'is-bid' : ''}>{!bid && <CheckCircleOutlined />}{status}</span>
              </div>
              <div className="jwxk-result-details">
                {(course.teacher || course.location) && <div>
                  {course.teacher ? <UserOutlined /> : <EnvironmentOutlined />}
                  {[course.teacher, course.location].filter(Boolean).join(' · ')}
                </div>}
                <div><CalendarOutlined />{classScheduleText(course, '\n')}</div>
              </div>
              {current && bid ? <div className="jwxk-result-market jwxk-bid-stats">
                <span>投注人数 / 可选容量<strong>{market || '—'}<small>{availability}</small></strong></span>
                <span>{model?.rough ? '粗估成功率' : '预估成功率'}<strong>{model && currentRate(model, course) || '—'}</strong></span>
              </div> : market && <div className="jwxk-result-market">
                <span>{market}</span>
                {availability && <span>{availability}</span>}
              </div>}
              {(removable || weightBatch) && <div className="jwxk-result-actions">
                {weightBatch && <Button {...courseActionProps(busy, course, true)} onClick={() => onAdjust(course, weightBatch)}>调整权重</Button>}
                {removable && <Button danger type="text" {...courseActionProps(busy, course)} onClick={() => onDrop(course)}>
                  {bid ? '撤回志愿' : '退选'}
                </Button>}
              </div>}
            </article>
          ))}
        </div>}
      </section>;
    })}
  </div>;
}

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
  const workArea = useRef(null);
  const positions = useRef({});
  const restoreOffset = useRef(null);
  const scheduleRef = useRef(null);
  const courseCardRefs = useRef(new Map());
  const courseClassRefs = useRef(new Map());
  const focusInProgressRef = useRef(false);
  const capacityRefreshInFlightRef = useRef(false);
  const selectedRequest = useRef(null);
  const nextObservation = useRef(0);
  const tasksRefreshInFlightRef = useRef(false);
  const taskRequest = useRef(0);
  const taskAction = useRef('');
  const catalogDetailGenerationRef = useRef(0);
  const campusDefaultAppliedRef = useRef(false);
  const campusFilterTouchedRef = useRef(false);
  const selectedRef = useRef([]);
  const catalogDisplayLayoutRef = useRef({ signature: '', layout: [] });
  const [status, setStatus] = useState(null);
  const [connectionBusy, setConnectionBusy] = useState(false);
  const serviceLogin = useRef(null);
  const connection = useSelectionRecovery(status, connectionBusy, setStatus, serviceLogin);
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
  const [timeSlot, setTimeSlot] = useState(null);
  const [catalogFilters, setCatalogFilters] = useState(EMPTY_CATALOG_FILTERS);
  const [planGapFilters, setPlanGapFilters] = useState(EMPTY_CATALOG_FILTERS);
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
  const courseAction = useRef('');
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
  const conflictTimer = useRef(null);
  const [selected, setSelected] = useState([]);
  const [selectedUpdatedAt, setSelectedUpdatedAt] = useState(null);
  const lastTaskResults = useRef(null);
  const [marketRefresh, setMarketRefresh] = useState(0);
  const [resultTask, setResultTask] = useState(null);
  const [scheduleFocus, setScheduleFocus] = useState(null);
  const [hideSchedule, setHideSchedule] = useState(false);
  const workTabs = useRef(null);
  const [tasks, setTasks] = useState([]);
  const [tasksRefreshing, setTasksRefreshing] = useState(false);
  const [taskActionLoading, setTaskActionLoading] = useState('');
  const [tasksError, setTasksError] = useState('');
  const [creatingTask, setCreatingTask] = useState(false);
  const [planSaving, setPlanSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [savedPlanVersion, setSavedPlanVersion] = useState(0);
  const [expandedGroupId, setExpandedGroupId] = useState('');
  const [catalogPreviewClasses, setCatalogPreviewClasses] = useState([]);
  const [scheduleDetails, setScheduleDetails] = useState(() => new Map());
  const [personalCourses, setPersonalCourses] = useState([]);
  const [personalScheduleTerm, setPersonalScheduleTerm] = useState('');
  const [timetableRefreshSignal, setTimetableRefreshSignal] = useState(0);
  const [weightPlan, setWeightPlan] = useState(null);
  const [managingPlan, setManagingPlan] = useState(false);
  const screens = Grid.useBreakpoint();
  const widePlan = screens.xl;
  const mobile = !screens.md;
  const [taskFocus, setTaskFocus] = useState('');
  const [choices, setChoices] = useState({});
  const [swapChoices, setSwapChoices] = useState([]);
  const [weightSetup, setWeightSetup] = useState(null);
  const [weightBuilding, setWeightBuilding] = useState(false);
  const [gradeSizeDraft, setGradeSizeDraft] = useState(5000);
  const [weightLimit, setWeightLimit] = useState(null);
  const [focusedGroupId, setFocusedGroupId] = useState('');
  const [selectedRefreshing, setSelectedRefreshing] = useState(false);
  const [planAssignment, setPlanAssignment] = useState(null);
  const [assignmentGroupId, setAssignmentGroupId] = useState('');
  const [newGroupName, setNewGroupName] = useState('');
  const [newGoal, setNewGoal] = useState({ target_count: 1, target_credits: 2 });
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
  const [rosterVerified, setRosterVerified] = useState(false);
  const [weightPreview, setWeightPreview] = useState(null);
  const [selectedError, setSelectedError] = useState('');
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
  const batch = remoteBatch || (localBatch?.code && localBatch.code !== batchCode ? null : localBatch);
  const weightRound = batch?.selection_type_code === '04';
  const taskRoot = useRef(null);
  const planPanel = useRef(null);
  const panelRows = useSelectionVisibility(planPanel, !groupEditor && (widePlan || managingPlan) && view + batchCode,
    activePlanGroupId + ':' + plan.map(row => row.class_id).join(','));
  const panelVisible = Boolean(panelRows?.size);
  const editingWeights = weightRound && !!(weightPlan || weightBuilding);
  const taskVisible = useSelectionVisibility(taskRoot, view === 'tasks' && batch?.code);
  const listRef = useRef(null);
  const listVisible = useSelectionVisibility(listRef, batch && view !== 'tasks' && (view === 'catalog' || selectedLoaded || selectedError) && batchCode + view);
  // 没有可见性观察器时保留当前子页选中态，不能把课表当成始终可见。
  const trackSchedule = mobile && !hideSchedule && typeof IntersectionObserver !== 'undefined' && batch?.code;
  const onSchedule = useSelectionVisibility(scheduleRef, trackSchedule, '', '-104px 0px 0px');
  const tabsVisible = useSelectionVisibility(workTabs, weightRound && batchCode);
  useRoundTransition(remoteBatch, status, Boolean(taskVisible || listVisible || tabsVisible), setStatus);
  const weightTask = weightRound && tasks.find(isWeightTask);
  const watchingWeights = weightRound && batch.state === 'active' && Boolean(taskVisible && weightTask || listVisible && view === 'selected' || panelVisible);
  const previewTask = taskVisible && watchingWeights && weightTask && !weightTask.weight_status?.recommendation?.length
    && !weightTask.weight_application && !weightTask.weight_scan_job && !weightScopeLocked(weightTask)
    && ['waiting', 'paused', 'running', 'draft'].includes(weightTask.status) ? weightTask.task_id : '';
  const previewRevision = previewTask && weightTask.revision;
  const bids = useMemo(() => selected.filter(row => row.selection_record_type === 'volunteered'
    && isCurrentBatchSelectionRecord(row, batch?.selection_type_code)), [selected, batch?.selection_type_code]);
  const pointsSpent = bids.reduce((sum, row) => sum + Number(row.devoted_weight || 0), 0);
  const budgetSnapshot = useSelectionLive(tabsVisible || watchingWeights ? batch : null, marketRefresh + ':' + pointsSpent);
  const model = rosterVerified && bidModel(budgetSnapshot, pointsSpent, weightTask?.grade_size);
  const liveWeights = weightRound && batch.state === 'active' && {
    bids: rosterVerified && bids.every(row => row.devoted_weight > 0) ? bids : null,
    model, remaining: budgetSnapshot?.remaining,
    preview: weightPreview,
  };
  const supportsOnlineFilter = isHumanitiesElectiveSelectionBatch(batch);
  useEffect(() => {
    if (!supportsOnlineFilter && catalogFilters.onlineMode) {
      setCatalogFilters(previous => ({ ...previous, onlineMode: '' }));
    }
  }, [supportsOnlineFilter, catalogFilters.onlineMode]);
  useEffect(() => {
    if (widePlan) setManagingPlan(false);
  }, [widePlan]);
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
  const personalScheduleReady = Boolean(termCode) && termCode === personalScheduleTerm;
  const reviewTasks = useManualTaskReview(termCode, batchCode, status?.batches);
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
      // 编辑区保留方案原序，连续调分时仅重排任务预览和执行顺序。
      editorItems: group.items,
      items: [...group.items].sort(rankByChoice),
    }));
  }, [plan, planGroupConfigs]);
  const activePlanGroup = useMemo(
    () => planGroups.find(group => group.group_id === activePlanGroupId) || planGroups[0] || null,
    [activePlanGroupId, planGroups],
  );
  const panelQuotes = useSelectionLive(editingWeights ? null : batch, marketRefresh,
    (activePlanGroup?.items || []).filter(item => panelRows?.has(item.class_id)));
  useLayoutEffect(() => {
    const panel = planPanel.current;
    const body = panel?.closest('.ant-modal-body');
    if (body) body.scrollTop = 0;
    const aside = panel?.closest('.jwxk-plan-aside');
    if (aside && aside.scrollTop > panel.offsetTop) aside.scrollTop = panel.offsetTop;
  }, [activePlanGroup?.group_id]);
  useEffect(() => {
    if (!planGroups.length) {
      setActivePlanGroupId('');
      return;
    }
    if (!planGroups.some(group => group.group_id === activePlanGroupId)) {
      setActivePlanGroupId(planGroups[0].group_id);
    }
  }, [activePlanGroupId, planGroups]);
  const occupied = useMemo(() => selected.filter(item => occupiesSelectionCourse(item, batch?.selection_type_code)),
    [batch?.selection_type_code, selected]);
  const selectedByCourseCode = useMemo(() => new Map(occupied.filter(item => item.course_code)
    .map(item => [String(item.course_code).toUpperCase(), item])), [occupied]);
  const selectedByClassId = useMemo(() => new Map(occupied.filter(item => item.class_id)
    .map(item => [String(item.class_id), item])), [occupied]);
  const [volunteeredCourseCodes, volunteeredClassIds] = useMemo(() => {
    return [new Set(bids.map(item => String(item.course_code || '').trim().toUpperCase()).filter(Boolean)),
      new Set(bids.map(item => String(item.class_id || '').trim()).filter(Boolean))];
  }, [bids]);
  const selectedScheduleOverlay = useMemo(() => selected.flatMap(item => {
    const { relation, bid } = selectionResultMeta(item, batch?.selection_type_code);
    if (relation !== 'current' && (relation !== 'other' || bid || item.record_term_code && item.record_term_code !== termCode)) return [];
    const candidate = plan.find(row => row.class_id === item.class_id);
    return scheduleOverlayForCourse({
      ...item,
      ...selectionTimetableMetadata(item, candidate),
      teacher: selectionTeacher(item) || candidate?.teacher,
      schedules: item.schedules?.length ? item.schedules : candidate?.schedules,
      experiment_schedules: candidate?.experiment_schedules || item.experiment_schedules || [],
      selected_experiment_schedule_ids: experimentSelections[item.class_id] || [],
    }, relation === 'other' ? 'other' : bid ? 'pending' : 'selected', 'jwxk-selected', batch?.selection_type_code);
  }), [selected, batch?.selection_type_code, termCode, plan, experimentSelections]);
  const planScheduleOverlay = useMemo(() => plan
    .filter(item => !selectedScheduleOverlay.some(course => course.source_id === item.class_id))
    .flatMap(item => scheduleOverlayForCourse({
      ...item,
      selected_experiment_schedule_ids: experimentSelections[item.class_id] || [],
    }, 'candidate', 'jwxk-plan', batch?.selection_type_code)),
  [batch?.selection_type_code, experimentSelections, plan, selectedScheduleOverlay]);
  const catalogCourses = useMemo(() => groups.flatMap(group => (
    (group.classes || []).map(course => ({
      ...course,
      ...selectionTimetableMetadata(course, group),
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
  const catalogBaseline = useMemo(() => [...personalCourses, ...selectedScheduleOverlay, ...planScheduleOverlay]
    .filter(meeting => !meeting.term_code || meeting.term_code === termCode),
  [personalCourses, selectedScheduleOverlay, planScheduleOverlay, termCode]);
  // 只以课次变化触发重新分页。余量刷新和意愿调分不应让用户跳回第一页。
  const timeCheck = useMemo(() => availability === 'time_clear' && personalScheduleReady ? JSON.stringify({
    term_code: termCode,
    occupied: catalogBaseline.map(meeting => ({
      course_code: meeting.course_code, course_name: meeting.course_name, weekday: Number(meeting.weekday),
      start_section: Number(meeting.start_section), end_section: Number(meeting.end_section),
      weeks: selectionMeetingHasReliableTime(meeting) ? meeting.weeks.map(Number) : [],
    })),
    experiments: experimentSelections,
  }) : '', [availability, personalScheduleReady, termCode, catalogBaseline, experimentSelections]);
  const catalogMeetingConflictMap = useMemo(
    () => immediateSelectionConflictMap(
      catalogBaseline,
      catalogScheduleOverlay,
    ),
    [catalogScheduleOverlay, catalogBaseline],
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
  const catalogDisplaySignature = useMemo(() => JSON.stringify({
    batchCode, page, keyword, scope, availability, timeSlot, filters: effectiveCatalogFilters,
  }), [availability, batchCode, effectiveCatalogFilters, keyword, page, scope, timeSlot]);
  const visibleGroups = useMemo(() => {
    const filters = effectiveCatalogFilters;
    const onlineFilteredGroups = supportsOnlineFilter ? filterCatalogGroupsByOnlineMode(groups, filters.onlineMode) : groups;
    const currentlyMatching = catalogGroupsForDisplay(onlineFilteredGroups, {
      conflictMap: catalogClassConflictMap,
      availability, weekday: filters.weekday || 'all', examType: filters.examType,
      specialFilters: selectedSpecialFilters(filters),
    });
    const previousLayout = catalogDisplayLayoutRef.current;
    const layout = previousLayout.signature === catalogDisplaySignature
      ? extendCatalogDisplayLayout(previousLayout.layout, currentlyMatching)
      : createCatalogDisplayLayout(currentlyMatching);
    catalogDisplayLayoutRef.current = { signature: catalogDisplaySignature, layout };
    // 排序可沿用上次的顺序，课次或方案变化后已冲突的班不能被旧布局重新放回。
    const displayed = availability === 'time_clear' ? currentlyMatching : onlineFilteredGroups;
    return sortCatalogByCredits(applyCatalogDisplayLayout(displayed, layout), filters.creditOrder);
  }, [availability, supportsOnlineFilter, catalogDisplaySignature, groups, effectiveCatalogFilters, catalogClassConflictMap]);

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
    filters = effectiveCatalogFilters,
    options = {},
  ) => {
    const silent = Boolean(options.silent);
    const skipLocal = Boolean(options.skipLocal);
    if (availability === 'time_clear' && !timeCheck && !focusInProgressRef.current) return [];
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
      const safeScope = /^[A-Z0-9_]+$/.test(String(targetScope || '')) ? String(targetScope) : 'ALL';
      const safeCampus = String(filters.campus || '').trim();
      const safeTimeSlot = targetTimeSlot
        && Number(targetTimeSlot.weekday) >= 1 && Number(targetTimeSlot.weekday) <= 7
        && Number(targetTimeSlot.section) >= 1 && Number(targetTimeSlot.section) <= LAST_SECTION
        ? { weekday: Number(targetTimeSlot.weekday), section: Number(targetTimeSlot.section) }
        : null;
      const remoteFilters = {
        ...(filters.weekday ? { SKXQ: filters.weekday } : {}),
        ...catalogAvailabilityRemoteFilters(focusInProgressRef.current ? 'all' : remoteAvailability),
        ...(filters.courseNature ? { KCXZ: filters.courseNature } : {}),
        ...(filters.courseCategory ? { KCLB: filters.courseCategory } : {}),
        ...(filters.generalElectiveCategory ? { XGXKLB: filters.generalElectiveCategory } : {}),
        ...(filters.department ? { KKDW: filters.department } : {}),
        ...(filters.startSection ? { KSJC: filters.startSection } : {}),
        ...(filters.endSection ? { JSJC: filters.endSection } : {}),
      };
      const payload = {
        batch_code: batchCode, page_number: targetPage, page_size: 20,
        keyword: String(targetKeyword || '').trim(), scope: safeScope, campus: safeCampus,
        order_by: '', filters: remoteFilters, time_slot: safeTimeSlot,
        online_mode: (supportsOnlineFilter && filters.onlineMode) || 'all',
        exam_type: filters.examType, credit_order: filters.creditOrder,
        special_filters: selectedSpecialFilters(filters),
        ...(timeCheck && !focusInProgressRef.current ? { time_check: JSON.parse(timeCheck) } : {}),
      };
      const requiresFullRange = payload.time_check || payload.online_mode !== 'all' || payload.exam_type
        || payload.credit_order || payload.special_filters.length;
      const applyResult = result => {
        const nextGroups = result.groups || [];
        setGroups(previous => {
          if (!silent) return nextGroups;
          const merged = mergeCatalogRefreshPreservingOrder(previous, nextGroups);
          // 课程可能因周次或学分修订移到另一页，保留核验结果时也要遵循新的分页边界。
          return requiresFullRange ? applyCatalogDisplayLayout(merged, createCatalogDisplayLayout(nextGroups)) : merged;
        });
        setTotal(result.total || 0); setPage(targetPage);
        setScope(result.scope || targetScope);
        if (result.scope_options?.length) setScopeOptions(result.scope_options);
        return nextGroups;
      };
      if (!silent && !skipLocal) {
        try {
          const localResult = await searchJwxkCatalog({ ...payload, local_only: true });
          if (generation !== requestGeneration.current) return [];
          const canUseLocalCatalog = localResult.cache_hit && (localResult.catalog_complete || !requiresFullRange);
          if (canUseLocalCatalog) {
            const localGroups = applyResult(localResult);
            setLoading(false);
            window.setTimeout(() => {
              if (generation === requestGeneration.current) {
                void loadCatalog(
                  targetPage, targetKeyword, targetScope, targetTimeSlot,
                  filters, { silent: true, skipLocal: true, verifyEligibility: true },
                );
              }
            }, 0);
            return localGroups;
          }
        } catch (_error) {
          // 本地目录不可用时继续读取学校数据；首屏行为与首次使用保持兼容。
        }
      }
      // 本地命中只省去加载动画。随后核验目录和资格仍属于同一次前台查询。
      const requestConfig = silent && !options.verifyEligibility ? { skipAuthRedirect: true } : {};
      const result = await searchJwxkCatalog({ ...payload, local_only: false }, requestConfig);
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
        const eligibility = await fetchEligibility(classIds, requestConfig);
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

  const refreshCatalog = () => loadCatalog(page, keyword, scope, timeSlot, effectiveCatalogFilters, { skipLocal: true });

  const commitSelectedRecords = useCallback((records, mode = batch?.selection_type_code) => {
    selectedRequest.current = null;
    setSelectedRefreshing(false);
    selectedRef.current = records;
    setSelected(records);
    const selectedRecords = records.filter(item => occupiesSelectionCourse(item, mode));
    setGroups(previous => patchCatalogSelection(previous, {}, { selectedRecords }));
  }, [batch?.selection_type_code]);

  const removeSelectedCourseLocally = course => {
    const nextSelected = removeSelectionRecord(selectedRef.current, course);
    commitSelectedRecords(nextSelected);
    setPersonalCourses(previous => removeSelectionRecord(previous, course));
    setConflicts(previous => removeCourseFromSelectionConflictMap(previous, course));
  };

  const upsertSelectedCourseLocally = record => {
    const nextSelected = upsertSelectionRecord(selectedRef.current, record);
    commitSelectedRecords(nextSelected);
  };

  const loadSelected = useCallback(async ({ silent = false, propagateError = false, includeMarket = false, force = false, observe = false, previewTask } = {}) => {
    if (courseAction.current === 'applying') return null;
    if (includeMarket && selectedRequest.current?.includeMarket && !force) return null;
    // 名单快读、人数补查与写后刷新共用请求序列，只有最后一次读取可更新状态。
    selectedRequest.current?.controller.abort();
    const request = { includeMarket, controller: new AbortController() };
    selectedRequest.current = request;
    setSelectedRefreshing(true);
    try {
      const result = await getJwxkSelected(
        batchCode,
        { ...(silent ? { skipAuthRedirect: true } : {}), includeMarket, observe, previewTask, signal: request.controller.signal },
      );
      if (request !== selectedRequest.current) return null;
      const mode = batch?.selection_type_code || result?.selection_type_code;
      if (result?.term_code && batch?.term_code && result.term_code !== batch.term_code) throw new Error('学期已变化');
      const { merged, warning } = selectionRecordsFromResponse(result, mode, selectedRef.current);
      nextObservation.current = 0;
      for (const row of merged) {
        const previous = findExactSelectionClassRecord(selectedRef.current, row);
        if (!sameResultSource(previous, row) || previous.record_term_code !== row.record_term_code
          || previous.current_batch_record !== row.current_batch_record) continue;
        // 快读名单可能只含 0/0 占位。点数和操作资格只用当前响应。
        const placeholder = !includeMarket && !row.capacity && !row.total_capacity && !row.selected_count && !row.weight_participant_count;
        for (const key of ['capacity', 'total_capacity', 'selected_count', 'weight_participant_count']) {
          if (placeholder || row[key] == null) row[key] = previous[key] ?? row[key];
        }
        for (const key of ['teacher', 'location']) {
          if (!row[key]) row[key] = previous[key];
        }
      }
      commitSelectedRecords(merged, mode);
      if (previewTask) setWeightPreview(result.weight_preview || null);
      setSelectedLoaded(true);
      setRosterVerified(!warning);
      const partial = includeMarket && result.market_complete === false;
      setSelectedError(warning || (partial ? '部分课程人数未能更新，显示名单中的人数' : ''));
      if (includeMarket) setSelectedUpdatedAt(!warning && !partial ? new Date() : null);
      return merged;
    } catch (error) {
      if (request !== selectedRequest.current) return null;
      nextObservation.current = Date.now() + retryDelay(error);
      setRosterVerified(false);
      selectedRequest.current = null;
      setSelectedRefreshing(false);
      setSelectedUpdatedAt(null);
      const retained = selectedRef.current.map(readOnlyResult);
      selectedRef.current = retained;
      setSelected(retained);
      setSelectedError(retained.length ? '名单更新失败，上次结果仅供查看，请刷新核验' : '结果更新失败，请刷新核验');
      if (propagateError) throw error;
      return null;
    }
  }, [batchCode, batch?.selection_type_code, batch?.term_code, commitSelectedRecords]);

  const refreshSelectionSnapshotInBackground = (delay = 0) => {
    const generation = workspaceGeneration.current;
    window.setTimeout(async () => {
      if (generation !== workspaceGeneration.current) return;
      if (weightRound && !(await loadSelected({ silent: true }))) return;
      if (generation !== workspaceGeneration.current) return;
      await loadSelected({ silent: true, includeMarket: true, force: true });
      if (generation === workspaceGeneration.current) setTimetableRefreshSignal(value => value + 1);
    }, delay);
  };

  const verifyDeselectedCourse = async (course, { optimisticRemoved = false } = {}) => {
    const generation = workspaceGeneration.current;
    const snapshotBeforeCheck = selectedRef.current;
    const superseded = () => generation !== workspaceGeneration.current
      || selectedRef.current !== snapshotBeforeCheck || Boolean(selectedRequest.current);
    setPendingVerificationClassIds(previous => [...new Set([...previous, course.class_id])]);
    try {
      let matched = null;
      let lastError = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await new Promise(resolve => window.setTimeout(resolve, attempt === 0 ? 250 : 1200));
        if (superseded()) return;
        try {
          const result = await getJwxkSelected(batchCode, {
            includeMarket: false, skipAuthRedirect: true,
          });
          const snapshot = selectionRecordsFromResponse(result, batch?.selection_type_code);
          if (snapshot.warning || result.unavailable_feeds?.some(feed => feed !== 'withdrawal')) throw new Error('名单不完整');
          if (superseded()) return;
          matched = findExactSelectionClassRecord(snapshot.merged, course);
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
      if (superseded()) return;
      if (lastError) {
        message.warning('退选待核验，请刷新已选结果');
      } else if (matched) {
        if (optimisticRemoved) {
          upsertSelectedCourseLocally(matched);
          message.warning(`学校仍显示已选“${course.course_name}”`);
        } else {
          message.info(`学校正在处理“${course.course_name}”的退选`);
        }
      }
    } finally {
      if (generation === workspaceGeneration.current) {
        setPendingVerificationClassIds(previous => previous.filter(value => value !== course.class_id));
      }
    }
  };

  const loadTasks = useCallback(async ({ silent = false } = {}) => {
    if (taskAction.current || (silent && tasksRefreshInFlightRef.current)) return;
    const generation = workspaceGeneration.current;
    const request = ++taskRequest.current;
    const current = () => generation === workspaceGeneration.current && request === taskRequest.current;
    tasksRefreshInFlightRef.current = true;
    if (!silent) setTasksRefreshing(true);
    try {
      const result = await listJwxkAutomationTasks(batchCode);
      if (current()) {
        const next = result.tasks || [];
        setTasks(previous => preserveEqualSnapshot(previous, next));
        // 任务列表是本地快照。只有学校核实选退变化时才联动已选结果和个人课表。
        const outcomes = new Map(next.map(task => {
          const confirmed = task.results?.filter(row => row.state === 'confirmed').pop();
          const classes = Object.values(task.group_results || {}).flatMap(row => row.confirmed_class_ids || []);
          const adjusted = task.weight_status?.last_adjusted_at;
          return [task.task_id, confirmed || classes.length || adjusted ? JSON.stringify([confirmed?.at, classes, adjusted]) : ''];
        }));
        const prior = lastTaskResults.current;
        lastTaskResults.current = outcomes;
        if (prior && next.some(({ task_id }) => outcomes.get(task_id) && outcomes.get(task_id) !== prior.get(task_id))) {
          loadSelected({ silent: true });
          setTimetableRefreshSignal(value => value + 1);
        }
        setTasksError('');
        return next;
      }
    } catch (error) {
      if (current()) setTasksError(error.message || '任务状态更新失败');
    } finally {
      if (current()) {
        tasksRefreshInFlightRef.current = false;
        setTasksRefreshing(false);
      }
    }
  }, [batchCode, loadSelected]);

  const runTaskAction = async (task, action, value) => {
    if (taskAction.current || task.batch_code !== batchCode) return;
    if (action === 'start' && isWeightTask(task) && !value && !weightScopeLocked(task)) {
      const groups = task.groups.map(group => ({ ...group, items: task.items.filter(item => item.plan_group_id === group.group_id) }));
      setTaskGroupIds(groups.filter(group => group.items.length && (!task.active_weight_group_ids || task.active_weight_group_ids.includes(group.group_id)))
        .map(group => group.group_id));
      setWeightLimit(task.weight_limit || null);
      setWeightSetup({ task, groups });
      return;
    }
    const generation = workspaceGeneration.current;
    const actionKey = task.task_id + ':' + action;
    taskAction.current = actionKey;
    ++taskRequest.current;
    tasksRefreshInFlightRef.current = false;
    setTasksRefreshing(false);
    setTaskActionLoading(actionKey);
    try {
      if (action === 'start') {
        const saved = await planSaveQueue.current;
        if (generation !== workspaceGeneration.current) return;
        if (saved === false && task.task_type !== 'vacancy_swap') return message.error('方案保存失败，请核对已保存的候选后再启动');
      }
      const options = action === 'policy' ? { revision: task.revision, selection_policy: value }
        : value ? { revision: task.revision, group_ids: value,
          ...((weightLimit || 0) !== (task.weight_limit || 0) && { weight_limit: weightLimit || 0 }) }
        : action === 'start' && task.selection_policy === 'upgrade' ? { confirm_upgrade_revision: task.revision } : {};
      const updated = await actionJwxkAutomationTask(task.task_id, action, options);
      if (generation !== workspaceGeneration.current) return;
      setTasks(previous => action === 'cancel'
        ? previous.filter(item => item.task_id !== task.task_id)
        : previous.map(item => item.task_id === task.task_id ? updated : item));
      if (action === 'start') {
        setWeightSetup(null);
        message.success('任务已启动', 1);
      }
      if (action === 'pause') message.success('任务已暂停', 1);
      if (action === 'check_now') message.success('已请求检查，按学校允许的间隔执行');
    } catch (error) {
      if (generation === workspaceGeneration.current) {
        if (error.response?.status === 409) setWeightSetup(null);
        message.error(error.message || (action === 'start' ? '启动结果待确认，请查看任务状态' : '更新自动任务失败'));
      }
    } finally {
      if (generation === workspaceGeneration.current) {
        taskAction.current = '';
        setTaskActionLoading('');
        loadTasks({ silent: true });
      }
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
    nextObservation.current = 0;
    lastTaskResults.current = null;
    setResultTask(null);
    setScheduleFocus(null);
    setHideSchedule(false);
    positions.current = {};
    restoreOffset.current = null;
    setTasks([]);
    setTasksRefreshing(false);
    setTaskActionLoading('');
    ++taskRequest.current;
    taskAction.current = '';
    setTasksError('');
    setCreatingTask(false);
    tasksRefreshInFlightRef.current = false;
    setGroups([]);
    setCatalogError('');
    setCapacityRefreshing(false);
    setMarketDataUpdatedAt(null);
    setPendingVerificationClassIds([]);
    capacityRefreshInFlightRef.current = false;
    selectedRequest.current = null;
    setSelectedUpdatedAt(null);
    courseAction.current = '';
    setActionLoading('');
    setFilterOptions(null);
    setFilterLoading(false);
    filterOptionsPromiseRef.current = null;
    campusDefaultAppliedRef.current = false;
    campusFilterTouchedRef.current = false;
    setCatalogFilters(EMPTY_CATALOG_FILTERS);
    setPlanGapFilters(EMPTY_CATALOG_FILTERS);
    setTotal(0);
    setPage(1);
    setExpandedGroupId('');
    catalogDisplayLayoutRef.current = { signature: '', layout: [] };
    setCatalogPreviewClasses([]);
    setScheduleDetails(new Map());
    setConflicts({});
    setConflictPreviewState({ status: 'idle', message: '' });
    setPersonalCourses([]);
    setPersonalScheduleTerm('');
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
    setRosterVerified(false);
    setWeightPreview(null);
    setSelectedError('');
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
    setManagingPlan(false);
    setTaskFocus('');
    setChoices({});
    setSwapChoices([]);
    setWeightSetup(null);
    setWeightBuilding(false);
    setGradeSizeDraft(null);
    setFocusedGroupId('');
    setSelectedRefreshing(false);
    planSaveQueue.current = Promise.resolve();
    setPlanSaving(false);
    setSaveFailed(false);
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
    }).catch(error => {
      if (generation === workspaceGeneration.current) setStatus(selectionStatusFailure(error));
    });
    loadSelected({ silent: true });
    return () => {
      if (workspaceGeneration.current === generation) {
        ++workspaceGeneration.current;
        ++requestGeneration.current;
        selectedRequest.current?.controller.abort();
        selectedRequest.current = null;
      }
    };
  }, [batchCode]);

  const previousConnection = useRef(null);
  useEffect(() => {
    const recovering = previousConnection.current === false;
    previousConnection.current = status?.service_authenticated;
    if (!remoteBatch) return;
    const options = batchScopeOptions(remoteBatch);
    if (options.length > 2) setScopeOptions(options);
    if (!recovering || !status.service_authenticated) return;
    if (selectedError) void loadSelected({ silent: true, includeMarket: view === 'selected' });
    if (catalogError) void refreshCatalog();
  }, [remoteBatch, status?.service_authenticated]);

  const defaultCampus = String(status?.current_campus || '').trim();
  useEffect(() => {
    const homeCampus = defaultCampus;
    if (!homeCampus || campusDefaultAppliedRef.current || campusFilterTouchedRef.current) return;
    campusDefaultAppliedRef.current = true;
    setCatalogFilters(previous => previous.campus
      ? previous
      : { ...previous, campus: homeCampus });
  }, [batchCode, defaultCampus]);

  useEffect(() => {
    if (focusInProgressRef.current) return undefined;
    const timer = window.setTimeout(() => {
      loadCatalog();
    }, 80);
    return () => window.clearTimeout(timer);
  }, [batchCode, effectiveCatalogFilters, keyword, supportsOnlineFilter, remoteAvailability, scope, timeSlot, timeCheck]);

  useEffect(() => {
    if (!listVisible || batch?.state !== 'active' || view !== 'catalog' || loading) return undefined;
    const refreshCapacity = () => {
      if (document.visibilityState !== 'visible') return;
      loadCatalog(
        page, keyword, scope, timeSlot, effectiveCatalogFilters,
        { silent: true },
      );
    };
    if (marketDataUpdatedAt && Date.now() - marketDataUpdatedAt >= CATALOG_CAPACITY_REFRESH_MS) refreshCapacity();
    const timer = window.setInterval(refreshCapacity, CATALOG_CAPACITY_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [batch, listVisible, effectiveCatalogFilters, keyword, loading, page, remoteAvailability, scope, timeSlot, timeCheck, view]);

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

  useEffect(() => {
    if (taskVisible || (view === 'catalog' && planLoaded)) loadTasks();
  }, [view, taskVisible, loadTasks, savedPlanVersion, planLoaded]);

  useEffect(() => {
    if (!taskVisible && !(view === 'catalog' && listVisible)) return undefined;
    const refresh = () => loadTasks({ silent: true });
    let timer;
    const schedule = () => {
      const delay = taskRefreshDelay(tasks);
      if (delay) timer = window.setTimeout(() => {
        refresh();
        schedule();
      }, delay);
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [loadTasks, tasks, view, taskVisible, listVisible]);

  useEffect(() => {
    if (editingWeights || pendingVerificationClassIds.length || !watchingWeights && !(listVisible && view === 'selected')) return undefined;
    // 重新进入时先取名单，旧人数请求即使晚返回也不能覆盖新名单。
    let visible = true;
    const refresh = () => loadSelected({ silent: true, includeMarket: true });
    const active = batch?.state === 'active';
    loadSelected({ silent: true, previewTask }).then(records => {
      if (visible && active && records && view === 'selected') refresh();
    });
    let tick = 0;
    const timer = active && window.setInterval(() => {
      if (document.hidden || selectedRequest.current || courseAction.current || Date.now() < nextObservation.current) return;
      if (watchingWeights && (view !== 'selected' || ++tick % 3)) loadSelected({ silent: true, observe: true });
      else refresh();
    }, watchingWeights ? 5000 : CATALOG_CAPACITY_REFRESH_MS);
    return () => {
      visible = false;
      if (timer) window.clearInterval(timer);
    };
  }, [batch?.state, view, listVisible, watchingWeights, loadSelected, pendingVerificationClassIds.length, previewTask, previewRevision, editingWeights]);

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
    const queued = operation.then(() => true, () => false);
    planSaveQueue.current = queued;
    setPlanSaving(true);
    try {
      await operation;
      if (queued === planSaveQueue.current) {
        if (saveFailed) message.destroy('jwxk-plan-save');
        setSaveFailed(false);
        setSavedPlanVersion(value => value + 1);
      }
      return true;
    } catch (error) {
      if (queued === planSaveQueue.current) {
        setSaveFailed(true);
        message.error({ key: 'jwxk-plan-save', content: error.message || '保存方案失败' });
      }
      return false;
    } finally {
      if (queued === planSaveQueue.current) setPlanSaving(false);
    }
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
      planGroupConfigs.find(group => group.group_id === activePlanGroupId && group.group_id !== UNGROUPED_WEIGHT_GROUP_ID)?.group_id
      || planGroupConfigs.find(group => group.group_id !== UNGROUPED_WEIGHT_GROUP_ID)?.group_id || '__new__',
    );
    setNewGroupName('');
    setNewGoal({ target_count: 1, target_credits: 2 });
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
        ...goalFields(newGoal),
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
    if (!await savePlan(next, nextGroups)) return;
    setActivePlanGroupId(targetGroup.group_id);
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
      ...goalFields(groupEditor),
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
      if (!await savePlan(nextItems, nextGroups)) return;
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
    const generation = workspaceGeneration.current;
    setWeightImportLoading(true);
    try {
      const latest = await loadSelected({ silent: true, propagateError: true, includeMarket: false });
      if (!latest || generation !== workspaceGeneration.current) return;
      const reconciled = reconcileUngroupedWeightPlan(
        latest, plan, planGroupConfigs, batch?.selection_type_code,
      );
      if (reconciled.changed) await savePlan(reconciled.items, reconciled.groups);
      if (generation !== workspaceGeneration.current) return;
      const candidates = reconciled.items.filter(
        item => item.plan_group_id === UNGROUPED_WEIGHT_GROUP_ID,
      );
      setWeightImportCandidates(candidates);
      setWeightImportAssignments(Object.fromEntries(
        candidates.map(course => [String(course.class_id), '']),
      ));
      setWeightImportOpen(true);
    } catch (error) {
      if (generation === workspaceGeneration.current) message.error(error.message || '刷新当前已投课程失败');
    } finally {
      if (generation === workspaceGeneration.current) setWeightImportLoading(false);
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
    if (!await savePlan(nextItems, planGroupConfigs)) return;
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
    window.clearTimeout(conflictTimer.current);
    const generation = ++conflictPreviewGenerationRef.current;
    if (!silent) setConflictPreviewState({ status: 'loading' });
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
      if (!silent) setConflictPreviewState({ status: 'checked' });
    } catch (error) {
      if (!silent && generation === conflictPreviewGenerationRef.current) {
        setConflictPreviewState({ status: 'error', message: error.message || '课表冲突检测失败' });
      }
    }
  };

  useEffect(() => {
    setConflictPreviewState({ status: 'idle' });
    conflictTimer.current = window.setTimeout(() => previewConflicts({ silent: true }), 260);
    return () => {
      ++conflictPreviewGenerationRef.current;
      window.clearTimeout(conflictTimer.current);
    };
  }, [conflictCandidates, personalCourses, personalScheduleReady, termCode]);

  const startCourseAction = classId => {
    if (courseAction.current) return false;
    courseAction.current = 'course';
    setActionLoading(classId);
    return true;
  };

  const finishCourseAction = generation => {
    if (generation !== workspaceGeneration.current) return;
    courseAction.current = '';
    setActionLoading('');
  };

  const manualSelect = async (group, course) => {
    const generation = workspaceGeneration.current;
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
    const review = await reviewTasks([course], { bid: weightRound });
    if (!review || generation !== workspaceGeneration.current) return;
    let weight = 5;
    let minimumWeight = 5;
    let maximumWeight = 150;
    let weightBudget = null;
    const timeConflict = selectionTimeConflictStatus(catalogClassConflictMap[course.class_id]) === 'conflict';
    const renderContent = ({ loading = false, loadError = '', budgetInsufficient = false } = {}) => (
      <div className="jwxk-manual-selection-confirm">
        <Paragraph>{course.teacher || '教师待定'} · {classScheduleText(course)} · {course.location || '地点待定'}</Paragraph>
        {(timeConflict || course.conflict) && <Paragraph type="warning">
          {timeConflict ? '与课表或方案中的课程时间重叠' : '学校标记了冲突'}。{selectionConflictRule(batch) || '提交前将核验选课资格'}。
        </Paragraph>}
        {courseIsCrossCampus(course) && <Alert
          type="warning"
          showIcon
          message="这是跨校区教学班"
          description={`你的校区为${status?.current_campus_name || '当前校区'}，该教学班在${courseCampusLabel(course)}上课，请确认通勤安排后再提交。`}
        />}
        {weightRound && (
          <>
            {loading && <div className="jwxk-manual-weight-loading"><Spin size="small" /><Text type="secondary">正在读取官方剩余权重…</Text></div>}
            {loadError && <Alert type="error" showIcon message="剩余权重读取失败" description={loadError} />}
            {weightBudget && (budgetInsufficient ? <Text type="warning">剩余 {maximumWeight} 点，至少需 {minimumWeight} 点</Text>
              : <div className="jwxk-manual-weight-field">
                <span>手动投点将固定<br />可投 {minimumWeight}–{maximumWeight} 点</span>
                <BidStepper name={course.course_name} min={minimumWeight} max={maximumWeight} step={weightBudget.step} value={weight}
                  onChange={next => {
                    weight = next;
                    dialog.update({ content: renderContent() });
                  }} />
                <b className="bid-probability">{bidEstimate(bidModel(weightBudget, pointsSpent, weightTask?.grade_size), course, weight)}</b>
              </div>)}
          </>
        )}
        {review.content}
      </div>
    );
    const dialog = Modal.confirm({
      title: `确认选择“${course.course_name}”吗？`,
      content: renderContent({ loading: weightRound }),
      okText: weightRound ? '确认投权' : '确认选课', cancelText: '取消',
      okButtonProps: { disabled: weightRound },
      onOk: async () => {
        if (generation !== workspaceGeneration.current) return;
        if (selectedRef.current.some(item => occupiesSelectionCourse(item, batch?.selection_type_code) && sameSelectionCourse(item, course))) {
          message.warning('已选结果已变化，请重新核对该课程');
          return;
        }
        if (weightRound) {
          if (!Number.isInteger(weight) || weight < minimumWeight || weight > maximumWeight || weight % weightBudget.step) {
            message.error(`请按 ${weightBudget.step} 点的步长调整`);
            return Promise.reject(new Error('invalid weight'));
          }
        } else {
          weight = null;
        }
        if (!startCourseAction(course.class_id)) return;
        try {
          const result = await selectJwxkCourse({ ...review.payload, batch_code: batchCode, teaching_class_type: mutationClassType, class_id: course.class_id, course_code: course.course_code, weight, confirm_risk: true, preflight_verified: course.eligibility_status === 'selectable' });
          if (generation !== workspaceGeneration.current) return;
          if (!result.success) {
            message.warning(result.message || '官方没有受理本次提交');
            return;
          }
          message[result.queued ? 'info' : 'success'](
            result.queued
              ? (result.message || '已提交至官方队列，后台将继续核验')
              : (result.message || (weightRound ? '投权成功' : '选课成功')),
          );
          if (!result.queued) {
            upsertSelectedCourseLocally({
              ...course,
              selected: true,
              selection_type_code: batch?.selection_type_code || '',
              selection_record_type: weightRound ? 'volunteered' : 'selected',
              current_batch_record: true,
              // 已确认选中，退选资格仍需从新名单核验。
              operation_allowed: false,
              operation_block_reason: '',
              record_batch_code: batchCode,
              record_term_code: termCode,
              selection_source: weightRound
                ? (course.teaching_class_type === 'XGKC' ? 'xgxkyx' : 'fakcyx')
                : 'yxkcyx',
              devoted_weight: weightRound ? weight : null,
            });
            setTimetableRefreshSignal(value => value + 1);
          }
          refreshSelectionSnapshotInBackground(result.queued ? 0 : 250);
        } catch (error) {
          if (generation === workspaceGeneration.current) message.error(error.message || '提交失败');
        } finally {
          if (review.content && generation === workspaceGeneration.current) loadTasks({ silent: true });
          finishCourseAction(generation);
        }
      },
    });
    if (weightRound) {
      getJwxkWeightBudget(batchCode).then(result => {
        if (generation !== workspaceGeneration.current) return dialog.destroy();
        weightBudget = result;
        minimumWeight = Number(result.minimum || 5);
        maximumWeight = Math.min(150, Number(result.remaining || 0));
        weight = minimumWeight;
        const unavailable = maximumWeight < minimumWeight;
        dialog.update({
          content: renderContent({ budgetInsufficient: unavailable }),
          okButtonProps: { disabled: unavailable },
        });
      }).catch(error => {
        if (generation !== workspaceGeneration.current) return dialog.destroy();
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
      const generation = workspaceGeneration.current;
      const [result] = await verifyEligibility([course.class_id]);
      if (!result || generation !== workspaceGeneration.current) return;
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

  const stillActionable = (course, checkOriginal = false) => {
    const current = findExactSelectionClassRecord(selectedRef.current, course);
    return sameResult(current, course) && (canDeselect(current, batch) || checkOriginal && current.check_original_bid);
  };

  const reviewRemoval = course => reviewTasks([course], {
    owner: course.record_batch_code || batchCode, bid: course.selection_record_type === 'volunteered', withdraw: true,
  });

  const performDeselect = async (course, review) => {
    const generation = workspaceGeneration.current;
    if (!stillActionable(course)) {
      message.warning('已选记录已变化，请刷新后重新确认');
      return false;
    }
    if (!startCourseAction(course.class_id)) return false;
    try {
      const result = await deselectJwxkCourse({
        ...review.payload,
        batch_code: batchCode, class_id: course.class_id,
        course_code: course.course_code, record_batch_code: course.record_batch_code || '',
        devoted_weight: course.selection_record_type === 'volunteered' ? course.devoted_weight : undefined,
        selection_source: course.selection_source || '', confirm_risk: true,
      });
      if (generation !== workspaceGeneration.current) return false;
      if (!result.success) {
        message.warning(result.message || '官方没有受理本次退选');
        return false;
      }
      if (!result.queued) {
        removeSelectedCourseLocally(course);
        setTimetableRefreshSignal(value => value + 1);
      }
      message[result.queued ? 'info' : 'success'](
        result.queued ? (result.message || '退选已进入官方队列') : (result.message || '退选成功'),
      );
      void verifyDeselectedCourse(course, { optimisticRemoved: !result.queued });
      return !result.queued;
    } catch (error) {
      if (generation === workspaceGeneration.current) message.error(error.message || '退选结果暂时无法确认，请刷新核验');
      return false;
    } finally {
      if (review.content && generation === workspaceGeneration.current) loadTasks({ silent: true });
      finishCourseAction(generation);
    }
  };

  const confirmDeselect = async course => {
    const generation = workspaceGeneration.current;
    if (!canDeselect(course, batch)) {
      message.warning('该课程当前不可退，请刷新已选结果');
      return;
    }
    const review = await reviewRemoval(course);
    if (!review || generation !== workspaceGeneration.current) return;
    const bid = course.selection_record_type === 'volunteered';
    const action = bid ? '撤回志愿' : '退选';
    const origin = status?.batches?.find(row => row.code === course.record_batch_code);
    const cross = course.record_batch_relation === 'other' ? `跨轮次${action} · ${origin?.name || '其他轮次'}。` : '';
    const warning = cross + (origin?.state === 'ended' ? '原轮次已结束，无法在原轮次重新' + (bid ? '投权。' : '选课。')
      : bid ? '撤回后退出该班投权，返还点数以学校结果为准。' : '退选将释放名额，重新选择时可能已满员。');
    Modal.confirm({
      title: `确认${action}“${course.course_name}”吗？`,
      content: review.content ? <>{warning}{review.content}</> : warning,
      okButtonProps: { danger: true },
      okText: `确认${action}`,
      cancelText: '取消',
      onOk: async () => {
        if (generation === workspaceGeneration.current) await performDeselect(course, review);
      },
    });
  };

  const requestPlanItemRemoval = item => {
    // 这里只能按教学班精确匹配。一个课程代码可能在方案中保存多个备选班，
    // 移除未投的备选班绝不能误撤回同课程另一个教学班的官方权重。
    const selectedRecord = findExactSelectionClassRecord(selectedRef.current, item);
    const isCurrentWeight = weightRound
      && selectedRecord?.selection_record_type === 'volunteered'
      && isCurrentBatchSelectionRecord(selectedRecord, batch.selection_type_code);
    if (!isCurrentWeight || !canDeselect(selectedRecord, batch)) {
      void savePlanAfterRemovingClasses(
        plan.filter(row => row.class_id !== item.class_id),
        planGroupConfigs,
        [item.class_id],
      );
      return;
    }
    const removal = { item, selectedRecord };
    setPlanRemoval(removal);
    reviewRemoval(selectedRecord).then(review => {
      setPlanRemoval(current => current === removal ? { ...removal, review } : current);
    });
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
      message.success(`已移出“${item.course_name}”，保留投权`);
      setPlanRemoval(null);
    } finally {
      setPlanRemovalAction('');
    }
  };

  const removePlanItemAndDeselect = async () => {
    if (!planRemoval?.review) return;
    const { item, selectedRecord } = planRemoval;
    const generation = workspaceGeneration.current;
    setPlanRemovalAction('deselect');
    try {
      const deselected = await performDeselect(selectedRecord, planRemoval.review);
      if (!deselected || generation !== workspaceGeneration.current) return;
      const saved = await savePlanAfterRemovingClasses(
        plan.filter(row => row.class_id !== item.class_id),
        planGroupConfigs,
        [item.class_id],
      );
      if (generation !== workspaceGeneration.current) return;
      if (!saved) message.warning('已退选，方案保存失败，请刷新');
      setPlanRemoval(null);
    } finally {
      if (generation === workspaceGeneration.current) setPlanRemovalAction('');
    }
  };

  // 直接调点与策略建议共用同一份可恢复清单。只把实际改动的志愿送去核验和重投。
  const adjustCourseWeight = async (group, course, record, target = batch) => {
    const generation = workspaceGeneration.current;
    if (!startCourseAction('adjust:' + record.class_id)) return;
    if (selectedLoaded && selectedRequest.current) {
      selectedRequest.current.controller.abort();
      selectedRequest.current = null;
      setSelectedRefreshing(false);
    }
    try {
      const cross = target.code !== batchCode;
      const { pending_application, pinned, grade_size } = await getJwxkWeightConfig(termCode, target.code);
      if (generation !== workspaceGeneration.current) return;
      if (pending_application) return setWeightPlan({ ...pending_application, target });
      // 跨轮调点只用原轮的最新名单、方案和余额，保留当前工作台的位置。
      const [budget, roster, saved] = await Promise.all([
        getJwxkWeightBudget(target.code, { timeout: 10000 }),
        cross && getJwxkSelected(target.code, { includeMarket: true, timeout: 15000 }),
        cross && readJwxkPlan(target.code),
      ]);
      if (generation !== workspaceGeneration.current) return;
      if (!stillActionable(record, cross)) return message.warning('志愿已变化，请重新选择要调整的课程');
      const records = cross ? selectionRecordsFromResponse(roster, '04').merged : selectedRef.current;
      const first = findExactSelectionClassRecord(records, record);
      if (cross && (roster.term_code !== termCode || !roster.complete || !sameResult(first, record) || !canDeselect(first, target))) {
        return message.warning('原轮次志愿已变化或名单不完整，请刷新后核对');
      }
      const others = records.filter(item => item.class_id !== record.class_id && item.course_code);
      const preferences = cross ? saved.items || [] : plan;
      const items = [first, ...others].filter(item => item.selection_record_type === 'volunteered'
        && isCurrentBatchSelectionRecord(item, '04') && canDeselect(item, target)).map(item => {
        const type = item === first && !cross ? realTeachingClassType(course, realTeachingClassType(item, scope)) : realTeachingClassType(item);
        const weight = Number(item.devoted_weight);
        const fixed = !!pinned?.[item.class_id];
        return {
          ...item, utility: preferences.find(row => row.class_id === item.class_id)?.utility || 5,
          pinned: fixed, was_pinned: fixed, teaching_class_type: type, current_class_id: item.class_id, current_weight: weight, bid: weight, weight,
          course_name: item.course_name || item.course_code || group.course_name, course_code: item.course_code || group.course_code,
        };
      }).filter(item => item.teaching_class_type && item.weight >= budget.minimum && item.weight % budget.step === 0);
      if (items[0]?.class_id !== record.class_id) return message.warning('请刷新本轮已投志愿，核对教学班和权重');
      const used = items.reduce((sum, item) => sum + item.weight, 0);
      const grade = cross ? grade_size : weightTask?.grade_size || grade_size;
      setWeightPlan({ ...budget, target, budget: used + budget.remaining, used, budget_used: used, items, courses: items,
        manual: true, grade_size: grade, model: bidModel(budget, cross ? used : pointsSpent, grade) });
    } catch (error) {
      if (generation === workspaceGeneration.current) message.error(error.message || '读取可用权重失败');
    } finally {
      finishCourseAction(generation);
    }
  };

  const bidChanged = row => row.weight !== row.bid || !!row.pinned !== !!row.was_pinned;
  const weightBatchCode = weightPlan?.target?.code || batchCode;
  const weightOrigin = weightBatchCode === batchCode ? '' : ' · ' + weightPlan.target.name;
  const unchanged = !weightPlan?.items.some(bidChanged);
  const pinsOnly = weightPlan?.manual && !weightPlan.recovery && weightPlan.items.every(row => row.current_weight === row.weight);
  const weightGroups = planGroups.filter(group => taskGroupIds.includes(group.group_id) && group.items.length)
    .map(group => ({ group_id: group.group_id, name: group.name, ...goalFields(group) }));
  const weightItems = plan.filter(item => taskGroupIds.includes(item.plan_group_id));

  const weightRequest = {
    batch_code: batchCode, term_code: termCode, grade_size: gradeSizeDraft,
    groups: weightGroups, items: weightItems,
  };

  const openWeightPlanner = async (automatic = false) => {
    setManagingPlan(false);
    const generation = workspaceGeneration.current;
    try {
      const saved = await getJwxkWeightConfig(termCode, batchCode);
      if (generation !== workspaceGeneration.current) return;
      if (saved.pending_application) {
        if (automatic) return message.warning('请先从「单次策略投权」核验上次未完成的投权');
        setWeightPlan(saved.pending_application);
        return;
      }
      if (!plan.length || !planGroups.length) return message.warning('请先配置方案组候选课程');
      const existing = tasks.find(isWeightTask);
      setWeightLimit(existing?.weight_limit || null);
      setGradeSizeDraft(existing?.grade_size || saved.grade_size || 5000);
      const bound = existing?.bound_group_ids?.length ? existing.bound_group_ids : existing?.groups?.map(group => group.group_id);
      setTaskGroupIds(planGroups.filter(group => group.items.length && (bound ? bound.includes(group.group_id)
        : group.group_id !== UNGROUPED_WEIGHT_GROUP_ID)).map(group => group.group_id));
      setWeightSetup({ groups: planGroups, automatic });
    } catch (error) {
      if (generation === workspaceGeneration.current) message.error(error.message || '读取策略配置失败');
    }
  };

  const buildWeightPlan = async () => {
    if (!weightPlan && !gradeSizeDraft) return message.warning('请填写年级人数');
    const generation = workspaceGeneration.current;
    setWeightBuilding(true);
    try {
      const request = weightPlan ? {
        batch_code: weightBatchCode, term_code: termCode, held_only: true, grade_size: weightPlan.grade_size || 5000,
        items: weightPlan.courses.map(({ class_id, course_code, utility }) => ({ class_id, course_code, utility })),
      } : weightRequest;
      const result = await planJwxkWeights(request);
      if (workspaceGeneration.current !== generation) return;
      if (weightPlan) {
        if (result.budget !== weightPlan.budget || weightPlan.courses.some(course => !result.items.some(row => row.class_id === course.class_id && row.current_weight === course.weight))) {
          return message.warning('已投志愿有变化，请刷新后重新测算');
        }
        setWeightPlan(previous => previous && { ...previous, unrestricted: result });
      } else setWeightPlan(result);
      setWeightSetup(null);
    } catch (error) {
      if (workspaceGeneration.current === generation) message.error(error.message || '生成投权方案失败');
    } finally {
      if (workspaceGeneration.current === generation) setWeightBuilding(false);
    }
  };

  const applyWeights = async () => {
    const generation = workspaceGeneration.current;
    const items = weightPlan.manual && !weightPlan.recovery
      ? weightPlan.items.filter(bidChanged) : weightPlan.items;
    const used = items.reduce((sum, item) => sum + Number(item.weight || 0), 0);
    if (!items.length) return message.warning('当前策略没有可提交的课程');
    if (weightPlan.used > weightPlan.budget || used > weightPlan.budget) return message.error('超过可用点数');
    if (items.some(item => !item.withdraw_only && item.weight < weightPlan.minimum)) return message.error('存在低于官方最低值的课程权重');
    if (items.some(item => item.weight % weightPlan.step)) return message.error(`请按 ${weightPlan.step} 点的步长调整`);
    const review = await reviewTasks(items, { owner: weightBatchCode, bid: true });
    if (!review || generation !== workspaceGeneration.current) return;
    return Modal.confirm({
      title: (pinsOnly ? '只更新自动任务的固定点数' : '核对投权清单') + weightOrigin, width: 560,
      content: <><div className="bid-confirm">{items.map(item => <div key={item.class_id}>
        <span><b>{item.course_name}</b><br />{item.teacher} {item.class_number}</span>
        <strong>{item.pinned ? '固定 · ' : item.was_pinned ? '取消固定 · ' : ''}{item.withdraw_only ? '仅撤回原志愿，本次不再投放'
          : item.current_weight === item.weight && item.action !== 'switch' ? '保持 ' + item.weight + ' 点'
          : (item.current_weight ? '撤回 ' + item.current_weight + ' 点，' : '') + (item.action === 'switch' ? '换班投 ' : '投 ') + item.weight + ' 点'}</strong>
      </div>)}{items.some(item => item.reapply_required || item.current_weight && item.current_weight !== item.weight) &&
        <p>先撤回需调整的志愿，再逐项投放。重投失败可能失去原志愿。</p>}</div>{review.content}</>,
      okText: pinsOnly ? '保存固定设置' : '确认并逐项提交', cancelText: '取消',
      onOk: async () => {
        if (generation !== workspaceGeneration.current || courseAction.current) return;
        // 撤回和重投之间的瞬时名单不能覆盖当前视图或引发未分组同步。
        courseAction.current = 'applying';
        selectedRequest.current?.controller.abort();
        selectedRequest.current = null;
        setSelectedRefreshing(false);
        let result;
        try {
          result = await applyJwxkWeights({ ...review.payload, batch_code: weightBatchCode, term_code: termCode, items });
        } catch (error) {
          if (generation === workspaceGeneration.current) message.error(error.message);
          return;
        } finally {
          if (generation === workspaceGeneration.current) {
            courseAction.current = '';
            loadTasks({ silent: true });
            refreshSelectionSnapshotInBackground();
          }
        }
        if (generation !== workspaceGeneration.current) return;
        const note = result.pause_note || '';
        if (result.completed) {
          message.success((pinsOnly ? '固定设置已保存' : '官方已确认投权结果') + note);
          setWeightPlan(null);
        } else if (result.phase === 'cancelled') {
          message.warning(result.results?.[0]?.message || '本次投权已取消');
        } else {
          message.warning('投权已停止，再次确认会先核验' + note);
          setWeightPlan(previous => previous ? { ...previous, recovery: true, manual: false, items, courses: items } : previous);
        }
      },
    });
  };

  const revealCatalogClass = (classId, groupId) => {
    if (groupId) {
      setExpandedGroupId(groupId);
      setFocusedGroupId(groupId);
    }
    window.requestAnimationFrame(() => {
      const target = courseClassRefs.current.get(classId) || courseCardRefs.current.get(groupId);
      if (target) target.scrollIntoView?.({ block: 'center' });
      else workArea.current?.scrollIntoView?.({ block: 'start' });
    });
    window.setTimeout(() => setFocusedGroupId(previous => previous === groupId ? '' : previous), 1800);
  };

  // 以工作区的起点为基准，切周、收起课表或改变预览数后仍能回到同一行。
  const rememberPosition = () => {
    const area = workArea.current;
    if (!area?.offsetWidth) return;
    const top = area.getBoundingClientRect().top;
    const offset = parseFloat(getComputedStyle(area).scrollMarginTop) - top;
    if (offset >= -1 || (!mobile && top < window.innerHeight - 100)) {
      positions.current[view] = offset;
    } else if (!hideSchedule) {
      positions.current.schedule = window.scrollY;
    }
  };
  const restorePosition = () => {
    const area = workArea.current;
    if (!area || restoreOffset.current == null) return;
    const top = area.getBoundingClientRect().top - parseFloat(getComputedStyle(area).scrollMarginTop);
    window.scrollBy({ top: top + restoreOffset.current, behavior: 'instant' });
    restoreOffset.current = null;
  };
  useLayoutEffect(restorePosition, [view, scheduleFocus]);
  const showWorkspace = (next, task = null, resume = false) => {
    rememberPosition();
    const area = workArea.current;
    if (area?.offsetWidth) {
      const top = area.getBoundingClientRect().top;
      const inPlace = !mobile && top > 0 && top < window.innerHeight - 100;
      const previous = positions.current[next];
      restoreOffset.current = resume ? previous ?? (inPlace ? null : 0) : 0;
      if (view === next && !scheduleFocus) restorePosition();
    }
    setResultTask(task);
    setScheduleFocus(null);
    setView(next);
  };
  const showSchedule = () => {
    rememberPosition();
    setHideSchedule(false);
    window.requestAnimationFrame(() => {
      window.scrollTo({ top: positions.current.schedule || 0, behavior: 'instant' });
    });
  };

  const showTaskList = id => {
    setTaskFocus(id);
    if (view === 'tasks') loadTasks();
    showWorkspace('tasks');
  };

  const requestWeightTask = async start => {
    const generation = workspaceGeneration.current;
    setCreatingTask(true);
    try {
      const saved = await planSaveQueue.current;
      if (generation !== workspaceGeneration.current) return;
      if (saved === false) return message.error('请先保存当前方案');
      const result = await listJwxkAutomationTasks(batchCode);
      if (generation !== workspaceGeneration.current) return;
      if (!result.tasks?.some(isWeightTask)) {
        await submitWeightStrategyTask(false, start);
        return;
      }
      Modal.confirm({
        title: '替换本轮自动投权任务？',
        content: start ? '旧任务将停止，并按所选方案组启动新任务。' : '旧任务将停止，新任务保存为草稿，需手动启动。',
        okText: start ? '替换并启动' : '替换为草稿', cancelText: '保留原任务', okButtonProps: { danger: true },
        onOk: () => generation === workspaceGeneration.current && submitWeightStrategyTask(true, start),
      });
    } catch (error) {
      if (generation === workspaceGeneration.current) message.error(error.message || '核对本轮任务失败');
    } finally {
      if (generation === workspaceGeneration.current) setCreatingTask(false);
    }
  };

  const submitWeightStrategyTask = async (replaceExisting, start) => {
    if (batch?.selection_type_code !== '04') return message.error('请选择权重轮次');
    const generation = workspaceGeneration.current;
    if (!validateTaskCourses(weightItems)) return;
    try {
      const created = await createJwxkAutomationTask({
        ...weightRequest,
        weight_limit: weightLimit || undefined,
        name: '自动投权',
        task_type: 'weight_strategy',
        start_at: batch?.begin_time || '',
        end_at: batch?.end_time || '',
        poll_seconds: 30,
        rebalance_seconds: 1800,
        replace_existing: Boolean(replaceExisting),
      });
      if (generation !== workspaceGeneration.current) return;
      setWeightSetup(null);
      setWeightPlan(null);
      setTasks(previous => [...previous.filter(task => !isWeightTask(task)), created]);
      showTaskList(created.task_id);
      if (start) await runTaskAction(created, 'start', taskGroupIds);
      else message.success('已保存投权草稿');
    } catch (error) {
      if (generation !== workspaceGeneration.current) return;
      const current = (await loadTasks())?.find(isWeightTask);
      if (generation !== workspaceGeneration.current) return;
      if (current) {
        setWeightSetup(null);
        showTaskList(current.task_id);
      }
      message.error(error.message || '创建投权任务失败');
    }
  };

  const submitSelectionTask = async (group, policy) => {
    if (batch?.selection_type_code !== '02' || creatingTask) return;
    const generation = workspaceGeneration.current;
    const { items, group_id, target_count, name } = group;
    if (!validateTaskCourses(items)) return;
    setCreatingTask(true);
    try {
      if (await planSaveQueue.current === false) return message.error('请先保存当前方案');
      if (generation !== workspaceGeneration.current) return;
      const created = await createJwxkAutomationTask({
        batch_code: batchCode, term_code: termCode, task_type: 'selection', name,
        start_at: batch.begin_time || '', end_at: batch.end_time || '',
        selection_policy: policy, groups: [{ group_id, target_count, name }], items,
      });
      if (generation !== workspaceGeneration.current) return;
      ++taskRequest.current;
      tasksRefreshInFlightRef.current = false;
      setTasksRefreshing(false);
      setTasks(previous => [created, ...previous.filter(task => task.task_id !== created.task_id)]);
      setTaskFocus(created.task_id);
      message.success('已创建草稿，启动后执行', 1);
    } catch (error) {
      if (generation !== workspaceGeneration.current) return;
      // 即使创建回包丢失，草稿也可能已保存。只读核对本组，避免重复创建或覆盖。
      const latest = await loadTasks();
      if (generation !== workspaceGeneration.current) return;
      const recovered = latest && taskForGroup(group_id, latest);
      if (recovered) {
        setTaskFocus(recovered.task_id);
        message.info('本组已有任务，已更新状态');
      } else message.error(error.message || '创建任务失败');
    } finally {
      if (generation === workspaceGeneration.current) setCreatingTask(false);
    }
  };

  const openVacancySwap = async course => {
    const choices = view === 'tasks' ? activePlanGroup.items : [];
    const results = await loadSelected({ includeMarket: false });
    if (!results) return;
    if (!results.some(canSwap)) {
      message.warning('当前没有可配置为自动退选的已选课程');
      return;
    }
    setSwapChoices(choices);
    setVacancySwapTarget(course);
    setVacancyDropIds([]);
  };

  const createVacancySwapTask = async () => {
    if (batch?.selection_type_code !== '02') return message.error('空位追踪只适用于抢选轮次');
    if (!vacancySwapTarget || !vacancyDropIds.length) return;
    const dropCourses = selected.filter(item => canSwap(item) && vacancyDropIds.includes(item.class_id));
    if (dropCourses.length !== vacancyDropIds.length) return message.warning('已选结果已变化，请重新选择待退课程');
    const groupId = `swap_${Date.now().toString(36)}`;
    const courseRef = item => ({
      class_id: item.class_id,
      course_code: item.course_code,
      course_name: item.course_name || '',
      teaching_class_type: realTeachingClassType(item),
      teacher: item.teacher || '',
    });
    const refs = [courseRef(vacancySwapTarget), ...dropCourses.map(courseRef)];
    if (!validateTaskCourses(refs)) return;
    try {
      const created = await createJwxkAutomationTask({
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
        start_at: batch.begin_time || '', end_at: batch.end_time || '',
      });
      setVacancySwapTarget(null);
      setVacancyDropIds([]);
      showTaskList(created.task_id);
      message.success('空位追踪组已创建；需要手动点击开始后才会执行');
    } catch (error) {
      message.error(error.message || '创建空位追踪组失败');
    }
  };

  const previewScheduleOverlay = useMemo(() => catalogPreviewClasses
    .filter(preview => !plan.some(item => item.class_id === preview.class_id)
      && !selectedScheduleOverlay.some(course => course.source_id === preview.class_id))
    .flatMap(item => scheduleOverlayForCourse({
      ...item,
      selected_experiment_schedule_ids: experimentSelections[item.class_id] || [],
    }, 'preview', 'jwxk-preview', batch?.selection_type_code)),
  [batch?.selection_type_code, catalogPreviewClasses, experimentSelections, plan, selectedScheduleOverlay]);
  const candidateScheduleOverlay = useMemo(
    () => [...planScheduleOverlay, ...previewScheduleOverlay],
    [planScheduleOverlay, previewScheduleOverlay],
  );
  const savedExperimentPreviewOverlay = useMemo(() => catalogCourses
    .filter(item => (
      experimentSelections[item.class_id]?.length
      && !plan.some(planItem => planItem.class_id === item.class_id)
      && !selectedScheduleOverlay.some(course => course.source_id === item.class_id)
      && !catalogPreviewClasses.some(preview => preview.class_id === item.class_id)
    ))
    .flatMap(item => scheduleOverlayForCourse({
      ...item,
      schedules: [],
      selected_experiment_schedule_ids: experimentSelections[item.class_id],
    }, 'preview', 'jwxk-saved-experiment', batch?.selection_type_code)), [
      batch?.selection_type_code, catalogCourses, catalogPreviewClasses,
      experimentSelections, plan, selectedScheduleOverlay,
    ]);
  const planClassConflictMap = useMemo(() => {
    // 已选或已投的教学班在课表上只画一次，冲突检查仍需要它的实际课次。
    const meetings = [...planScheduleOverlay, ...selectedScheduleOverlay];
    const byMeeting = immediateSelectionConflictMap(catalogBaseline, meetings);
    if (!personalScheduleReady) {
      for (const result of Object.values(byMeeting)) {
        if (result.status === 'clear') result.status = 'unknown';
      }
    }
    return summarizeSelectionConflictsByClass(
      plan.map(item => ({
        ...item,
        meetings: meetings.filter(meeting => meeting.source_id === item.class_id),
      })),
      byMeeting,
    );
  }, [catalogBaseline, personalScheduleReady, plan, planScheduleOverlay, selectedScheduleOverlay]);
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
  const planWarnings = useMemo(() => {
    const warnings = {};
    const groups = new Map(plan.map(item => [item.class_id, item.plan_group_id]));
    for (const item of plan) {
      const conflict = combinedPlanConflictMap[item.class_id];
      if (selectionTimeConflictStatus(conflict) !== 'conflict') continue;
      const labels = uniqueDisplayLabels(conflict.matches, match => {
        if (!match.overlapping_weeks?.length) return '';
        const group = groups.get(match.baseline_teaching_class_id);
        const kind = !group ? '课表时间冲突' : group === item.plan_group_id ? '组内冲突' : '跨组冲突';
        return kind + ' · ' + (match.baseline_course_name || match.baseline_course_code || '其他课');
      });
      if (labels.length) warnings[item.class_id] = labels;
    }
    return warnings;
  }, [plan, combinedPlanConflictMap]);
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
      if (workspaceGeneration.current === generation) setStatus(previous => ({ ...previous, ...selectionStatusFailure(error) }));
    } finally {
      setConnectionBusy(false);
    }
  };
  const refreshCurrentWorkspace = () => {
    setMarketRefresh(value => value + 1);
    if (view === 'catalog') {
      // The catalog and the embedded personal timetable are separate cache
      // resources. Refreshing only the catalog used to leave conflict badges
      // stuck at their initial "pending" state.
      setTimetableRefreshSignal(value => value + 1);
      return refreshCatalog();
    }
    if (view === 'selected') return loadSelected({ includeMarket: true });
    if (watchingWeights) loadSelected({ silent: true, previewTask });
    return loadTasks();
  };
  const catalogGroupLiveStatsMap = useMemo(() => new Map(visibleGroups.map(group => [
    group.group_id,
    catalogGroupLiveStats(group, catalogClassConflictMap, batch?.selection_type_code),
  ])), [batch?.selection_type_code, catalogClassConflictMap, visibleGroups]);
  const allScheduleOverlay = useMemo(
    () => [...selectedScheduleOverlay, ...candidateScheduleOverlay, ...savedExperimentPreviewOverlay],
    [candidateScheduleOverlay, savedExperimentPreviewOverlay, selectedScheduleOverlay],
  );
  // 详情按需读取。只给课表补缺失的展示字段，不改方案或冲突核验使用的课次。
  const displayOverlay = useMemo(() => {
    if (!scheduleDetails.size) return allScheduleOverlay;
    return allScheduleOverlay.map(meeting => {
      const detail = scheduleDetails.get(meeting.teaching_class_id);
      if (!detail || meeting.layer === 'other') return meeting;
      return {
        ...meeting,
        assessment_type: meeting.assessment_type || detail.assessment_type,
        teachers: meeting.teachers.length ? meeting.teachers : [detail.teacher].filter(Boolean),
      };
    });
  }, [allScheduleOverlay, scheduleDetails]);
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
    if (!(slot.section >= 1 && slot.section <= LAST_SECTION)) return;
    setTimeSlot(previous => (
      previous?.weekday === slot.weekday && previous?.section === slot.section ? null : slot
    ));
    showWorkspace('catalog');
    setPage(1);
  };

  const focusPlanCourse = async item => {
    setManagingPlan(false);
    setGroupEditor(null);
    const query = String(item.course_code || item.course_name || '').trim();
    if (!query) return;
    focusInProgressRef.current = true;
    setScheduleFocus(null);
    setView('catalog');
    setScope('ALL');
    setAvailability('all');
    setTimeSlot(null);
    setCatalogFilters(EMPTY_CATALOG_FILTERS);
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
        1, query, 'ALL', null, EMPTY_CATALOG_FILTERS,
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
    revealCatalogClass(item.class_id, target.group_id);
  };

  const focusSchedule = (group, course) => {
    const active = catalogPreviewClasses.some(item => item.class_id === course.class_id);
    const candidate = {
      ...course,
      ...selectionTimetableMetadata(course, group),
      course_name: group.course_name,
      course_code: group.course_code,
      catalog_group_id: group.group_id,
    };
    const existing = allScheduleOverlay.filter(item => item.source_id === course.class_id);
    const meetings = existing.length ? existing : catalogScheduleOverlay.filter(item => item.source_id === course.class_id);
    if (!meetings.some(item => item.weekday && item.start_section)) {
      message.info('这个教学班暂无可定位的上课时间');
      return;
    }
    if (!existing.length && !active) setCatalogPreviewClasses(previous => toggleCatalogPreviewCourse(previous, candidate));
    rememberPosition();
    setHideSchedule(false);
    setScheduleFocus({ id: course.class_id, meetings, course: candidate });
  };

  const cancelCatalogPreviewFromSchedule = course => {
    setScheduleFocus(null);
    setView('catalog');
    setCatalogPreviewClasses(previous => previous.filter(item => item.class_id !== course.class_id));
    revealCatalogClass(course.class_id, course.catalog_group_id);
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
    showWorkspace('catalog');
    setPage(1);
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

  const loadCatalogDetail = useCallback(async (course, group) => {
    const type = detailScope(course, scope);
    if (!type) throw new Error('缺少课程查询范围，请刷新课程目录');
    const generation = workspaceGeneration.current;
    const classId = course.class_id || course.teaching_class_id;
    const detail = await getJwxkCatalogDetail({
      batch_code: batchCode,
      teaching_class_type: type,
      course_code: course.course_code || group?.course_code,
      class_id: classId,
    });
    if (classId && generation === workspaceGeneration.current) {
      const { teacher, assessment_type: assessment } = scheduleDetailFields(detail);
      if (teacher || assessment) setScheduleDetails(previous => {
        const known = previous.get(classId);
        const nextTeacher = teacher || known?.teacher;
        const nextAssessment = assessment || known?.assessment_type;
        if (nextTeacher === known?.teacher && nextAssessment === known?.assessment_type) return previous;
        return new Map(previous).set(classId, { teacher: nextTeacher, assessment_type: nextAssessment });
      });
    }
    return detail;
  }, [batchCode, scope]);

  const showCatalogDetail = async (group, course) => {
    const generation = catalogDetailGenerationRef.current + 1;
    catalogDetailGenerationRef.current = generation;
    setCatalogDetailTab('detail');
    setCatalogDetail({ group, course, courseDetail: null, classDetail: course, loading: true, error: '' });
    try {
      const detail = await loadCatalogDetail(course, group);
      if (catalogDetailGenerationRef.current !== generation) return;
      const courseDetail = displayFields(detail.course, courseDetailFields);
      const classFields = displayFields(detail.teaching_class, classDetailFields);
      const classDetail = enrichCatalogClass(course, classFields, detail.teaching_class);
      setGroups(previous => previous.map(item => item.group_id === group.group_id ? {
        ...item,
        ...courseDetail,
        classes: (item.classes || []).map(value => (
          value.class_id === course.class_id ? enrichCatalogClass(value, { ...courseDetail, ...classFields }, detail.teaching_class) : value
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
    if (!meeting.layer || meeting.layer === 'other' || !meeting.teaching_class_id) return {};
    const detail = await loadCatalogDetail(meeting);
    const fields = scheduleDetailFields(detail);
    const metadata = selectionTimetableMetadata(fields, meeting);
    if (!meeting.teachers?.length && fields.teacher) metadata.teachers = [fields.teacher];
    return metadata;
  }, [loadCatalogDetail]);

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
      ...catalogDetail.classDetail,
      ...catalogDetail.courseDetail,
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

  const activeAdvancedFilters = Object.values(effectiveCatalogFilters).filter(Boolean).length;
  const moreFilterCount = activeAdvancedFilters - Number(Boolean(effectiveCatalogFilters.campus));
  const catalog = () => (
    <Spin spinning={loading || (availability === 'selectable' && eligibilityLoading.length > 0)}>
      <div className="jwxk-catalog-layout is-plan-managing">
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
            <Select aria-label="课程状态" value={availability} onChange={setAvailability} options={[{ value: 'all', label: '全部状态' }, { value: 'selectable', label: '本轮可选' }, { value: 'available', label: weightRound ? '当前未超容量' : '仍有余量' }, { value: 'time_clear', label: '时间无冲突' }, { value: 'selected', label: '已经选择' }]} />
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
                {capacityRefreshing ? '正在更新学校端人数数据' : `${weightRound ? '已投注人数与可选容量' : '已选人数与容量'}每 30 秒静默更新`}
                {marketDataUpdatedAt ? ` · 最近更新 ${marketDataUpdatedAt.toLocaleTimeString('zh-CN', { hour12: false })}` : ''}
              </Text>
            </div>
          )}
          {(timeSlot || activeAdvancedFilters || activePlanGapId || defaultCampus && !effectiveCatalogFilters.campus) && (
            <div className="jwxk-active-filters">
              {timeSlot && <Tag closable onClose={() => setTimeSlot(null)} color="blue">周{WEEKDAYS[timeSlot.weekday - 1]} · 覆盖第{timeSlot.section}节</Tag>}
              <CatalogFilterTags filters={catalogFilters} campusLabel={campusLabel} onClear={key => {
                if (key === 'campus') {
                  campusFilterTouchedRef.current = true;
                  campusDefaultAppliedRef.current = true;
                }
                setCatalogFilters(previous => ({ ...previous, [key]: '' }));
              }} />
              {activePlanGapId && (
                <Tooltip title="这是你选择的培养计划缺口；其后的紫色标签是本轮课程目录实际可执行的映射条件">
                  <Tag color={activePlanGapCategoryMatched ? 'purple' : 'warning'} closable onClose={() => { setActivePlanGapId(''); setActivePlanGapLabel(''); setActivePlanGapCategoryMatched(true); setPlanGapFilters({ ...EMPTY_CATALOG_FILTERS }); }}>培养计划缺口 · {activePlanGapLabel || '当前类别'}{activePlanGapCategoryMatched ? '' : ' · 本轮无对应分类'}</Tag>
                </Tooltip>
              )}
              {activePlanGapId && Object.entries(planGapFilters).filter(([key, value]) => value && !catalogFilters[key]).map(([key, value]) => (
                <Tag color="purple" key={`plan-${key}`} closable onClose={() => { setActivePlanGapId(''); setActivePlanGapLabel(''); setActivePlanGapCategoryMatched(true); setPlanGapFilters({ ...EMPTY_CATALOG_FILTERS }); }}>培养计划 · {FILTER_LABELS[key]} · {value}</Tag>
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
              <Button type="link" size="small" onClick={() => { campusFilterTouchedRef.current = true; campusDefaultAppliedRef.current = true; setActivePlanGapId(''); setActivePlanGapLabel(''); setActivePlanGapCategoryMatched(true); setPlanGapFilters({ ...EMPTY_CATALOG_FILTERS }); setTimeSlot(null); setCatalogFilters({ ...EMPTY_CATALOG_FILTERS, campus: defaultCampus }); }}>重置筛选</Button>
            </div>
          )}
          <div ref={listRef} className="jwxk-group-list">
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
                          <span>学分 <b>{group.credits === 0 ? 0 : group.credits || '-'}</b></span>
                          <span>学院 <b>{group.department || '待定'}</b></span>
                          <span>考核方式 <b>{group.exam_type || '待确认'}</b></span>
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
                        const officialConflictUnclassified = course.conflict && conflictStatus !== 'conflict';
                        const duplicate = selectedByCourseCode.get(String(course.course_code || group.course_code || '').toUpperCase())
                          || (course.course_already_selected ? { course_name: group.course_name } : null);
                        const selectedRecord = selectedByClassId.get(String(course.class_id));
                        const result = selectedRecord && selectionResultMeta(selectedRecord, batch?.selection_type_code);
                        const removable = selectedRecord && canDeselect(selectedRecord, batch);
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
                              {!duplicate && course.eligibility_status === 'selectable' && <Tag color="success">本轮可选</Tag>}
                              {course.eligibility_status === 'unavailable' && (
                                <Tooltip title={course.eligibility_reason || '当前轮次不可选择'}><Tag color="error">本轮不可选</Tag></Tooltip>
                              )}
                              {!duplicate && course.eligibility_status === 'unknown' && <Tag>可选性待核验</Tag>}
                              {result && <Tag color={result.bid ? 'purple' : 'blue'}>{result.status}</Tag>}
                              {result?.relation === 'other' && <Tag>其他轮次</Tag>}
                              {duplicate && !selectedRecord && <Tag color="blue">同课程已选或已投</Tag>}
                              {conflictStatus === 'conflict' && <Tooltip trigger={['hover', 'click']} title={conflict.matches.map((match, index) => (
                                <div key={index}>{match.baseline_course_name} · {classScheduleText({ schedules: [{ ...match, weeks: match.overlapping_weeks }] })}</div>
                              ))}><Tag color="error">时间冲突</Tag></Tooltip>}
                              {crossCampus && <Tooltip title={`你的校区为${status?.current_campus_name || '当前校区'}；该教学班在${courseCampusLabel(course)}上课。`}><Tag color="orange">跨校区</Tag></Tooltip>}
                              {officialConflictUnclassified && <Tooltip trigger={['hover', 'click']} title={course.conflict_description || '学校标记了冲突，具体限制请查看本班选课资格。'}><Tag color="warning">官方冲突待确认</Tag></Tooltip>}
                              {conflictStatus === 'unknown' && <Tag color="warning">{scheduleMissing ? '未提供上课时间' : '时间待核验'}</Tag>}
                              {conflictStatus === 'clear' && <Tag color="success">{course.conflict ? '课表时间未重叠' : '时间无冲突'}</Tag>}
                            </Space>
                            <Space wrap className="jwxk-inline-class__actions">
                              <Button size="small" onClick={() => showCatalogDetail(group, course)}>查看详情</Button>
                              <Button
                                size="small"
                                onClick={() => focusSchedule(group, course)}
                              >聚焦到课表位置</Button>
                              {courseHasExperiment(course) && <Button size="small" onClick={() => openExperimentSelection(group, course)}>
                                {experimentSelections[course.class_id]?.length ? '调整实验时间' : '选择实验时间'}
                              </Button>}
                              <Button size="small" onClick={() => openPlanAssignment(group, course)} icon={<PlusOutlined />}>加入方案组</Button>
                              {batch?.selection_type_code === '02' && course.full && !duplicate && <Button size="small" icon={<SwapOutlined />} onClick={() => openVacancySwap({ ...course, course_name: group.course_name, course_code: group.course_code })}>追踪空位换课</Button>}
                              {removable && result.current && result.bid && (
                                <Button size="small" {...courseActionProps(actionLoading, course, true)} onClick={() => adjustCourseWeight(group, course, selectedRecord)}>调整权重</Button>
                              )}
                              {removable && <Button danger size="small" {...courseActionProps(actionLoading, course)} onClick={() => confirmDeselect(selectedRecord)}>{result.bid ? '撤回志愿' : '退选'}</Button>}
                              {!selectedRecord && pendingVerificationClassIds.includes(course.class_id) && <Tag color="processing">等待官方结果确认</Tag>}
                              {!selectedRecord && <Tooltip title={duplicate ? `同课程已有“${duplicate.course_name || group.course_name}”` : pendingVerificationClassIds.includes(course.class_id) ? '本次提交正在核验，请勿重复操作' : !batch?.can_enter ? '当前不在选课时间内' : course.full ? '容量已满' : course.restricted ? '当前账号受限' : course.eligibility_status === 'unavailable' ? (course.eligibility_reason || '当前轮次不可选择') : ''}>
                                <Button
                                  type="primary"
                                  size="small"
                                  disabled={Boolean(actionLoading || duplicate) || pendingVerificationClassIds.includes(course.class_id) || !batch?.can_enter || course.full || course.restricted || course.has_test || course.eligibility_status === 'unavailable'}
                                  loading={actionLoading === course.class_id || eligibilityLoading.includes(course.class_id)}
                                  onClick={() => verifyThenSelect(group, course)}
                                ><CheckCircleOutlined />{course.eligibility_status === 'unknown'
                                  ? (weightRound ? '核验并投权' : '核验并选择')
                                  : weightRound ? '投放权重' : '立即选课'}</Button>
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
          {catalogError && <Alert type="warning" showIcon message={catalogError} action={<Button size="small" onClick={refreshCatalog}>重试</Button>} />}
          {!loading && !capacityRefreshing && !catalogError && !visibleGroups.length && <Empty description={availability === 'time_clear' && !personalScheduleReady ? '等待本轮个人课表，暂时无法核对时间' : '当前条件下没有课程'} />}
          {total > 20 && (availability !== 'time_clear' || personalScheduleReady) && <Pagination current={page} total={total} pageSize={20} showSizeChanger={false} onChange={next => loadCatalog(next)} />}
        </section>
        <aside className="jwxk-plan-aside">
          <details className="jwxk-plan-gap-panel" aria-label="培养计划缺口" open={widePlan}>
            <summary className="jwxk-plan-gap-panel__head">
              <span><BookOutlined /><b>培养计划缺口</b></span>
              {academicReportResource.data && <Tag>{visibleAcademicPlanGaps.length} 项</Tag>}
              <DownOutlined />
            </summary>
            {academicReportResource.data?.program_name && <small className="jwxk-plan-gap-program">{academicReportResource.data.program_name}</small>}
            {academicReportResource.data && academicPlanSelected.length > 0 && (
              <small className="jwxk-plan-gap-program">
                已实时计入本轮{weightRound ? '已投权' : '已选'}的 {academicPlanProjection.matched.length} 门课程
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
                  {gap.external_selected_credits > 0 && <small>本轮实时{weightRound ? '投权课程' : '已选课程'}已抵扣 {gap.external_selected_credits} 学分</small>}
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
          </details>
          {widePlan && planSidebarPanel}
          {!widePlan && !managingPlan && retrySave}
        </aside>
      </div>
    </Spin>
  );

  const removePlanGroup = group => Modal.confirm({
    title: `删除方案组“${group.name}”？`,
    icon: null,
    content: group.items.length
      ? `将移除组内 ${group.items.length} 个候选，关联任务可能暂停。已选课程和已投志愿会保留。`
      : '这个方案组里还没有候选课程。',
    okButtonProps: { danger: true, size: 'large' },
    cancelButtonProps: { size: 'large' },
    okText: '删除方案组',
    cancelText: '取消',
    onOk: () => {
      const index = planGroups.indexOf(group);
      const neighbor = planGroups[index + 1] || planGroups[index - 1];
      setActivePlanGroupId(neighbor?.group_id || '');
      const removedClassIds = group.items.map(item => item.class_id);
      return savePlanAfterRemovingClasses(
        plan.filter(item => item.plan_group_id !== group.group_id),
        planGroupConfigs.filter(item => item.group_id !== group.group_id),
        removedClassIds,
      );
    },
  });

  const beginGroupCreation = () => {
    setGroupEditor({ group_id: '', name: '', target_count: 1, target_credits: 2 });
  };
  const beginActiveGroupEdit = () => {
    if (!activePlanGroup || activePlanGroup.group_id === UNGROUPED_WEIGHT_GROUP_ID) return;
    setGroupEditor({
      group_id: activePlanGroup.group_id,
      name: activePlanGroup.name,
      target_mode: activePlanGroup.target_mode,
      target_credits: activePlanGroup.target_credits || 2,
      target_count: activePlanGroup.target_count,
    });
  };
  const grab = batch?.selection_type_code === '02';
  const taskForGroup = (id, list = tasks) => list.find(task => task.task_type === 'selection'
    && (task.bound_group_ids?.includes(id) || task.groups?.some(group => group.group_id === id)));
  const groupTask = taskForGroup(activePlanGroup?.group_id);
  const configuring = grab && activePlanGroup && !groupTask && (!tasks.length || taskFocus === 'setup');
  // 服务端按更新时间返回。轮询时按创建时间保持同一状态下各组的位置。
  const orderedTasks = [...tasks].sort((a, b) => taskOrder[a.status] - taskOrder[b.status]
    || (b.created_at || '').localeCompare(a.created_at || '') || b.task_id.localeCompare(a.task_id));
  const expandedId = configuring ? null : tasks.length === 1 ? tasks[0].task_id : taskFocus;
  useEffect(() => {
    if (taskFocus) {
      taskRoot.current?.querySelector('.jwxk-task-head:not([aria-expanded=false])')?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [taskFocus]);
  const taskBusy = taskActionLoading || (creatingTask && 'create');
  const setupBlocked = planSaving || saveFailed || tasksRefreshing || !!tasksError;
  const openGroupTask = () => {
    setManagingPlan(false);
    showTaskList(groupTask?.task_id || 'setup');
  };
  const toggleTask = task => {
    const expand = expandedId !== task.task_id;
    setTaskFocus(expand ? task.task_id : '');
    if (expand && task.task_type === 'selection' && task.groups?.length === 1 && !groupEditor) {
      setActivePlanGroupId(task.groups[0].group_id);
    }
  };
  const joinCatalog = () => showWorkspace('catalog', null, true);
  const retrySave = saveFailed && <Alert type="error" message="方案尚未保存" action={
    <Button loading={planSaving} onClick={() => savePlan(plan)}>重试保存</Button>
  } />;
  const candidateCount = activePlanGroup?.items.length || 0;
  const checking = conflictPreviewState.status === 'loading';
  const checkFailed = ['empty', 'error'].includes(conflictPreviewState.status);
  const showingGroup = view === 'tasks' && (configuring || groupTask?.task_id === expandedId);
  const planAction = grab
    ? activePlanGroup && !showingGroup && <Button type={view === 'tasks' && widePlan ? 'default' : 'primary'}
      disabled={!!taskBusy || tasksRefreshing} onClick={openGroupTask}>
      {groupTask ? '查看本组任务' : tasksError ? '自动任务' : '设置本组抢选'}
    </Button>
    : <div className="jwxk-plan-actions">
      <Button onClick={() => openWeightPlanner()}>单次策略投权</Button>
      {plan.length > 0 && <Button type="primary" disabled={!!taskBusy}
        onClick={() => openWeightPlanner(true)}>{tasks.some(isWeightTask) ? '重配自动投权' : '自动投权'}</Button>}
    </div>;
  const ungrouped = activePlanGroup?.group_id === UNGROUPED_WEIGHT_GROUP_ID;
  const groupSwitcher = activePlanGroup && <div className="jwxk-plan-group-switcher">
    <Select aria-label="当前方案组" className="jwxk-plan-group-select" virtual={false}
      value={activePlanGroup.group_id} options={planGroups.map(group => planGroupOption(group, group.items.some(item => planWarnings[item.class_id])))}
      onChange={value => {
        setActivePlanGroupId(value);
        if (taskFocus === 'setup') setTaskFocus(taskForGroup(value)?.task_id || 'setup');
        // 切换后侧栏高度会变化，首条候选落到视口下方时再移动外层页面。
        if (widePlan) window.requestAnimationFrame(() => {
          const panel = planPanel.current;
          const first = panel?.querySelector('.jwxk-plan-editor-item');
          if (first && first.getBoundingClientRect().bottom > window.innerHeight) {
            panel.closest('.jwxk-plan-aside')?.scrollIntoView({ block: 'nearest' });
          }
        });
      }}
    />
    <Button icon={<PlusOutlined />} aria-label="新建方案组" title="新建方案组" onClick={beginGroupCreation} />
  </div>;
  const renderPlanItem = item => {
    const conflict = combinedPlanConflictMap[item.class_id];
    const conflictStatus = selectionTimeConflictStatus(conflict);
    const overlapping = planWarnings[item.class_id];
    const scheduleMissing = conflict?.reason === 'course_schedule_missing';
    const hasExperiment = courseHasExperiment(item);
    const crossCampus = courseIsCrossCampus(item);
    const quote = panelQuotes?.[item.class_id];
    const count = weightRound ? quote?.weight_participant_count : quote?.selected_count;
    const bid = rosterVerified && bids.find(row => row.class_id === item.class_id);
    const description = [item.course_code, weightRound && item.credits && item.credits + ' 学分', item.teacher].filter(Boolean).join(' · ');
    return <article className="jwxk-plan-editor-item" data-market-class={item.class_id} key={item.class_id}>
      <button type="button" className="jwxk-plan-course-link is-primary" onClick={() => focusPlanCourse(item)}>{item.course_name || item.course_code}</button>
      {!ungrouped && <Button danger icon={<DeleteOutlined />} aria-label={'移出' + (item.course_name || item.course_code)} title="移出方案组" onClick={() => requestPlanItemRemoval(item)} />}
      <div className="jwxk-plan-meta">
        {description && <span>{description}</span>}
        {item.schedules?.length ? item.schedules.map((meeting, index) => (
          <span key={index}>{meetingWeeks(meeting)} · <span>{meetingTime(meeting)}</span></span>
        )) : '时间待定'}
      </div>
      <div className="jwxk-plan-item-controls">
        <div className="jwxk-plan-editor-tags">
          {bid?.devoted_weight > 0 && <b>已投 {bid.devoted_weight} 点</b>}
          {count != null && quote.capacity != null && <span>{weightRound ? '已投' : '已选'} {count} / {quote.capacity} 人</span>}
          {conflictStatus === 'clear' && <Text type="success">无时间冲突</Text>}
          {overlapping?.map(text => <Text key={text} type="danger">{text}</Text>)}
          {conflictStatus === 'unknown' && <Text type="warning">{scheduleMissing ? '无排课时间' : '时间待核验'}</Text>}
          {crossCampus && <Text type="warning">跨校区</Text>}
          {hasExperiment && <Button type="link" onClick={() => openExperimentSelection({ group_id: item.group_id, course_code: item.course_code, course_name: item.course_name }, item)}>
            {experimentSelections[item.class_id]?.length ? '调整实验时间' : '选择实验时间'}
          </Button>}
        </div>
        {!ungrouped && <PreferencePicker item={item} compact={!widePlan}
          disabled={!!taskActionLoading || creatingTask} onChange={utility => savePlan(plan.map(row => row === item ? { ...row, utility } : row))} />}
      </div>
    </article>;
  };
  const planEditorItems = activePlanGroup ? <div className="jwxk-plan-editor-items">
    {checkFailed && candidateCount > 0 && <Text type="warning">{conflictPreviewState.message}</Text>}
    {activePlanGroup.editorItems.map(renderPlanItem)}
    {!activePlanGroup.items.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="从课程目录加入候选课程" />}
  </div> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚未建立方案组">
    <Button type="primary" aria-label="新建方案组" icon={<PlusOutlined />} onClick={beginGroupCreation}>新建方案组</Button>
  </Empty>;
  const planSidebarPanel = <section ref={planPanel} className="jwxk-plan-panel is-managing">
    {widePlan && <header className="jwxk-plan-panel__head">
      <strong>方案组</strong>
      {view === 'tasks' && activePlanGroup && !groupEditor && <Button type="link" onClick={joinCatalog}>去目录选课</Button>}
    </header>}
    {!groupEditor && retrySave}
    {widePlan && !groupEditor && groupSwitcher}
    {groupEditor ? <form className="jwxk-plan-inline-editor" aria-label={groupEditor.group_id ? '编辑方案组' : '新建方案组'}
      onSubmit={event => {
        event.preventDefault();
        if (!groupEditorSaving && groupEditor.name.trim() && validGoal(groupEditor)) {
          void saveGroupEditor().catch(error => message.error(error.message || '方案组保存失败'));
        }
      }}>
      <header><strong>{groupEditor.group_id ? '编辑方案组' : '新建方案组'}</strong></header>
      <label><span>方案组名称</span><Input autoFocus={!groupEditor.group_id} value={groupEditor.name}
        onChange={event => setGroupEditor(previous => ({ ...previous, name: event.target.value }))}
        placeholder="例如：专业选修 A 组" maxLength={60} /></label>
      <GroupGoal weight={weightRound} group={groupEditor} onChange={setGroupEditor} />
      <div className="jwxk-plan-inline-editor__actions">
        <Button onClick={() => setGroupEditor(null)} disabled={groupEditorSaving}>取消</Button>
        <Button type="primary" htmlType="submit" loading={groupEditorSaving} disabled={!groupEditor.name.trim() || !validGoal(groupEditor)}>保存</Button>
      </div>
    </form> : <>
    {activePlanGroup && <div className="jwxk-group-summary" role="group" aria-label={activePlanGroup.name}>
      <Button aria-label="检查冲突" icon={widePlan && <CalendarOutlined />} disabled={!candidateCount} loading={checking}
        onClick={() => previewConflicts()}>{checkFailed ? '重新检查' : '检查冲突'}</Button>
      {weightRound && <Button loading={weightImportLoading} onClick={openWeightImport}>{ungrouped ? '分配方案组' : '整理未分组'}</Button>}
      {!ungrouped && <Button aria-label="编辑方案组" title="编辑方案组" onClick={beginActiveGroupEdit}
        icon={widePlan ? null : <EditOutlined />}>{widePlan && '名称与目标'}</Button>}
      {!ungrouped && <Button danger icon={<DeleteOutlined />} aria-label="删除当前方案组" title="删除当前方案组" onClick={() => removePlanGroup(activePlanGroup)} />}
    </div>}
    {ungrouped && <Text type="secondary">未分组的已投课程默认不参与策略投权。</Text>}
    {widePlan && view === 'tasks' && candidateCount > 0 ? (
      <details className="jwxk-plan-candidates" open key={activePlanGroup.group_id}>
        <summary>编辑候选与意愿<span>{candidateCount} 项</span></summary>
        {planEditorItems}
      </details>
    ) : planEditorItems}
    {planAction && widePlan && <div className="jwxk-plan-panel__footer">{planAction}</div>}
    </>}
  </section>;

  const planTrigger = <button className="jwxk-plan-trigger" type="button" aria-label="管理方案组" aria-haspopup="dialog" onClick={() => setManagingPlan(true)}>
    <UnorderedListOutlined />方案组
  </button>;

  const taskView = view === 'tasks' && <div className="jwxk-catalog-layout is-plan-managing">
    <div ref={taskRoot} className="jwxk-task-list">
      {tasksError && <Alert type="warning" message={tasksError} action={<Button onClick={() => loadTasks()}>重试</Button>} />}
      {watchingWeights && selectedError && <Text type="secondary">{selectedError}</Text>}
      {!widePlan && !managingPlan && retrySave}
      {!lastTaskResults.current && tasksRefreshing ? <Spin /> : tasksError && !tasks.length ? null : <div className="jwxk-task-board">
        {configuring && <SelectionAutomationTask key={activePlanGroup.group_id} group={activePlanGroup} batch={batch} refresh={marketRefresh} panelQuotes={panelQuotes}
          choice={choices[activePlanGroup.group_id]} onChoice={value => setChoices(previous => ({ ...previous, [activePlanGroup.group_id]: value }))}
          busy={taskBusy || setupBlocked} schedule={classScheduleText} conflicts={combinedPlanConflictMap} warnings={planWarnings}
          onCreate={submitSelectionTask} onCourse={focusPlanCourse} onSwap={openVacancySwap} onCatalog={joinCatalog} />}
        {orderedTasks.map(task => <SelectionAutomationTask key={task.task_id} task={task} batch={editingWeights ? null : batch} refresh={marketRefresh} liveWeights={liveWeights} panelQuotes={panelQuotes} warnings={planWarnings}
          expanded={task.task_id === expandedId} onToggle={tasks.length > 1 || configuring ? () => toggleTask(task) : undefined}
          busy={taskBusy || (task.status === 'draft' && setupBlocked)}
          onAction={runTaskAction} onGroup={groupEditor ? undefined : setActivePlanGroupId} startLabel={taskStartActionLabel(task)}
          schedule={classScheduleText} conflicts={combinedPlanConflictMap} onCourse={focusPlanCourse}
          onCatalog={joinCatalog} onSelected={() => showWorkspace('selected', task)} />)}
        {!configuring && !tasks.length && <div className="jwxk-task-empty">
          <strong>{grab || !plan.length ? '先把课程放进方案组' : '还没有自动投权任务'}</strong>
          <Button type="primary" onClick={grab || !plan.length ? joinCatalog : () => openWeightPlanner(true)}>{grab || !plan.length ? '去选课目录' : '配置自动投权'}</Button>
        </div>}
      </div>}
    </div>
    {widePlan && <aside className="jwxk-plan-aside">{planSidebarPanel}</aside>}
  </div>;

  const lastRefresh = view === 'selected' ? selectedUpdatedAt : marketDataUpdatedAt;
  const modeName = weightRound ? '权重' : batch?.selection_type;
  const roundMeta = [hideSchedule && batch?.term_name, !batch?.name?.includes(modeName) && batch?.selection_type,
    selectionConflictRule(batch), batch?.allow_cross_campus && '可跨校区'].filter(Boolean).join(' · ');
  const selectedView = <Spin spinning={selectedRefreshing && !selectedLoaded}>
    {(selectedLoaded || selectedError) && <SelectionResults listRef={listRef} selected={selected} batch={batch} task={resultTask} showAll={() => setResultTask(null)}
      busy={actionLoading} refreshing={selectedRefreshing} error={selectedError} model={model}
      batches={status?.batches} onAdjust={(course, target) => adjustCourseWeight(course, course, course, target)} onDrop={confirmDeselect} />}
  </Spin>;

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
          <Descriptions size="small" column={mobile ? 1 : 2} bordered title="课程信息">
            <Descriptions.Item label="课程代码">{detailCourseCode || '-'}</Descriptions.Item>
            <Descriptions.Item label="英文名称">{detailCourse.english_name || '-'}</Descriptions.Item>
            <Descriptions.Item label="学分 / 学时">{detailCourse.credits || detailGroup.credits || '-'} / {detailCourse.hours || detailGroup.hours || '-'}</Descriptions.Item>
            <Descriptions.Item label="开课学院">{detailCourse.department || detailGroup.department || '-'}</Descriptions.Item>
            <Descriptions.Item label="课程性质">{detailCourse.course_nature || detailGroup.course_nature || '-'}</Descriptions.Item>
            <Descriptions.Item label="课程类别">{(detailCourse.course_categories || detailGroup.course_categories || []).join('、') || detailCourse.course_category || detailGroup.course_category || '-'}</Descriptions.Item>
            {(detailCourse.general_elective_category || detailGroup.general_elective_category) && <Descriptions.Item label="通识选修课类别">{detailCourse.general_elective_category || detailGroup.general_elective_category}</Descriptions.Item>}
            {(detailClass.campus_name || detailClass.campus) && <Descriptions.Item label="校区">{campusLabel(detailClass.campus_name || detailClass.campus)}</Descriptions.Item>}
            <Descriptions.Item label="考核方式">{detailCourse.exam_type || detailGroup.exam_type || '-'}</Descriptions.Item>
            <Descriptions.Item label="成绩分制">{detailCourse.score_scale || detailGroup.score_scale || '-'}</Descriptions.Item>
            <Descriptions.Item label="所属方案" span={2}>
              {detailPrograms.length > 0
                ? <div className="jwxk-program-list">{detailPrograms.map(program => <span key={`${program.training_code}:${program.grade}:${program.program_name}:${program.module_name}`}><strong>{program.program_name}</strong><small>{[program.grade ? `${program.grade}级` : '', program.module_name, program.course_category, program.course_nature].filter(Boolean).join(' · ')}</small></span>)}</div>
                : catalogDetail?.programsLoaded ? '未返回所属方案' : '暂时无法读取所属方案'}
            </Descriptions.Item>
            {detailCourse.description && <Descriptions.Item label="课程简介" span={2}>{detailCourse.description}</Descriptions.Item>}
          </Descriptions>
          <Descriptions size="small" column={mobile ? 1 : 2} bordered title="教学班信息">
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
    {connection?.service_auth_state && <ServiceAuthNotice status={connection} busy={connectionBusy || connection.service_auth_state === 'checking'} onCheck={() => checkConnection()}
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

  return <main className="course-selection-page jwxk-workspace jwxk-round-workspace">
    <header className="jwxk-workspace-header is-round">
      <Button type="text" className="jwxk-header-back" aria-label="返回选课轮次" title="返回轮次" icon={<ArrowLeftOutlined />} onClick={() => navigate('/course-selection')} />
      <div className="jwxk-round-title">
        <Title level={3}>{batch?.name || '选课工作台'}</Title>
        {roundMeta && <Text type="secondary">{roundMeta}</Text>}
      </div>
      <div className="jwxk-round-tools">
        {!mobile && <Button type="link" onClick={() => showWorkspace(view, resultTask, true)}>{workspaceTitles[view]} <DownOutlined /></Button>}
        <Button type="text" aria-expanded={!hideSchedule} aria-label={hideSchedule ? '展开课表' : '收起课表'}
          onClick={() => setHideSchedule(value => !value)} icon={<DownOutlined rotate={hideSchedule ? 0 : 180} />}>
          {!mobile && (hideSchedule ? '展开课表' : '收起课表')}
        </Button>
      </div>
    </header>
    {connectionNotice}
    <section className="jwxk-live-schedule" ref={scheduleRef} hidden={hideSchedule} aria-label="选课课表">
      <div>
      <SchedulePreviewControls
        courses={catalogPreviewClasses}
        focused={scheduleFocus?.course}
        courseKey={course => course.class_id}
        onCancel={cancelCatalogPreviewFromSchedule}
      />
      {termCode && <TimetablePage
        embedded
        preferredTermCode={termCode}
        selectionTermName={batch?.term_name || termCode}
        initialViewMode="week"
        autoSelectCurrentWeekOnOpen
        overlayCourses={displayOverlay}
        selectionFocus={scheduleFocus}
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
          setPersonalScheduleTerm(metadata.termCode);
        }}
      />}
      </div>
    </section>
    <section className="jwxk-work-area" ref={workArea}>
      <div className="jwxk-workbar" ref={workTabs}>
        <div className="jwxk-work-navigation">
          {mobile && <button type="button" className="jwxk-schedule-jump" aria-current={onSchedule ? 'page' : undefined}
            onClick={showSchedule}><CalendarOutlined />课表</button>}
          <nav className="jwxk-workspace-tabs" aria-label="选课工作台">
            {Object.entries(workspaceTitles).map(([key, title]) => {
              const Icon = workspaceIcons[key];
              return <button type="button" key={key} aria-current={!onSchedule && view === key ? 'page' : undefined}
                onClick={() => showWorkspace(key, null, true)}><Icon />{title}</button>;
            })}
          </nav>
          {!widePlan && planTrigger}
        </div>
        {mobile && <h3>{workspaceTitles[view]}</h3>}
        {weightRound && batch.state === 'active' && <span className="round-budget">
          剩余权重 <b>{budgetSnapshot?.remaining ?? '—'}</b>{budgetSnapshot?.usage_known && ' / ' + budgetSnapshot.total} 点
        </span>}
        <Button className="jwxk-header-refresh" type="text" aria-label="刷新当前页面和动态人数" icon={<ReloadOutlined />}
          title={lastRefresh ? '刷新 · 上次更新 ' + lastRefresh.toLocaleTimeString('zh-CN', { hour12: false }) : '刷新'}
          loading={view === 'catalog' ? capacityRefreshing : view === 'selected' ? selectedRefreshing : tasksRefreshing} onClick={refreshCurrentWorkspace} />
        {batch?.code === batchCode && <SelectionAutomationSettings key={batchCode} batch={batch} authenticated={status?.service_authenticated} workspace onSaved={loadTasks} />}
      </div>
      {view === 'catalog' ? catalog() : view === 'selected' ? selectedView : taskView}
    </section>
    <Modal
      className="jwxk-catalog-detail-modal"
      title={mobile ? detailCourseName : `${detailCourseName} · ${detailClass.teacher || '教师待定'}`}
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
    {filterOpen && <SelectionCatalogFilters
      filters={catalogFilters} options={effectiveFilterOptions} loading={filterLoading}
      online={supportsOnlineFilter} defaultCampus={defaultCampus}
      onCancel={() => setFilterOpen(false)}
      onApply={filters => { setCatalogFilters(filters); setFilterOpen(false); }}
    />}
    <Modal
      title={`“${planRemoval?.item?.course_name || '该课程'}”已经投放权重`}
      open={Boolean(planRemoval)}
      onCancel={() => { if (!planRemovalAction) setPlanRemoval(null); }}
      closable={!planRemovalAction}
      maskClosable={!planRemovalAction}
      footer={<>
        <Button disabled={Boolean(planRemovalAction)} onClick={() => setPlanRemoval(null)}>取消</Button>
        <Button loading={planRemovalAction === 'only'} disabled={planRemovalAction === 'deselect'} onClick={removePlanItemOnly}>仅移出方案组</Button>
        <Button danger type="primary" loading={planRemovalAction === 'deselect'} disabled={!planRemoval?.review || planRemovalAction === 'only'} onClick={removePlanItemAndDeselect}>移出并退选</Button>
      </>}
    >
      <Alert
        type="warning"
        showIcon
        message={`当前已投 ${planRemoval?.selectedRecord?.devoted_weight ?? 0} 点权重，是否同步从官方退选？`}
        description="仅移出会保留投权并归入未分组。移出并退选会向学校提交退选。"
      />
      {planRemoval?.review?.content}
    </Modal>
    <Modal title={planAssignment?.existingItem ? '分配方案组' : '加入方案组'} open={!!planAssignment} onCancel={() => setPlanAssignment(null)} onOk={confirmPlanAssignment} okText={planAssignment?.existingItem ? '保存分组' : '加入方案组'} okButtonProps={{ disabled: assignmentGroupId === '__new__' && (!newGroupName.trim() || !validGoal(newGoal)) }}>
      <div className="jwxk-group-form">
        <Text strong>{planAssignment?.course?.course_name} · {planAssignment?.course?.teacher || '教师待定'}</Text>
        {planAssignment?.duplicateSelection && <Alert
          type="info"
          showIcon
          message={planAssignment.duplicateSelection.selection_record_type === 'volunteered' ? '这门课程当前已经投权' : '这门课程当前已经选中'}
          description="只保存分组，不重复提交。"
        />}
        <label><span>目标方案组</span><Select value={assignmentGroupId} onChange={setAssignmentGroupId} options={[...planGroupConfigs.filter(group => group.group_id !== UNGROUPED_WEIGHT_GROUP_ID).map(group => ({ value: group.group_id, label: `${group.name}（${groupGoalLabel(group)}）` })), { value: '__new__', label: '新建方案组' }]} /></label>
        {assignmentGroupId === '__new__' && <><label><span>方案组名称</span><Input value={newGroupName} onChange={event => setNewGroupName(event.target.value)} placeholder="例如：A 类课程" maxLength={60} /></label>
          <GroupGoal weight={weightRound} group={newGoal} onChange={setNewGoal} /></>}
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
        <Text type="secondary">未分配的课程将留在“未分组”。</Text>
        {weightImportCandidates.length ? <div className="jwxk-weight-import-list">{weightImportCandidates.map(course => {
          const classId = String(course.class_id || '');
          return <div className="jwxk-weight-import-row" key={classId}>
            <span><strong>{course.course_name || course.course_code || '未命名课程'}</strong><small>{courseCategoryLabel(course)}</small></span>
            <Select
              allowClear
              value={weightImportAssignments[classId] || undefined}
              onChange={value => setWeightImportAssignments(previous => ({ ...previous, [classId]: value || '' }))}
              placeholder="选择目标方案组"
              options={planGroupConfigs.filter(group => group.group_id !== UNGROUPED_WEIGHT_GROUP_ID).map(group => ({ value: group.group_id, label: `${group.name}（${groupGoalLabel(group)}）` }))}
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
        <Alert type="warning" showIcon message="目标班有空位时先退原课，学校确认后再选目标班。空位可能被抢走，结果不明时暂停核验。" />
        <label><span>意向教学班</span>{swapChoices.length ? <Select value={vacancySwapTarget?.class_id}
          options={swapChoices.map(item => ({ value: item.class_id, label: [item.course_name, item.teacher, item.class_number].filter(Boolean).join(' · ') }))}
          onChange={value => { setVacancySwapTarget(swapChoices.find(item => item.class_id === value)); setVacancyDropIds([]); }} /> : <Input value={`${vacancySwapTarget?.course_name || ''} · ${vacancySwapTarget?.teacher || '教师待定'} · ${vacancySwapTarget?.class_number || vacancySwapTarget?.class_id || ''}`} disabled />}</label>
        <label><span>出现空位后自动退选</span><Select mode="multiple" value={vacancyDropIds} onChange={setVacancyDropIds} placeholder="选择需要先退掉的已选课程" options={selected.filter(item => (
          item.course_code !== vacancySwapTarget?.course_code
          && canSwap(item)
        )).map(item => ({ value: item.class_id, label: `${item.course_name} · ${item.teacher || '教师待定'}` }))} /></label>
        <Text type="secondary">每个目标单独创建任务，启动后才会追踪空位。</Text>
      </div>
    </Modal>
    {!widePlan && managingPlan && <Modal centered className="jwxk-plan-modal" transitionName="ant-fade" open title={groupEditor ? null : groupSwitcher || '管理方案组'} width={520} footer={groupEditor ? null : planAction || <Button type="primary" loading={planSaving} onClick={() => setManagingPlan(false)}>完成</Button>}
      onCancel={() => { setManagingPlan(false); setGroupEditor(null); }}>
      {planSidebarPanel}
    </Modal>}
    {weightSetup && <Modal centered title={weightSetup.task ? '选择本次投权的方案组' : weightSetup.automatic ? '配置自动投权' : '单次策略投权'} open
      onCancel={() => !taskBusy && !weightBuilding && setWeightSetup(null)} width={500} wrapClassName="jwxk-weight-modal"
      footer={weightSetup.task ? undefined : weightSetup.automatic ? <>
        <Button disabled={!weightItems.length || !gradeSizeDraft || !!taskBusy} onClick={() => requestWeightTask(false)}>保存草稿</Button>
        <Button type="primary" loading={!!taskBusy} disabled={!weightItems.length || !gradeSizeDraft} onClick={() => requestWeightTask(true)}>启动自动投权</Button>
      </> : <Button type="primary" loading={weightBuilding} disabled={!weightItems.length || !gradeSizeDraft} onClick={buildWeightPlan}>生成建议</Button>}
      okText={`启动所选 ${taskGroupIds.length} 组`} okButtonProps={{ disabled: !taskGroupIds.length }}
      confirmLoading={!!taskBusy} onOk={() => runTaskAction(weightSetup.task, 'start', taskGroupIds)}>
      <Checkbox.Group className="jwxk-weight-group-picker" value={taskGroupIds} onChange={setTaskGroupIds} disabled={!!taskBusy || weightBuilding}>
        {weightSetup.groups.map(group => <Checkbox key={group.group_id} value={group.group_id} disabled={!group.items.length}>
          <b>{group.name}</b><span>{groupGoalLabel(group)}</span>
          <small>{uniqueDisplayLabels(group.items, item => item.course_name || item.course_code).join('、') || '暂无候选'}</small>
        </Checkbox>)}
      </Checkbox.Group>
      {!weightSetup.task && <label className="course-selection-setting-row grade-size">
          <span><b>预计年级人数</b><small>用于估算人均投课数</small></span>
          <InputNumber aria-label="预计年级人数" controls={false} inputMode="numeric" min={1} max={100000} precision={0} value={gradeSizeDraft} disabled={!!taskBusy || weightBuilding} onChange={setGradeSizeDraft} />
        </label>}
      {(weightSetup.task || weightSetup.automatic) && <label className="course-selection-setting-row grade-size">
        <span><b>自动投权上限</b><small>各组共用，包含组内固定点数</small></span>
        <InputNumber aria-label="自动投权上限" placeholder="全部可用" controls={false} inputMode="numeric" min={1} max={150} precision={0}
          value={weightLimit} disabled={!!taskBusy} onChange={setWeightLimit} />
      </label>}
      {weightSetup.task || weightSetup.automatic ? <p>按本轮设置自动投权。改投会先撤回原志愿。</p>
        : taskGroupIds.length > 1 && <p>各组共用预算，按意愿和竞争程度分点。</p>}
    </Modal>}
    <Modal centered className="jwxk-weight-plan" width={680} open={!!weightPlan}
      title={(weightPlan?.recovery ? '继续未完成的投权方案' : weightPlan?.manual ? '调整已投权重' : '按当前人数分配') + weightOrigin}
      okButtonProps={{ disabled: weightBuilding || !weightPlan?.items?.length || weightPlan.used > weightPlan.budget || weightPlan.items.some(row => row.weight % weightPlan.step) || (weightPlan.manual && !weightPlan.recovery && unchanged) }}
      onCancel={() => !weightBuilding && setWeightPlan(null)} onOk={applyWeights} okText={weightPlan?.recovery ? '继续核验并完成' : pinsOnly && !unchanged ? '核对固定设置' : '核对投权'}>
      {weightPlan && <>
        {weightPlan.recovery ? <p>先核验原进度，再完成剩余操作。</p> : <WeightBudget plan={weightPlan}>
          <Button type="link" size="small" disabled={unchanged && !weightPlan.original}
            onClick={() => setWeightPlan(weightPlan.original || { ...weightPlan, used: weightPlan.budget_used, items: weightPlan.items.map(row => ({ ...row, weight: row.bid, pinned: !!row.was_pinned })) })}>{weightPlan.manual || weightPlan.original ? '还原' : '恢复建议'}</Button>
        </WeightBudget>}
        {!weightPlan.recovery && <div className="bid-options">
          <span>确认后固定手调点数，重算只分余量</span>
          {weightPlan.unrestricted ? <Button type="link" onClick={() => {
            const full = weightPlan.unrestricted;
            if (!weightPlan.manual) return setWeightPlan({ ...full, original: weightPlan });
            const items = weightPlan.items.map(row => ({ ...row, pinned: false, weight: full.items.find(item => item.class_id === row.class_id).bid }));
            setWeightPlan({ ...weightPlan, used: full.used, items });
          }}>{weightPlan.items.some(row => row.pinned) ? '解锁并采纳全部' : '采纳全部建议'}</Button>
            : weightPlan.manual && <Button type="link" loading={weightBuilding} onClick={buildWeightPlan}>测算建议</Button>}
        </div>}
        {(weightPlan.warnings || []).map(value => <Alert key={value} type="warning" showIcon message={value} />)}
        {weightPlan.recovery && <Button onClick={() => Modal.confirm({
          title: '结束这份未完成的方案？',
          content: '保留已确认的投权和撤回。请先核验所有待确认操作。',
          okText: '结束方案', cancelText: '保留方案',
          onOk: async () => {
            try {
              await cancelJwxkWeightApplication(weightBatchCode);
              setWeightPlan(null);
              message.success('方案已结束，可以重新规划');
            } catch (error) {
              message.error(error.message || '暂时无法结束方案');
              throw error;
            }
          },
        })}>结束此方案并重新规划</Button>}
        {weightPlan.diagnostics?.entries_per_student > 0 && !weightPlan.recovery && <p className="bid-estimate">
          年级 {weightPlan.diagnostics.grade_size} 人 · 当前共投 {weightPlan.diagnostics.total_current_bidders} 次
          {!weightPlan.diagnostics.market_scope_mismatch && <> · 人均按 {Number(weightPlan.diagnostics.entries_per_student.toFixed(2))} 门估算</>}
        </p>}
        <WeightEditor plan={weightPlan} onChange={setWeightPlan} />
      </>}
    </Modal>
  </main>;
};

export default CourseSelectionWorkspacePage;
