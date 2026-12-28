import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { appLocation } from '../demo/mode';
import {
  Alert,
  Button,
  Card,
  Descriptions,
  Empty,
  Grid,
  Input,
  message,
  Modal,
  Popover,
  Segmented,
  Select,
  Skeleton,
  Space,
  Switch,
  Tabs,
  Tag,
  Tooltip,
} from 'antd';
import {
  ArrowRightOutlined,
  DownOutlined,
  EnvironmentOutlined,
  FilterOutlined,
  ReloadOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import dayjs from 'dayjs';

import {
  AdaptiveModal,
  MobileDetailDrawer,
  MobileFilterDrawer,
} from '../components/mobile/MobileUX';
import {
  getTimetableContext,
  checkScheduleConflicts,
  getPersonalTimetable,
  getTimetableSchedule,
  getTimetableTargetFilterOptions,
  getTimetableTerms,
  getTimetableBootstrap,
  syncTimetable,
  searchTimetableTargets,
} from '../services/api';
import {
  useResourceMemory,
  useCachedResource,
  useResourceIdentity,
  useResourceOfflineMode,
  useResourceRecoveryMode,
} from '../resources/ResourceStore';
import {
  readBrowserTimetableCache,
  writeBrowserTimetableCache,
  subscribeBrowserTimetableCache,
} from '../resources/BrowserTimetableStore';
import { compareAcademicTermsNewestFirst } from '../utils/termSort';
import { mergeSelectionConflictMatches, sameSelectionCourse } from '../utils/jwxkSchedule';
import { jwxkScheduleOverlayMeta } from '../utils/jwxkModes';
import { loadSetting, saveSetting } from '../utils/settings';
import { resolveTimetableSections } from '../utils/timetableSections';
import TimetableDayAgenda from '../components/TimetableDayAgenda';
import { ROOM_FACETS, formatRoomFloor } from '../utils/roomAvailability';
import MergedUpdateSummary from '../components/MergedUpdateSummary';
import {
  agendaDateForDay,
  agendaEventMatchesDate,
  injectTimetableAgenda,
  markFinalMeetings,
  sortAgendaCourses,
} from '../utils/timetableAgenda';
import { getTimetableAgenda, saveTimetableAgenda } from '../services/api';
import { summarizeSystemMessages } from '../utils/systemMessageSummary';
import {
    acknowledgeAndSyncSystemMessagePrompts, unreadSystemMessagePrompts,
} from '../utils/systemMessagePrompt';
import { summarizeTimetableUpdate } from '../utils/resourceUpdateSummary';
import { timetableContentSignature } from '../utils/timetableContent';
import {
  courseAtWeek, courseMatchesWeek, courseNature, courseScheduleDetails, coursesForView, mergeTimetableCourses, timetableClasses,
} from '../utils/timetableCourses';
import RoomFinder from '../components/RoomFinder';
import './TimetablePage.css';

export { timetableContentSignature } from '../utils/timetableContent';

const { useBreakpoint } = Grid;

// Browser snapshots and deep links can outlive the server data that created
// them. Keep stale placeholders out of the timetable API during bootstrap.
export const normalizeTimetableTermCode = value => {
  const text = String(value ?? '').trim();
  if (!text || ['undefined', 'null', 'unknown'].includes(text.toLowerCase())) return '';
  return /^[A-Za-z0-9_-]{1,32}$/.test(text) ? text : '';
};

export const TIMETABLE_MODES = [
  { key: 'personal', label: '我的课表' },
  { key: 'class', label: '班级课表' },
  { key: 'teacher', label: '教师课表' },
  { key: 'room', label: '教室课表' },
];

const MODE_LABELS = Object.fromEntries(TIMETABLE_MODES.map(item => [item.key, item.label]));
const WEEKDAY_NAMES = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'];
const SHORT_WEEKDAY_NAMES = ['一', '二', '三', '四', '五', '六', '日'];
export const TIMETABLE_DAY_ORDER = [7, 1, 2, 3, 4, 5, 6];
const EMPTY_COURSES = [];
const DETAIL_LABELS = {
  campus: '校区',
  building: '教学楼',
  floor: '楼层',
  type: '类型',
  department: '单位',
  use_scope: '使用范围',
  lab_center: '实验中心',
  capacity: '容量',
  title: '职称',
  gender: '性别',
  external: '外聘',
  grade: '年级',
  college: '学院',
  major: '专业',
  direction: '专业方向',
};

export const conflictCandidateFromCourse = course => ({
  id: String(course.id || ''),
  meeting_id: String(course.meeting_id || ''),
  candidate_id: String(course.meeting_id || course.id || ''),
  course_name: String(course.course_name || '未命名课程'),
  course_code: String(course.course_code || ''),
  teaching_class_id: String(course.teaching_class_id || ''),
  weeks: Array.isArray(course.weeks) ? course.weeks : [],
  weekday: Number(course.weekday || 0),
  start_section: Number(course.start_section || 0),
  end_section: Number(course.end_section || 0),
  start_time: String(course.start_time || ''),
  end_time: String(course.end_time || ''),
  location: String(course.location || ''),
  campus: String(course.campus || ''),
});

export const personalConflictMapFromResponse = payload => Object.fromEntries(
  (payload?.results || []).map(result => [
    result.candidate_id || result.candidate_meeting_id,
    {
      status: result.status,
      matches: mergeSelectionConflictMatches(result.matches || []),
    },
  ]),
);

const personalConflictForCourse = (course, conflictMap) => (
  conflictMap[course.meeting_id || course.id] || null
);

const conflictWeeksText = weeks => formatWeekNumbers(weeks) || '周次待确认';

const firstKnownWeeks = (...values) => values.find(value => (
  Array.isArray(value) && value.length > 0
)) || [];

export const conflictMeetingText = meeting => (
  `${conflictWeeksText(firstKnownWeeks(meeting?.weeks, meeting?.baseline_weeks, meeting?.overlapping_weeks))} · 周${SHORT_WEEKDAY_NAMES[(Number(meeting?.weekday || 1)) - 1] || '-'} · 第${meeting?.start_section || '?'}–${meeting?.end_section || '?'}节`
);

const conflictCourseIdentity = course => {
  const name = String(course?.course_name || course?.baseline_course_name || '')
    .replace(/\s+/g, '').toLocaleLowerCase();
  if (name) return `name:${name}`;
  const code = String(course?.course_code || course?.baseline_course_code || '').trim().toLocaleUpperCase();
  if (code) return `code:${code}`;
  const classId = String(
    course?.teaching_class_id || course?.class_id || course?.baseline_teaching_class_id || '',
  ).trim();
  if (classId) return `class:${classId}`;
  return 'unknown:';
};

const uniqueConflictMeetings = meetings => [...new Map((meetings || []).filter(Boolean).map(meeting => [
  [
    Number(meeting.weekday || 0), Number(meeting.start_section || 0), Number(meeting.end_section || 0),
    [...new Set(firstKnownWeeks(meeting.weeks, meeting.baseline_weeks).map(Number))].sort((a, b) => a - b).join(','),
  ].join(':'),
  meeting,
])).values()].sort((a, b) => (
  Number(a.weekday || 0) - Number(b.weekday || 0)
  || Number(a.start_section || 0) - Number(b.start_section || 0)
  || Number(a.end_section || 0) - Number(b.end_section || 0)
));

export const buildConflictCourseScheduleMap = courses => {
  const result = {};
  (courses || []).forEach(course => {
    const meetings = Array.isArray(course?.schedules) && course.schedules.length
      ? course.schedules.map(meeting => ({
        ...meeting,
        course_code: course.course_code,
        course_name: course.course_name,
        teaching_class_id: meeting.teaching_class_id || course.teaching_class_id || course.class_id,
      }))
      : [course];
    meetings.forEach(meeting => {
      const identity = conflictCourseIdentity(meeting);
      if (identity === 'unknown:') return;
      result[identity] = uniqueConflictMeetings([...(result[identity] || []), meeting]);
    });
  });
  return result;
};

export const termConflictDetails = (term, roundTerm, personalCourses, overlayCourses, personalConflicts, roundConflicts) => {
  const inRoundTerm = Boolean(roundTerm) && term === roundTerm;
  return {
    conflictCourseScheduleMap: buildConflictCourseScheduleMap(inRoundTerm ? [...personalCourses, ...overlayCourses] : personalCourses),
    effectiveConflictMap: inRoundTerm ? { ...personalConflicts, ...roundConflicts } : personalConflicts,
  };
};

const fullConflictSchedule = (course, scheduleMap, fallback) => (
  scheduleMap?.[conflictCourseIdentity(course)]?.length
    ? scheduleMap[conflictCourseIdentity(course)]
    : uniqueConflictMeetings(fallback || [course])
);

const groupConflictMatchesByCourse = matches => [...(matches || []).reduce((groups, match) => {
  const identity = conflictCourseIdentity(match);
  const previous = groups.get(identity);
  groups.set(identity, previous
    ? { ...previous, matches: [...previous.matches, match] }
    : { identity, course: match, matches: [match] });
  return groups;
}, new Map()).values()];

const conflictOverlapText = (match, candidate) => {
  const start = Math.max(Number(match.start_section || 0), Number(candidate?.start_section || match.start_section || 0));
  const end = Math.min(Number(match.end_section || 0), Number(candidate?.end_section || match.end_section || 0));
  const sectionText = start > 0 && end >= start ? ` · 第${start}–${end}节` : '';
  return `${conflictWeeksText(match.overlapping_weeks)} · 周${SHORT_WEEKDAY_NAMES[(Number(match.weekday || 1)) - 1] || '-'}${sectionText}`;
};

function PersonalConflictPopover({ course, conflictMap, courseScheduleMap = {}, controlledOpen, children }) {
  const result = personalConflictForCourse(course, conflictMap);
  const matches = result?.status === 'conflict' ? mergeSelectionConflictMatches(result.matches || []) : [];
  if (!matches.length) return children;
  const hasPersonal = matches.some(match => !match.source || String(match.source).includes('personal'));
  const groupedMatches = groupConflictMatchesByCourse(matches);
  const currentSchedule = fullConflictSchedule(course, courseScheduleMap, [course]);
  const content = (
    <div className="timetable-personal-conflict-popover">
      <strong>{hasPersonal ? '与我的课表冲突' : '候选课程之间冲突'}</strong>
      <div className="timetable-conflict-current">
        <small>当前查看</small>
        <b>{course.course_name || '当前课程'}</b>
        {currentSchedule.map((meeting, index) => <span key={`current-${index}`}>{conflictMeetingText(meeting)}</span>)}
      </div>
      <small className="timetable-conflict-list-label">冲突课程</small>
      {groupedMatches.map(group => (
        <div key={group.identity}>
          <b>{group.course.baseline_course_name}</b>
          {fullConflictSchedule(group.course, courseScheduleMap, group.matches).map((meeting, index) => (
            <span key={`baseline-${index}`}>{conflictMeetingText(meeting)}</span>
          ))}
          {group.matches.map((match, index) => (
            <span className="timetable-conflict-overlap" key={`overlap-${index}`}>实际重叠：{conflictOverlapText(match, course)}</span>
          ))}
        </div>
      ))}
    </div>
  );
  return (
    <Popover
      content={content}
      placement="right"
      trigger={['hover', 'focus']}
      {...(controlledOpen == null ? {} : { open: controlledOpen })}
    >
      {children}
    </Popover>
  );
}

const TARGET_FILTER_DEFINITIONS = {
  class: [
    ['grade', '年级'], ['college', '学院'], ['major', '专业'],
    ['direction', '专业方向'], ['campus', '校区'],
  ],
  teacher: [
    ['department', '所在单位'], ['title', '职称'], ['gender', '性别'], ['external', '是否外聘'],
  ],
  room: ROOM_FACETS,
};

const TARGET_FILTER_DESCENDANTS = {
  class: {
    grade: ['college', 'major', 'direction'],
    college: ['major', 'direction'],
    major: ['direction'],
  },
  teacher: {
    department: ['title'],
  },
  room: {
    campus: ['building', 'floor', 'room_type', 'department', 'use_scope', 'lab_center'],
    building: ['floor', 'room_type', 'use_scope', 'lab_center'],
  },
};

const TARGET_FILTER_REQUIRED_PARENTS = {
  class: { major: 'college', direction: 'major' },
  room: { building: 'campus', floor: 'building' },
};

const emptyModeSession = () => ({
  target: null,
  options: [],
  filterOptions: {},
  filterRelations: [],
  filterOptionsLoadedFor: '',
  filters: {},
  search: { keyword: '', page: 0, total: 0 },
});
const createModeSessions = () => ({
  class: emptyModeSession(),
  teacher: emptyModeSession(),
  room: emptyModeSession(),
});

export const preserveModeSessionsForTermChange = sessions => Object.fromEntries(
  Object.entries(sessions).map(([key, saved]) => [key, {
    ...saved,
    target: null,
    options: [],
    filterOptions: {},
    filterRelations: [],
    filterOptionsLoadedFor: '',
    search: { keyword: saved.search?.keyword || '', page: 0, total: 0 },
  }]),
);

const todayWeekday = (now = new Date()) => {
  const day = now.getDay();
  return day === 0 ? 7 : day;
};

const normalizeDate = value => {
  if (!value) return null;
  const date = new Date(`${String(value).slice(0, 10)}T00:00:00`);
  return Number.isNaN(date.getTime()) ? null : date;
};

const dateKey = value => {
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const expectedAcademicTerm = now => {
  const month = now.getMonth() + 1;
  const startYear = month >= 8 ? now.getFullYear() : now.getFullYear() - 1;
  const semester = month >= 8 || month === 1 ? 1 : 2;
  return { startYear, endYear: startYear + 1, semester };
};

const termMatchesDate = (term, now) => {
  const { startYear, endYear, semester } = expectedAcademicTerm(now);
  const text = `${term.code || ''} ${term.name || ''}`;
  if (!text.includes(String(startYear)) || !text.includes(String(endYear))) return false;
  if (semester === 1) return /(?:-|\s|第)1(?:学期|\D|$)|秋/.test(text);
  return /(?:-|\s|第)2(?:学期|\D|$)|春/.test(text);
};

export const selectEffectiveCurrentTerm = (terms = [], currentCode = '', now = new Date()) => {
  if (!terms.length) return '';
  const authoritative = terms.find(item => item.code === currentCode);
  if (authoritative) return authoritative.code;
  const flagged = terms.find(item => item.current);
  if (flagged) return flagged.code;
  const inferred = terms.find(item => termMatchesDate(item, now));
  if (inferred) return inferred.code;
  return '';
};

export const selectDefaultTerm = (terms = [], currentCode = '', now = new Date()) => {
  if (!terms.length) return '';
  const effectiveCurrent = selectEffectiveCurrentTerm(terms, currentCode, now);
  if (effectiveCurrent) return effectiveCurrent;
  return [...terms]
    .sort((left, right) => compareAcademicTermsNewestFirst(
      `${left.code || ''} ${left.name || ''}`,
      `${right.code || ''} ${right.name || ''}`,
    ))[0]?.code || '';
};

export const selectDefaultWeek = (weeks = [], { currentTerm = true, now = new Date() } = {}) => {
  if (!weeks.length) return null;
  if (!currentTerm) return weeks[0].number;
  const today = dateKey(now);
  const containing = weeks.find(item => (
    item.start_date && item.end_date
    && today >= String(item.start_date).slice(0, 10)
    && today <= String(item.end_date).slice(0, 10)
  ));
  if (containing) return containing.number;
  const flagged = weeks.find(item => item.current);
  if (flagged) return flagged.number;
  const dated = weeks
    .map(item => ({ item, start: normalizeDate(item.start_date), end: normalizeDate(item.end_date) }))
    .filter(item => item.start || item.end)
    .sort((left, right) => {
      const leftDistance = Math.min(
        Math.abs((left.start || left.end).getTime() - now.getTime()),
        Math.abs((left.end || left.start).getTime() - now.getTime()),
      );
      const rightDistance = Math.min(
        Math.abs((right.start || right.end).getTime() - now.getTime()),
        Math.abs((right.end || right.start).getTime() - now.getTime()),
      );
      return leftDistance - rightDistance;
    });
  return dated[0]?.item.number || weeks[0].number;
};

export const automaticTimetableNotice = ({
  hasCurrentCourses = false,
  nextTermHasCourses = false,
  nextTermLoadFailed = false,
} = {}) => {
  if (hasCurrentCourses) return '';
  if (nextTermHasCourses) return '当前学期处于无课周，已自动显示下一学期已发布的课表';
  if (nextTermLoadFailed) return '下一学期课表暂无法核验，已显示本学期完整课表';
  return '当前处于无课周，已自动显示本学期完整课表';
};

export const immediateNextTerm = (terms = [], currentCode = '') => {
  const chronological = [...terms].sort((left, right) => -compareAcademicTermsNewestFirst(
    `${left.code || ''} ${left.name || ''}`,
    `${right.code || ''} ${right.name || ''}`,
  ));
  const index = chronological.findIndex(item => item.code === currentCode);
  return index >= 0 ? chronological[index + 1]?.code || '' : '';
};

const sectionRangesOverlap = (left, right) => (
  left.start_section <= right.end_section && right.start_section <= left.end_section
);

const courseIntersects = (left, right) => {
  const sectionsOverlap = sectionRangesOverlap(left, right);
  if (!sectionsOverlap) return false;
  const leftWeeks = Array.isArray(left.weeks) ? left.weeks : [];
  const rightWeeks = Array.isArray(right.weeks) ? right.weeks : [];
  if (
    !left.recurrence_unknown
    && !right.recurrence_unknown
    && leftWeeks.length
    && rightWeeks.length
  ) {
    return leftWeeks.some(week => rightWeeks.includes(week));
  }
  return true;
};

export const groupDayCourses = (courses = []) => {
  const sorted = [...courses].sort((a, b) => (
    a.start_section - b.start_section || b.end_section - a.end_section
  ));
  const groups = [];
  sorted.forEach(course => {
    const group = groups.find(item => item.courses.some(existing => sectionRangesOverlap(existing, course)));
    if (group) {
      group.courses.push(course);
      group.start_section = Math.min(group.start_section, course.start_section);
      group.end_section = Math.max(group.end_section, course.end_section);
    } else {
      groups.push({
        start_section: course.start_section,
        end_section: course.end_section,
        courses: [course],
      });
    }
  });
  return groups.map(group => {
    const orderedCourses = [...group.courses].sort((left, right) => (
      left.start_section - right.start_section
      || right.end_section - left.end_section
      || String(left.id || '').localeCompare(String(right.id || ''))
    ));
    return {
      ...group,
      courses: orderedCourses.map(course => ({
      ...course,
      hasActualConflict: group.courses.some(other => (
        other !== course
        && !sameSelectionCourse(course, other)
        && courseIntersects(course, other)
      )),
      })),
    };
  });
};

// 教务和选课接口有时只在一侧提供教学班 ID。缺少 ID 时也要核对上课位置。
function sameSelectionMeeting(course, overlay) {
  if (!sameSelectionCourse(course, overlay)) return false;
  if (course.teaching_class_id && overlay.teaching_class_id && course.teaching_class_id !== overlay.teaching_class_id) return false;
  return (!course.weekday || !overlay.weekday || course.weekday === overlay.weekday)
    && (!course.start_section || !overlay.start_section || course.start_section === overlay.start_section)
    && (!course.weeks?.length || !overlay.weeks?.length || course.weeks.some(week => overlay.weeks.includes(week)));
}

function supplementSelectionMeeting(course, fallback) {
  if (!fallback) return course;
  if (course.end_section && fallback.end_section && course.end_section !== fallback.end_section) return course;
  const merged = { ...course };
  if (!courseAssessment(course)) merged.assessment_type = courseAssessment(fallback);
  if (!courseTeacherText(course)) merged.teachers = normalizedCourseTeachers(fallback);
  if (!course.weeks?.length && !fallback.recurrence_unknown && fallback.weeks?.length) {
    merged.weeks = fallback.weeks;
    // 展示补齐的周次，冲突判断仍按原记录周次未知处理。
    merged.recurrence_unknown = true;
  }
  return merged;
}

export const mergeScheduleWithSelectionOverlays = (scheduleCourses = [], overlayCourses = [], identify = false) => {
  const baseline = Array.isArray(scheduleCourses) ? scheduleCourses : [];
  const incoming = Array.isArray(overlayCourses) ? overlayCourses : [];
  const confirmed = incoming.filter(item => ['selected', 'other'].includes(item.layer));
  const replacing = incoming.filter(item => ['preview', 'candidate', 'pending'].includes(item.layer));
  const visible = baseline.flatMap(course => {
    const matches = confirmed.filter(item => sameSelectionMeeting(course, item));
    const match = matches[0];
    if (!match && replacing.some(item => sameSelectionMeeting(course, item))) return [];
    if (!identify) return [course];
    const origin = match?.layer || (courseNature(course)?.includes('必修') ? 'required' : 'scheduled');
    // 一次教务排课可能对应多个分段，只有唯一匹配时才补教师、周次等信息。
    return [{
      ...supplementSelectionMeeting(course, matches.length === 1 ? match : null),
      selectionOrigin: origin, selection_type_code: match?.selection_type_code,
      source_id: match?.source_id || course.source_id,
    }];
  });
  const overlays = incoming.flatMap(item => {
    if (confirmed.includes(item)) return visible.some(course => sameSelectionMeeting(course, item)) ? [] : [item];
    if (!replacing.includes(item)) return [item];
    const matches = baseline.filter(course => sameSelectionMeeting(course, item));
    return [matches.length === 1 ? supplementSelectionMeeting(item, matches[0]) : item];
  });
  return [...visible, ...overlays];
};

export const clusterLayoutMetrics = (
  height,
  courseCount,
  requestedFoldedHeights = [],
  layoutOptions = {},
) => {
  const headerHeight = 3;
  const availableHeight = Math.max(height - headerHeight - 3, 64);
  const gap = -3;
  const minimumFoldedHeight = Number(layoutOptions.minimumFoldedHeight || 40);
  const minimumExpandedHeight = Number(layoutOptions.minimumExpandedHeight || 96);
  const capacity = Math.max(2, 1 + Math.floor(
    Math.max(availableHeight - minimumExpandedHeight + gap, 0) / (minimumFoldedHeight + gap),
  ));
  const hasHiddenCourses = courseCount > capacity;
  const visibleCourseCount = hasHiddenCourses ? Math.max(1, capacity - 1) : courseCount;
  const foldedHeights = Array.from({ length: visibleCourseCount }, (_, index) => (
    Math.max(30, Number(requestedFoldedHeights[index] || minimumFoldedHeight))
  ));
  const rowCount = Math.max(visibleCourseCount + (hasHiddenCourses ? 1 : 0), 1);
  const foldedCount = Math.max(rowCount - 1, 0);
  const largestFoldedHeight = foldedCount
    ? Math.floor((availableHeight - minimumExpandedHeight - gap * foldedCount) / foldedCount)
    : minimumFoldedHeight;
  const foldedHeight = Math.max(30, Math.min(minimumFoldedHeight, largestFoldedHeight));
  const expandedHeight = Math.max(
    38,
    availableHeight - foldedHeight * foldedCount - gap * Math.max(rowCount - 1, 0),
  );
  return {
    capacity,
    hasHiddenCourses,
    visibleCourseCount,
    expandedHeight,
    foldedHeight,
    foldedHeights,
    gap,
    headerHeight,
    availableHeight,
  };
};

export const clusterDisplayCapacity = height => clusterLayoutMetrics(height, Number.MAX_SAFE_INTEGER).capacity;

export const clusterStackLayout = (metrics, visibleCourseCount, activeIndex, hasMore = false) => {
  const contentBottom = metrics.headerHeight + metrics.availableHeight;
  const courses = Array.from({ length: visibleCourseCount });
  let cursor = metrics.headerHeight;
  for (let courseIndex = 0; courseIndex < activeIndex; courseIndex += 1) {
    const foldedHeight = metrics.foldedHeights?.[courseIndex] || metrics.foldedHeight;
    courses[courseIndex] = {
      courseIndex,
      expanded: false,
      top: cursor,
      height: foldedHeight,
    };
    cursor += foldedHeight + metrics.gap;
  }
  const activeTop = cursor;
  courses[activeIndex] = {
    courseIndex: activeIndex,
    expanded: true,
    top: activeTop,
    height: Math.max(metrics.expandedHeight, contentBottom - activeTop),
  };
  let bottomCursor = contentBottom;
  let more = null;
  if (hasMore) {
    more = { top: bottomCursor - metrics.foldedHeight, height: metrics.foldedHeight };
    bottomCursor = more.top + metrics.gap;
  }
  for (let courseIndex = visibleCourseCount - 1; courseIndex > activeIndex; courseIndex -= 1) {
    const foldedHeight = metrics.foldedHeights?.[courseIndex] || metrics.foldedHeight;
    const top = bottomCursor - foldedHeight;
    courses[courseIndex] = {
      courseIndex,
      expanded: false,
      top,
      height: foldedHeight,
    };
    bottomCursor = top + metrics.gap;
  }
  return { courses, more };
};

const estimatedTextLines = (value, width = 9) => String(value || '').split('\n').reduce((lines, line) => {
  const units = Array.from(line).reduce((total, character) => (
    total + (/^[\u0000-\u00ff]$/.test(character) ? 0.55 : 1)
  ), 0);
  return lines + Math.max(1, Math.ceil(units / width));
}, 0);

export const estimatedFoldedCourseHeight = (course, viewMode = 'term') => {
  const content = courseCardContent(course);
  const titleLines = estimatedTextLines(content.name, 6.5);
  const summaryLines = viewMode === 'term' ? 1 : estimatedTextLines(`第${course.start_section || 1}–${course.end_section || course.start_section || 1}节`, 10);
  return Math.max(40, Math.ceil(8 + titleLines * 18 + summaryLines * 15));
};

export const estimatedCourseCardHeight = (course, viewMode = 'term', mode = 'personal') => {
  const content = courseCardContent(course, viewMode);
  const contextText = courseContextText(course, mode);
  const titleLines = estimatedTextLines(content.name, 7);
  const roomLines = content.rooms
    ? content.rooms.reduce((lines, room) => lines + estimatedTextLines(room.weeks, 8) + estimatedTextLines(room.location, 6), 0)
    : estimatedTextLines(content.location, 6);
  const contextLines = contextText ? estimatedTextLines(contextText, 8) : 0;
  const typeLines = content.type ? estimatedTextLines(content.type, 9) : 0;
  const informationLines = roomLines + contextLines + typeLines + 1;
  return Math.max(76, 14 + titleLines * 19 + informationLines * 16 + Math.max(informationLines, 1) * 2);
};

export const selectionCompactCourseHeight = course => Math.max(
  44,
  10 + Math.min(estimatedTextLines(courseCardContent(course).name, 7), 3) * 17,
);

const SELECTION_CLUSTER_LAYOUT_OPTIONS = Object.freeze({
  minimumFoldedHeight: 44,
  minimumExpandedHeight: 56,
});

const MOBILE_COMPACT_CLUSTER_LAYOUT_OPTIONS = Object.freeze({
  minimumFoldedHeight: 36,
  minimumExpandedHeight: 52,
});

const mobileCompactFoldedCourseHeight = course => {
  const titleLines = Math.min(estimatedTextLines(courseCardContent(course).name, 2), 3);
  return Math.max(36, 10 + titleLines * 12);
};

const mobileCompactExpandedCourseHeight = (course, viewMode) => {
  const content = courseCardContent(course, viewMode);
  const titleLines = Math.min(estimatedTextLines(content.name, 2), 3);
  // A compact seven-day grid leaves only about 35px per day on a 320px
  // viewport. Use a deliberately conservative width estimate so long room
  // names receive enough row height after a folded course is expanded.
  const locationLines = estimatedTextLines(content.location, 2.4);
  return Math.max(52, 12 + titleLines * 12 + locationLines * 10 + (locationLines ? 6 : 0));
};

const selectionExpandedHeight = (course, mobile) => {
  const { weeks, teacher, assessment } = selectionCardInfo(course);
  const state = Boolean(course.layer || course.selectionOrigin);
  const titleLines = Math.min(estimatedTextLines(course.course_name, mobile ? 2 : 5), mobile ? 3 : 2);
  const weekLines = weeks ? Math.min(weeks.split('、').length, 2) : 0;
  if (mobile) {
    const teacherLines = teacher ? (teacher.length > 3 ? 2 : 1) : 0;
    const lines = weekLines + teacherLines + (assessment ? 1 : 0) + (state ? 1 : 0);
    return 6 + (titleLines + lines) * 13;
  }
  // 桌面端状态和考核同行。长教师名单只占一行，完整名单在详情中。
  const lines = Math.max(weekLines, course.hasActualConflict ? 1 : 0) + (teacher ? 1 : 0) + (state || assessment ? 1 : 0);
  return 8 + titleLines * 17 + lines * 16;
};

export const selectionClusterRequiredHeight = (courses, mobile = false) => {
  if (!courses.length) return 48;
  if (courses.length === 1) return selectionExpandedHeight(courses[0], mobile) + 6;
  const folded = courses.map(selectionCompactCourseHeight);
  const totalFolded = folded.reduce((sum, height) => sum + height, 0);
  const largestExpansion = Math.max(...courses.map((course, index) => (
    Math.max(SELECTION_CLUSTER_LAYOUT_OPTIONS.minimumExpandedHeight, selectionExpandedHeight(course, mobile)) - folded[index]
  )));
  // 网格与叠层各留上下 3px。展开第一门时，下方折叠项间还要留出 3px 间距。
  return totalFolded + largestExpansion + 12 + 3 * (courses.length - 2);
};

export const adaptiveSectionHeights = (sections, coursesByDay, viewMode = 'term', mode = 'personal') => {
  const heights = Array.from({ length: sections.length }, () => 64);
  const constraints = [];
  TIMETABLE_DAY_ORDER.forEach(day => {
    groupDayCourses(coursesByDay[day] || []).forEach(group => {
      const start = Math.max(Number(group.start_section || 1) - 1, 0);
      const end = Math.min(Math.max(Number(group.end_section || group.start_section || 1), start + 1), sections.length);
      const expandedRequired = Math.max(...group.courses.map(course => estimatedCourseCardHeight(course, viewMode, mode)));
      const foldedHeights = group.courses.map(course => estimatedFoldedCourseHeight(course, viewMode));
      const required = group.courses.length === 1
        ? expandedRequired
        : Math.max(...group.courses.map((course, activeIndex) => (
          estimatedCourseCardHeight(course, viewMode, mode)
          + foldedHeights.reduce((total, value, foldedIndex) => (
            total + (foldedIndex === activeIndex ? 0 : value)
          ), 0)
          - 3 * (group.courses.length - 1)
        )));
      constraints.push({ start, end, required: required + 6 });
    });
  });
  constraints
    .sort((left, right) => (left.end - left.start) - (right.end - right.start))
    .forEach(({ start, end, required }) => {
      if (end <= start) return;
      const current = heights.slice(start, end).reduce((total, value) => total + value, 0);
      const deficit = Math.max(required - current, 0);
      if (!deficit) return;
      const addition = deficit / (end - start);
      for (let index = start; index < end; index += 1) heights[index] += addition;
    });
  return heights.map(value => Math.ceil(value));
};

export const selectionSectionHeights = (sections, coursesByDay, mobile = false) => {
  const heights = Array.from({ length: sections.length }, () => 48);
  const constraints = [];
  TIMETABLE_DAY_ORDER.forEach(day => {
    groupDayCourses(coursesByDay[day] || []).forEach(group => {
      const start = Math.max(Number(group.start_section || 1) - 1, 0);
      const end = Math.min(
        Math.max(Number(group.end_section || group.start_section || 1), start + 1),
        sections.length,
      );
      const required = selectionClusterRequiredHeight(group.courses, mobile);
      constraints.push({ start, end, required });
    });
  });
  constraints
    .sort((left, right) => (left.end - left.start) - (right.end - right.start))
    .forEach(({ start, end, required }) => {
      if (end <= start) return;
      const current = heights.slice(start, end).reduce((total, value) => total + value, 0);
      const deficit = Math.max(required - current, 0);
      if (!deficit) return;
      const addition = deficit / (end - start);
      for (let index = start; index < end; index += 1) heights[index] += addition;
    });
  return heights.map(value => Math.ceil(value));
};

export const mobileCompactSectionHeights = (sections, coursesByDay, viewMode) => {
  const heights = Array.from({ length: sections.length }, () => 52);
  const constraints = [];
  TIMETABLE_DAY_ORDER.forEach(day => {
    groupDayCourses(coursesByDay[day] || []).forEach(group => {
      const start = Math.max(Number(group.start_section || 1) - 1, 0);
      const end = Math.min(
        Math.max(Number(group.end_section || group.start_section || 1), start + 1),
        sections.length,
      );
      const foldedHeights = group.courses.map(mobileCompactFoldedCourseHeight);
      const required = group.courses.length === 1
        ? mobileCompactExpandedCourseHeight(group.courses[0], viewMode)
        : Math.max(...group.courses.map((course, activeIndex) => (
          mobileCompactExpandedCourseHeight(course, viewMode)
          + foldedHeights.reduce((total, foldedHeight, foldedIndex) => (
            total + (foldedIndex === activeIndex ? 0 : foldedHeight)
          ), 0)
          - 3 * (group.courses.length - 1)
        )));
      constraints.push({ start, end, required: required + 6 });
    });
  });
  constraints
    .sort((left, right) => (left.end - left.start) - (right.end - right.start))
    .forEach(({ start, end, required }) => {
      if (end <= start) return;
      const current = heights.slice(start, end).reduce((total, value) => total + value, 0);
      const deficit = Math.max(required - current, 0);
      if (!deficit) return;
      const addition = deficit / (end - start);
      for (let index = start; index < end; index += 1) heights[index] += addition;
    });
  return heights.map(value => Math.ceil(value));
};

const uniqueTexts = values => [...new Set(values.filter(Boolean).map(value => String(value).trim()).filter(Boolean))];

export const formatWeekNumbers = (weeks = [], compact = false) => {
  const values = [...new Set(weeks.filter(Number.isInteger))].sort((left, right) => left - right);
  if (!values.length) return '';
  if (values.length >= 4 && values.every((week, i) => week === values[0] + i * 2)) {
    const parity = values[0] % 2 ? '单' : '双';
    return values[0] + '–' + values[values.length - 1] + (compact ? parity : ' 周（' + parity + '）');
  }
  const ranges = [];
  let start = values[0];
  let end = values[0];
  values.slice(1).forEach(value => {
    if (value === end + 1) {
      end = value;
      return;
    }
    ranges.push(start === end ? `${start}` : `${start}–${end}`);
    start = value;
    end = value;
  });
  ranges.push(start === end ? `${start}` : `${start}–${end}`);
  if (compact) return ranges.length > 2 ? `共${values.length}周` : ranges.join('周\n') + '周';
  return `${ranges.join('、')} 周`;
};

const meetingTimeLabel = meeting => {
  const day = WEEKDAY_NAMES[meeting.weekday - 1] || '未安排';
  if (!meeting.start_section) return day;
  const end = meeting.end_section && meeting.end_section !== meeting.start_section ? '–' + meeting.end_section : '';
  return day + ' · 第' + meeting.start_section + end + '节';
};

const courseLocation = course => {
  const rawLocation = String(course.location || '').trim();
  const campus = course.campus;
  if (!campus || rawLocation.includes(' / ')) return rawLocation || '地点待定';
  if (rawLocation.includes(campus) && !rawLocation.startsWith(campus)) return rawLocation;
  const room = rawLocation.startsWith(campus) ? rawLocation.slice(campus.length).replace(/^[ ·]+/, '') : rawLocation;
  return room ? campus + ' · ' + room : campus;
};

// 学期卡片按实际地点合并周次。仅更换教师时，地点仍然只显示一次。
const cardLocations = (course, viewMode) => {
  if (viewMode !== 'term' || course.agenda_event_id) return { location: courseLocation(course) };
  const parts = course.week_arrangements?.length ? course.week_arrangements : [course];
  const weeksByRoom = new Map();
  for (const part of parts) {
    const location = courseLocation(part);
    if (!weeksByRoom.has(location)) weeksByRoom.set(location, []);
    weeksByRoom.get(location).push(...(part.weeks || []));
  }
  const rooms = Array.from(weeksByRoom, ([location, weeks]) => ({
    weeks: formatWeekNumbers(weeks) || '周次待确认', location,
  }));

  // 七日缩略格与详情顶部只需要简短的地点摘要。
  const addresses = [...weeksByRoom.keys()];
  const campus = parts[0].campus;
  const prefix = campus && campus + ' · ';
  const sharedCampus = addresses.length > 1 && prefix && addresses.every(name => name.startsWith(prefix));
  const location = sharedCampus
    ? [campus, ...addresses.map(name => name.slice(prefix.length))].join('\n')
    : addresses.join('\n');
  return { location, rooms };
};

const cardScheduleLabel = content => content.rooms
  ? content.rooms.map(room => room.weeks + ' ' + room.location).join('，')
  : content.location;

function CourseLocations({ content, mobile = false }) {
  return (content.rooms || [content]).map(({ weeks, location }) => (
    <React.Fragment key={location}>
      {weeks && <span className={mobile ? 'mobile-course-weeks' : 'course-weeks'}>{weeks}</span>}
      <span className={mobile ? 'mobile-course-location' : 'course-location'}><EnvironmentOutlined /> {location}</span>
    </React.Fragment>
  ));
}

function StackedCourseLocations({ course, content, expanded, sectionText }) {
  const rooms = expanded ? content.rooms || [content] : [{
    weeks: content.rooms && (formatWeekNumbers(course.weeks) || '周次待确认'),
  }];
  return rooms.map(({ weeks, location }, index) => (
    <React.Fragment key={location || 'summary'}>
      <span className="timetable-cluster-stack-caption">
        <span className={weeks ? 'timetable-cluster-stack-summary is-week-text' : 'timetable-cluster-stack-summary'}>
          {weeks || sectionText}
        </span>
        {index === 0 && course.hasActualConflict && <small className="timetable-cluster-stack-conflict">冲突</small>}
      </span>
      {location && <span className="timetable-cluster-stack-detail"><EnvironmentOutlined /> {location}</span>}
    </React.Fragment>
  ));
}

const courseAssessment = course => course.assessment_type || course.tags?.find(tag => /^(考试|考查)$/.test(tag));

const selectionCardInfo = course => ({
  weeks: formatWeekNumbers(course.weeks || []),
  teacher: courseTeacherText(course),
  assessment: courseAssessment(course),
});

const selectionCardLabel = ({ weeks, teacher, assessment }) => (
  [weeks, teacher, assessment].filter(Boolean).join('，')
);

function compactTeacherLabel(teacher) {
  const names = uniqueTexts(teacher.split(/[、,，;；]/));
  return names.length > 2 ? `${names[0]}\n等${names.length}人` : names.join('\n');
}

function SelectionCourseInfo({ course, info, mobile }) {
  const { weeks, teacher, assessment } = info;
  const state = mobile ? compactSelectionLabel(course) : selectionCourseStateLabel(course);
  const conflict = !mobile && course.hasActualConflict;
  if (!weeks && !teacher && !assessment && !state && !conflict) return null;
  return (
    <span className="selection-card-facts">
      {(weeks || conflict) && <span className="selection-card-row">
        {weeks && <span className="selection-card-weeks" title={weeks}>{mobile ? formatWeekNumbers(course.weeks, true) : weeks}</span>}
        {conflict && <small className="selection-stack-conflict">冲突</small>}
      </span>}
      {teacher && <span className="selection-card-teacher" title={teacher}>{mobile ? compactTeacherLabel(teacher) : teacher}</span>}
      {(state || assessment) && <span className="selection-card-row">
        {state && <small className="selection-course-state" title={state} data-short={mobile ? undefined : compactSelectionLabel(course)}>
          <span>{state}</span>
        </small>}
        {assessment && <span className="selection-card-assessment">{assessment}</span>}
      </span>}
    </span>
  );
}

export const courseCardContent = (course, viewMode) => ({
  name: course.course_name || '未命名课程',
  ...cardLocations(course, viewMode),
  type: uniqueTexts([courseNature(course), courseAssessment(course)]).join(' · ')
    || (course.activity_type_label === '课程' ? '' : course.activity_type_label || ''),
});

const courseContextText = (course, mode) => {
  const teachers = courseTeacherText(course);
  const classes = courseClassText(course);
  if (mode === 'teacher') return classes || teachers;
  if (mode === 'room') return uniqueTexts([classes, teachers]).join(' · ');
  return teachers || classes;
};

export const courseIsPreselected = course => Boolean(
  course?.preselected || (course?.tags || []).some(tag => String(tag).includes('预选'))
);

const compactSelectionLabel = course => {
  const labels = { required: '必修', scheduled: '已排', other: '跨轮', pending: '已投',
    preview: '预览', candidate: '候选', selected: course.selection_type_code === '02' ? '抢到' : '已选' };
  return labels[course.layer || course.selectionOrigin];
};

export const selectionCourseStateLabel = course => {
  if (course?.selectionOrigin) return jwxkScheduleOverlayMeta(course.selectionOrigin, course.selection_type_code).label;
  if (!course?.layer) return '';
  const explicit = [...(course.tags || []), course.course_type].find(
    value => ['已抢到课程', '已选课程'].includes(String(value || '').trim()),
  );
  return explicit || jwxkScheduleOverlayMeta(
    course.layer, course.selection_type_code,
  ).label;
};

const courseLayerClass = course => {
  const origin = course.layer || course.selectionOrigin;
  const layer = origin === 'candidate' ? ' is-plan-candidate' : origin ? ' is-selection-' + origin : '';
  return layer + (courseIsPreselected(course) ? ' is-preselected' : '') + (course.selectionFocus ? ' is-selection-focus' : '');
};

// Compatibility helper retained for callers/tests; card rendering no longer trusts official line order.
export const courseVisibleLines = course => {
  const content = courseCardContent(course);
  return [content.name, content.location, content.type].filter(Boolean);
};

const gradeRank = value => {
  const text = String(value || '');
  const fullYear = text.match(/(?:19|20)\d{2}/);
  if (fullYear) return Number(fullYear[0]);
  const shortYear = text.match(/(?:^|\D)(\d{2})(?:\D|$)/);
  return shortYear ? 2000 + Number(shortYear[1]) : Number.NEGATIVE_INFINITY;
};

export const sortGradeOptionsNewestFirst = options => [...(options || [])].sort((left, right) => (
  gradeRank(`${right.label || ''} ${right.value || ''}`)
  - gradeRank(`${left.label || ''} ${left.value || ''}`)
));

export const sortTargetsByRecentGrade = items => [...(items || [])].sort((left, right) => (
  gradeRank(`${right.details?.grade || ''} ${right.filter_values?.grade || ''}`)
  - gradeRank(`${left.details?.grade || ''} ${left.filter_values?.grade || ''}`)
));

export const mergeTargetOptions = (previous, next) => {
  const byId = new Map(previous.map(item => [item.id, item]));
  next.forEach(item => byId.set(item.id, item));
  return sortTargetsByRecentGrade([...byId.values()]);
};

export const mergeTargetFilterOptions = (catalog = [], loaded = []) => {
  const values = new Map();
  [...catalog, ...loaded].forEach(option => {
    if (option?.value && option?.label) values.set(option.value, option.label);
  });
  return [...values.entries()]
    .sort((left, right) => String(left[1]).localeCompare(String(right[1]), 'zh-CN'))
    .map(([value, label]) => ({ value, label }));
};

export const facetTargetFilterOptions = (
  key,
  catalog = [],
  relations = [],
  filters = {},
  filterOrder = [],
) => {
  const currentIndex = filterOrder.indexOf(key);
  const active = Object.entries(filters).filter(([filterKey, value]) => (
    filterKey !== key
    && value !== ''
    && value != null
    && !['has_schedule', 'min_capacity', 'max_capacity'].includes(filterKey)
    && (!filterOrder.length || (
      filterOrder.indexOf(filterKey) >= 0
      && filterOrder.indexOf(filterKey) < currentIndex
    ))
  ));
  if (!active.length || !relations.length) return catalog;
  const allowed = new Set(
    relations
      .filter(relation => active.every(([filterKey, value]) => relation[filterKey] === String(value)))
      .map(relation => relation[key])
      .filter(Boolean),
  );
  return catalog.filter(option => allowed.has(String(option.value)));
};

export const targetFilterMissingParent = (mode, key, filters = {}) => {
  const parent = TARGET_FILTER_REQUIRED_PARENTS[mode]?.[key];
  return parent && !filters[parent] ? parent : '';
};

export const updateTargetFilterDraft = (
  mode,
  previous,
  key,
  value,
  relations = [],
  filterOrder = [],
) => {
  const next = { ...previous };
  if (value === '' || value == null) delete next[key];
  else next[key] = value;
  const descendants = TARGET_FILTER_DESCENDANTS[mode]?.[key] || [];
  if (!relations.length || !filterOrder.length) {
    descendants.forEach(descendant => delete next[descendant]);
    return next;
  }
  descendants.forEach(descendant => {
    if (next[descendant] == null) return;
    if (targetFilterMissingParent(mode, descendant, next)) {
      delete next[descendant];
      return;
    }
    const descendantIndex = filterOrder.indexOf(descendant);
    const relevant = filterOrder.slice(0, descendantIndex + 1)
      .filter(filterKey => next[filterKey] !== '' && next[filterKey] != null);
    const remainsValid = relations.some(relation => relevant.every(filterKey => (
      relation[filterKey] === String(next[filterKey])
    )));
    if (!remainsValid) delete next[descendant];
  });
  return next;
};

export const shouldLoadMoreTargets = ({ loading, loaded, total, scrollTop, clientHeight, scrollHeight }) => (
  !loading && loaded < total && scrollTop + clientHeight >= scrollHeight - 24
);

export const usableTargetFilterDefinitions = (
  definitions,
) => definitions || [];

export const preferredMobileDay = (coursesByDay, today = todayWeekday()) => {
  if ((coursesByDay[today] || []).length) return today;
  const teachingDays = TIMETABLE_DAY_ORDER.filter(day => (coursesByDay[day] || []).length);
  if (!teachingDays.length) return today;
  return teachingDays.sort((left, right) => Math.abs(left - today) - Math.abs(right - today))[0];
};

const timeToMinutes = value => {
  const match = String(value || '').match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
};

export const isCourseHappeningNow = (
  course,
  {
    now = new Date(),
    currentTerm = false,
    currentWeekNumber = null,
    viewMode,
    weekNumber = null,
  } = {},
) => {
  if (!course || !currentTerm || !currentWeekNumber) return false;
  if (viewMode === 'week' && weekNumber !== currentWeekNumber) return false;
  if (course.agenda_date && course.agenda_date !== dateKey(now)) return false;
  if (course.weekday !== todayWeekday(now)) return false;
  if (
    course.recurrence_unknown
    || !Array.isArray(course.weeks)
    || !course.weeks.includes(currentWeekNumber)
  ) return false;
  const start = timeToMinutes(course.start_time);
  const end = timeToMinutes(course.end_time);
  if (start == null || end == null) return false;
  const current = now.getHours() * 60 + now.getMinutes();
  return current >= start && current <= end;
};

const normalizedCourseTeachers = course => uniqueTexts([
  ...(Array.isArray(course?.teachers) ? course.teachers : []),
  course?.teacher,
]);

export const courseTeacherText = course => normalizedCourseTeachers(course).join('、');

export const courseClassText = course => timetableClasses(course || {}).join('、');

export const mobileCourseContext = (course, mode = 'personal') => {
  const teacher = courseTeacherText(course);
  const classes = courseClassText(course);
  if (mode === 'teacher') return { teacher: '', classes };
  if (mode === 'room') return { teacher, classes };
  return { teacher, classes: '' };
};

export const queryTimetableSubjectMatches = ({
  mode = 'personal',
  schedule = null,
  targetId = '',
  termCode = '',
  campusCode = '',
} = {}) => Boolean(
  schedule
  && schedule.mode === mode
  && String(schedule.target_id || '') === String(targetId || '')
  && String(schedule.term_code || '') === String(termCode || '')
  && String(schedule.campus_code || '') === String(campusCode || '')
);

export const queryTimetableScheduleMatches = (selection = {}) => (
  queryTimetableSubjectMatches(selection)
  && (selection.viewMode === 'term'
    ? selection.schedule.week == null
    : selection.schedule.week != null
      && selection.weekNumber != null
      && Number(selection.schedule.week) === Number(selection.weekNumber))
);

export const shouldShowQueryTimetablePending = ({
  mode = 'personal',
  target = null,
  scheduleMatches = false,
  loading = false,
  error = null,
} = {}) => mode !== 'personal' && Boolean(target) && loading && !scheduleMatches && !error;

export function MobileTimetableNotices({
  error, recoveryNotice, conflictError, onRetry,
}) {
  const messages = uniqueTexts([
    error?.message,
    recoveryNotice,
    conflictError,
  ]);
  if (!messages.length) return null;
  return (
    <div className="timetable-mobile-notices">
      <Alert
        type={error ? 'error' : 'warning'}
        showIcon
        message={messages[0]}
        description={messages.length > 1
          ? messages.slice(1).map(text => <div key={text}>{text}</div>)
          : undefined}
        className={error ? 'timetable-error' : undefined}
        action={error && error.stage !== 'recovery' && <Button size="small" onClick={onRetry}>重试</Button>}
      />
    </div>
  );
}

function QueryTimetablePending({ mode, viewMode, weekNumber, isMobile, includeRange = false, retained = false }) {
  const range = includeRange
    ? (viewMode === 'week' ? `第 ${weekNumber} 周` : '全学期')
    : '';
  return (
    <>
      <div className="timetable-query-pending-copy">
        <strong>{retained ? '正在更新课表，暂显示上次查询结果' : '等待拉取课表'}</strong>
        <span>正在从教务系统读取{range}{MODE_LABELS[mode]}，返回后会自动显示。</span>
      </div>
      {!retained && <Skeleton active title={false} paragraph={{ rows: isMobile ? 4 : 7 }} />}
    </>
  );
}

/**
 * Derive the compact mobile summary from the account's complete timetable.
 * This deliberately uses today's weekday/current teaching week rather than the
 * currently selected day, so it remains useful while browsing another day.
 */
export const mobileCourseSummary = (
  courses = [],
  { now = new Date(), currentTerm = false, currentWeekNumber = null, weeks = [] } = {},
) => {
  if (!currentTerm || !currentWeekNumber) return { kind: 'complete', label: '今明两天课程结束', courses: [] };
  const today = todayWeekday(now);
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  const timedToday = (courses || [])
    .filter(course => (
      Number(course?.weekday) === today
      && !course?.recurrence_unknown
      && Array.isArray(course?.weeks)
      && course.weeks.includes(currentWeekNumber)
      && timeToMinutes(course?.start_time) != null
      && timeToMinutes(course?.end_time) != null
    ))
    .map(course => courseAtWeek(course, currentWeekNumber))
    .sort((left, right) => (
      timeToMinutes(left.start_time) - timeToMinutes(right.start_time)
      || timeToMinutes(left.end_time) - timeToMinutes(right.end_time)
      || String(left.course_name || '').localeCompare(String(right.course_name || ''))
    ));
  const active = timedToday.filter(course => (
    currentMinutes >= timeToMinutes(course.start_time)
    && currentMinutes < timeToMinutes(course.end_time)
  ));
  if (active.length) {
    return {
      kind: 'current',
      label: '当前',
      weekNumber: currentWeekNumber,
      course: active[0],
      courses: active,
      count: active.length,
    };
  }
  const upcoming = timedToday.find(course => timeToMinutes(course.start_time) > currentMinutes);
  if (upcoming) {
    return {
      kind: 'next',
      label: '下节',
      weekNumber: currentWeekNumber,
      course: upcoming,
      courses: [upcoming],
      startTime: upcoming.start_time,
    };
  }
  const tomorrow = today === 7 ? 1 : today + 1;
  let tomorrowWeek = currentWeekNumber;
  if (today === 6) {
    const orderedWeeks = (weeks || [])
      .map(item => Number(item?.number))
      .filter(Number.isFinite)
      .sort((left, right) => left - right);
    tomorrowWeek = orderedWeeks.find(number => number > currentWeekNumber) || null;
  }
  const tomorrowCourse = tomorrowWeek == null ? null : (courses || [])
    .filter(course => (
      Number(course?.weekday) === tomorrow
      && !course?.recurrence_unknown
      && Array.isArray(course?.weeks)
      && course.weeks.includes(tomorrowWeek)
      && timeToMinutes(course?.start_time) != null
    ))
    .map(course => courseAtWeek(course, tomorrowWeek))
    .sort((left, right) => (
      timeToMinutes(left.start_time) - timeToMinutes(right.start_time)
      || String(left.course_name || '').localeCompare(String(right.course_name || ''))
    ))[0];
  if (tomorrowCourse) {
    return {
      kind: 'tomorrow',
      label: '明日',
      weekNumber: tomorrowWeek,
      course: tomorrowCourse,
      courses: [tomorrowCourse],
      startTime: tomorrowCourse.start_time,
    };
  }
  return { kind: 'complete', label: '今明两天课程结束', courses: [] };
};

export const nextTimetableCourseWeek = (course, weeks = [], now = new Date()) => {
  const day = Number(course?.weekday);
  const dayIndex = TIMETABLE_DAY_ORDER.indexOf(day);
  const currentWeek = selectDefaultWeek(weeks, { now });
  if (dayIndex < 0 || currentWeek == null || !Array.isArray(course?.weeks)) return null;
  const todayIndex = TIMETABLE_DAY_ORDER.indexOf(todayWeekday(now));
  const end = timeToMinutes(course.end_time);
  const todayEnded = dayIndex === todayIndex && end != null
    && now.getHours() * 60 + now.getMinutes() >= end;
  const available = new Set((weeks || []).map(item => Number(item.number)));
  return [...new Set(course.weeks.map(Number))]
    .filter(number => Number.isFinite(number) && available.has(number))
    .sort((left, right) => left - right)
    .find(number => number > currentWeek || (
      number === currentWeek && (dayIndex > todayIndex || (dayIndex === todayIndex && !todayEnded))
    )) ?? null;
};

export const adjacentMobileTimetableDay = ({ day, week, direction, weeks = [] }) => {
  const dayIndex = TIMETABLE_DAY_ORDER.indexOf(Number(day));
  if (dayIndex < 0 || ![-1, 1].includes(direction)) return null;
  const nextIndex = dayIndex + direction;
  if (nextIndex >= 0 && nextIndex < TIMETABLE_DAY_ORDER.length) {
    return { day: TIMETABLE_DAY_ORDER[nextIndex], week };
  }
  const orderedWeeks = (weeks || [])
    .map(item => Number(item?.number))
    .filter(Number.isFinite)
    .sort((left, right) => left - right);
  const weekIndex = orderedWeeks.indexOf(Number(week));
  const nextWeek = orderedWeeks[weekIndex + direction];
  if (weekIndex < 0 || nextWeek == null) return null;
  return {
    day: direction > 0 ? TIMETABLE_DAY_ORDER[0] : TIMETABLE_DAY_ORDER[TIMETABLE_DAY_ORDER.length - 1],
    week: nextWeek,
  };
};

export const adjacentMobileTimetableWeek = ({ week, direction, weeks = [] }) => {
  if (![-1, 1].includes(direction)) return null;
  const orderedWeeks = (weeks || [])
    .map(item => Number(item?.number))
    .filter(Number.isFinite)
    .sort((left, right) => left - right);
  const weekIndex = orderedWeeks.indexOf(Number(week));
  if (weekIndex < 0) return null;
  return orderedWeeks[weekIndex + direction] ?? null;
};

export const mobileInitialFocusAnchor = (viewMode, weekAnchor, dayAnchor) => (
  viewMode === 'week' ? weekAnchor : dayAnchor
);

export const timetableCacheIndicator = ({ payload, source = payload?.source, failed = false, loading = false } = {}) => {
  if (loading) return { state: 'server', label: '正在核验课表' };
  if (failed || payload?.cache?.last_error_kind) {
    return { state: 'error', label: '课表核验失败，点击重试' };
  }
  if (source === 'browser' || payload?.cache?.is_browser) {
    return { state: 'local', label: '当前显示本机课表快照' };
  }
  if (payload?.is_fresh === true || payload?.cache?.is_stale === false) {
    return { state: 'fresh', label: '课表已核验' };
  }
  return { state: 'server', label: '当前显示服务器缓存' };
};

const timetableTime = value => value && dayjs(value).isValid() ? dayjs(value).format('YYYY-MM-DD HH:mm:ss') : '';

const timetableRefreshDetails = (indicator, payload) => {
  const checked = timetableTime(payload?.cache?.last_checked_at);
  const changed = timetableTime(payload?.cache?.saved_at || payload?.last_update);
  return [
    (indicator.state !== 'fresh' || !checked) && indicator.label,
    checked && `上次成功核验 ${checked}`,
    changed && changed !== checked && `内容更新 ${changed}`,
  ].filter(Boolean);
};

const browserTimetablePreview = payload => ({
  ...payload,
  source: 'browser',
  is_fresh: false,
  cache: { ...payload.cache, is_browser: true, is_stale: true },
});

export const timetableRecoveryNoticeClassName = isMobile => (
  `timetable-recovery-notice timetable-recovery-notice-${isMobile ? 'below' : 'top'}`
);

export const shouldHighlightToday = ({
  termCode,
  currentTermCode,
  viewMode,
  weekNumber,
  currentWeekNumber,
}) => Boolean(
  termCode
  && termCode === currentTermCode
  && currentWeekNumber != null
  && (viewMode === 'term' || weekNumber === currentWeekNumber),
);

export { courseMatchesWeek };

export const personalScheduleView = (payload, campusCode, viewMode, weekNumber) => ({
  mode: 'personal',
  term_code: payload.term_code,
  campus_code: campusCode,
  target_id: '',
  week: viewMode === 'week' ? weekNumber : null,
  courses: coursesForView(
    mergeTimetableCourses(payload.courses), campusCode, payload.campuses, viewMode === 'week' ? weekNumber : null,
  ),
  unscheduled: payload.unscheduled || [],
  practices: payload.practices || [],
  source: payload.source,
  is_fresh: payload.is_fresh,
  last_update: payload.last_update,
  cache: payload.cache,
});

export const selectPersonalOpeningWeek = ({
  weeks = [], savedWeek = null, viewMode = 'week', currentTerm = false,
} = {}) => {
  if (viewMode === 'week' && currentTerm) {
    return selectDefaultWeek(weeks, { currentTerm: true });
  }
  return weeks.some(item => item.number === savedWeek)
    ? savedWeek
    : selectDefaultWeek(weeks, { currentTerm });
};

export const restorePersonalTimetableMemory = (memory, requestedTerm = '') => {
  const payload = memory?.payload;
  const currentTermCode = normalizeTimetableTermCode(
    memory?.currentTermCode || payload?.term_code || '',
  );
  const payloadTermCode = normalizeTimetableTermCode(payload?.term_code);
  const normalizedRequestedTerm = normalizeTimetableTermCode(requestedTerm);
  const nextTermCode = immediateNextTerm(memory?.terms || [], currentTermCode);
  if (
    !payload
    || !currentTermCode
    || !payloadTermCode
    || ![currentTermCode, nextTermCode].includes(payloadTermCode)
    || (normalizedRequestedTerm && normalizedRequestedTerm !== payloadTermCode)
  ) return null;
  const campuses = payload.campuses || [];
  const campusCode = campuses.some(item => item.code === memory.campusCode)
    ? memory.campusCode
    : campuses[0]?.code || '';
  const viewMode = memory.viewMode === 'term' ? 'term' : 'week';
  const weeks = payload.weeks || [];
  const isCurrentTerm = payload.term_code === currentTermCode;
  const weekNumber = selectPersonalOpeningWeek({
    weeks,
    savedWeek: memory.weekNumber,
    viewMode,
    currentTerm: isCurrentTerm,
  });
  const sectionsByCampus = payload.sections_by_campus || {};
  const sections = sectionsByCampus[campusCode]
    || Object.values(sectionsByCampus).find(rows => Array.isArray(rows) && rows.length)
    || [];
  return {
    terms: memory.terms || [],
    currentTermCode,
    termCode: payloadTermCode,
    context: { campuses, weeks, sections },
    campusCode,
    viewMode,
    weekNumber,
    personalPayload: payload,
    schedule: personalScheduleView(payload, campusCode, viewMode, weekNumber),
  };
};

export const timetableSnapshotIsNewer = (candidate, current) => {
  if (!candidate) return false;
  if (!current) return true;
  const candidateChecked = Date.parse(candidate.cache?.last_checked_at || candidate.last_update || '') || 0;
  const currentChecked = Date.parse(current.cache?.last_checked_at || current.last_update || '') || 0;
  if (candidateChecked !== currentChecked) return candidateChecked > currentChecked;
  const candidateAttempt = Date.parse(candidate.cache?.last_attempt_at || '') || 0;
  const currentAttempt = Date.parse(current.cache?.last_attempt_at || '') || 0;
  if (candidateAttempt !== currentAttempt) return candidateAttempt > currentAttempt;
  const candidateSaved = Date.parse(candidate.cache?.saved_at || candidate.last_update || '') || 0;
  const currentSaved = Date.parse(current.cache?.saved_at || current.last_update || '') || 0;
  if (candidateSaved !== currentSaved) return candidateSaved > currentSaved;
  if (current.cache?.is_browser && !candidate.cache?.is_browser) return true;
  return Boolean(candidate.cache?.revision && candidate.cache.revision !== current.cache?.revision);
};

export const timetableContentChanged = (candidate, current) => Boolean(
  candidate && current && timetableContentSignature(candidate) !== timetableContentSignature(current),
);

// A background refresh may contain changes for another week.  Compare only
// what the user can currently see before deciding whether to interrupt them
// with the update dialog; the complete payload is still applied silently.
export const personalPayloadForDisplayedView = (payload, {
  viewMode = 'week', weekNumber = null, campusCode = '',
} = {}) => {
  if (!payload) return null;
  const campuses = payload.campuses || [];
  return {
    ...payload,
    campuses: [],
    weeks: [],
    sections_by_campus: {},
    courses: coursesForView(payload.courses, campusCode, campuses, viewMode === 'week' ? weekNumber : null).map(course => {
      if (viewMode !== 'week' || !weekNumber || course.recurrence_unknown || !course.weeks?.length) return course;
      const { week_arrangements, ...meeting } = course;
      return { ...meeting, weeks: [weekNumber] };
    }),
    unscheduled: payload.unscheduled || [],
    practices: payload.practices || [],
  };
};

export const formatTimetableFloor = formatRoomFloor;

export const shouldRefreshTimetableTargets = ({ mode, target }) => (
  mode !== 'personal' && !target
);

export const timetableMobileContextText = ({
  mode,
  target,
  viewMode,
  selectedWeekName,
  selectedCampusName,
}) => {
  if (mode !== 'personal' && !target) {
    const label = (MODE_LABELS[mode] || '查询课表').replace('课表', '');
    return `选择${label}后读取教学周和校区`;
  }
  const range = viewMode === 'week' ? (selectedWeekName || '正在识别教学周') : '全学期';
  return `${range}${selectedCampusName ? ` · ${selectedCampusName}` : ''}`;
};

const targetDescription = target => Object.entries(target?.details || {})
  .map(([key, value]) => `${DETAIL_LABELS[key] || key}：${key === 'floor' ? formatTimetableFloor(value) : value}`)
  .join(' · ');

const targetOptionSummary = target => {
  const priorityKeys = target.details?.building
    ? ['campus', 'building', 'capacity', 'type']
    : target.details?.grade
      ? ['grade', 'college', 'major', 'direction']
      : ['department', 'title', 'external'];
  return priorityKeys
    .map(key => target.details?.[key])
    .filter(Boolean)
    .slice(0, 3)
    .join(' · ');
};

function TargetResultPanel({
  items,
  loading,
  total,
  mode,
  onSelect,
  onLoadMore,
  compact = false,
}) {
  const label = MODE_LABELS[mode]?.replace('课表', '') || '对象';
  return (
    <section className={`timetable-target-results${compact ? ' is-compact' : ''}`} aria-label={`${label}查询结果`}>
      <header>
        <div>
          <strong>{compact ? `选择${label}` : `符合条件的${label}`}</strong>
          <span>{total ? `共 ${total} 项，已加载 ${items.length} 项` : '可直接从结果中选择'}</span>
        </div>
        {loading && <span className="timetable-target-results-loading">正在加载…</span>}
      </header>
      {items.length ? (
        <div className="timetable-target-result-grid">
          {items.map(item => (
            <button
              type="button"
              key={item.id}
              className="timetable-target-result-card"
              onClick={() => onSelect(item)}
            >
              <strong>{item.name}</strong>
              <span>{item.id}</span>
              {targetOptionSummary(item) && <small>{targetOptionSummary(item)}</small>}
              {item.availability && <small>{item.availability.sections} · {item.availability.time}</small>}
              <em>查看课表</em>
            </button>
          ))}
        </div>
      ) : !loading ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前搜索与筛选条件下没有匹配对象" />
      ) : null}
      {items.length < total && (
        <Button block loading={loading} onClick={onLoadMore}>加载更多结果</Button>
      )}
    </section>
  );
}

export const TIMETABLE_LOGIN_ERROR_TEXT = '教务连接暂未就绪，请稍后重试';

export const requestErrorText = (error, fallback, timeoutFallback = fallback) => {
  if (error.response?.status === 401) return TIMETABLE_LOGIN_ERROR_TEXT;
  const detail = error.response?.data?.detail;
  if (detail) return detail;
  if (error.code === 'ECONNABORTED' || /timeout/i.test(error.message || '')) {
    return timeoutFallback;
  }
  return fallback;
};

export const shouldUsePersonalTimetableCache = (mode, termCode, currentTermCode, nextTermCode = '') => (
  mode === 'personal'
  && Boolean(termCode)
  && (termCode === currentTermCode || termCode === nextTermCode)
);

export const shouldUsePersonalTimetableEndpoint = (
  mode,
  termCode,
  currentTermCode,
  nextTermCode = '',
  { embedded = false, preferredTermCode = '' } = {},
) => (
  shouldUsePersonalTimetableCache(mode, termCode, currentTermCode, nextTermCode)
  || (
    embedded
    && mode === 'personal'
    && Boolean(preferredTermCode)
    && termCode === preferredTermCode
  )
);

// A weekly query may contain only the rows for ZC. Resolve the matching
// semester lazily, sharing the request until this query is refreshed.
const termCourseReader = ({ mode, term_code, target_id, campus_code }) => {
  let request;
  return () => {
    if (request) return request;
    request = getTimetableSchedule({ mode, term_code, target_id, campus_code, week: null })
      .then(payload => {
        if (!Array.isArray(payload?.courses) || !queryTimetableScheduleMatches({
          mode, schedule: payload, termCode: term_code, targetId: target_id, campusCode: campus_code, viewMode: 'term',
        })) throw new Error('学期课表范围不匹配');
        return mergeTimetableCourses(payload.courses);
      }).catch(error => {
        request = null;
        throw error;
      });
    return request;
  };
};

function TimetablePage({
  embedded = false,
  preferredTermCode = '',
  selectionTermName = '',
  selectionFocus,
  initialViewMode = 'week',
  autoSelectCurrentWeekOnOpen = false,
  overlayCourses = [],
  resolveCourseDetail,
  presentation = 'default',
  externalConflictMap = {},
  refreshSignal = 0,
  onSlotSelect,
  onPersonalCoursesChange,
  recoveryNotice = '',
} = {}) {
  const screens = useBreakpoint();
  const isMobile = !screens.lg;
  const timetableMemory = useResourceMemory('timetable-current-personal');
  const resourceIdentity = useResourceIdentity();
  const systemMessagesResource = useCachedResource('system-messages', { autoRefresh: true });
  const timetableNoticeMessages = useMemo(
    () => unreadSystemMessagePrompts(
      (systemMessagesResource.availableData || systemMessagesResource.data)?.messages,
      'timetable',
      resourceIdentity,
    ),
    [resourceIdentity, systemMessagesResource.availableData, systemMessagesResource.data],
  );
  const timetableSystemMessages = useMemo(
    () => summarizeSystemMessages(timetableNoticeMessages, 'timetable'),
    [timetableNoticeMessages],
  );
  const timetableNoticeMessagesRef = useRef(timetableNoticeMessages);
  timetableNoticeMessagesRef.current = timetableNoticeMessages;
  const timetableSystemMessagesRef = useRef(timetableSystemMessages);
  timetableSystemMessagesRef.current = timetableSystemMessages;
  const offlineMode = useResourceOfflineMode();
  const recoveryMode = useResourceRecoveryMode();
  const requestedTerm = normalizeTimetableTermCode(
    preferredTermCode || (typeof window === 'undefined'
      ? ''
      : new URLSearchParams(appLocation().search).get('term') || ''),
  );
  const [restored] = useState(() => restorePersonalTimetableMemory(timetableMemory.data, requestedTerm));
  const [mode, setMode] = useState('personal');
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const pageRef = useRef(null);
  const queryViewportHeld = useRef(false);
  const [headerPortalTarget, setHeaderPortalTarget] = useState(null);
  const [terms, setTerms] = useState(() => restored?.terms || []);
  const [currentTermCode, setCurrentTermCode] = useState(() => (
    normalizeTimetableTermCode(restored?.currentTermCode || '')
  ));
  const [termCode, setTermCode] = useState(() => normalizeTimetableTermCode(
    restored?.termCode || (embedded ? preferredTermCode : ''),
  ));
  const [context, setContext] = useState(() => restored?.context || null);
  const [campusCode, setCampusCode] = useState(() => restored?.campusCode || '');
  const [viewMode, setViewMode] = useState(() => (
    (embedded ? null : restored?.viewMode) || (initialViewMode === 'term' ? 'term' : 'week')
  ));
  const [weekNumber, setWeekNumber] = useState(() => restored?.weekNumber || null);
  const [target, setTarget] = useState(null);
  const [targetOptions, setTargetOptions] = useState([]);
  const [targetLoading, setTargetLoading] = useState(false);
  const [targetKeyword, setTargetKeyword] = useState('');
  const [targetFilters, setTargetFilters] = useState({});
  const [targetFilterDraft, setTargetFilterDraft] = useState({});
  const [targetFilterOpen, setTargetFilterOpen] = useState(false);
  const [targetFilterOptions, setTargetFilterOptions] = useState({});
  const [targetFilterRelations, setTargetFilterRelations] = useState([]);
  const [targetFilterOptionsLoading, setTargetFilterOptionsLoading] = useState(false);
  const [targetFilterOptionsError, setTargetFilterOptionsError] = useState('');
  const [targetPreviewOptions, setTargetPreviewOptions] = useState([]);
  const [targetPreviewKeyword, setTargetPreviewKeyword] = useState('');
  const [targetPreviewPage, setTargetPreviewPage] = useState(0);
  const [targetPreviewTotal, setTargetPreviewTotal] = useState(0);
  const [targetPreviewLoading, setTargetPreviewLoading] = useState(false);
  const [targetPreviewError, setTargetPreviewError] = useState('');
  const [personalPayload, setPersonalPayload] = useState(() => restored?.personalPayload || null);
  const [schedule, setSchedule] = useState(() => restored?.schedule || null);
  const [loading, setLoading] = useState(() => !restored?.schedule);
  const [cacheSyncFailed, setCacheSyncFailed] = useState(Boolean(
    restored?.personalPayload?.cache?.last_error_kind,
  ));
  const browserHydrationGeneration = useRef(0);
  const browserCacheRef = useRef({ terms: [], current: '', personal: [] });
  const currentTermCodeRef = useRef(currentTermCode);
  const termsRef = useRef(terms);
  const viewModeRef = useRef(viewMode);
  const personalPayloadRef = useRef(personalPayload);
  const termCodeRef = useRef(termCode);
  currentTermCodeRef.current = currentTermCode;
  termsRef.current = terms;
  viewModeRef.current = viewMode;
  personalPayloadRef.current = personalPayload;
  termCodeRef.current = termCode;
  const [error, setError] = useState(null);
  const queryContextEmpty = mode !== 'personal' && Boolean(target)
    && Array.isArray(context?.campuses) && context.campuses.length === 0;
  const [autoNotice, setAutoNotice] = useState('');
  const [detailCourse, setDetailCourse] = useState(null);
  const [agendaDate, setAgendaDate] = useState(null);
  const [agendaState, setAgendaState] = useState({ identity: '', term: '', document: { revision: 0, events: [], moves: [] }, loading: false, error: '' });
  const agendaGeneration = useRef(0);
  const agendaDocument = agendaState.identity === resourceIdentity && agendaState.term === termCode ? agendaState.document : { revision: 0, events: [], moves: [] };
  const loadAgenda = useCallback(async () => {
    const safeTermCode = normalizeTimetableTermCode(termCode);
    if (!safeTermCode || mode !== 'personal' || embedded || offlineMode || recoveryMode) return;
    const generation = ++agendaGeneration.current;
    setAgendaState(previous => ({ identity: resourceIdentity, term: safeTermCode, document: previous.identity === resourceIdentity && previous.term === safeTermCode ? previous.document : { revision: 0, events: [], moves: [] }, loading: true, error: '' }));
    try {
      const document = await getTimetableAgenda(safeTermCode);
      if (generation === agendaGeneration.current) setAgendaState({ identity: resourceIdentity, term: safeTermCode, document, loading: false, error: '' });
    } catch (exc) {
      if (generation === agendaGeneration.current) setAgendaState(previous => ({ ...previous, loading: false, error: requestErrorText(exc, '无法读取当日日程') }));
    }
  }, [embedded, mode, offlineMode, recoveryMode, resourceIdentity, termCode]);
  useEffect(() => {
    setAgendaDate(null);
    loadAgenda();
    return () => { agendaGeneration.current += 1; };
  }, [loadAgenda]);
  const [conflictDetectionEnabled, setConflictDetectionEnabled] = useState(false);
  const [conflictDetectionLoading, setConflictDetectionLoading] = useState(false);
  const [conflictDetectionError, setConflictDetectionError] = useState('');
  const [personalConflictMap, setPersonalConflictMap] = useState({});
  const [localDate, setLocalDate] = useState(() => new Date());
  const [mobileDay, setMobileDay] = useState(() => todayWeekday(localDate));
  const [mobileSummaryNavigationVersion, setMobileSummaryNavigationVersion] = useState(0);
  const [mobileFilterOpen, setMobileFilterOpen] = useState(false);
  const [filterDraft, setFilterDraft] = useState({
    termCode: '', campusCode: '', viewMode: 'week',
  });
  const [roomFinderOpen, setRoomFinderOpen] = useState(false);
  useEffect(() => {
    setRoomFinderOpen(false);
    setTargetPreviewOptions([]);
    setTargetPreviewTotal(0);
  }, [resourceIdentity]);
  const [availabilityPersonalWeekContext, setAvailabilityPersonalWeekContext] = useState(
    () => restored?.personalPayload?.term_code ? {
      term_code: restored.personalPayload.term_code,
      weeks: restored.personalPayload.weeks || [],
    } : null,
  );
  const filterDraftRef = useRef(filterDraft);
  filterDraftRef.current = filterDraft;
  const [mobileFocusPadding, setMobileFocusPadding] = useState(0);
  const [mobileStableMinHeight, setMobileStableMinHeight] = useState(0);
  const [contextRetry, setContextRetry] = useState(0);
  const nextTermCode = useMemo(
    () => immediateNextTerm(terms, currentTermCode),
    [currentTermCode, terms],
  );
  const usesPersonalTimetableEndpoint = shouldUsePersonalTimetableEndpoint(
    mode,
    termCode,
    currentTermCode,
    nextTermCode,
    { embedded, preferredTermCode },
  );
  const [defaultTimetableOnOpen, setDefaultTimetableOnOpen] = useState(
    () => loadSetting('defaultTimetableOnOpen', false),
  );
  const [mobileCompactWeekView, setMobileCompactWeekView] = useState(
    () => loadSetting('mobileCompactWeekView', false),
  );
  const contextGeneration = useRef(0);
  const scheduleGeneration = useRef(0);
  const targetGeneration = useRef(0);
  const targetFilterGeneration = useRef(0);
  const targetPreviewGeneration = useRef(0);
  const termsGeneration = useRef(0);
  const termsRequestRef = useRef(null);
  const browserPreferredTerm = useRef('');
  const personalGeneration = useRef(0);
  const conflictGeneration = useRef(0);
  const autoDefaultResolved = useRef(false);
  const openingWeekResolved = useRef(false);
  const manuallyNavigated = useRef(false);
  const targetTimer = useRef(null);
  const targetFilterTimer = useRef(null);
  const targetFilterOptionsLoadedFor = useRef('');
  const personalRefreshTimer = useRef(null);
  const personalFetchKeyRef = useRef('');
  const personalFetchPromiseRef = useRef(null);
  const personalUpdateModal = useRef(null);
  const timetableMessageModal = useRef(null);
  const shownTimetableMessageFingerprint = useRef('');
  const pendingPersonalPayloadRef = useRef(null);
  const pendingPersonalSignatureRef = useRef('');
  const pendingPersonalChangesRef = useRef([]);
  const timetableViewState = useRef({ termCode: '', campusCode: '', weekNumber: null });
  const mobileDayContext = useRef('');
  const mobileDayFollowsToday = useRef(true);
  const previousLocalDate = useRef(localDate);
  const mobileWeekFocusRef = useRef(null);
  const mobileDayFocusRef = useRef(null);
  const mobileFocusKeyRef = useRef('');
  const mobileFocusPendingRef = useRef('');
  const mobileFocusReadyRef = useRef(false);
  const mobileSummaryNavigationRef = useRef(null);
  const mobileDayScrollGeneration = useRef(0);
  const desktopWeekSelectRef = useRef(null);
  const lastWeekWheelAt = useRef(0);
  const weekWheelDelta = useRef(0);
  const targetSelectRef = useRef(null);
  const targetSearchState = useRef({ keyword: '', page: 0, total: 0, loading: false, requestKey: '' });
  const modeSessions = useRef(createModeSessions());
  const deepLink = useRef((() => {
    if (typeof window === 'undefined') return { term: preferredTermCode, week: null, day: null };
    const params = new URLSearchParams(appLocation().search);
    const week = Number(params.get('week'));
    const day = Number(params.get('day'));
    return {
      term: normalizeTimetableTermCode(preferredTermCode || params.get('term') || ''),
      week: Number.isInteger(week) && week >= 1 && week <= 30 ? week : null,
      day: Number.isInteger(day) && day >= 1 && day <= 7 ? day : null,
    };
  })());

  useEffect(() => {
    setHeaderPortalTarget(document.getElementById('workspace-header-center'));
  }, []);

  useEffect(() => {
    const refreshLocalDate = () => {
      const next = new Date();
      setLocalDate(previous => dateKey(previous) === dateKey(next) ? previous : next);
    };
    const interval = window.setInterval(refreshLocalDate, 30_000);
    window.addEventListener('focus', refreshLocalDate);
    document.addEventListener('visibilitychange', refreshLocalDate);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', refreshLocalDate);
      document.removeEventListener('visibilitychange', refreshLocalDate);
    };
  }, []);

  const holdQueryViewport = useCallback(() => {
    if (embedded || !pageRef.current) return;
    const page = pageRef.current;
    const height = page.getBoundingClientRect().height;
    queryViewportHeld.current = true;
    page.style.minHeight = `${height}px`;
    setMobileStableMinHeight(height);
  }, [embedded]);

  useLayoutEffect(() => {
    if (embedded || loading || !queryViewportHeld.current) return undefined;
    const trimReservation = () => {
      const page = pageRef.current;
      if (!page) return;
      const rect = page.getBoundingClientRect();
      const naturalBottom = [...page.children].reduce((bottom, child) => (
        Math.max(bottom, child.getBoundingClientRect().bottom)
      ), rect.top);
      const required = Math.max(0, window.innerHeight - rect.top);
      const reserved = Number.parseFloat(page.style.minHeight) || 0;
      // Outer workspace padding also contributes scrolling space. A release
      // must never enlarge the reservation just to cover that outer padding.
      const minimum = window.scrollY > 0 && naturalBottom - rect.top < required
        ? Math.min(reserved, required) : 0;
      page.style.minHeight = minimum ? `${minimum}px` : '';
      setMobileStableMinHeight(minimum);
    };
    // Shrinking to an empty week must not clamp scrollY. Keep only the space
    // needed by the current viewport, and release it as the user scrolls up.
    trimReservation();
    window.addEventListener('scroll', trimReservation, { passive: true });
    window.addEventListener('resize', trimReservation);
    return () => {
      window.removeEventListener('scroll', trimReservation);
      window.removeEventListener('resize', trimReservation);
    };
  }, [embedded, error, loading, mode, schedule, viewMode, weekNumber]);

  const loadTerms = useCallback(() => {
    if (recoveryMode) return Promise.resolve();
    if (termsRequestRef.current) return termsRequestRef.current;
    const generation = ++termsGeneration.current;
    if (!(embedded && preferredTermCode) && !personalPayloadRef.current) setLoading(true);
    setError(null);
    const request = (async () => {
      try {
        const payload = await getTimetableTerms();
        if (generation !== termsGeneration.current) return;
        const rows = payload.terms || [];
        const detectedCurrent = selectEffectiveCurrentTerm(rows, payload.current || '');
        setTerms(rows);
        setCurrentTermCode(detectedCurrent);
        if (manuallyNavigated.current) return;
        const linkedTerm = (
          rows.some(item => item.code === deepLink.current.term)
          || (embedded && deepLink.current.term === preferredTermCode)
        )
          ? deepLink.current.term
          : '';
        autoDefaultResolved.current = Boolean(linkedTerm);
        const preferredBrowser = browserPreferredTerm.current;
        const browserTermIsValid = preferredBrowser && rows.some(item => item.code === preferredBrowser);
        const openingWeeklyPage = !embedded && !manuallyNavigated.current
          && viewModeRef.current === 'week' && !deepLink.current.term;
        setTermCode(linkedTerm || (openingWeeklyPage && detectedCurrent
          ? detectedCurrent
          : (browserTermIsValid ? preferredBrowser : selectDefaultTerm(rows, detectedCurrent))));
        if (linkedTerm && deepLink.current.day) setMobileDay(deepLink.current.day);
      } catch (requestError) {
        if (generation !== termsGeneration.current) return;
        if (!(embedded && preferredTermCode)) {
          setError({
            stage: 'terms',
            message: requestErrorText(
              requestError,
              '无法读取课表学期，请稍后重试',
              '课表学期读取等待超时，可能有其他教务任务正在执行，请重试',
            ),
          });
          setLoading(false);
        }
      } finally {
        if (termsRequestRef.current === request) termsRequestRef.current = null;
      }
    })();
    termsRequestRef.current = request;
    return request;
  }, [embedded, preferredTermCode, recoveryMode]);

  useEffect(() => { loadTerms(); }, [loadTerms]);

  const setPersonalContext = useCallback((payload, nextCampusCode, nextWeek, nextViewMode = viewModeRef.current) => {
    setAvailabilityPersonalWeekContext({
      term_code: payload.term_code,
      weeks: payload.weeks || [],
    });
    if (modeRef.current !== 'personal') return;
    const sectionsByCampus = payload.sections_by_campus || {};
    const sections = sectionsByCampus[nextCampusCode]
      || Object.values(sectionsByCampus).find(rows => Array.isArray(rows) && rows.length)
      || [];
    setCacheSyncFailed(Boolean(payload.cache?.last_error_kind));
    setPersonalPayload(payload);
    setContext({ campuses: payload.campuses || [], weeks: payload.weeks || [], sections });
    setCampusCode(nextCampusCode);
    setWeekNumber(nextWeek);
    setSchedule(personalScheduleView(payload, nextCampusCode, nextViewMode, nextWeek));
  }, []);

  const browserSyncStarted = useRef(false);
  const applyCachedSnapshot = useCallback((payload, source = 'server') => {
    if (!payload?.term_code || modeRef.current !== 'personal') return false;
    const firstCampus = payload.campuses?.[0]?.code || '';
    const nextWeek = selectDefaultWeek(payload.weeks || [], {
      currentTerm: payload.term_code === currentTermCodeRef.current,
    });
    const decorated = source === 'browser' ? browserTimetablePreview(payload) : payload;
    setPersonalContext(decorated, firstCampus, nextWeek);
    setLoading(false);
    return true;
  }, [setPersonalContext]);

  const applyPersonalPayloadForView = useCallback((payload) => {
    if (modeRef.current !== 'personal') return;
    const viewState = timetableViewState.current;
    const nextCampus = (payload.campuses || []).some(item => item.code === viewState.campusCode)
      ? viewState.campusCode
      : payload.campuses?.[0]?.code || '';
    const nextWeek = (payload.weeks || []).some(item => item.number === viewState.weekNumber)
      ? viewState.weekNumber
      : selectDefaultWeek(payload.weeks || [], {
        currentTerm: payload.term_code === currentTermCodeRef.current,
      });
    setPersonalContext(payload, nextCampus, nextWeek);
  }, [setPersonalContext]);

  const offerPersonalPayloadUpdate = useCallback((candidate, source = 'server') => {
    if (!candidate?.term_code || modeRef.current !== 'personal') return false;
    if (termCodeRef.current && candidate.term_code !== termCodeRef.current) return false;
    if (personalFetchKeyRef.current === `${candidate.term_code}:force`) return false;
    const current = personalPayloadRef.current;
    if (!current) {
      applyCachedSnapshot(candidate, source);
      return true;
    }
    const payload = source === 'browser' ? browserTimetablePreview(candidate) : candidate;
    if (!timetableSnapshotIsNewer(payload, current)) return false;
    const signature = timetableContentSignature(payload);
    if (signature === timetableContentSignature(current)) {
      // The verification time also belongs in memory and IndexedDB when the lessons are unchanged.
      setPersonalPayload(payload);
      setCacheSyncFailed(Boolean(payload?.cache?.last_error_kind));
      return false;
    }
    const displayedView = timetableViewState.current;
    const visibleCurrent = personalPayloadForDisplayedView(current, displayedView);
    const visibleNext = personalPayloadForDisplayedView(payload, displayedView);
    const changes = summarizeTimetableUpdate(visibleCurrent, visibleNext);
    if (visibleCurrent?.term_code === visibleNext?.term_code && changes.length === 0) {
      applyPersonalPayloadForView(payload);
      return true;
    }
    if (pendingPersonalSignatureRef.current === signature || personalUpdateModal.current) return true;

    timetableMessageModal.current?.destroy?.();
    timetableMessageModal.current = null;
    pendingPersonalPayloadRef.current = payload;
    pendingPersonalSignatureRef.current = signature;
    pendingPersonalChangesRef.current = changes;
    personalUpdateModal.current = Modal.confirm({
      title: '课表有更新',
      content: <MergedUpdateSummary
        changes={pendingPersonalChangesRef.current}
        messages={timetableSystemMessagesRef.current}
        description="是否更新当前课表？"
      />,
      okText: '更新课表',
      cancelText: '保持当前',
      onOk: () => {
        acknowledgeAndSyncSystemMessagePrompts(resourceIdentity, 'timetable', timetableNoticeMessagesRef.current);
        const next = pendingPersonalPayloadRef.current;
        if (next) applyPersonalPayloadForView(next);
        pendingPersonalPayloadRef.current = null;
        pendingPersonalSignatureRef.current = '';
        pendingPersonalChangesRef.current = [];
        personalUpdateModal.current = null;
      },
      onCancel: () => {
        acknowledgeAndSyncSystemMessagePrompts(resourceIdentity, 'timetable', timetableNoticeMessagesRef.current);
        pendingPersonalPayloadRef.current = null;
        pendingPersonalSignatureRef.current = '';
        pendingPersonalChangesRef.current = [];
        personalUpdateModal.current = null;
      },
    });
    return true;
  }, [applyCachedSnapshot, applyPersonalPayloadForView, resourceIdentity]);

  useEffect(() => {
    if (!personalUpdateModal.current || !pendingPersonalPayloadRef.current) return;
    personalUpdateModal.current.update?.({
      content: <MergedUpdateSummary
        changes={pendingPersonalChangesRef.current}
        messages={timetableSystemMessages}
        description="是否更新当前课表？"
      />,
    });
  }, [timetableSystemMessages]);

  // A timetable update and a system message are related, but neither one is
  // guaranteed to exist when the other arrives.  Keep the notice scoped to
  // this page and show message-only updates instead of silently dropping them.
  useEffect(() => {
    if (mode !== 'personal' || embedded || !timetableNoticeMessages.length) {
      timetableMessageModal.current?.destroy?.();
      timetableMessageModal.current = null;
      return;
    }
    if (personalUpdateModal.current) return;
    const fingerprint = timetableNoticeMessages
      .map(item => `${item.kind || ''}:${item.id || item.message_id || ''}:${item.title || ''}:${item.content || ''}`)
      .join('|');
    if (!fingerprint || shownTimetableMessageFingerprint.current === fingerprint
      || timetableMessageModal.current) return;
    shownTimetableMessageFingerprint.current = fingerprint;
    timetableMessageModal.current = Modal.info({
      title: '课表相关通知',
      content: (
        <MergedUpdateSummary
          messages={timetableSystemMessages}
          description="请对照教务通知核对上课时间和地点。"
        />
      ),
      okText: '知道了',
      maskClosable: false,
      onOk: () => {
        acknowledgeAndSyncSystemMessagePrompts(
          resourceIdentity,
          'timetable',
          timetableNoticeMessagesRef.current,
        );
        timetableMessageModal.current = null;
      },
    });
  }, [embedded, mode, resourceIdentity, timetableNoticeMessages, timetableSystemMessages]);

  useEffect(() => {
    if (!resourceIdentity || offlineMode) {
      return undefined;
    }
    const generation = ++browserHydrationGeneration.current;
    let active = true;
    const hydrate = async () => {
      const browser = await readBrowserTimetableCache(resourceIdentity);
      if (!active || generation !== browserHydrationGeneration.current) return;
      browserCacheRef.current = browser;
      if (browser.terms?.length && !termsRef.current.length) {
        setTerms(browser.terms);
        setCurrentTermCode(browser.current || selectEffectiveCurrentTerm(browser.terms, ''));
      }
      const saved = browser.viewState || {};
      const savedViewMode = saved.viewMode === 'term' ? 'term' : 'week';
      const openingViewMode = personalPayload ? viewModeRef.current : savedViewMode;
      const browserCurrentTerm = (termsRef.current.length ? currentTermCodeRef.current : '')
        || selectEffectiveCurrentTerm(browser.terms || [], browser.current)
        || currentTermCodeRef.current;
      const desiredTerm = requestedTerm || (
        !embedded && openingViewMode === 'week' ? browserCurrentTerm : saved.termCode || browser.current
      ) || browser.personal?.[0]?.term_code || '';
      const candidate = browser.personal?.find(item => item.term_code === desiredTerm)
        || browser.personal?.[0];
      if (candidate?.term_code) {
        setAvailabilityPersonalWeekContext({
          term_code: candidate.term_code,
          weeks: candidate.weeks || [],
        });
      }
      const replacePreviousTerm = !embedded && !requestedTerm && openingViewMode === 'week'
        && candidate?.term_code === browserCurrentTerm
        && personalPayload?.term_code !== browserCurrentTerm;
      if (candidate && (!personalPayload || replacePreviousTerm)
        && modeRef.current === 'personal' && !manuallyNavigated.current) {
        browserPreferredTerm.current = desiredTerm;
        if (!embedded) {
          setTermCode(candidate.term_code);
        }
        if (!personalPayload && (saved.viewMode === 'term' || saved.viewMode === 'week')) {
          setViewMode(saved.viewMode);
        }
        applyCachedSnapshot(candidate, 'browser');
        if (saved.campusCode && candidate.campuses?.some(item => item.code === saved.campusCode)) {
          setCampusCode(saved.campusCode);
        }
        setWeekNumber(selectPersonalOpeningWeek({
          weeks: candidate.weeks || [],
          savedWeek: saved.weekNumber,
          viewMode: savedViewMode,
          currentTerm: candidate.term_code === browserCurrentTerm,
        }));
      }

      if (recoveryMode) return;
      try {
        const bootstrap = await getTimetableBootstrap();
        if (!active || generation !== browserHydrationGeneration.current) return;
        if (bootstrap.terms?.length) {
          setTerms(bootstrap.terms);
          setCurrentTermCode(bootstrap.current || selectEffectiveCurrentTerm(bootstrap.terms, ''));
        }
        const selected = termCodeRef.current || requestedTerm || bootstrap.current || desiredTerm;
        const serverCandidate = bootstrap.personal?.find(item => item.term_code === selected)
          || bootstrap.personal?.[0];
        if (serverCandidate?.term_code) {
          setAvailabilityPersonalWeekContext({
            term_code: serverCandidate.term_code,
            weeks: serverCandidate.weeks || [],
          });
        }
        const currentDisplayed = personalPayloadRef.current || candidate;
        if (serverCandidate && timetableSnapshotIsNewer(serverCandidate, currentDisplayed)) {
          offerPersonalPayloadUpdate(serverCandidate, 'server');
        }
        if (!browserSyncStarted.current) {
          browserSyncStarted.current = true;
          const syncGeneration = personalGeneration.current;
          const stillCurrent = () => active && syncGeneration === personalGeneration.current && selected === termCodeRef.current;
          syncTimetable({ term_code: selected || undefined, include_next: true, force: false })
            .then(result => {
              const failed = (result?.jobs || []).some(job => (
                job.resource === 'personal-timetable' && job.variant === `term:${selected}`
                && ['failed', 'cancelled', 'throttled'].includes(job.status)
              ));
              if (failed && stillCurrent()) setCacheSyncFailed(true);
            })
            .catch(() => { if (stillCurrent()) setCacheSyncFailed(true); });
        }
      } catch (_error) {
        // Browser snapshot remains usable when the server cache is unavailable.
        setCacheSyncFailed(true);
      }
    };
    hydrate();
    const unsubscribe = subscribeBrowserTimetableCache(resourceIdentity, () => {
      readBrowserTimetableCache(resourceIdentity).then(next => {
        if (!active) return;
        browserCacheRef.current = next;
        const selected = termCodeRef.current || requestedTerm || next.current;
        const candidate = next.personal?.find(item => item.term_code === selected);
        if (candidate?.term_code) {
          setAvailabilityPersonalWeekContext({
            term_code: candidate.term_code,
            weeks: candidate.weeks || [],
          });
        }
        if (candidate && timetableSnapshotIsNewer(candidate, personalPayloadRef.current)) {
          offerPersonalPayloadUpdate(candidate, 'browser');
        }
      }).catch(() => {});
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [applyCachedSnapshot, embedded, offerPersonalPayloadUpdate, offlineMode, recoveryMode, requestedTerm, resourceIdentity]);

  useEffect(() => {
    if (!resourceIdentity || offlineMode || recoveryMode) return undefined;
    let active = true;
    const onCacheEvent = event => {
      const detail = event.detail || {};
      if (!active || modeRef.current !== 'personal'
        || !['timetable-index', 'personal-timetable'].includes(detail.resource)) return;
      getTimetableBootstrap().then(bootstrap => {
        if (!active) return;
        const selected = termCodeRef.current || requestedTerm || bootstrap.current;
        const candidate = bootstrap.personal?.find(item => item.term_code === selected);
        if (candidate?.term_code) {
          setAvailabilityPersonalWeekContext({
            term_code: candidate.term_code,
            weeks: candidate.weeks || [],
          });
        }
        if (candidate && timetableSnapshotIsNewer(candidate, personalPayloadRef.current)) {
          offerPersonalPayloadUpdate(candidate, 'server');
        }
      }).catch(() => {});
    };
    window.addEventListener('neu-cache-event', onCacheEvent);
    return () => {
      active = false;
      window.removeEventListener('neu-cache-event', onCacheEvent);
    };
  }, [offerPersonalPayloadUpdate, offlineMode, recoveryMode, requestedTerm, resourceIdentity]);

  const applyUpdatedPersonalPayload = applyPersonalPayloadForView;

  const watchPersonalRefresh = useCallback((requestedTerm, generation, attempt = 0) => {
    if (!requestedTerm || attempt >= 8) return;
    window.clearTimeout(personalRefreshTimer.current);
    personalRefreshTimer.current = window.setTimeout(async () => {
      try {
        // Read the result of the pending job without submitting more jobs when caching is disabled.
        const snapshot = await getTimetableBootstrap();
        if (generation !== personalGeneration.current || timetableViewState.current.termCode !== requestedTerm) return;
        const payload = snapshot.personal?.find(item => item.term_code === requestedTerm);
        if (payload && timetableSnapshotIsNewer(payload, personalPayloadRef.current)) {
          offerPersonalPayloadUpdate(payload);
        } else if (!payload?.is_fresh && !payload?.cache?.last_error_kind) {
          watchPersonalRefresh(requestedTerm, generation, attempt + 1);
        }
      } catch (_error) {
        // 后台刷新失败不覆盖已显示的可用缓存，也不打断当前页面。
        if (generation === personalGeneration.current) setCacheSyncFailed(true);
      }
    }, 1400);
  }, [offerPersonalPayloadUpdate]);

  useEffect(() => () => {
    personalGeneration.current += 1;
    window.clearTimeout(personalRefreshTimer.current);
    personalUpdateModal.current?.destroy?.();
    personalUpdateModal.current = null;
    pendingPersonalPayloadRef.current = null;
    pendingPersonalSignatureRef.current = '';
    pendingPersonalChangesRef.current = [];
  }, []);

  const loadPersonalTimetable = useCallback(async (requestedTerm, { refresh = false, autoDetect = false } = {}) => {
    const safeRequestedTerm = normalizeTimetableTermCode(requestedTerm);
    if (!safeRequestedTerm) return;
    if (refresh) message.destroy('timetable-verified');
    window.clearTimeout(personalRefreshTimer.current);
    const fetchKey = `${safeRequestedTerm}:${refresh ? 'force' : 'cache'}`;
    let fetchPromise = personalFetchPromiseRef.current;
    if (!fetchPromise || personalFetchKeyRef.current !== fetchKey) {
      fetchPromise = getPersonalTimetable(safeRequestedTerm, refresh);
      personalFetchKeyRef.current = fetchKey;
      personalFetchPromiseRef.current = fetchPromise;
    }
    const generation = ++personalGeneration.current;
    setLoading(true);
    setError(null);
    try {
      const payload = await fetchPromise;
      if (generation !== personalGeneration.current) return;
      if (payload?.term_code !== safeRequestedTerm || !Array.isArray(payload.courses)) {
        setCacheSyncFailed(true);
        setError({ stage: 'personal', message: '返回的课表学期或数据格式不匹配，请重试' });
        return;
      }
      const current = personalPayloadRef.current;
      if (refresh && current?.term_code === safeRequestedTerm) {
        if (payload.cache?.last_error_kind || (payload.is_fresh === false && !timetableSnapshotIsNewer(payload, current))) {
          setCacheSyncFailed(true);
          setError({ stage: 'personal', message: '课表尚未核验成功，已保留当前课表' });
          return;
        }
        applyPersonalPayloadForView(payload);
        const checked = timetableTime(payload.cache?.last_checked_at);
        const changed = timetableContentChanged(payload, current) && summarizeTimetableUpdate(current, payload).length > 0;
        const result = changed ? '课表已更新' : '课表无变化';
        message.success({ key: 'timetable-verified', content: checked ? `${result} · 核验于 ${checked}` : result });
        return;
      }
      const firstCampus = payload.campuses?.[0]?.code || '';
      const linkedWeek = safeRequestedTerm === deepLink.current.term
        && (payload.weeks || []).some(item => item.number === deepLink.current.week)
        ? deepLink.current.week
        : null;
      const defaultWeek = linkedWeek || selectDefaultWeek(payload.weeks || [], {
        currentTerm: safeRequestedTerm === currentTermCode,
      });

      if (autoDetect && safeRequestedTerm === currentTermCode) {
        autoDefaultResolved.current = true;
        const currentCourses = personalScheduleView(payload, firstCampus, 'week', defaultWeek).courses
          .filter(course => !course.recurrence_unknown && course.weeks?.includes(defaultWeek));
        if (!currentCourses.length) {
          const nextTermCode = immediateNextTerm(termsRef.current, safeRequestedTerm);
          if (nextTermCode) {
            try {
              const nextPayload = await getPersonalTimetable(nextTermCode, false);
              if (generation !== personalGeneration.current) return;
              if ((nextPayload.courses || []).length) {
                const nextCampus = nextPayload.campuses?.[0]?.code || '';
                const nextWeek = selectDefaultWeek(nextPayload.weeks || [], { currentTerm: false });
                setViewMode('term');
                setAutoNotice(automaticTimetableNotice({ nextTermHasCourses: true }));
                setTermCode(normalizeTimetableTermCode(nextTermCode));
                setPersonalContext(nextPayload, nextCampus, nextWeek, 'term');
                setLoading(false);
                return;
              }
            } catch (_nextTermError) {
              if (generation !== personalGeneration.current) return;
              setAutoNotice(automaticTimetableNotice({ nextTermLoadFailed: true }));
            }
          }
          setViewMode('term');
          setAutoNotice(previous => previous || automaticTimetableNotice());
        } else {
          setViewMode('week');
          setAutoNotice('');
        }
      }

      setPersonalContext(payload, firstCampus, defaultWeek);
      if (!refresh && payload.is_fresh === false) {
        watchPersonalRefresh(safeRequestedTerm, generation);
      }
      if (!firstCampus) setError({ stage: 'personal', message: '该学期没有可查询的开课校区' });
    } catch (requestError) {
      if (generation !== personalGeneration.current) return;
      setCacheSyncFailed(true);
      setError({ stage: 'personal', message: requestErrorText(requestError, refresh ? '课表核验失败，已保留当前课表' : '无法读取我的课表，请稍后重试') });
    } finally {
      if (personalFetchPromiseRef.current === fetchPromise) {
        personalFetchPromiseRef.current = null;
        personalFetchKeyRef.current = '';
      }
      if (generation === personalGeneration.current) setLoading(false);
    }
  }, [applyPersonalPayloadForView, currentTermCode, setPersonalContext, watchPersonalRefresh]);

  useEffect(() => {
    if (!usesPersonalTimetableEndpoint || recoveryMode) return;
    if (personalPayload?.term_code === termCode && schedule) return;
    loadPersonalTimetable(termCode, {
      // Embedded selection/withdrawal workspaces must stay on their supplied
      // term and current week; the normal page's next-term auto-detection is
      // not appropriate inside a round workspace.
      autoDetect: !autoDefaultResolved.current && !embedded,
    });
  }, [embedded, loadPersonalTimetable, personalPayload, recoveryMode, schedule, termCode, usesPersonalTimetableEndpoint]);

  const appliedRefreshSignal = useRef(refreshSignal);
  useEffect(() => {
    if (!usesPersonalTimetableEndpoint || !termCode || refreshSignal === appliedRefreshSignal.current) return;
    appliedRefreshSignal.current = refreshSignal;
    let cancelled = false;
    getPersonalTimetable(termCode, true).then(payload => {
      if (
        !cancelled
        && payload?.term_code === termCode
        && timetableViewState.current.termCode === termCode
      ) {
        // The parent explicitly requested a refresh (for example after the
        // course catalog refresh button was pressed). Apply this successful
        // snapshot even when its revision is unchanged: the parent may still
        // be waiting to rebuild its personal-timetable conflict baseline.
        applyUpdatedPersonalPayload(payload);
      }
    }).catch(() => {
      // A withdrawal has already completed at the official endpoint.  Keep the
      // optimistic UI and let the normal cache coordinator retry this refresh.
    });
    return () => { cancelled = true; };
  }, [applyUpdatedPersonalPayload, refreshSignal, termCode, usesPersonalTimetableEndpoint]);

  const saveModeSession = useCallback((next = {}) => {
    if (mode === 'personal') return;
    modeSessions.current[mode] = {
      target,
      options: targetOptions,
      search: {
        keyword: targetSearchState.current.keyword,
        page: targetSearchState.current.page,
        total: targetSearchState.current.total,
      },
      filters: targetFilters,
      filterOptions: targetFilterOptions,
      filterRelations: targetFilterRelations,
      filterOptionsLoadedFor: targetFilterOptionsLoadedFor.current,
      ...next,
    };
  }, [mode, target, targetFilterOptions, targetFilterRelations, targetFilters, targetOptions]);

  const loadTargetFilterOptions = useCallback(async ({ force = false, keys, filters } = {}) => {
    if (mode === 'personal' || !termCode || targetFilterOptionsLoading) return;
    // 分类目录一次性加载，避免选择过程中出现“下级选项暂不可用”的错觉。
    // 加载期间控件保持可见，完成后再按关系过滤可选值。
    const requestedKeys = keys?.length ? keys : undefined;
    const activeFilters = filters || {};
    const catalogKey = `${mode}:${termCode}:all`;
    if (!force && targetFilterOptionsLoadedFor.current === catalogKey) return;
    const generation = ++targetFilterGeneration.current;
    setTargetFilterOptionsLoading(true);
    setTargetFilterOptionsError('');
    try {
      const payload = await getTimetableTargetFilterOptions({
        mode,
        term_code: termCode,
        ...(requestedKeys ? { keys: requestedKeys } : {}),
        filters: activeFilters,
      });
      if (generation !== targetFilterGeneration.current) return;
      const options = payload.options || {};
      const relations = payload.relations || [];
      targetFilterOptionsLoadedFor.current = catalogKey;
      setTargetFilterOptions(previous => ({ ...previous, ...options }));
      setTargetFilterRelations(previous => {
        const merged = [...previous, ...relations];
        const seen = new Set();
        return merged.filter(relation => {
          const identity = JSON.stringify(relation);
          if (seen.has(identity)) return false;
          seen.add(identity);
          return true;
        });
      });
      modeSessions.current[mode] = {
        ...modeSessions.current[mode],
        filterOptions: { ...(modeSessions.current[mode]?.filterOptions || {}), ...options },
        filterRelations: relations,
        filterOptionsLoadedFor: catalogKey,
      };
    } catch (requestError) {
      if (generation !== targetFilterGeneration.current) return;
      setTargetFilterOptionsError(requestErrorText(requestError, '无法读取完整分类目录，请重试'));
    } finally {
      if (generation === targetFilterGeneration.current) setTargetFilterOptionsLoading(false);
    }
  }, [mode, targetFilterOptionsLoading, termCode]);

  const openTargetFilters = () => {
    setTargetFilterDraft(targetFilters);
    setTargetPreviewKeyword(targetKeyword);
    setTargetPreviewOptions([]);
    setTargetPreviewPage(0);
    setTargetPreviewTotal(0);
    setTargetPreviewLoading(true);
    setTargetPreviewError('');
    setTargetFilterOpen(true);
    if (targetFilterOptionsLoadedFor.current !== `${mode}:${termCode}:all`) loadTargetFilterOptions();
  };

  const openRoomFinder = () => {
    setRoomFinderOpen(true);
  };

  const closeTargetFilters = () => {
    clearTimeout(targetFilterTimer.current);
    targetPreviewGeneration.current += 1;
    setTargetFilterOpen(false);
    setTargetFilterDraft(targetFilters);
    setTargetPreviewLoading(false);
    setTargetPreviewError('');
  };

  const searchTargetPreview = useCallback(async (keyword = '', options = {}) => {
    if (mode === 'personal' || !termCode) return;
    const normalizedKeyword = keyword.trim();
    const page = options.page || 1;
    const append = Boolean(options.append);
    const filters = options.filters || {};
    const generation = ++targetPreviewGeneration.current;
    setTargetPreviewLoading(true);
    setTargetPreviewError('');
    if (!append) {
      setTargetPreviewOptions([]);
      setTargetPreviewPage(0);
      setTargetPreviewTotal(0);
    }
    try {
      const payload = await searchTimetableTargets({
        mode,
        term_code: termCode,
        keyword: normalizedKeyword,
        page,
        page_size: 50,
        filters,
      });
      if (generation !== targetPreviewGeneration.current) return;
      const rows = payload.items || [];
      setTargetPreviewOptions(previous => mergeTargetOptions(append ? previous : [], rows));
      setTargetPreviewPage(payload.page || page);
      setTargetPreviewTotal(payload.total || 0);
    } catch (requestError) {
      if (generation !== targetPreviewGeneration.current) return;
      setTargetPreviewError(requestErrorText(requestError, '筛选预览加载失败，请重试'));
    } finally {
      if (generation === targetPreviewGeneration.current) setTargetPreviewLoading(false);
    }
  }, [mode, termCode]);

  const searchTargets = useCallback(async (keyword = '', options = {}) => {
    if (mode === 'personal' || !termCode) return;
    const normalizedKeyword = keyword.trim();
    const page = options.page || 1;
    const append = Boolean(options.append);
    const filters = options.filters ?? targetFilters;
    const requestKey = JSON.stringify([mode, termCode, normalizedKeyword, filters, page]);
    if (targetSearchState.current.loading && targetSearchState.current.requestKey === requestKey) return;
    const generation = ++targetGeneration.current;
    targetSearchState.current = {
      ...targetSearchState.current,
      keyword: normalizedKeyword,
      loading: true,
      requestKey,
    };
    setError(previous => previous?.stage === 'targets' ? null : previous);
    setTargetLoading(true);
    try {
      const payload = await searchTimetableTargets({
        mode,
        term_code: termCode,
        keyword: normalizedKeyword,
        page,
        page_size: 50,
        filters,
      });
      if (generation !== targetGeneration.current) return;
      const rows = payload.items || [];
      setTargetOptions(previous => {
        const merged = mergeTargetOptions(append ? previous : [], rows);
        modeSessions.current[mode] = {
          ...modeSessions.current[mode],
          options: merged,
          search: { keyword: normalizedKeyword, page: payload.page || page, total: payload.total || 0 },
          filters,
        };
        return merged;
      });
      targetSearchState.current = {
        keyword: normalizedKeyword,
        page: payload.page || page,
        total: payload.total || 0,
        loading: false,
        requestKey: '',
      };
    } catch (requestError) {
      if (generation !== targetGeneration.current) return;
      if (!append) setTargetOptions([]);
      targetSearchState.current = { ...targetSearchState.current, loading: false, requestKey: '' };
      setError({ stage: 'targets', message: requestErrorText(requestError, '搜索查询对象失败，请重试') });
    } finally {
      if (generation === targetGeneration.current) setTargetLoading(false);
    }
  }, [mode, targetFilters, termCode]);

  useEffect(() => {
    if (mode !== 'personal' && termCode && !targetOptions.length) searchTargets(targetKeyword);
  }, [mode, searchTargets, targetKeyword, targetOptions.length, termCode]);

  useEffect(() => {
    if (!targetFilterOpen || mode === 'personal' || !termCode) return undefined;
    clearTimeout(targetFilterTimer.current);
    targetFilterTimer.current = setTimeout(() => {
      const filters = Object.fromEntries(Object.entries(targetFilterDraft)
        .filter(([, value]) => value !== '' && value != null));
      searchTargetPreview(targetPreviewKeyword, { page: 1, filters });
    }, 250);
    return () => clearTimeout(targetFilterTimer.current);
  }, [mode, searchTargetPreview, targetFilterDraft, targetFilterOpen, targetPreviewKeyword, termCode]);

  useEffect(() => {
    if (
      (!targetFilterOpen && (!roomFinderOpen || offlineMode || recoveryMode))
      || mode === 'personal'
      || !termCode
      || targetFilterOptionsLoadedFor.current === `${mode}:${termCode}:all`
      || targetFilterOptionsLoading
      || targetFilterOptionsError
    ) return;
    loadTargetFilterOptions();
  }, [loadTargetFilterOptions, mode, offlineMode, recoveryMode, roomFinderOpen, targetFilterOpen, targetFilterOptions, targetFilterOptionsError, targetFilterOptionsLoading, termCode]);

  useEffect(() => () => {
    clearTimeout(targetTimer.current);
    clearTimeout(targetFilterTimer.current);
    contextGeneration.current += 1;
    scheduleGeneration.current += 1;
    targetGeneration.current += 1;
    targetFilterGeneration.current += 1;
    targetPreviewGeneration.current += 1;
    personalGeneration.current += 1;
    timetableMessageModal.current?.destroy?.();
    timetableMessageModal.current = null;
  }, []);

  useEffect(() => {
    if (usesPersonalTimetableEndpoint) return;
    const targetId = target?.id || '';
    const safeTermCode = normalizeTimetableTermCode(termCode);
    if (!safeTermCode || (mode !== 'personal' && !targetId)) {
      setContext(null);
      setSchedule(null);
      setLoading(false);
      return;
    }
    const generation = ++contextGeneration.current;
    ++scheduleGeneration.current;
    setLoading(true);
    setError(null);
    setContext(null);
    setCampusCode('');
    setSchedule(null);
    getTimetableContext({ mode, term_code: safeTermCode, target_id: targetId })
      .then(payload => {
        if (generation !== contextGeneration.current) return;
        setContext(payload);
        const firstCampus = payload.campuses?.[0]?.code || '';
        const defaultWeek = selectDefaultWeek(payload.weeks || [], {
          currentTerm: termCode === currentTermCode,
        });
        setCampusCode(firstCampus);
        setWeekNumber(defaultWeek);
        if (!firstCampus) {
          setError(mode !== 'personal' && Array.isArray(payload.campuses) && payload.campuses.length === 0
            ? null : { stage: 'context', message: '该学期没有可查询的开课校区' });
          setLoading(false);
        } else if (!defaultWeek && viewModeRef.current === 'week') {
          setError({ stage: 'context', message: '该学期未返回教学周，请重试或切换全学期查询' });
          setLoading(false);
        }
      })
      .catch(requestError => {
        if (generation !== contextGeneration.current) return;
        setError({ stage: 'context', message: requestErrorText(requestError, '无法读取课表查询条件') });
        setLoading(false);
      });
  }, [contextRetry, currentTermCode, mode, target, termCode, usesPersonalTimetableEndpoint]);

  const loadSchedule = useCallback(async () => {
    if (recoveryMode) {
      setError({ stage: 'recovery', message: '当前显示的是本机课表快照，完成登录后才能刷新官方课表' });
      return;
    }
    if (usesPersonalTimetableEndpoint) {
      await loadPersonalTimetable(termCode, { refresh: true });
      return;
    }
    const safeTermCode = normalizeTimetableTermCode(termCode);
    if (!context || !safeTermCode) return;
    const generation = ++scheduleGeneration.current;
    // An empty target campus list confirms no courses for the entire term.
    if (!campusCode) {
      setError(queryContextEmpty ? null : { stage: 'context', message: '该学期没有可查询的开课校区' });
      if (queryContextEmpty) setSchedule(null);
      setLoading(false);
      return;
    }
    if (viewMode === 'week' && !weekNumber) {
      setError({ stage: 'context', message: '该学期未返回教学周，请重试或切换全学期查询' });
      setLoading(false);
      return;
    }
    holdQueryViewport();
    setLoading(true);
    setError(null);
    setDetailCourse(null);
    try {
      const payload = await getTimetableSchedule({
        mode,
        term_code: safeTermCode,
        target_id: target?.id || '',
        campus_code: campusCode,
        week: viewMode === 'week' ? weekNumber : null,
      });
      if (generation !== scheduleGeneration.current) return;
      if (
        !queryTimetableScheduleMatches({
          mode, schedule: payload, targetId: target?.id || '',
          termCode, campusCode, viewMode, weekNumber,
        })
        || !['courses', 'unscheduled', 'practices'].every(key => Array.isArray(payload?.[key]))
      ) {
        setError({ stage: 'schedule', message: '返回的课表范围或数据格式不匹配，请重试' });
        return;
      }
      holdQueryViewport();
      const courses = mergeTimetableCourses(payload.courses);
      setSchedule({ ...payload, courses: courses.map(course => courseAtWeek(course, payload.week)) });
    } catch (requestError) {
      if (generation !== scheduleGeneration.current) return;
      setError({ stage: 'schedule', message: requestErrorText(requestError, '课表读取失败，请稍后重试') });
    } finally {
      if (generation === scheduleGeneration.current) setLoading(false);
    }
  }, [campusCode, context, holdQueryViewport, loadPersonalTimetable, mode, queryContextEmpty, recoveryMode, target, termCode, usesPersonalTimetableEndpoint, viewMode, weekNumber]);

  useEffect(() => {
    if (usesPersonalTimetableEndpoint || recoveryMode) return;
    if (context) loadSchedule();
  }, [campusCode, context, loadSchedule, recoveryMode, usesPersonalTimetableEndpoint, viewMode, weekNumber]);

  useEffect(() => {
    conflictGeneration.current += 1;
    setPersonalConflictMap({});
    setConflictDetectionError('');
    if (!conflictDetectionEnabled || mode === 'personal' || !schedule?.courses?.length || !termCode
      || !queryTimetableScheduleMatches({
        mode, schedule, targetId: target?.id || '', termCode, campusCode, viewMode, weekNumber,
      })) {
      setConflictDetectionLoading(false);
      return;
    }
    const generation = conflictGeneration.current;
    setConflictDetectionLoading(true);
    checkScheduleConflicts({
      term_code: termCode,
      week: viewMode === 'week' ? weekNumber : null,
      candidates: schedule.courses.map(conflictCandidateFromCourse),
      ignore_same_course: true,
      resolve_personal_timetable: true,
    }).then(payload => {
      if (generation !== conflictGeneration.current) return;
      setPersonalConflictMap(personalConflictMapFromResponse(payload));
      if (!payload.baseline_available) {
        setConflictDetectionError('无法读取该学期“我的课表”，暂不能完成冲突检测');
      } else if (payload.baseline_stale) {
        setConflictDetectionError('个人课表数据尚未完成核验，暂不把结果标记为确定冲突');
      }
    }).catch(requestError => {
      if (generation !== conflictGeneration.current) return;
      setConflictDetectionError(requestErrorText(requestError, '冲突检测失败，请重试'));
    }).finally(() => {
      if (generation === conflictGeneration.current) setConflictDetectionLoading(false);
    });
  }, [campusCode, conflictDetectionEnabled, mode, schedule, target, termCode, viewMode, weekNumber]);

  useEffect(() => {
    if (
      !usesPersonalTimetableEndpoint
      || !personalPayload
      || !campusCode
    ) return;
    const sectionsByCampus = personalPayload.sections_by_campus || {};
    const sections = sectionsByCampus[campusCode]
      || Object.values(sectionsByCampus).find(rows => Array.isArray(rows) && rows.length)
      || [];
    setContext(previous => previous ? { ...previous, sections } : previous);
    setSchedule(personalScheduleView(personalPayload, campusCode, viewMode, weekNumber));
  }, [campusCode, personalPayload, usesPersonalTimetableEndpoint, viewMode, weekNumber]);

  useEffect(() => {
    if (
      embedded
      ||
      mode !== 'personal'
      || !currentTermCode
      || ![currentTermCode, nextTermCode].includes(termCode)
      || personalPayload?.term_code !== termCode
    ) return;
    timetableMemory.publish({
      terms,
      currentTermCode,
      payload: personalPayload,
      campusCode,
      weekNumber,
      viewMode,
    });
  }, [
    campusCode,
    currentTermCode,
    embedded,
    mode,
    personalPayload,
    nextTermCode,
    termCode,
    terms,
    timetableMemory.publish,
    viewMode,
    weekNumber,
  ]);

  useEffect(() => {
    if (
      !resourceIdentity
      || offlineMode
      || mode !== 'personal'
      || !personalPayload?.term_code
      || ![currentTermCode, nextTermCode].includes(personalPayload.term_code)
    ) return undefined;
    let cancelled = false;
    const persist = async () => {
      const previous = await readBrowserTimetableCache(resourceIdentity);
      if (cancelled) return;
      const personal = [
        ...(previous.personal || []).filter(item => item.term_code !== personalPayload.term_code),
        personalPayload,
      ];
      await writeBrowserTimetableCache(resourceIdentity, {
        terms: terms.length ? terms : previous.terms,
        current: currentTermCode || previous.current,
        personal,
        viewState: { termCode, campusCode, weekNumber, viewMode },
      });
    };
    persist().catch(() => {});
    return () => { cancelled = true; };
  }, [campusCode, currentTermCode, mode, nextTermCode, offlineMode, personalPayload, resourceIdentity, termCode, terms, viewMode, weekNumber]);

  const resetRemoteState = () => {
    queryViewportHeld.current = false;
    contextGeneration.current += 1;
    scheduleGeneration.current += 1;
    personalGeneration.current += 1;
    setContext(null);
    setPersonalPayload(null);
    setCampusCode('');
    setWeekNumber(null);
    setSchedule(null);
    setDetailCourse(null);
    setError(null);
    setMobileStableMinHeight(0);
    setPersonalConflictMap({});
    setConflictDetectionError('');
  };

  const toggleConflictDetection = () => {
    setConflictDetectionEnabled(enabled => !enabled);
  };

  const toggleDefaultTimetable = checked => {
    setDefaultTimetableOnOpen(checked);
    saveSetting('defaultTimetableOnOpen', checked);
  };

  const toggleMobileCompactWeekView = checked => {
    setMobileCompactWeekView(checked);
    saveSetting('mobileCompactWeekView', checked);
  };

  const switchMode = nextMode => {
    if (nextMode === mode) return;
    manuallyNavigated.current = true;
    openingWeekResolved.current = true;
    setRoomFinderOpen(false);
    clearTimeout(targetTimer.current);
    clearTimeout(targetFilterTimer.current);
    saveModeSession();
    modeRef.current = nextMode;
    targetGeneration.current += 1;
    targetFilterGeneration.current += 1;
    targetPreviewGeneration.current += 1;
    setTargetLoading(false);
    setMode(nextMode);
    const saved = nextMode === 'personal' ? emptyModeSession() : modeSessions.current[nextMode];
    setTarget(saved.target);
    setTargetOptions(saved.options);
    setTargetKeyword(saved.search.keyword || '');
    setTargetFilters(saved.filters || {});
    setTargetFilterOptions(saved.filterOptions || {});
    setTargetFilterRelations(saved.filterRelations || []);
    targetFilterOptionsLoadedFor.current = saved.filterOptionsLoadedFor || '';
    setTargetFilterOptionsLoading(false);
    setTargetFilterOptionsError('');
    targetSearchState.current = { ...saved.search, loading: false };
    setMobileFocusPadding(0);
    resetRemoteState();
  };

  const switchTerm = nextTermCode => {
    if (nextTermCode === termCode) return;
    manuallyNavigated.current = true;
    openingWeekResolved.current = true;
    setTargetPreviewOptions([]);
    setTargetPreviewTotal(0);
    mobileDayFollowsToday.current = true;
    clearTimeout(targetTimer.current);
    clearTimeout(targetFilterTimer.current);
    targetGeneration.current += 1;
    targetFilterGeneration.current += 1;
    targetPreviewGeneration.current += 1;
    setTargetLoading(false);
    modeSessions.current = preserveModeSessionsForTermChange(modeSessions.current);
    targetSearchState.current = {
      keyword: targetKeyword,
      page: 0,
      total: 0,
      loading: false,
      requestKey: '',
    };
    setTermCode(nextTermCode);
    autoDefaultResolved.current = true;
    setAutoNotice('');
    setMobileFocusPadding(0);
    setTarget(null);
    setTargetOptions([]);
    setTargetFilterDraft(targetFilters);
    setTargetFilterOptions({});
    setTargetFilterRelations([]);
    targetFilterOptionsLoadedFor.current = '';
    setTargetFilterOptionsLoading(false);
    setTargetFilterOptionsError('');
    resetRemoteState();
  };

  const handleTargetSearch = value => {
    setTargetKeyword(value);
    clearTimeout(targetTimer.current);
    targetTimer.current = setTimeout(() => searchTargets(value, { page: 1 }), 300);
  };

  const applyTargetFilters = () => {
    const cleaned = Object.fromEntries(Object.entries(targetFilterDraft).filter(([, value]) => value !== '' && value != null));
    clearTimeout(targetFilterTimer.current);
    targetPreviewGeneration.current += 1;
    setTargetFilterOpen(false);
    setTargetFilters(cleaned);
    setTargetKeyword(targetPreviewKeyword);
    setTargetOptions(targetPreviewOptions);
    targetSearchState.current = {
      keyword: targetPreviewKeyword.trim(),
      page: targetPreviewPage,
      total: targetPreviewTotal,
      loading: false,
      requestKey: '',
    };
    modeSessions.current[mode] = {
      ...modeSessions.current[mode],
      target: null,
      options: targetPreviewOptions,
      filters: cleaned,
      search: {
        keyword: targetPreviewKeyword.trim(),
        page: targetPreviewPage,
        total: targetPreviewTotal,
      },
    };
    setTarget(null);
    resetRemoteState();
  };

  const invalidateTargetPreview = () => {
    clearTimeout(targetFilterTimer.current);
    targetPreviewGeneration.current += 1;
    setTargetPreviewOptions([]);
    setTargetPreviewPage(0);
    setTargetPreviewTotal(0);
    setTargetPreviewLoading(true);
    setTargetPreviewError('');
  };


  const changeTargetFilter = (key, value) => {
    invalidateTargetPreview();
    setTargetFilterDraft(previous => updateTargetFilterDraft(
      mode,
      previous,
      key,
      value,
      targetFilterRelations,
      targetFilterOrder,
    ));
  };

  const resetTargetFilters = () => {
    invalidateTargetPreview();
    setTargetFilterDraft({});
  };

  const handleTargetPopupScroll = event => {
    const element = event.currentTarget;
    const state = targetSearchState.current;
    if (!shouldLoadMoreTargets({
      loading: state.loading,
      loaded: targetOptions.length,
      total: state.total,
      scrollTop: element.scrollTop,
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
    })) return;
    searchTargets(state.keyword, { page: state.page + 1, append: true });
  };

  const selectTargetItem = (
    selected,
    filters = targetFilters,
    availableOptions = targetOptions,
    searchMeta = null,
  ) => {
    if (!selected) return;
    clearTimeout(targetFilterTimer.current);
    targetPreviewGeneration.current += 1;
    const cleaned = Object.fromEntries(Object.entries(filters)
      .filter(([, value]) => value !== '' && value != null));
    setTargetFilters(cleaned);
    setTargetFilterDraft(cleaned);
    setTargetFilterOpen(false);
    if (searchMeta) {
      setTargetOptions(availableOptions);
      targetSearchState.current = {
        keyword: searchMeta.keyword.trim(),
        page: searchMeta.page,
        total: searchMeta.total,
        loading: false,
        requestKey: '',
      };
    }
    modeSessions.current[mode] = {
      ...modeSessions.current[mode],
      target: selected,
      options: availableOptions,
      filters: cleaned,
      ...(searchMeta ? { search: searchMeta } : {}),
    };
    resetRemoteState();
    setTarget(selected);
    setTargetKeyword('');
  };

  const selectTarget = value => {
    selectTargetItem(targetOptions.find(item => item.id === value) || null);
  };

  const clearTargetSelection = () => {
    modeSessions.current[mode] = { ...modeSessions.current[mode], target: null };
    setTarget(null);
    setTargetKeyword('');
    resetRemoteState();
    searchTargets('', { page: 1, filters: targetFilters });
  };

  const switchCampus = async nextCampusCode => {
    if (nextCampusCode === campusCode) return;
    if (usesPersonalTimetableEndpoint) {
      setCampusCode(nextCampusCode);
      setDetailCourse(null);
      setError(null);
      return;
    }
    const targetId = target?.id || '';
    const generation = ++contextGeneration.current;
    scheduleGeneration.current += 1;
    holdQueryViewport();
    setLoading(true);
    setError(null);
    setDetailCourse(null);
    try {
      const payload = await getTimetableContext({
        mode,
        term_code: termCode,
        target_id: targetId,
        campus_code: nextCampusCode,
      });
      if (generation !== contextGeneration.current) return;
      setContext(payload);
      setCampusCode(nextCampusCode);
      if (weekNumber && !payload.weeks?.some(item => item.number === weekNumber)) {
        setWeekNumber(selectDefaultWeek(payload.weeks || [], { currentTerm: termCode === currentTermCode }));
      }
    } catch (requestError) {
      if (generation !== contextGeneration.current) return;
      setError({ stage: 'context', message: requestErrorText(requestError, '无法读取所选校区的节次信息') });
    } finally {
      if (generation === contextGeneration.current) setLoading(false);
    }
  };

  const switchViewMode = nextViewMode => {
    if (nextViewMode === viewMode) return;
    manuallyNavigated.current = true;
    openingWeekResolved.current = true;
    scheduleGeneration.current += 1;
    holdQueryViewport();
    if (usesPersonalTimetableEndpoint && personalPayload) {
      // The complete personal term is local: commit its range and data together.
      setSchedule(personalScheduleView(personalPayload, campusCode, nextViewMode, weekNumber));
    } else {
      setLoading(!queryContextEmpty);
    }
    setDetailCourse(null);
    setError(null);
    setMobileFocusPadding(0);
    setViewMode(nextViewMode);
  };

  const switchWeek = nextWeek => {
    if (!nextWeek || nextWeek === weekNumber) return;
    manuallyNavigated.current = true;
    openingWeekResolved.current = true;
    mobileDayFollowsToday.current = false;
    scheduleGeneration.current += 1;
    if (mode !== 'personal') {
      holdQueryViewport();
      setLoading(!queryContextEmpty);
    }
    // Keep the previous timetable mounted while the new week is loading.
    // Clearing it first collapses the page and makes the browser reset the
    // user's vertical position; only the timetable data should change.
    setDetailCourse(null);
    setError(null);
    if (mode === 'personal' && personalPayload?.term_code === termCode) {
      setSchedule(personalScheduleView(personalPayload, campusCode, 'week', nextWeek));
    }
    setWeekNumber(nextWeek);
  };

  useEffect(() => {
    const field = desktopWeekSelectRef.current;
    if (!field || isMobile || viewMode !== 'week' || !context?.weeks?.length) return undefined;
    const handleWheel = event => {
      if (!event.deltaY) return;
      const direction = Math.sign(event.deltaY);
      const nextWeek = adjacentMobileTimetableWeek({ week: weekNumber, direction, weeks: context.weeks });
      if (nextWeek == null) return;
      event.preventDefault();
      weekWheelDelta.current += event.deltaY * (event.deltaMode === 0 ? 1 : 40);
      if (Math.abs(weekWheelDelta.current) < 50) return;
      weekWheelDelta.current = 0;
      const now = Date.now();
      if (now - lastWeekWheelAt.current < 140) return;
      lastWeekWheelAt.current = now;
      switchWeek(nextWeek);
    };
    field.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      field.removeEventListener('wheel', handleWheel);
      weekWheelDelta.current = 0;
    };
  }, [context?.weeks, isMobile, switchWeek, viewMode, weekNumber]);

  const handleMobileDayChange = nextDay => {
    if (nextDay === mobileDay) return;
    mobileDayFollowsToday.current = false;
    const generation = ++mobileDayScrollGeneration.current;
    const previousTop = typeof window !== 'undefined' ? window.scrollY : 0;
    if (!isMobile || embedded || previousTop <= 0 || typeof window === 'undefined') {
      setMobileDay(nextDay);
      return;
    }
    // Switching to a day with fewer courses can shorten the document before
    // the next frame.  Browsers then clamp scrollTop to the new (smaller)
    // maximum, which looks like the page jumped back to the header. Reserve
    // only the missing amount of vertical space before changing the day so
    // the user's viewport remains stable.
    const page = document.querySelector('.timetable-page:not(.is-embedded)');
    if (page) {
      const currentHeight = page.getBoundingClientRect().height;
      setMobileStableMinHeight(previous => Math.max(previous, currentHeight));
      page.style.minHeight = `${Math.max(currentHeight, mobileStableMinHeight)}px`;
    }
    setMobileDay(nextDay);
    const scheduleFrame = window.requestAnimationFrame || (callback => window.setTimeout(callback, 0));
    scheduleFrame(() => {
      scheduleFrame(() => {
        if (generation !== mobileDayScrollGeneration.current) return;
        const nextDocumentHeight = Math.max(
          document.documentElement?.scrollHeight || 0,
          document.body?.scrollHeight || 0,
        );
        const maxTop = Math.max(0, nextDocumentHeight - window.innerHeight);
        window.scrollTo({ top: Math.min(previousTop, maxTop), behavior: 'auto' });

        // Release the temporary reservation whenever the newly rendered page
        // is naturally tall enough.  If it is not, retain only the minimum
        // height needed to keep the current viewport stable; the next day,
        // mode or target change recalculates it instead of accumulating space.
        const currentPage = document.querySelector('.timetable-page:not(.is-embedded)');
        if (currentPage) {
          const pageRect = currentPage.getBoundingClientRect();
          const childBottom = [...currentPage.children].reduce((bottom, child) => (
            Math.max(bottom, child.getBoundingClientRect?.().bottom || bottom)
          ), pageRect.top);
          const naturalHeight = Math.max(0, childBottom - pageRect.top);
          const requiredHeight = Math.max(0, previousTop + window.innerHeight - (window.scrollY + pageRect.top));
          const nextMinimum = naturalHeight >= requiredHeight ? 0 : requiredHeight;
          currentPage.style.minHeight = nextMinimum ? `${nextMinimum}px` : '';
          setMobileStableMinHeight(nextMinimum);
        }
      });
    });
  };

  const navigateMobileDay = direction => {
    const next = adjacentMobileTimetableDay({
      day: mobileDay,
      week: weekNumber,
      direction,
      weeks: context?.weeks || [],
    });
    if (!next) return;
    if (next.week !== weekNumber) switchWeek(next.week);
    handleMobileDayChange(next.day);
  };

  const navigateMobileWeek = direction => {
    const nextWeek = adjacentMobileTimetableWeek({
      week: weekNumber,
      direction,
      weeks: context?.weeks || [],
    });
    if (nextWeek != null) switchWeek(nextWeek);
  };

  const retryError = useCallback(() => {
    if (error?.stage === 'terms') loadTerms();
    else if (error?.stage === 'personal') loadPersonalTimetable(termCode, { refresh: true });
    else if (error?.stage === 'targets') searchTargets(targetSearchState.current.keyword || '');
    else if (error?.stage === 'context') setContextRetry(value => value + 1);
    else loadSchedule();
  }, [error?.stage, loadPersonalTimetable, loadSchedule, loadTerms, searchTargets, termCode]);

  useEffect(() => {
    if (error?.message !== TIMETABLE_LOGIN_ERROR_TEXT || offlineMode || recoveryMode) return undefined;
    window.addEventListener('neu-auth-recovered', retryError);
    return () => window.removeEventListener('neu-auth-recovered', retryError);
  }, [error?.message, offlineMode, recoveryMode, retryError]);

  const openMobileFilters = () => {
    const nextDraft = { termCode, campusCode, viewMode };
    filterDraftRef.current = nextDraft;
    setFilterDraft(nextDraft);
    setMobileFilterOpen(true);
  };

  const resetMobileFilters = () => {
    const nextDraft = {
      termCode: currentTermCode || selectDefaultTerm(terms),
      campusCode: context?.campuses?.[0]?.code || '',
      viewMode: 'week',
    };
    filterDraftRef.current = nextDraft;
    setFilterDraft(nextDraft);
  };

  const updateMobileFilterDraft = patch => {
    const nextDraft = { ...filterDraftRef.current, ...patch };
    filterDraftRef.current = nextDraft;
    setFilterDraft(nextDraft);
  };

  const applyMobileFilters = () => {
    const nextDraft = filterDraftRef.current;
    setMobileFilterOpen(false);
    if (nextDraft.termCode !== termCode) {
      if (nextDraft.viewMode !== viewMode) setViewMode(nextDraft.viewMode);
      switchTerm(nextDraft.termCode);
      return;
    }
    if (nextDraft.viewMode !== viewMode) switchViewMode(nextDraft.viewMode);
    if (nextDraft.campusCode && nextDraft.campusCode !== campusCode) switchCampus(nextDraft.campusCode);
  };

  const sections = useMemo(() => {
    if (context?.sections?.length) return context.sections;
    return Array.from({ length: 12 }, (_, index) => ({
      number: index + 1,
      name: `第${index + 1}节`,
      start_time: '',
      end_time: '',
    }));
  }, [context]);
  const effectiveCurrentWeekNumber = termCode === currentTermCode
    ? selectDefaultWeek(context?.weeks || [], { currentTerm: true, now: localDate })
    : null;

  // Keep the retained query's layout and overlays on its actual range until
  // the new response arrives; controls already show the requested range.
  const displayedViewMode = !usesPersonalTimetableEndpoint && schedule
    ? (schedule.week == null ? 'term' : 'week') : viewMode;
  const displayedWeekNumber = !usesPersonalTimetableEndpoint && schedule
    ? schedule.week : weekNumber;
  const personalCourses = useMemo(() => mergeTimetableCourses(personalPayload?.courses), [personalPayload?.courses]);
  const officialCourses = mode === 'personal' && personalPayload?.term_code === termCode
    ? personalCourses : schedule?.courses || EMPTY_COURSES;
  const agendaSections = useMemo(() => resolveTimetableSections({
    sections, sectionsByCampus: personalPayload?.sections_by_campus || {}, campusCode,
    campusName: context?.campuses?.find(item => item.code === campusCode)?.name || '',
    campuses: context?.campuses || [], courses: personalPayload?.courses || [],
  }), [sections, personalPayload, campusCode, context?.campuses]);
  const agendaProjection = useMemo(() => {
    const fullPersonal = mode === 'personal' && !embedded && personalPayload?.term_code === termCode;
    const projection = injectTimetableAgenda({
      courses: officialCourses,
      weeks: context?.weeks || [], sections: agendaSections, now: localDate,
      document: mode === 'personal' && !embedded && agendaState.identity === resourceIdentity && agendaState.term === termCode ? agendaState.document : null,
    });
    return fullPersonal ? { ...projection, courses: markFinalMeetings(projection.courses) } : projection;
  }, [mode, embedded, personalPayload, officialCourses, context?.weeks, agendaSections, localDate, agendaState.document, agendaState.identity, agendaState.term, resourceIdentity, termCode]);
  const personalAgendaCourses = agendaProjection.courses;
  const agendaEventCourses = agendaProjection.events;
  const [focusId, setFocusId] = useState('');
  const pendingFocus = useRef(null);
  useEffect(() => {
    setFocusId('');
    pendingFocus.current = selectionFocus;
    if (!selectionFocus) return;
    switchMode('personal');
    switchTerm(preferredTermCode);
  }, [selectionFocus]);

  // 跨模式、跨学期时等课表就绪后再切周，避免被新学期的默认周覆盖。
  useEffect(() => {
    if (!pendingFocus.current || mode !== 'personal' || termCode !== preferredTermCode || loading || !schedule) return;
    const meetings = selectionFocus.meetings.filter(item => item.weekday && item.start_section);
    const target = meetings.find(item => !item.weeks?.length || item.weeks.includes(weekNumber)) || meetings[0];
    if (!target) return;
    if (viewMode === 'week' && target.weeks?.length && !target.weeks.includes(weekNumber)) {
      switchWeek(target.weeks.find(week => week >= weekNumber) || target.weeks[0]);
    }
    mobileDayFollowsToday.current = false;
    setMobileDay(target.weekday);
    setFocusId(selectionFocus.id);
  }, [selectionFocus, mode, termCode, preferredTermCode, loading, schedule]);
  const coursesByDay = useMemo(() => {
    const result = Object.fromEntries(TIMETABLE_DAY_ORDER.map(day => [day, []]));
    const visibleOverlayCourses = termCode === preferredTermCode ? (overlayCourses || []).filter(course => (
      displayedViewMode === 'term'
      || course.recurrence_unknown
      || !Array.isArray(course.weeks)
      || !course.weeks.length
      || course.weeks.includes(displayedWeekNumber)
    )) : [];
    const mergedCourses = mergeScheduleWithSelectionOverlays(
      mode === 'personal' && displayedViewMode === 'week' && !embedded ? [
        ...coursesForView(personalAgendaCourses, campusCode, personalPayload?.campuses || context?.campuses, displayedWeekNumber)
          .map(course => course.finalMeetingWeek && course.finalMeetingWeek === Number(displayedWeekNumber)
            ? { ...course, isFinalMeeting: true } : course),
        ...agendaEventCourses.filter(course => course.start_section
          && agendaEventMatchesDate(
            { date: course.agenda_date },
            context?.weeks || [],
            displayedWeekNumber,
            course.weekday,
          )),
      ] : schedule?.courses || [], visibleOverlayCourses,
      Boolean(selectionTermName && termCode === preferredTermCode && mode === 'personal'),
    );
    mergedCourses.forEach(course => {
      if (!result[course.weekday]) return;
      if (focusId && course.source_id === focusId) result[course.weekday].unshift({ ...course, selectionFocus: true });
      else result[course.weekday].push(course);
    });
    return result;
  }, [focusId, selectionTermName, agendaEventCourses, campusCode, context?.campuses, context?.weeks, displayedViewMode, displayedWeekNumber, embedded, mode, overlayCourses, personalAgendaCourses, personalPayload?.campuses, preferredTermCode, schedule, termCode]);
  useEffect(() => {
    if (!focusId || !pendingFocus.current || mode !== 'personal' || termCode !== preferredTermCode) return undefined;
    const frame = requestAnimationFrame(() => {
      const target = [...pageRef.current.querySelectorAll('.is-selection-focus')].find(node => node.getClientRects().length);
      if (target) {
        target.scrollIntoView({ block: 'center', inline: 'nearest' });
        pendingFocus.current = null;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [focusId, selectionFocus, coursesByDay, mobileDay, mode, termCode, preferredTermCode, loading]);
  const mobileCoursesByDay = useMemo(() => {
    const result = Object.fromEntries(
      TIMETABLE_DAY_ORDER.map(day => [day, [...(coursesByDay[day] || [])]]),
    );
    if (mode === 'personal' && displayedViewMode === 'week' && !embedded) {
      agendaEventCourses
        .filter(course => !course.start_section
          && agendaEventMatchesDate(
            { date: course.agenda_date },
            context?.weeks || [],
            displayedWeekNumber,
            course.weekday,
          ))
        .forEach(course => {
          if (result[course.weekday]) result[course.weekday].push(course);
        });
    }
    TIMETABLE_DAY_ORDER.forEach(day => {
      result[day] = sortAgendaCourses(result[day]);
    });
    return result;
  }, [agendaEventCourses, context?.weeks, coursesByDay, displayedViewMode, displayedWeekNumber, embedded, mode]);
  const resolvedSections = useMemo(() => resolveTimetableSections({
    sections,
    sectionsByCampus: mode === 'personal' ? (personalPayload?.sections_by_campus || {}) : {},
    courses: coursesByDay,
    fullTerm: displayedViewMode === 'term',
    campusCode,
    campusName: context?.campuses?.find(item => item.code === campusCode)?.name || '',
    campuses: context?.campuses || [],
  }), [campusCode, context?.campuses, coursesByDay, displayedViewMode, mode, personalPayload?.sections_by_campus, sections]);
  const mobileSummaryCourses = useMemo(() => {
    if (mode !== 'personal' || !personalPayload) return [];
    const visibleOverlayCourses = termCode === preferredTermCode ? (overlayCourses || []) : [];
    const campusCourses = coursesForView(
      [...agendaProjection.courses, ...agendaProjection.events], campusCode, personalPayload.campuses,
    );
    return mergeScheduleWithSelectionOverlays(
      campusCourses,
      visibleOverlayCourses,
    );
  }, [agendaProjection, campusCode, mode, overlayCourses, personalPayload, preferredTermCode, termCode]);
  const { conflictCourseScheduleMap, effectiveConflictMap } = useMemo(
    () => termConflictDetails(termCode, preferredTermCode, officialCourses, overlayCourses || [], personalConflictMap, externalConflictMap),
    [termCode, preferredTermCode, officialCourses, overlayCourses, personalConflictMap, externalConflictMap],
  );

  useEffect(() => {
    if (
      mode !== 'personal'
      || !schedule
      || personalPayload?.term_code !== termCode
      || typeof onPersonalCoursesChange !== 'function'
    ) return;
    onPersonalCoursesChange(officialCourses, {
      termCode,
      weekNumber,
      viewMode,
      ready: true,
    });
  }, [mode, onPersonalCoursesChange, officialCourses, personalPayload, schedule, termCode, viewMode, weekNumber]);

  const termOptions = useMemo(() => {
    const selectionCode = selectionTermName && preferredTermCode;
    // The round can be available before the timetable index lists its semester.
    const rows = selectionCode && !terms.some(item => item.code === selectionCode)
      ? [...terms, { code: selectionCode, name: selectionTermName }]
      : terms;
    return rows.map(({ code, name }) => {
      let label = name;
      if (code === selectionCode) label += '（选课）';
      else if (code === currentTermCode) label += '（当前）';
      return { value: code, label, name };
    });
  }, [terms, currentTermCode, preferredTermCode, selectionTermName]);
  const selectedTerm = termOptions.find(item => item.value === termCode);
  const selectedCampus = context?.campuses?.find(item => item.code === campusCode);
  const selectedWeek = context?.weeks?.find(item => item.number === weekNumber);
  const cacheIndicator = timetableCacheIndicator({
    payload: personalPayload,
    failed: cacheSyncFailed,
    loading,
  });
  const refreshDetails = timetableRefreshDetails(cacheIndicator, personalPayload);
  const refreshesTargetList = shouldRefreshTimetableTargets({ mode, target });
  const refreshButtonClass = usesPersonalTimetableEndpoint
    ? `timetable-refresh-button is-cache-${cacheIndicator.state}`
    : 'timetable-refresh-button';
  const refreshTooltip = usesPersonalTimetableEndpoint
    ? refreshDetails.map(line => <div key={line}>{line}</div>)
    : refreshesTargetList
      ? `重新加载可查询的${MODE_LABELS[mode]?.replace('课表', '') || '对象'}名单`
      : schedule?.last_update ? `内容更新 ${timetableTime(schedule.last_update)}` : '点击刷新课表';
  const queryScheduleMatches = !usesPersonalTimetableEndpoint && queryTimetableScheduleMatches({
    mode,
    schedule,
    targetId: target?.id || '',
    termCode,
    campusCode,
    viewMode,
    weekNumber,
  });
  const querySubjectMatches = !usesPersonalTimetableEndpoint && queryTimetableSubjectMatches({
    mode, schedule, targetId: target?.id || '', termCode, campusCode,
  });
  const loadTermCourses = useMemo(() => (
    queryScheduleMatches && schedule.week && !recoveryMode && !offlineMode ? termCourseReader(schedule) : null
  ), [offlineMode, queryScheduleMatches, recoveryMode, schedule]);
  const getMobileSummary = now => {
    if (mode === 'personal') return mobileCourseSummary(mobileSummaryCourses, {
      currentTerm: termCode === currentTermCode,
      currentWeekNumber: effectiveCurrentWeekNumber,
      weeks: context?.weeks || [],
      now,
    });
    if (
      !schedule || !queryScheduleMatches || termCode !== currentTermCode
      || (viewMode === 'week' && weekNumber !== effectiveCurrentWeekNumber)
    ) return null;
    const summary = mobileCourseSummary(schedule.courses || [], {
      currentTerm: true,
      currentWeekNumber: effectiveCurrentWeekNumber,
      weeks: context?.weeks || [],
      now,
    });
    return summary.kind === 'complete' ? null : summary;
  };
  const isShowingCurrentWeek = Boolean(
    termCode === currentTermCode
    && weekNumber === effectiveCurrentWeekNumber,
  );
  timetableViewState.current = { termCode, campusCode, weekNumber, viewMode };

  useEffect(() => {
    if (
      openingWeekResolved.current || (embedded && !autoSelectCurrentWeekOnOpen)
      || mode !== 'personal' || viewMode !== 'week'
      || !termCode || termCode !== currentTermCode || !context?.weeks?.length
    ) return;
    openingWeekResolved.current = true;
    if (deepLink.current.week || !effectiveCurrentWeekNumber) return;
    if (weekNumber !== effectiveCurrentWeekNumber) {
      if (personalPayload?.term_code === termCode) {
        setSchedule(personalScheduleView(personalPayload, campusCode, 'week', effectiveCurrentWeekNumber));
      }
      setWeekNumber(effectiveCurrentWeekNumber);
    }
  }, [autoSelectCurrentWeekOnOpen, campusCode, context?.weeks, currentTermCode, effectiveCurrentWeekNumber, embedded, mode, personalPayload, termCode, viewMode, weekNumber]);

  useEffect(() => {
    if (!schedule || viewMode !== 'week' || !termCode) return;
    const contextKey = `${termCode}:${currentTermCode}:${isShowingCurrentWeek}`;
    if (mobileDayContext.current === contextKey) return;
    mobileDayContext.current = contextKey;
    if (!mobileDayFollowsToday.current) return;
    const linkedDay = termCode === deepLink.current.term ? deepLink.current.day : null;
    if (linkedDay) {
      mobileDayFollowsToday.current = false;
      setMobileDay(linkedDay);
    } else {
      setMobileDay(isShowingCurrentWeek
        ? todayWeekday(localDate) : preferredMobileDay(coursesByDay, todayWeekday(localDate)));
    }
  }, [coursesByDay, currentTermCode, isShowingCurrentWeek, localDate, schedule, termCode, viewMode]);

  useEffect(() => {
    const previous = previousLocalDate.current;
    if (dateKey(previous) === dateKey(localDate)) return;
    previousLocalDate.current = localDate;
    if (!mobileDayFollowsToday.current || viewMode !== 'week' || termCode !== currentTermCode) return;
    const previousWeek = selectDefaultWeek(context?.weeks || [], { currentTerm: true, now: previous });
    const nextWeek = selectDefaultWeek(context?.weeks || [], { currentTerm: true, now: localDate });
    if (weekNumber === previousWeek && nextWeek && nextWeek !== previousWeek) setWeekNumber(nextWeek);
    if (weekNumber === previousWeek || weekNumber === nextWeek) setMobileDay(todayWeekday(localDate));
  }, [context?.weeks, currentTermCode, localDate, termCode, viewMode, weekNumber]);

  useLayoutEffect(() => {
    if (
      // An unresolved breakpoint is not a small screen. Cached timetables
      // can render before useBreakpoint reports the desktop viewport.
      screens.lg !== false
      // The selection/archive pages embed a compact timetable.  Their parent
      // page owns the scroll position, so the personal timetable's initial
      // focus must never move that page.
      || embedded
      || mode !== 'personal'
      || !schedule
      || !termCode
      || mobileFocusKeyRef.current
      || mobileFocusPendingRef.current
      || deepLink.current.term
      || deepLink.current.week
      || deepLink.current.day
      || mobileFocusReadyRef.current
    ) return undefined;
    // Weekly browsing starts from the teaching-week rail; the term overview
    // keeps using the weekday selector as its entry point.
    const anchor = mobileInitialFocusAnchor(
      viewMode,
      mobileWeekFocusRef.current,
      mobileDayFocusRef.current,
    );
    if (!anchor) return undefined;
    let cancelled = false;
    let firstFrame = 0;
    let secondFrame = 0;
    const focusKey = `${termCode}:${viewMode}:initial`;
    // Mark the focus as pending, but only claim it after the scroll succeeds.
    // Browser/IndexedDB hydration can replace the schedule while the layout
    // is being committed; an interrupted attempt must remain retryable.
    mobileFocusPendingRef.current = focusKey;
    const header = document.querySelector('.main-header');
    const headerHeight = header?.getBoundingClientRect?.().height || 0;
    const topOffset = headerHeight + 8;
    const targetTop = Math.max(0, window.scrollY + anchor.getBoundingClientRect().top - topOffset);
    const page = anchor.closest?.('.timetable-page') || document.querySelector('.timetable-page');
    const pageRect = page?.getBoundingClientRect?.();
    const currentPagePadding = page
      ? Number.parseFloat(window.getComputedStyle(page).paddingBottom || '0') || 0
      : 0;
    // The outer workspace has a viewport-sized min-height. Padding computed
    // from document.scrollHeight can disappear into that unused space and
    // leave the page completely unscrollable. Base the reserve on the
    // timetable's own bottom edge instead.
    const pageBottomWithoutFocusPadding = pageRect
      ? window.scrollY + pageRect.bottom - currentPagePadding
      : document.documentElement.scrollHeight;
    const requiredPadding = Math.max(
      0,
      targetTop + window.innerHeight + 12 - pageBottomWithoutFocusPadding,
    );
    if (requiredPadding > 0) {
      // Apply the temporary space before the first paint so short timetables
      // can still place the selector at the top without a visible jump.
      if (page) page.style.paddingBottom = `${requiredPadding}px`;
      setMobileFocusPadding(requiredPadding);
    }
    // Let the browser choose the real scrolling ancestor.  On mobile Safari
    // and some embedded Android WebViews the viewport scroller is not exposed
    // consistently through window.scrollY, while scrollIntoView still targets
    // it correctly. scroll-margin keeps the selector below the sticky header.
    anchor.style.scrollMarginTop = `${topOffset}px`;
    const alignSelector = () => {
      if (cancelled || !anchor.isConnected || mobileSummaryNavigationRef.current) return;
      if (typeof anchor.scrollIntoView === 'function') {
        anchor.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'auto' });
      } else {
        const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
        window.scrollTo({ top: Math.min(targetTop, maxScroll), behavior: 'auto' });
      }
    };
    // Align synchronously before the first paint, then verify across two
    // animation frames. Browser scroll restoration and IndexedDB hydration can
    // otherwise overwrite the first scroll after this layout effect returns.
    alignSelector();
    firstFrame = window.requestAnimationFrame(() => {
      alignSelector();
      secondFrame = window.requestAnimationFrame(() => {
        if (cancelled) return;
        alignSelector();
        mobileFocusKeyRef.current = focusKey;
        mobileFocusReadyRef.current = true;
        if (mobileFocusPendingRef.current === focusKey) mobileFocusPendingRef.current = '';
      });
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(firstFrame);
      window.cancelAnimationFrame(secondFrame);
    if (mobileFocusPendingRef.current === focusKey) mobileFocusPendingRef.current = '';
  };
  }, [embedded, screens.lg, mode, schedule, termCode, viewMode]);

  useLayoutEffect(() => {
    const navigation = mobileSummaryNavigationRef.current;
    if (!navigation || !schedule || navigation.termCode !== termCode) return undefined;
    if (viewMode === 'week' && weekNumber !== navigation.weekNumber) return undefined;
    const destination = navigation.compact && viewMode === 'week'
      ? mobileWeekFocusRef.current : mobileDayFocusRef.current;
    if (!destination) return undefined;
    let firstFrame = 0;
    let secondFrame = 0;
    const scroll = () => destination.isConnected && destination.scrollIntoView?.({
      block: 'start', inline: 'nearest', behavior: 'smooth',
    });
    firstFrame = window.requestAnimationFrame(() => {
      scroll();
      secondFrame = window.requestAnimationFrame(() => {
        scroll();
        mobileSummaryNavigationRef.current = null;
      });
    });
    return () => {
      window.cancelAnimationFrame(firstFrame);
      window.cancelAnimationFrame(secondFrame);
    };
  }, [mobileDay, mobileSummaryNavigationVersion, schedule, termCode, viewMode, weekNumber]);
  const targetPlaceholder = mode === 'class'
    ? '班级代码或名称'
    : mode === 'teacher'
      ? '教工号或姓名'
      : '教室代码或名称';
  const targetFilterCount = Object.keys(targetFilters).length;
  const targetFilterOrder = (TARGET_FILTER_DEFINITIONS[mode] || []).map(([key]) => key);
  const visibleTargetFilterDefinitions = usableTargetFilterDefinitions(
    TARGET_FILTER_DEFINITIONS[mode],
  );
  const targetFilterLabel = key => (TARGET_FILTER_DEFINITIONS[mode] || [])
    .find(([candidate]) => candidate === key)?.[1] || key;
  const targetFacetOptions = (key, draft = targetFilterDraft) => {
    const loaded = targetOptions.flatMap(item => {
      const value = item.filter_values?.[key];
      const detailKey = key === 'room_type' ? 'type' : key;
      const label = item.details?.[detailKey] || value;
      return value && label ? [{ value, label }] : [];
    });
    const options = facetTargetFilterOptions(
      key,
      mergeTargetFilterOptions(targetFilterOptions[key] || [], loaded),
      targetFilterRelations,
      draft,
      targetFilterOrder,
    );
    const normalizedOptions = key === 'floor'
      ? options.map(option => ({ ...option, label: formatTimetableFloor(option.label) }))
      : options;
    return key === 'grade' ? sortGradeOptionsNewestFirst(normalizedOptions) : normalizedOptions;
  };
  const targetTotal = targetSearchState.current.total || targetOptions.length;
  const targetHasMore = targetOptions.length < targetTotal;
  const targetSelector = mode !== 'personal' && (
    <div className="timetable-target-search-row">
      <Select
        ref={targetSelectRef}
        className="timetable-target-select"
        aria-label={`${MODE_LABELS[mode]}查询对象`}
        showSearch
        allowClear
        filterOption={false}
        value={target?.id}
        labelRender={({ label }) => label ?? target?.name}
        searchValue={targetKeyword}
        onSearch={handleTargetSearch}
        onChange={selectTarget}
        onClear={clearTargetSelection}
        onFocus={() => {
          if (!targetOptions.length && !targetSearchState.current.loading) searchTargets(targetKeyword);
        }}
        onPopupScroll={handleTargetPopupScroll}
        loading={targetLoading}
        placeholder={targetPlaceholder}
        notFoundContent={targetLoading ? '正在搜索完整名单…' : '没有匹配结果，请调整关键词或筛选条件'}
        optionRender={option => (
          <div className="timetable-target-option">
            <strong>{option.data.target.name}</strong>
            <span>{option.data.target.id}</span>
            {targetOptionSummary(option.data.target) && <small>{targetOptionSummary(option.data.target)}</small>}
          </div>
        )}
        options={targetOptions.map(item => ({ value: item.id, label: item.name, target: item }))}
      />
      {mode === 'room' ? <Button type="primary" icon={<SearchOutlined aria-hidden="true" />} aria-label="查空教室" onClick={openRoomFinder}>查空教室</Button>
      : <Button
        icon={<FilterOutlined />}
        className={targetFilterCount ? 'is-active' : ''}
        onClick={openTargetFilters}
      >筛选{targetFilterCount ? ` ${targetFilterCount}` : ''}</Button>}
    </div>
  );

  const handleTimetableRefresh = () => {
    if (refreshesTargetList) {
      searchTargets(targetSearchState.current.keyword || targetKeyword || '', {
        page: 1,
        filters: targetFilters,
      });
      return;
    }
    if (queryContextEmpty) {
      setContextRetry(value => value + 1);
      return;
    }
    loadSchedule();
  };

  const refreshDisabled = refreshesTargetList ? !termCode : (!context || (!campusCode && !queryContextEmpty));
  const refreshLoading = refreshesTargetList ? targetLoading : loading;

  const navigateToSummaryCourse = selected => {
    const day = Number(selected?.course?.weekday);
    const nextWeek = nextTimetableCourseWeek(selected?.course, context?.weeks || [], new Date());
    if (!nextWeek) return;
    mobileDayFollowsToday.current = false;
    mobileSummaryNavigationRef.current = {
      termCode,
      weekNumber: nextWeek,
      compact: mobileCompactWeekView,
    };
    setMobileSummaryNavigationVersion(value => value + 1);
    if (viewMode === 'week') switchWeek(nextWeek);
    if (!mobileCompactWeekView && day >= 1 && day <= 7) setMobileDay(day);
  };

  const openDayAgenda = day => {
    const date = agendaDateForDay(context?.weeks || [], displayedWeekNumber, day);
    if (date) setAgendaDate(date);
  };
  const dayAgendaAction = !embedded && displayedViewMode === 'week'
    && agendaDateForDay(context?.weeks || [], displayedWeekNumber, 7) ? openDayAgenda : undefined;
  const saveDayAgenda = async document => {
    if (agendaState.loading || agendaState.error || agendaProjection.ended || offlineMode || recoveryMode || mode !== 'personal') throw new Error('当前日程不可编辑，请重新读取');
    const generation = agendaGeneration.current;
    try {
      const result = await saveTimetableAgenda(termCode, document);
      if (generation === agendaGeneration.current) setAgendaState({ identity: resourceIdentity, term: termCode, document: result, loading: false, error: '' });
    } catch (exc) {
      if ([409, 410].includes(exc.response?.status)) loadAgenda();
      throw exc;
    }
  };

  const openTimelineCourse = course => {
    if (course.agenda_date) setAgendaDate(course.agenda_date);
    else setDetailCourse(course);
  };

  const desktopControls = (
    <div className="timetable-controls timetable-desktop-controls" aria-label="课表查询条件">
      <label><span>学期</span><Select
        value={termCode || undefined}
        onChange={switchTerm}
        options={termOptions}
        placeholder="选择学期"
      /></label>
      {mode !== 'personal' && <label className="timetable-target-field"><span>查询对象</span>{targetSelector}</label>}
      <label><span>校区</span><Select
        value={campusCode || undefined}
        onChange={switchCampus}
        disabled={!context?.campuses?.length}
        options={(context?.campuses || []).map(item => ({ value: item.code, label: item.name }))}
        placeholder={mode !== 'personal' && !target ? '选择查询对象后识别' : '选择校区'}
      /></label>
      <label><span>显示范围</span><Segmented block
        value={viewMode}
        onChange={switchViewMode}
        options={[{ label: '按周', value: 'week' }, { label: '全学期', value: 'term' }]}
      /></label>
      {viewMode === 'week' && <label className="timetable-week-field" ref={desktopWeekSelectRef} title="悬停后滚动切换教学周"><span>教学周</span><Select
        value={weekNumber}
        onChange={switchWeek}
        disabled={!context?.weeks?.length}
        options={(context?.weeks || []).map(item => ({
          value: item.number,
          label: `${item.name}${termCode === currentTermCode && item.number === effectiveCurrentWeekNumber ? '（本周）' : ''}${item.start_date ? ` · ${item.start_date.slice(5)}—${item.end_date.slice(5)}` : ''}`,
        }))}
        placeholder={mode !== 'personal' && !target ? '选择查询对象后识别' : '选择周次'}
      /></label>}
      <Space className="timetable-control-actions">
        {mode === 'personal' && !embedded && <label className="timetable-default-open-toggle"><Switch size="small" checked={defaultTimetableOnOpen} onChange={toggleDefaultTimetable} /> <span>打开时默认课表</span></label>}
        {mode !== 'personal' && <Tooltip title={conflictDetectionEnabled
          ? (conflictDetectionError || '关闭与“我的课表”的冲突标记')
          : '按同学期、同星期、相交周次和重叠节次检测冲突'}>
          <Button
            className={conflictDetectionEnabled ? 'is-active timetable-conflict-toggle' : 'timetable-conflict-toggle'}
            onClick={toggleConflictDetection}
            loading={conflictDetectionLoading}
            disabled={!queryScheduleMatches || !schedule?.courses?.length}
          >冲突检测</Button>
        </Tooltip>}
        <Tooltip title={refreshTooltip}>
          <Button className={refreshButtonClass} icon={<ReloadOutlined />} onClick={handleTimetableRefresh} disabled={refreshDisabled} loading={refreshLoading}>刷新</Button>
        </Tooltip>
      </Space>
    </div>
  );

  const hasVisibleArrangedCourses = Object.values(mobileCoursesByDay).some(courses => courses.length > 0);
  const hasOtherCourses = Boolean(schedule?.unscheduled?.length || schedule?.practices?.length);
  const queryTimetablePending = shouldShowQueryTimetablePending({
    mode,
    target,
    scheduleMatches: queryScheduleMatches,
    loading,
    error,
  });
  const recoveryAlert = recoveryNotice ? (
    <Alert
      type="warning"
      showIcon
      message={recoveryNotice}
      className={timetableRecoveryNoticeClassName(isMobile)}
    />
  ) : null;

  return (
    <div
      ref={pageRef}
      className={`timetable-page${embedded ? ' is-embedded' : ''}${presentation === 'selection' ? ' is-selection-presentation' : ''}`}
      style={(mobileFocusPadding || mobileStableMinHeight) ? {
        ...(mobileFocusPadding ? { paddingBottom: `${mobileFocusPadding}px` } : {}),
        ...(mobileStableMinHeight ? { minHeight: `${mobileStableMinHeight}px` } : {}),
      } : undefined}
    >
      {headerPortalTarget && isMobile && !embedded && presentation === 'default' && (
        mode === 'personal' || (target && context)
      ) && createPortal(
        <MobileTimetableSummary
          mode={mode}
          target={target}
          targetDescription={targetDescription(target)}
          getSummary={getMobileSummary}
          onCourseNavigate={mode === 'personal' ? navigateToSummaryCourse : undefined}
          defaultTimetableOnOpen={defaultTimetableOnOpen}
          onToggleDefault={toggleDefaultTimetable}
          compactWeekView={mobileCompactWeekView}
          onToggleCompactWeekView={toggleMobileCompactWeekView}
          viewMode={viewMode}
          onViewModeChange={switchViewMode}
          conflictDetectionEnabled={conflictDetectionEnabled}
          conflictDetectionLoading={conflictDetectionLoading}
          conflictDetectionDisabled={!queryScheduleMatches || !schedule?.courses?.length}
          onToggleConflictDetection={toggleConflictDetection}
        />,
        headerPortalTarget,
      )}
      <Tabs activeKey={mode} onChange={switchMode} items={TIMETABLE_MODES} className="timetable-mode-tabs" />

      {isMobile ? (
        <>
          <div className="timetable-mobile-target-row">{targetSelector}</div>
          <div className="timetable-mobile-context">
            <div className="timetable-mobile-term-row">
              <button type="button" className="timetable-context-copy" onClick={openMobileFilters}>
                <strong>{(selectionTermName ? selectedTerm?.label : selectedTerm?.name) || '正在识别学期'}</strong>
                <span>
                  {timetableMobileContextText({
                    mode,
                    target,
                    viewMode,
                    selectedWeekName: selectedWeek?.name,
                    selectedCampusName: selectedCampus?.name,
                  })}
                </span>
              </button>
              <Tooltip title={usesPersonalTimetableEndpoint ? null : refreshTooltip}>
                <Button
                  className={refreshButtonClass}
                  aria-description={usesPersonalTimetableEndpoint ? refreshDetails.join('，') : undefined}
                  aria-label={refreshesTargetList ? `刷新${MODE_LABELS[mode]}查询对象` : '刷新课表'}
                  icon={<ReloadOutlined />}
                  onClick={handleTimetableRefresh}
                  disabled={refreshDisabled}
                  loading={refreshLoading}
                >刷新</Button>
              </Tooltip>
            </div>
          </div>
          {viewMode === 'week' && context?.weeks?.length > 0 && (
            <MobileWeekTimeline
              weeks={context.weeks}
              selectedWeek={weekNumber}
              currentWeek={termCode === currentTermCode ? effectiveCurrentWeekNumber : null}
              onChange={switchWeek}
              anchorRef={mobileWeekFocusRef}
            />
          )}
        </>
      ) : desktopControls}

      {mode === 'personal' && autoNotice && (
        <Alert type="info" showIcon message={autoNotice} className="timetable-auto-notice" />
      )}

      {!isMobile && recoveryAlert}

      {!isMobile && mode !== 'personal' && conflictDetectionEnabled && conflictDetectionError && (
        <Alert type="warning" showIcon message={conflictDetectionError} className="timetable-conflict-notice" />
      )}

      {target && mode !== 'personal' && !isMobile && (
        <div className="timetable-target-summary">
          <strong>{target.name}</strong><span>{target.id}</span>
          {targetDescription(target) && <small>{targetDescription(target)}</small>}
        </div>
      )}

      {!isMobile && error && (
        <Alert
          type="error"
          showIcon
          message={error.message}
          className="timetable-error"
          action={<Button size="small" onClick={retryError}>
            重试
          </Button>}
        />
      )}

      <div className="timetable-query-results" aria-busy={queryTimetablePending || Boolean(
        querySubjectMatches && !queryScheduleMatches && loading && !error
      )}>
      {querySubjectMatches && !queryScheduleMatches && (
        <div
          className="timetable-query-transition"
          role="status"
          aria-live="polite"
        >
          {loading && !error ? (
            <QueryTimetablePending
              mode={mode}
              viewMode={viewMode}
              weekNumber={weekNumber}
              isMobile={isMobile}
              includeRange
              retained
            />
          ) : error
            ? (isMobile ? '下方保留的是上次查询结果，并非当前选择范围' : '当前范围读取失败，请重试')
            : '当前范围尚未读取，请刷新课表'}
        </div>
      )}
      <div
        className={querySubjectMatches && !queryScheduleMatches ? 'timetable-query-stale' : undefined}
        aria-hidden={querySubjectMatches && !queryScheduleMatches ? true : undefined}
        inert={querySubjectMatches && !queryScheduleMatches ? '' : undefined}
      >
      {queryTimetablePending && !querySubjectMatches ? (
        <div className="timetable-loading timetable-query-pending" role="status" aria-live="polite">
          <QueryTimetablePending mode={mode} isMobile={isMobile} />
        </div>
      ) : loading && !schedule && !error ? (
        <div className="timetable-loading" aria-live="polite"><Skeleton active paragraph={{ rows: isMobile ? 5 : 8 }} /></div>
      ) : mode !== 'personal' && !target ? (
        <TargetResultPanel
          items={targetOptions}
          loading={targetLoading}
          total={targetTotal}
          mode={mode}
          onSelect={selectTargetItem}
          onLoadMore={() => searchTargets(targetSearchState.current.keyword, {
            page: targetSearchState.current.page + 1,
            append: true,
          })}
        />
      ) : queryContextEmpty && !loading && !error ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该学期暂无课程安排" />
      ) : schedule && (mode === 'personal' || querySubjectMatches) ? (
        <>
          {hasVisibleArrangedCourses || (!embedded && displayedViewMode === 'week') ? (
            <>
              <div className={isMobile ? '' : 'timetable-screen-mobile-hidden'}>
              <MobileTimetable
                  coursesByDay={mobileCoursesByDay}
                  sections={resolvedSections}
                  selectedDay={mobileDay}
                  viewMode={displayedViewMode}
                  weekNumber={displayedWeekNumber}
                  currentTerm={termCode === currentTermCode}
                  currentWeekNumber={effectiveCurrentWeekNumber}
                  onDayChange={handleMobileDayChange}
                  onSwipeDay={navigateMobileDay}
                  onSwipeWeek={navigateMobileWeek}
                  onCourseClick={openTimelineCourse}
                  personalConflictMap={effectiveConflictMap}
                  presentation={presentation}
                  onSlotSelect={onSlotSelect}
                  dayAnchorRef={mobileDayFocusRef}
                  compactWeekView={Boolean(
                    !embedded
                    && presentation === 'default'
                    && mobileCompactWeekView
                  )}
                  mode={mode}
                  onDayAgenda={dayAgendaAction}
                />
              </div>
              <div className={isMobile ? 'timetable-screen-desktop-hidden' : ''}>
                <TimetableGrid
                  coursesByDay={coursesByDay}
                  sections={resolvedSections}
                  viewMode={displayedViewMode}
                  weekNumber={displayedWeekNumber}
                  mode={mode}
                  currentTerm={termCode === currentTermCode}
                  currentWeekNumber={effectiveCurrentWeekNumber}
                  showToday={shouldHighlightToday({
                    termCode,
                    currentTermCode,
                    viewMode: displayedViewMode,
                    weekNumber: displayedWeekNumber,
                    currentWeekNumber: effectiveCurrentWeekNumber,
                  })}
                  onCourseClick={openTimelineCourse}
                  personalConflictMap={effectiveConflictMap}
                  courseScheduleMap={conflictCourseScheduleMap}
                  presentation={presentation}
                  onSlotSelect={onSlotSelect}
                  onDayAgenda={dayAgendaAction}
                />
              </div>
              {!hasVisibleArrangedCourses && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={hasOtherCourses ? '当前范围内没有按节次安排的课程' : '当前条件下暂无课程安排'} />}
            </>
          ) : (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={hasOtherCourses ? '当前范围内没有按节次安排的课程' : '当前条件下暂无课程安排'}
            />
          )}
          <OtherCourses schedule={schedule} />
          {mode === 'personal' && !embedded && displayedViewMode === 'week' && <div className="timetable-extra-agenda">
            {sortAgendaCourses(agendaEventCourses.filter(course => !course.start_section && agendaEventMatchesDate(
              { date: course.agenda_date },
              context?.weeks || [],
              displayedWeekNumber,
              course.weekday,
            ))).map(course => {
              return (
                <TimetableMobileCourseCard
                  key={course.id}
                  course={course}
                  mode="personal"
                  viewMode="week"
                  weekNumber={displayedWeekNumber}
                  currentTerm={termCode === currentTermCode}
                  currentWeekNumber={effectiveCurrentWeekNumber}
                  onCourseClick={() => setAgendaDate(course.agenda_date)}
                  personalConflictMap={effectiveConflictMap}
                  now={localDate}
                />
              );
            })}
          </div>}
        </>
      ) : null}
      </div>
      </div>

      {isMobile && (
        <MobileTimetableNotices
          error={error}
          recoveryNotice={recoveryNotice}
          conflictError={mode !== 'personal' && conflictDetectionEnabled ? conflictDetectionError : ''}
          onRetry={retryError}
        />
      )}

      {isMobile && displayedViewMode === 'term' && schedule && (mode === 'personal' || querySubjectMatches) && (
        <div className="timetable-mobile-scroll-tail" aria-hidden="true" />
      )}

      <CourseDetail course={detailCourse} onClose={() => setDetailCourse(null)} isMobile={isMobile}
        courses={detailCourse?.layer ? overlayCourses : officialCourses}
        loadTermCourses={loadTermCourses}
        weekNumber={displayedViewMode === 'week' ? displayedWeekNumber : null}
        conflictMap={effectiveConflictMap} courseScheduleMap={conflictCourseScheduleMap} resolveCourseDetail={resolveCourseDetail} />
      <TimetableDayAgenda date={agendaDate} weeks={context?.weeks || []}
        courses={officialCourses}
        document={mode === 'personal' ? agendaDocument : { revision: 0, events: [], moves: [] }} projection={agendaProjection} sections={resolvedSections}
        writable={mode === 'personal' && !embedded && !offlineMode && !recoveryMode && !agendaProjection.ended && agendaState.identity === resourceIdentity && agendaState.term === termCode && !agendaState.error}
        loading={mode === 'personal' && agendaState.loading} error={mode === 'personal' ? agendaState.error : ''}
        onRetry={loadAgenda} onSave={saveDayAgenda} onClose={() => setAgendaDate(null)} />

      {mode === 'room' && <RoomFinder key={resourceIdentity}
        open={roomFinderOpen} onClose={() => setRoomFinderOpen(false)}
        today={dayjs(localDate).format('YYYY-MM-DD')} term={termCode} terms={terms} onTermChange={switchTerm}
        sections={sections} sectionCampus={campusCode} campuses={context?.campuses || []}
        weeks={availabilityPersonalWeekContext?.term_code === termCode ? availabilityPersonalWeekContext.weeks : []}
        facetOptions={targetFacetOptions} facetError={targetFilterOptionsError} onRetryFacets={loadTargetFilterOptions}
        onSelect={item => selectTargetItem(item)}
        errorText={requestErrorText} unavailable={offlineMode || recoveryMode} />}

      <AdaptiveModal
        rootClassName="timetable-target-filter-modal"
        open={targetFilterOpen}
        onCancel={closeTargetFilters}
        onOk={applyTargetFilters}
        okButtonProps={{
          disabled: targetPreviewLoading || Boolean(targetPreviewError),
        }}
        okText="应用筛选"
        cancelText="取消"
        title={`${MODE_LABELS[mode] || ''}筛选`}
        width={760}
        footer={(_, { OkBtn, CancelBtn }) => (
          <div className="timetable-target-filter-actions">
            <Button onClick={resetTargetFilters}>清空筛选</Button>
            <CancelBtn /><OkBtn />
          </div>
        )}
      >
        <p className="timetable-target-filter-help">
          筛选会作用于教务系统完整名单；分类目录独立加载，不受当前滚动页限制。
          {targetFilterOptionsLoading && <span> 正在加载完整分类…</span>}
        </p>
        <label className="timetable-filter-field timetable-filter-term-field">
          <span>学期</span>
          <Select
            value={termCode || undefined}
            onChange={switchTerm}
            options={termOptions}
            placeholder="选择学期"
          />
        </label>
        {targetFilterOptionsError && (
          <Alert
            type="warning"
            showIcon
            message={targetFilterOptionsError}
            action={<Button size="small" onClick={loadTargetFilterOptions}>重试</Button>}
          />
        )}
        <Input.Search
          allowClear
          className="timetable-filter-search"
          value={targetPreviewKeyword}
          onChange={event => {
            invalidateTargetPreview();
            setTargetPreviewKeyword(event.target.value);
          }}
          onSearch={value => {
            searchTargetPreview(value, {
              page: 1,
              filters: Object.fromEntries(Object.entries(targetFilterDraft)
                .filter(([, item]) => item !== '' && item != null)),
            });
          }}
          placeholder={`可选：搜索${MODE_LABELS[mode]?.replace('课表', '') || '查询对象'}名称或代码`}
        />
        <div className="timetable-target-filter-grid">
          {visibleTargetFilterDefinitions.map(([key, label]) => {
            const missingParent = targetFilterMissingParent(mode, key, targetFilterDraft);
            const options = targetFacetOptions(key);
            const unavailable = !targetFilterOptionsLoading && !options.length;
            return (
              <label className="timetable-filter-field" key={key}>
                <span>{label}</span>
                <Select
                  allowClear
                  showSearch
                  disabled={Boolean(missingParent) || unavailable}
                  loading={targetFilterOptionsLoading}
                  value={targetFilterDraft[key] || undefined}
                  options={options}
                  onChange={value => changeTargetFilter(key, value)}
                  placeholder={missingParent
                    ? `请先选择${targetFilterLabel(missingParent)}`
                    : unavailable ? '暂无可用选项' : `选择${label}`}
                  filterOption={(input, option) => String(option?.label || '').toLowerCase().includes(input.toLowerCase())}
                />
              </label>
            );
          })}
          <label className="timetable-filter-field">
            <span>排课状态</span>
            <Select
              allowClear
              value={targetFilterDraft.has_schedule}
              onChange={value => {
                invalidateTargetPreview();
                setTargetFilterDraft(previous => ({ ...previous, has_schedule: value }));
              }}
              placeholder="全部"
              options={[{ value: 'yes', label: '已有排课' }, { value: 'no', label: '尚无排课' }]}
            />
          </label>
        </div>
        {targetPreviewError && (
          <Alert
            type="warning"
            showIcon
            message={targetPreviewError}
            action={<Button size="small" onClick={() => searchTargetPreview(targetPreviewKeyword, {
              page: 1,
              filters: Object.fromEntries(Object.entries(targetFilterDraft)
                .filter(([, value]) => value !== '' && value != null)),
            })}>重试</Button>}
          />
        )}
        <TargetResultPanel
          compact
          items={targetPreviewOptions}
          loading={targetPreviewLoading}
          total={targetPreviewTotal}
          mode={mode}
          onSelect={item => selectTargetItem(
            item,
            targetFilterDraft,
            targetPreviewOptions,
            {
              keyword: targetPreviewKeyword.trim(),
              page: targetPreviewPage,
              total: targetPreviewTotal,
            },
          )}
          onLoadMore={() => searchTargetPreview(targetPreviewKeyword, {
            page: targetPreviewPage + 1,
            append: true,
            filters: Object.fromEntries(Object.entries(targetFilterDraft)
              .filter(([, value]) => value !== '' && value != null)),
          })}
        />
      </AdaptiveModal>

      <MobileFilterDrawer
        open={mobileFilterOpen}
        onClose={() => setMobileFilterOpen(false)}
        onApply={applyMobileFilters}
        onReset={resetMobileFilters}
        title="课表条件"
      >
        <label className="timetable-filter-field"><span>学期</span><Select
          value={filterDraft.termCode || undefined}
          onChange={value => updateMobileFilterDraft({ termCode: value, campusCode: '' })}
          options={termOptions}
        /></label>
        <label className="timetable-filter-field"><span>校区</span><Select
          value={filterDraft.campusCode || undefined}
          onChange={value => updateMobileFilterDraft({ campusCode: value })}
          disabled={filterDraft.termCode !== termCode || !context?.campuses?.length}
          placeholder={filterDraft.termCode !== termCode ? '切换学期后自动识别' : '选择校区'}
          options={(context?.campuses || []).map(item => ({ value: item.code, label: item.name }))}
        /></label>
        <label className="timetable-filter-field"><span>显示范围</span><Segmented
          block
          value={filterDraft.viewMode}
          onChange={value => updateMobileFilterDraft({ viewMode: value })}
          options={[{ label: '按周', value: 'week' }, { label: '全学期', value: 'term' }]}
        /></label>
      </MobileFilterDrawer>
    </div>
  );
}

function TimetableSectionAxisLabel({ section, mobileCompact }) {
  const variants = (section.time_variants || []).filter(item => item.start_time || item.end_time);
  if (mobileCompact) {
    if (variants.length > 1) {
      return (
        <>
          <span className="timetable-section-time-variants">
            {variants.map(variant => (
              <span
                key={`${variant.keys?.join('-') || variant.key}-${variant.start_time}`}
                title={[...new Set(variant.labels || [])].filter(Boolean).join('/')}
                aria-label={`${[...new Set(variant.labels || [])].filter(Boolean).join('、')} ${variant.start_time || '待定'}`.trim()}
              >
                <b>{[...new Set(variant.short_labels || [])].filter(Boolean).join('/')}</b>
                <time>{variant.start_time || '待定'}</time>
              </span>
            ))}
          </span>
          <small>第{section.number}节</small>
        </>
      );
    }
    return (
      <>
        <time>{section.start_time || '待定'}</time>
        <small>第{section.number}节</small>
      </>
    );
  }
  return (
    <>
      <strong>{section.name}</strong>
      {variants.length > 1 ? (
        <span className="timetable-section-time-variants">
          {variants.map(variant => (
            <span
              key={`${variant.keys?.join('-') || variant.key}-${variant.start_time}`}
              title={[...new Set(variant.labels || [])].filter(Boolean).join('/')}
              aria-label={`${[...new Set(variant.labels || [])].filter(Boolean).join('、')} ${variant.start_time || '?'}${variant.end_time ? `至${variant.end_time}` : ''}`.trim()}
            >
              <b>{[...new Set(variant.short_labels || [])].filter(Boolean).join('/')}</b>
              <time>{variant.start_time || '?'}{variant.end_time ? `–${variant.end_time}` : ''}</time>
            </span>
          ))}
        </span>
      ) : (
        (section.start_time || section.end_time) && (
          <span>{section.start_time}{section.end_time ? `–${section.end_time}` : ''}</span>
        )
      )}
    </>
  );
}

export const timetableSectionAxisMinimumHeight = (section, mobileCompact = false) => {
  const variantCount = (section?.time_variants || [])
    .filter(item => item.start_time || item.end_time).length;
  if (variantCount <= 1) return 0;
  return mobileCompact
    ? 20 + variantCount * 12
    : 26 + variantCount * 16;
};

const useTimetableNow = () => {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const refresh = () => {
      const next = new Date();
      setNow(previous => dateKey(previous) === dateKey(next)
        && previous.getHours() === next.getHours()
        && previous.getMinutes() === next.getMinutes() ? previous : next);
    };
    const timer = window.setInterval(refresh, 30000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);
  return now;
};

export function TimetableGrid({
  coursesByDay,
  sections = [],
  viewMode,
  weekNumber = null,
  mode,
  currentTerm,
  currentWeekNumber,
  showToday,
  onCourseClick,
  personalConflictMap = {},
  courseScheduleMap = {},
  presentation = 'default',
  onSlotSelect,
  highlightedDay = null,
  onDayAgenda,
}) {
  const [expandedCluster, setExpandedCluster] = useState(null);
  const [activeClusterCourse, setActiveClusterCourse] = useState(null);
  const mobileSelection = presentation === 'mobile-selection';
  const selectionCompact = presentation === 'selection' || mobileSelection;
  const mobileCompact = presentation === 'mobile-compact' || mobileSelection;
  const dense = selectionCompact || mobileCompact;
  const gridSections = sections.length ? sections : Array.from({ length: 12 }, (_, index) => ({
    number: index + 1,
    name: `第${index + 1}节`,
    start_time: '',
    end_time: '',
  }));
  const calculatedSectionHeights = selectionCompact
    ? selectionSectionHeights(gridSections, coursesByDay, mobileSelection)
    : mobileCompact
      ? mobileCompactSectionHeights(gridSections, coursesByDay, viewMode)
      : adaptiveSectionHeights(gridSections, coursesByDay, viewMode, mode);
  const sectionHeights = calculatedSectionHeights.map((height, index) => Math.max(
    height,
    timetableSectionAxisMinimumHeight(gridSections[index], mobileCompact),
  ));
  const sectionOffsets = sectionHeights.reduce((offsets, value) => (
    [...offsets, offsets[offsets.length - 1] + value]
  ), [0]);
  const totalHeight = sectionOffsets[sectionOffsets.length - 1] || 64;
  const now = useTimetableNow();
  useEffect(() => {
    setActiveClusterCourse(null);
    setExpandedCluster(null);
  }, [coursesByDay, presentation, viewMode]);
  const currentRange = Boolean(currentTerm && currentWeekNumber != null
    && (viewMode === 'term' || weekNumber === currentWeekNumber));
  const today = showToday && currentRange ? todayWeekday(now) : null;
  const selectedDay = Number(highlightedDay) || null;
  const layoutsByDay = Object.fromEntries(
    TIMETABLE_DAY_ORDER.map(day => [day, groupDayCourses(coursesByDay[day])]),
  );
  const hasMultipleTimeVariants = gridSections.some(section => (
    (section.time_variants || []).filter(item => item.start_time || item.end_time).length > 1
  ));
  const gridStyle = {
    gridTemplateColumns: mobileCompact
      ? 'var(--timetable-mobile-axis-width, 52px) repeat(7, minmax(0, 1fr))'
      : 'var(--timetable-axis-width, 72px) repeat(7, minmax(0, 1fr))',
    '--timetable-axis-width': hasMultipleTimeVariants ? '110px' : '72px',
    '--timetable-mobile-axis-width': hasMultipleTimeVariants ? '68px' : '52px',
    width: '100%',
  };
  return (
    <>
    <section
      className={`timetable-desktop timetable-grid${selectionCompact ? ' is-selection-compact' : ''}${mobileCompact ? ' is-mobile-compact' : ''}`}
      aria-label={mobileCompact ? (viewMode === 'term' ? '本学期缩略课表' : '本周缩略课表') : '周课表'}
    >
      <div className="timetable-grid-header" style={gridStyle}>
        <div className="timetable-axis-heading">{mobileCompact ? '时间' : '节次'}</div>
        {TIMETABLE_DAY_ORDER.map(day => {
          const name = mobileCompact ? `周${SHORT_WEEKDAY_NAMES[day - 1]}` : WEEKDAY_NAMES[day - 1];
          return <div className={[today === day && 'is-today', selectedDay === day && 'is-selected-day'].filter(Boolean).join(' ')} key={day}>{onDayAgenda && viewMode === 'week'
            ? <button type="button" className="timetable-day-heading" onClick={() => onDayAgenda(day)} aria-label={`查看${WEEKDAY_NAMES[day - 1]}当日日程`}>{name}{!mobileCompact && today === day && <small>今天</small>}</button>
            : <>{name}{!mobileCompact && today === day && <small>今天</small>}</>}</div>;
        })}
      </div>
      <div className="timetable-grid-body" style={{ ...gridStyle, height: totalHeight }}>
        <div className="timetable-section-axis">
          {gridSections.map((section, sectionIndex) => (
            <div className="timetable-section-label" key={section.number} style={{ height: sectionHeights[sectionIndex] }}>
              <TimetableSectionAxisLabel section={section} mobileCompact={mobileCompact} />
            </div>
          ))}
        </div>
        {TIMETABLE_DAY_ORDER.map(day => {
          const name = WEEKDAY_NAMES[day - 1];
          const dayCourses = coursesByDay[day] || [];
          return (
          <div className={`timetable-day-column${today === day ? ' is-today' : ''}`} key={day} aria-label={name}>
            {selectionCompact && gridSections.map((section, sectionIndex) => {
              const sectionNumber = Number(section.number);
              const occupied = dayCourses.some(course => (
                Number(course.start_section) <= sectionNumber
                && Number(course.end_section || course.start_section) >= sectionNumber
              ));
              if (occupied) return null;
              return (
              <button
                type="button"
                className="timetable-slot-search"
                style={{ top: sectionOffsets[sectionIndex], height: sectionHeights[sectionIndex] }}
                key={`slot-${day}-${section.number}`}
                onClick={event => {
                  event.stopPropagation();
                  onSlotSelect?.({ weekday: day, section: Number(section.number) });
                }}
                aria-label={`查找${name}第${section.number}节可选课程`}
              ><span>找课程</span></button>
              );
            })}
            {sectionOffsets.slice(1, -1).map((offset, lineIndex) => (
              <span className="timetable-section-grid-line" style={{ top: offset }} key={`line-${lineIndex}`} aria-hidden="true" />
            ))}
            {layoutsByDay[day].map((group, groupIndex) => {
              const startIndex = Math.min(Math.max(Number(group.start_section || 1) - 1, 0), sectionHeights.length - 1);
              const endIndex = Math.min(Math.max(Number(group.end_section || group.start_section || 1), startIndex + 1), sectionHeights.length);
              const top = sectionOffsets[startIndex] + 3;
              const height = sectionOffsets[endIndex] - sectionOffsets[startIndex] - 6;
              if (group.courses.length === 1) {
                const course = group.courses[0];
                const content = courseCardContent(course, viewMode);
                const info = selectionCompact && selectionCardInfo(course);
                const happeningNow = isCourseHappeningNow(course, { now, currentTerm, currentWeekNumber, viewMode, weekNumber });
                const contextText = courseContextText(course, mode);
                const sectionText = `第${course.start_section}${course.end_section !== course.start_section ? `–${course.end_section}` : ''}节`;
                const hasPersonalConflict = personalConflictForCourse(course, personalConflictMap)?.status === 'conflict';
                return (
                  <PersonalConflictPopover
                    key={`${course.id}-${course.start_section}-${groupIndex}`}
                    course={course}
                    conflictMap={personalConflictMap}
                    courseScheduleMap={courseScheduleMap}
                  >
                  <button
                    type="button"
                    key={`${course.id}-${course.start_section}-${groupIndex}`}
                    className={`timetable-course-block${courseLayerClass(course)}${course.hasActualConflict ? ' has-conflict' : ''}${hasPersonalConflict ? ' has-personal-conflict' : ''}${happeningNow ? ' is-course-now' : ''}`}
                    style={{ top, height, left: mobileSelection ? 1 : 3, width: mobileSelection ? 'calc(100% - 2px)' : 'calc(100% - 6px)', '--course-color': course.color }}
                    onClick={() => onCourseClick(course)}
                    aria-label={`${content.name}，${course.layer || course.selectionOrigin ? selectionCourseStateLabel(course) + '，' : ''}${name}${sectionText}，${info ? selectionCardLabel(info) : cardScheduleLabel(content)}`}
                  >
                    <MeetingTitle course={course} className="course-title">{content.name}</MeetingTitle>
                    {info && <SelectionCourseInfo course={course} info={info} mobile={mobileSelection} />}
                    {!dense && <CourseLocations content={content} />}
                    {!dense && contextText && <span className="course-context">{contextText}</span>}
                    {!dense && content.type && <span className="course-secondary">{content.type}</span>}
                    {mobileCompact && !selectionCompact && content.location && <span className="course-location">{content.location}</span>}
                  </button>
                  </PersonalConflictPopover>
                );
              }
              const focused = group.courses.find(item => item.selectionFocus);
              const ordered = focused ? [focused, ...group.courses.filter(item => item !== focused)] : group.courses;
              const metrics = clusterLayoutMetrics(
                height,
                group.courses.length,
                ordered.map(course => (
                  selectionCompact
                    ? selectionCompactCourseHeight(course)
                    : mobileCompact
                      ? mobileCompactFoldedCourseHeight(course)
                      : estimatedFoldedCourseHeight(course, viewMode)
                )),
                selectionCompact
                  ? SELECTION_CLUSTER_LAYOUT_OPTIONS
                  : mobileCompact ? MOBILE_COMPACT_CLUSTER_LAYOUT_OPTIONS : undefined,
              );
              const { hasHiddenCourses } = metrics;
              const visibleCourses = ordered.slice(0, metrics.visibleCourseCount);
              const groupKey = `${day}-${group.start_section}-${group.end_section}-${groupIndex}`;
              const requestedActiveIndex = activeClusterCourse?.groupKey === groupKey
                ? activeClusterCourse.courseIndex
                : 0;
              const activeIndex = requestedActiveIndex >= 0 && requestedActiveIndex < visibleCourses.length
                ? requestedActiveIndex
                : 0;
              const stackLayout = clusterStackLayout(
                metrics,
                visibleCourses.length,
                activeIndex,
                hasHiddenCourses,
              );
              return (
                <div
                  className="timetable-course-cluster"
                  style={{ top, height }}
                  key={`cluster-${group.start_section}-${group.end_section}-${groupIndex}`}
                  role="group"
                  aria-label={`${name}第${group.start_section}至${group.end_section}节，共${group.courses.length}项安排`}
                  onMouseMove={mobileCompact ? undefined : event => {
                    const localY = event.clientY - event.currentTarget.getBoundingClientRect().top;
                    const hovered = stackLayout.courses.slice().reverse().find(item => (
                      localY >= item.top && localY <= item.top + item.height
                    ));
                    if (hovered) {
                      setActiveClusterCourse({ groupKey, courseIndex: hovered.courseIndex });
                    }
                  }}
                  onMouseLeave={mobileCompact ? undefined : () => setActiveClusterCourse(null)}
                  onClick={event => {
                    const localY = event.clientY - event.currentTarget.getBoundingClientRect().top;
                    const selected = stackLayout.courses.slice().reverse().find(item => (
                      localY >= item.top && localY <= item.top + item.height
                    ));
                    if (selected) {
                      if (mobileCompact && selected.courseIndex !== activeIndex) {
                        setActiveClusterCourse({ groupKey, courseIndex: selected.courseIndex });
                      } else {
                        onCourseClick(visibleCourses[selected.courseIndex]);
                      }
                    } else if (
                      stackLayout.more
                      && localY >= stackLayout.more.top
                      && localY <= stackLayout.more.top + stackLayout.more.height
                    ) {
                      setExpandedCluster({ dayName: name, ...group });
                    }
                  }}
                >
                  {visibleCourses.map((course, courseIndex) => {
                    const content = courseCardContent(course, viewMode);
                    const info = selectionCompact && selectionCardInfo(course);
                    const happeningNow = isCourseHappeningNow(course, { now, currentTerm, currentWeekNumber, viewMode, weekNumber });
                    const contextText = courseContextText(course, mode);
                    const sectionText = `第${course.start_section}${course.end_section !== course.start_section ? `–${course.end_section}` : ''}节`;
                    const isExpanded = courseIndex === activeIndex;
                    const itemLayout = stackLayout.courses[courseIndex];
                    const firstLowerItem = isExpanded
                      ? stackLayout.courses.slice(courseIndex + 1).find(Boolean) || stackLayout.more
                      : null;
                    const lowerReserve = firstLowerItem
                      ? Math.max(itemLayout.top + itemLayout.height - firstLowerItem.top, 0)
                      : 0;
                    const hasPersonalConflict = personalConflictForCourse(course, personalConflictMap)?.status === 'conflict';
                    return (
                      <PersonalConflictPopover
                        key={`${course.id}-${courseIndex}`}
                        course={course}
                        conflictMap={personalConflictMap}
                        courseScheduleMap={courseScheduleMap}
                        controlledOpen={Boolean(
                          !mobileCompact
                          &&
                          hasPersonalConflict
                          && activeClusterCourse?.groupKey === groupKey
                          && activeClusterCourse?.courseIndex === courseIndex
                        )}
                      >
                      <button
                        type="button"
                        className={`timetable-cluster-stack-card${courseLayerClass(course)}${isExpanded ? ' is-expanded' : ' is-folded'}${course.hasActualConflict ? ' has-conflict' : ''}${hasPersonalConflict ? ' has-personal-conflict' : ''}${happeningNow ? ' is-course-now' : ''}`}
                        style={{
                          top: itemLayout.top,
                          height: itemLayout.height,
                          '--course-color': course.color,
                          '--cluster-lower-reserve': `${lowerReserve}px`,
                        }}
                        key={`${course.id}-${courseIndex}`}
                        onClick={event => {
                          event.stopPropagation();
                          if (mobileCompact && !isExpanded) {
                            setActiveClusterCourse({ groupKey, courseIndex });
                            return;
                          }
                          onCourseClick(course);
                        }}
                        onFocus={mobileCompact
                          ? undefined
                          : () => setActiveClusterCourse({ groupKey, courseIndex })}
                        aria-expanded={isExpanded}
                        aria-label={`${content.name}，${course.layer || course.selectionOrigin ? selectionCourseStateLabel(course) + '，' : ''}${sectionText}，${info ? selectionCardLabel(info) : cardScheduleLabel(content)}${course.hasActualConflict ? '，同周时间冲突' : ''}，${mobileCompact ? (isExpanded ? '已展开，再次点击查看详情' : '已折叠，点击展开') : '悬停展开，点击查看详情'}`}
                      >
                        <MeetingTitle course={course}>{content.name}</MeetingTitle>
                        {info && isExpanded && <SelectionCourseInfo course={course} info={info} mobile={mobileSelection} />}
                        {!dense && <StackedCourseLocations
                          course={course} content={content} expanded={isExpanded} sectionText={sectionText}
                        />}
                        {!dense && isExpanded && content.rooms
                          && (course.start_section !== group.start_section || course.end_section !== group.end_section)
                          && <span className="timetable-cluster-stack-detail">{sectionText}</span>}
                        {!dense && contextText && <span className="timetable-cluster-stack-detail">{contextText}</span>}
                        {!dense && content.type && <span className="timetable-cluster-stack-detail">{content.type}</span>}
                        {mobileCompact && !selectionCompact && content.location && <span className="timetable-cluster-stack-detail">{content.location}</span>}
                        {selectionCompact && !mobileCompact && !isExpanded && course.hasActualConflict && <small className="selection-stack-conflict">冲突</small>}
                      </button>
                      </PersonalConflictPopover>
                    );
                  })}
                  {hasHiddenCourses && (
                    <button
                      type="button"
                      className="timetable-cluster-more"
                      style={{
                        top: stackLayout.more.top,
                        height: stackLayout.more.height,
                      }}
                      onClick={event => {
                        event.stopPropagation();
                        setExpandedCluster({ dayName: name, ...group });
                      }}
                    >
                      另 {group.courses.length - visibleCourses.length} 项 · 查看全部
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          );
        })}
      </div>
    </section>
    <Modal
      open={Boolean(expandedCluster)}
      title={`${expandedCluster?.dayName || ''}时段内全部安排`}
      footer={null}
      onCancel={() => setExpandedCluster(null)}
      width={560}
    >
      <div className="timetable-cluster-dialog-list">
        {(expandedCluster?.courses || []).map((course, index) => {
          const content = courseCardContent(course, viewMode);
          const sectionText = `第${course.start_section}${course.end_section !== course.start_section ? `–${course.end_section}` : ''}节`;
          const hasPersonalConflict = personalConflictForCourse(course, personalConflictMap)?.status === 'conflict';
          return (
            <PersonalConflictPopover course={course} conflictMap={personalConflictMap} courseScheduleMap={courseScheduleMap}>
            <button
              type="button"
              className={`timetable-cluster-dialog-item${courseLayerClass(course)}${hasPersonalConflict ? ' has-personal-conflict' : ''}`}
              key={`${course.id}-${index}`}
              onClick={() => { setExpandedCluster(null); onCourseClick(course); }}
            >
              <MeetingTitle course={course}>{content.name}</MeetingTitle>
              {selectionCompact ? (
                <span>{[sectionText, selectionCardLabel(selectionCardInfo(course)), selectionCourseStateLabel(course)].filter(Boolean).join(' · ')}</span>
              ) : <>
                <span>{content.rooms ? sectionText : sectionText + ' · ' + (formatWeekNumbers(course.weeks) || '周次待确认')}</span>
                <CourseLocations content={content} />
              </>}
            </button>
            </PersonalConflictPopover>
          );
        })}
      </div>
    </Modal>
    </>
  );
}

export function MobileTimetableSummary({
  mode = 'personal',
  target = null,
  targetDescription: queryTargetDescription = '',
  summary: providedSummary,
  getSummary,
  onCourseNavigate,
  defaultTimetableOnOpen,
  onToggleDefault,
  compactWeekView,
  onToggleCompactWeekView,
  viewMode,
  onViewModeChange,
  conflictDetectionEnabled = false,
  conflictDetectionLoading = false,
  conflictDetectionDisabled = false,
  onToggleConflictDetection,
}) {
  const [expanded, setExpanded] = useState(false);
  const now = useTimetableNow();
  const summary = getSummary ? getSummary(now) : providedSummary;
  const queryMode = mode !== 'personal';
  const queryModeLabel = (MODE_LABELS[mode] || '查询课表').replace('课表', '');
  const targetName = target?.name || queryModeLabel;
  const summaryName = summary?.course?.course_name || summary?.label || '今明两天课程结束';
  const summaryCourse = summary?.course || null;
  const summaryCourseContent = summaryCourse ? courseCardContent(summaryCourse) : null;
  const summaryContext = summaryCourse ? mobileCourseContext(summaryCourse, mode) : null;
  const summarySection = summaryCourse?.start_section
    ? `第${summaryCourse.start_section}${
      summaryCourse.end_section && summaryCourse.end_section !== summaryCourse.start_section
        ? `–${summaryCourse.end_section}`
        : ''
    }节`
    : '';
  const summaryTime = uniqueTexts([
    summaryCourse?.start_time
      ? `${summaryCourse.start_time}${summaryCourse.end_time ? `–${summaryCourse.end_time}` : ''}`
      : '',
    summarySection,
  ]).join(' · ');
  const countSuffix = summary?.kind === 'current' && summary.count > 1
    ? ` 等 ${summary.count} 门`
    : '';
  const courseDetails = summaryCourse && (
    <>
      {queryMode && <span><small>{summary?.kind === 'current' ? '当前' : summary?.kind === 'tomorrow' ? '明日' : '下节'}</small><b>{summaryName}{countSuffix}</b></span>}
      {summaryTime && <span><small>时间</small><b>{summaryTime}</b></span>}
      <span><small>地点</small><b>{summaryCourseContent.location}</b></span>
      {summaryContext?.classes && <span><small>班级</small><b>{summaryContext.classes}</b></span>}
      {summaryContext?.teacher && <span><small>教师</small><b>{summaryContext.teacher}</b></span>}
    </>
  );
  const controlsId = `timetable-mobile-summary-controls-${mode}`;
  return (
    <section
      className={`timetable-mobile-summary${queryMode ? ' is-query-summary' : ''}${expanded ? ' expanded' : ''}`}
      aria-label={queryMode ? `${queryModeLabel}课表查询对象与设置` : '今日课情与课表设置'}
    >
      <button
        type="button"
        className="timetable-mobile-summary-trigger"
        aria-expanded={expanded}
        aria-controls={controlsId}
        onClick={() => setExpanded(value => !value)}
      >
        {queryMode ? (
          <span className="timetable-mobile-summary-status is-query">{queryModeLabel}</span>
        ) : summary?.kind !== 'complete' && (
          <span className={`timetable-mobile-summary-status is-${summary?.kind}`}>
            {summary?.kind === 'current' ? '当前' : summary?.kind === 'tomorrow' ? '明日' : '下节'}
          </span>
        )}
        <strong className="timetable-mobile-summary-name" title={queryMode ? targetName : summaryName}
          data-final-meeting={!queryMode && summary?.course?.finalMeetingWeek === Number(summary?.weekNumber) || undefined}>
          {queryMode
            ? targetName
            : (summary?.kind === 'complete' ? summaryName : `${summaryName}${countSuffix}`)}
        </strong>
        {!queryMode && summary?.startTime && <small>{summary.startTime}</small>}
        <DownOutlined className={`timetable-mobile-summary-chevron${expanded ? ' is-expanded' : ''}`} aria-hidden="true" />
      </button>
      {expanded && (
        <div id={controlsId} className="timetable-mobile-summary-controls">
          {queryMode && target && (
            <div className="timetable-mobile-summary-target" aria-label={`${queryModeLabel}查询对象信息`}>
              <span><small>对象</small><b>{targetName}</b></span>
              {target.id && <span><small>代码</small><b>{target.id}</b></span>}
              {queryTargetDescription && <span><small>信息</small><b>{queryTargetDescription}</b></span>}
            </div>
          )}
          {summaryCourse && (queryMode ? (
            <div className="timetable-mobile-summary-course" aria-label={`${summaryName}课程信息`}>
              {courseDetails}
            </div>
          ) : (
            <button
              type="button"
              className="timetable-mobile-summary-course is-action"
              aria-label={`定位到${summaryName}课表位置`}
              onClick={() => {
                setExpanded(false);
                onCourseNavigate?.(summary);
              }}
            >
              {courseDetails}
              <ArrowRightOutlined className="timetable-mobile-summary-course-arrow" aria-hidden="true" />
            </button>
          ))}
          <div className={`timetable-mobile-summary-preferences${queryMode ? ' is-query' : ''}`}>
            {!queryMode && <label className="timetable-mobile-summary-default">
              <span>打开时默认课表</span>
              <Switch size="small" checked={defaultTimetableOnOpen} onChange={onToggleDefault} />
            </label>}
            <label className="timetable-mobile-summary-compact">
              <span>使用缩略视图</span>
              <Switch
                size="small"
                checked={compactWeekView}
                onChange={onToggleCompactWeekView}
              />
            </label>
            {queryMode && <label className="timetable-mobile-summary-conflict">
              <span>与我的课表冲突</span>
              <Switch
                size="small"
                checked={conflictDetectionEnabled}
                loading={conflictDetectionLoading}
                disabled={conflictDetectionDisabled}
                onChange={onToggleConflictDetection}
              />
            </label>}
          </div>
          <div className="timetable-mobile-summary-view">
            <span>显示范围</span>
            <Segmented
              block
              value={viewMode}
              onChange={onViewModeChange}
              options={[{ label: '周课表', value: 'week' }, { label: '学期课表', value: 'term' }]}
            />
          </div>
        </div>
      )}
    </section>
  );
}

export const mobileWeekRailScrollLeft = (rail, active) => {
  if (!rail || !active) return 0;
  const maxScroll = Math.max(0, rail.scrollWidth - rail.clientWidth);
  return Math.min(
    maxScroll,
    Math.max(0, active.offsetLeft - (rail.clientWidth - active.offsetWidth) / 2),
  );
};

function MobileWeekTimeline({ weeks, selectedWeek, currentWeek, onChange, anchorRef }) {
  const railRef = useRef(null);
  const settleTimer = useRef(null);
  const programmaticScroll = useRef(false);
  const mountedRef = useRef(false);

  useEffect(() => {
    const active = railRef.current?.querySelector(`[data-week="${selectedWeek}"]`);
    if (!active) return undefined;
    programmaticScroll.current = true;
    const rail = railRef.current;
    const left = mobileWeekRailScrollLeft(rail, active);
    // scrollIntoView() can also move the document vertically when the user
    // changes weeks from a course card farther down the page. Keep this
    // adjustment strictly inside the horizontal week rail.
    const behavior = !mountedRef.current || selectedWeek === currentWeek ? 'auto' : 'smooth';
    if (typeof rail?.scrollTo === 'function') {
      rail.scrollTo({ left, behavior });
    } else if (rail) {
      rail.scrollLeft = left;
    }
    mountedRef.current = true;
    const timer = window.setTimeout(() => { programmaticScroll.current = false; }, 420);
    return () => window.clearTimeout(timer);
  }, [selectedWeek]);

  useEffect(() => () => window.clearTimeout(settleTimer.current), []);

  const selectCenteredWeek = () => {
    if (programmaticScroll.current || !railRef.current) return;
    const rail = railRef.current;
    const center = rail.getBoundingClientRect().left + rail.clientWidth / 2;
    const items = [...rail.querySelectorAll('[data-week]')];
    const nearest = items.reduce((best, item) => {
      const rect = item.getBoundingClientRect();
      const distance = Math.abs(rect.left + rect.width / 2 - center);
      return !best || distance < best.distance ? { item, distance } : best;
    }, null);
    const nextWeek = Number(nearest?.item?.dataset.week);
    if (nextWeek && nextWeek !== selectedWeek) onChange(nextWeek);
  };

  return (
    <div
      className="timetable-week-timeline"
      data-horizontal-scroll
      ref={node => {
        railRef.current = node;
        if (anchorRef) anchorRef.current = node;
      }}
      role="listbox"
      aria-label="左右滑动选择教学周"
      onScroll={() => {
        window.clearTimeout(settleTimer.current);
        settleTimer.current = window.setTimeout(selectCenteredWeek, 160);
      }}
    >
      {weeks.map(week => (
        <button
          type="button"
          role="option"
          aria-selected={week.number === selectedWeek}
          className={week.number === selectedWeek ? 'is-selected' : ''}
          data-week={week.number}
          key={week.number}
          onClick={() => onChange(week.number)}
        >
          <span className="timetable-week-title">
            <strong>{week.name}</strong>
          </span>
          <span className="timetable-week-dates">
            {week.start_date
              ? `${Number(week.start_date.slice(5, 7))}/${Number(week.start_date.slice(8, 10))}–${Number(week.end_date.slice(5, 7))}/${Number(week.end_date.slice(8, 10))}`
              : '日期待定'}
          </span>
          {week.number === currentWeek && <small className="timetable-week-current">本周</small>}
        </button>
      ))}
    </div>
  );
}

export function MobileCompactWeekTimetable({
  coursesByDay,
  sections = [],
  selectedDay,
  viewMode = 'week',
  weekNumber = null,
  mode = 'personal',
  currentTerm = false,
  currentWeekNumber = null,
  onCourseClick,
  personalConflictMap = {},
  onDayAgenda,
}) {
  return (
    <TimetableGrid
      coursesByDay={coursesByDay}
      sections={sections}
      highlightedDay={selectedDay}
      viewMode={viewMode}
      weekNumber={weekNumber}
      mode={mode}
      currentTerm={currentTerm}
      currentWeekNumber={currentWeekNumber}
      showToday
      onCourseClick={onCourseClick}
      personalConflictMap={personalConflictMap}
      presentation="mobile-compact"
      onDayAgenda={onDayAgenda}
    />
  );
}

function MeetingTitle({ course, className, children }) {
  return <strong className={className} data-final-meeting={course.isFinalMeeting || undefined}
    title={course.isFinalMeeting ? '本学期最后一次课' : undefined}>{children}</strong>;
}

export function TimetableMobileCourseCard({
  course,
  index = 0,
  mode = 'personal',
  compact = false,
  viewMode = 'week',
  weekNumber = null,
  currentTerm = false,
  currentWeekNumber = null,
  onCourseClick,
  personalConflictMap = {},
  now = new Date(),
}) {
  const content = courseCardContent(course, viewMode);
  const context = mobileCourseContext(course, mode);
  const happeningNow = isCourseHappeningNow(course, { now, currentTerm, currentWeekNumber, viewMode, weekNumber });
  const hasPersonalConflict = personalConflictForCourse(course, personalConflictMap)?.status === 'conflict';
  const agenda = Boolean(course.agenda_event_id);
  const sectionLabel = agenda
    ? '日程'
    : course.start_section
      ? `第${course.start_section}${course.end_section !== course.start_section ? `–${course.end_section}` : ''}节`
      : '时间待定';
  return (
    <Card
      key={`${course.id}-${course.start_section || 'agenda'}-${index}`}
      size="small"
      className={`timetable-mobile-card${courseLayerClass(course)}${agenda ? ' is-manual-agenda' : ''}${hasPersonalConflict ? ' has-personal-conflict' : ''}${happeningNow ? ' is-course-now' : ''}`}
      style={{ '--course-color': course.color }}
      onClick={() => onCourseClick?.(course)}
      role="button"
      tabIndex={0}
      onKeyDown={event => {
        if ((event.key === 'Enter' || event.key === ' ') && onCourseClick) {
          event.preventDefault();
          onCourseClick(course);
        }
      }}
    >
      <div className="mobile-course-time">
        <strong>{sectionLabel}</strong>
        {(course.start_time || course.end_time) && <span>{course.start_time || '?'}–{course.end_time || '?'}</span>}
      </div>
      <MeetingTitle course={course} className="mobile-course-title">{content.name}</MeetingTitle>
      {!compact && <CourseLocations content={content} mobile />}
      {!compact && context.classes && <span className="mobile-course-classes">{context.classes}</span>}
      {!compact && context.teacher && <span className="mobile-course-teacher">{context.teacher}</span>}
      {!compact && content.type && <span className="mobile-course-type">{content.type}</span>}
      {compact && (course.layer || course.selectionOrigin) && <span className="selection-course-state">{selectionCourseStateLabel(course)}</span>}
    </Card>
  );
}

export function MobileTimetable({
  coursesByDay,
  sections = [],
  selectedDay,
  viewMode,
  weekNumber = null,
  mode = 'personal',
  currentTerm,
  currentWeekNumber,
  onDayChange,
  onSwipeDay,
  onSwipeWeek,
  onCourseClick,
  personalConflictMap,
  presentation = 'default',
  onSlotSelect,
  dayAnchorRef,
  compactWeekView = false,
  onDayAgenda,
}) {
  const now = useTimetableNow();
  const swipeStartRef = useRef(null);
  const suppressSwipeClickRef = useRef(false);
  const courses = sortAgendaCourses(coursesByDay[selectedDay] || []);
  const compact = presentation === 'selection';
  const canSwipeWeek = viewMode === 'week' && (compact || compactWeekView);
  const sectionNumbers = sections.length
    ? sections.map(item => Number(item.number))
    : Array.from({ length: 12 }, (_, index) => index + 1);
  const handleSwipePointerDown = event => {
    suppressSwipeClickRef.current = false;
    if (event.pointerType === 'mouse') return;
    if (compact && !canSwipeWeek) return;
    if (!compact && compactWeekView && viewMode !== 'week') return;
    if (!compact && !compactWeekView && event.target.closest('button, a, input, .ant-segmented')) return;
    swipeStartRef.current = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
  };
  const handleSwipePointerUp = event => {
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!start || start.pointerId !== event.pointerId) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.abs(dx) < 50 || Math.abs(dx) <= Math.abs(dy) * 1.2) return;
    suppressSwipeClickRef.current = true;
    if (canSwipeWeek) onSwipeWeek?.(dx < 0 ? 1 : -1);
    else onSwipeDay?.(dx < 0 ? 1 : -1);
  };
  const handleSwipeClickCapture = event => {
    if (!suppressSwipeClickRef.current) return;
    suppressSwipeClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  };
  const handleSwipePointerCancel = () => { swipeStartRef.current = null; };
  if (compact) {
    return (
      <section
        className="timetable-mobile is-selection-compact is-compact-week"
        aria-label="手机课表"
        onClickCapture={handleSwipeClickCapture}
        onPointerDown={handleSwipePointerDown}
        onPointerUp={handleSwipePointerUp}
        onPointerCancel={handleSwipePointerCancel}
      >
        <TimetableGrid
          coursesByDay={coursesByDay}
          sections={sections}
          highlightedDay={selectedDay}
          viewMode={viewMode}
          weekNumber={weekNumber}
          mode={mode}
          currentTerm={currentTerm}
          currentWeekNumber={currentWeekNumber}
          showToday
          onCourseClick={onCourseClick}
          personalConflictMap={personalConflictMap}
          onDayAgenda={onDayAgenda}
          presentation="mobile-selection"
          onSlotSelect={onSlotSelect}
        />
      </section>
    );
  }
  const renderCourseCard = (course, index) => {
    return (
      <TimetableMobileCourseCard
        course={course}
        index={index}
        key={`${course.id}-${course.start_section || 'agenda'}-${index}`}
        mode={mode}
        compact={compact}
        viewMode={viewMode}
        weekNumber={weekNumber}
        currentTerm={currentTerm}
        currentWeekNumber={currentWeekNumber}
        onCourseClick={onCourseClick}
        personalConflictMap={personalConflictMap}
        now={now}
      />
    );
  };
  return (
    <section
      className={`timetable-mobile${compact ? ' is-selection-compact' : ''}${compactWeekView ? ' is-compact-week' : ''}${viewMode === 'term' ? ' is-term-view' : ' is-week-view'}`}
      aria-label="手机课表"
      onClickCapture={handleSwipeClickCapture}
      onPointerDown={handleSwipePointerDown}
      onPointerUp={handleSwipePointerUp}
      onPointerCancel={handleSwipePointerCancel}
    >
      {compactWeekView ? (
        <MobileCompactWeekTimetable
          coursesByDay={coursesByDay}
          sections={sections}
          selectedDay={selectedDay}
          viewMode={viewMode}
          weekNumber={weekNumber}
          mode={mode}
          currentTerm={currentTerm}
          currentWeekNumber={currentWeekNumber}
          onCourseClick={onCourseClick}
          personalConflictMap={personalConflictMap}
          onDayAgenda={onDayAgenda}
        />
      ) : (
        <>
          <div
            className="timetable-mobile-day-selector"
            ref={dayAnchorRef}
            onClickCapture={event => {
              if (viewMode !== 'week' || !onDayAgenda) return;
              // Capture the previous selection before the radio's change handler runs.
              if (!event.target.matches('input[type="radio"]')) return;
              const day = Number(event.target.closest('.ant-segmented-item')?.querySelector('[data-agenda-day]')?.dataset.agendaDay);
              if (day === selectedDay && TIMETABLE_DAY_ORDER.includes(day)) onDayAgenda(day);
            }}
            onKeyDownCapture={event => {
              if (viewMode !== 'week' || !onDayAgenda || event.repeat) return;
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              onDayAgenda(selectedDay);
            }}
          >
            <Segmented
              block
              value={selectedDay}
              onChange={onDayChange}
              options={TIMETABLE_DAY_ORDER.map(day => ({
                label: <span className="timetable-day-option" data-agenda-day={day}><span>周{SHORT_WEEKDAY_NAMES[day - 1]}</span><small>{coursesByDay[day].length || ''}</small></span>,
                value: day,
              }))}
            />
          </div>
          <div className="timetable-mobile-list">
            {compact ? sectionNumbers.flatMap(section => {
              const startingCourses = courses.filter(course => Number(course.start_section) === section);
              if (startingCourses.length) return startingCourses.map(renderCourseCard);
              const occupied = courses.some(course => (
                Number(course.start_section) <= section
                && Number(course.end_section || course.start_section) >= section
              ));
              if (occupied) return [];
              return [(
                <button
                  type="button"
                  className="timetable-mobile-empty-slot"
                  key={`empty-${selectedDay}-${section}`}
                  onClick={() => onSlotSelect?.({ weekday: selectedDay, section })}
                >
                  <strong>第{section}节</strong>
                  <span>无课 · 查找这个时段的可选课程</span>
                </button>
              )];
            }) : courses.length ? courses.map(renderCourseCard) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="这一天没有课程，可切换其他日期" />}
          </div>
        </>
      )}
    </section>
  );
}

function OtherCourses({ schedule }) {
  const groups = [
    { key: 'unscheduled', title: '未安排节次', description: <><span>课程存在，但</span>暂未给出固定上课节次</>, rows: schedule.unscheduled || [] },
    { key: 'practices', title: '集中实践', description: '通常按连续日期或集中周安排', rows: schedule.practices || [] },
  ].filter(group => group.rows.length);
  if (!groups.length) return null;
  return (
    <section className="timetable-other-courses" aria-label="其他课程安排">
      {groups.map(group => (
        <Card key={group.key} size="small" title={<div className="timetable-other-heading">
          {group.title}<span>{group.description}</span><small>{group.rows.length} 门</small>
        </div>}>
          {group.rows.map((course, index) => (
            <div className="timetable-other-row" key={`${course.course_code}-${course.course_name}-${index}`}>
              <strong>{course.course_name}</strong>
              {course.course_code && <span>{course.course_code}</span>}
              {(course.details || []).length > 0 && <span>{course.details.join(' · ')}</span>}
            </div>
          ))}
        </Card>
      ))}
    </section>
  );
}

function CourseDetailContent({ course, courses, weekNumber, loading, conflictMap = {}, courseScheduleMap = {} }) {
  const [original, setOriginal] = useState(false);
  if (!course) return null;
  const { slots, weeks, details } = courseScheduleDetails(course, courses);
  const segmented = slots.length > 1 || slots[0].parts.length > 1;
  const nature = courseNature(course) || slots.map(courseNature).find(Boolean);
  const assessment = courseAssessment(course);
  const teachers = courseTeacherText(course);
  const classes = courseClassText(course) || courseClassText(slots[0]);
  const differentTeachers = slots.some(slot => slot.parts.some(part => courseTeacherText(part) !== teachers));
  const repeatedTags = [selectionCourseStateLabel(course), course.course_type, nature, assessment, course.grading_scheme];
  const detailTags = uniqueTexts(course.tags || []).filter(tag => !repeatedTags.includes(tag) && !courseNature({ tags: [tag] }));
  const conflictMatches = mergeSelectionConflictMatches(
    personalConflictForCourse(course, conflictMap)?.matches || [],
  );
  const groupedConflictMatches = groupConflictMatchesByCourse(conflictMatches);
  const currentConflictSchedule = course.layer ? fullConflictSchedule(course, courseScheduleMap, slots) : slots;
  return (
    <div className="timetable-course-detail">
      <div className="timetable-detail-lead">
        <span>{meetingTimeLabel(course)}</span>
        <strong><EnvironmentOutlined /> {cardLocations(course, weekNumber ? 'week' : 'term').location.replaceAll('\n', ' · ')}</strong>
        {(course.layer || course.selectionOrigin) && <Tag color={course.layer === 'selected' ? 'green' : 'blue'}>{selectionCourseStateLabel(course)}</Tag>}
      </div>
      <Descriptions size="small" column={1} colon={false}>
        {(course.start_time || course.end_time) && <Descriptions.Item label="具体时间">{course.start_time || '?'}–{course.end_time || '?'}</Descriptions.Item>}
        <Descriptions.Item label="上课周次">{formatWeekNumbers(weeks) || '周次待确认'}</Descriptions.Item>
        {teachers && <Descriptions.Item label="教师">{teachers}</Descriptions.Item>}
        {classes && <Descriptions.Item label="班级">{classes}</Descriptions.Item>}
        {course.course_code && <Descriptions.Item label="课程代码">{course.course_code}</Descriptions.Item>}
        {(nature || loading) && <Descriptions.Item label="课程性质">{nature || '读取中…'}</Descriptions.Item>}
        {assessment && <Descriptions.Item label="考核方式">{assessment}</Descriptions.Item>}
        {course.grading_scheme && <Descriptions.Item label="成绩类型">{course.grading_scheme}</Descriptions.Item>}
        {detailTags.length > 0 && <Descriptions.Item label="课程标记"><Space size={[4, 4]} wrap>{detailTags.map(tag => <Tag key={tag}>{tag}</Tag>)}</Space></Descriptions.Item>}
      </Descriptions>
      {conflictMatches.length > 0 && (
        <section className="timetable-detail-conflicts" aria-label="与我的课表冲突">
          <strong>{conflictMatches.some(match => !match.source || String(match.source).includes('personal')) ? '与我的课表冲突' : '候选课程之间冲突'}</strong>
          <div className="timetable-conflict-current">
            <small>当前查看</small>
            <b>{course.course_name || '当前课程'}</b>
            {currentConflictSchedule.map((meeting, index) => <span key={`current-${index}`}>{conflictMeetingText(meeting)}</span>)}
          </div>
          <small className="timetable-conflict-list-label">冲突课程</small>
          {groupedConflictMatches.map(group => (
            <div key={group.identity}>
              <b>{group.course.baseline_course_name || '我的课表课程'}</b>
              {fullConflictSchedule(group.course, courseScheduleMap, group.matches).map((meeting, index) => (
                <span key={`baseline-${index}`}>{conflictMeetingText(meeting)}</span>
              ))}
              {group.matches.map((match, index) => (
                <span className="timetable-conflict-overlap" key={`overlap-${index}`}>实际重叠：{conflictOverlapText(match, course)}</span>
              ))}
            </div>
          ))}
        </section>
      )}
      {segmented ? (
        <section className="timetable-detail-official">
          <strong>完整安排
            {details.length > 0 && <Button type="link" size="small" onClick={() => setOriginal(value => !value)}>
              {original ? '按时段查看' : '教务原文'}
            </Button>}
          </strong>
          {!original ? slots.map((slot, index) => (
            <React.Fragment key={index}>
              {slots.length > 1 && <span className="timetable-meeting-heading">
                {meetingTimeLabel(slot)}{slot.start_time && slot.end_time && '　' + slot.start_time + '–' + slot.end_time}
              </span>}
              {slot.parts.map((part, i) => (
                <span key={i}>
                  <span>{formatWeekNumbers(part.weeks)}</span>
                  {uniqueTexts([courseLocation(part), differentTeachers && courseTeacherText(part)]).join('　')}
                </span>
              ))}
            </React.Fragment>
          )) : details.map((line, index) => <span key={index}>{line}</span>)}
        </section>
      ) : details.length > 0 && (
        <details className="timetable-detail-official">
          <summary>完整安排</summary>
          {details.map((line, index) => <span key={index}>{line}</span>)}
        </details>
      )}
    </div>
  );
}

export function CourseDetail({ course, courses, weekNumber, onClose, isMobile, conflictMap, courseScheduleMap, resolveCourseDetail, loadTermCourses }) {
  const [detail, setDetail] = useState(null);
  const [retry, setRetry] = useState(0);
  const load = course?.layer ? resolveCourseDetail : loadTermCourses;
  useEffect(() => {
    if (!course || !load || course.agenda_source) return undefined;
    let active = true;
    setDetail({ course, loading: true });
    Promise.resolve().then(() => load(course)).then(result => {
      if (active) setDetail(course.layer ? { course, metadata: result } : { course, courses: result });
    }).catch(() => {
      if (active) setDetail({ course, error: true, loading: false });
    });
    return () => { active = false; };
  }, [course, load, retry]);
  const currentDetail = load && detail?.course === course ? detail : null;
  const title = course?.course_name || '课程详情';
  const content = <>
    {currentDetail?.loading && <div role="status">正在读取课程详情…</div>}
    {currentDetail?.error && <Alert type="warning" showIcon message="课程详情暂时无法读取，已保留现有信息"
      action={<Button size="small" onClick={() => setRetry(value => value + 1)}>重试</Button>} />}
    <CourseDetailContent key={course?.meeting_id || course?.id} loading={currentDetail?.loading} course={course ? { ...course, ...(currentDetail?.metadata || {}) } : null}
      courses={currentDetail?.courses || courses} weekNumber={weekNumber} conflictMap={conflictMap} courseScheduleMap={courseScheduleMap} />
  </>;
  if (isMobile) {
    return (
      <MobileDetailDrawer open={Boolean(course)} onClose={onClose} title={title}>
        {content}
      </MobileDetailDrawer>
    );
  }
  return (
    <Modal open={Boolean(course)} onCancel={onClose} footer={null} title={title} width={560}>
      {content}
    </Modal>
  );
}

export default TimetablePage;
