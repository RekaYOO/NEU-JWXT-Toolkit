// A timetable cell has one recurrence. A change of room or teacher applies only
// to the corresponding weeks and must not shorten the recurrence in details.
export const courseAtWeek = (course, week) => {
  const part = course.week_arrangements?.find(item => item.weeks.includes(week));
  return part ? { ...course, ...part, weeks: course.weeks } : course;
};

const distinct = values => [...new Set(values.filter(Boolean))];

const isScheduled = course => !course.agenda_source && !course.agenda_event_id && course.weekday
  && course.start_section && course.weeks?.length && !course.recurrence_unknown;

// 课程、教学班决定整份安排。老快照缺教学班时，只关联同一原始记录拆出的各段。
const courseKey = course => {
  if (!isScheduled(course)) return null;
  const code = String(course.course_code || '').trim().toUpperCase();
  const name = String(course.course_name || '').replace(/\s+/g, '');
  const classId = String(course.teaching_class_id || course.class_id || '').trim();
  if ((!code && !name) || (!classId && !course.id)) return null;
  return JSON.stringify([code, name, classId || null, classId ? null : course.id, course.layer, Boolean(course.preselected)]);
};

// 活动类型、节次和时钟只划分卡片。周查询有时缺时钟，不能据此丢弃学期详情。
const sectionKey = course => [course.weekday, course.start_section, course.end_section || course.start_section, course.activity_type].join(':');
const slotKey = course => JSON.stringify([sectionKey(course), course.start_time || '', course.end_time || '']);

const weekParts = course => course.week_arrangements?.length ? course.week_arrangements : [{
  weeks: course.weeks || [], location: course.location, campus: course.campus,
  campus_code: course.campus_code, teachers: course.teachers,
}];

const withArrangements = (course, parts) => ({
  ...course,
  weeks: parts.flatMap(part => part.weeks).sort((a, b) => a - b),
  location: distinct(parts.map(part => part.location)).join(' / '),
  campus: distinct(parts.map(part => part.campus)).join(' / '),
  teachers: distinct(parts.flatMap(part => part.teachers || [])),
  week_arrangements: parts,
});

// Older snapshots can carry the nature in an official tag or course_type.
// A selection overlay also uses course_type for its selection state.
export const courseNature = course => {
  if (course.agenda_event_id) return course.course_nature || '';
  const nature = String(course.course_nature || '').trim();
  if (nature === '01') return '必修';
  if (nature === '02') return '选修';
  if (nature && !/^\d+$/.test(nature)) return nature;
  const values = [!course.layer && course.course_type, ...(course.tags || []), course.course_category];
  for (const value of values) {
    if (!value) continue;
    const label = String(value).trim().replace(/^课程性质[：:]\s*|^[[【]|[\]】]$/g, '');
    const match = label.match(/^((?:专业|公共|通识|限选|任选)?(?:必修|选修)|任选|限选|辅修)(?:课程?)?(?:$|[\s/／·])/);
    if (match) return match[1];
  }
  return '';
};

export const timetableClasses = course => {
  const classes = Array.isArray(course.classes) ? course.classes : [course.classes];
  const names = distinct([...classes, course.class_name, course.className]);
  if (names.length) return names;
  // Before teachClassName was saved, both kbapp texts started with the same
  // class heading, followed by the name of the course. Lab rows can start
  // directly with the name, so a first line alone is not evidence of a class.
  const [heading, subject] = course.title_details || [];
  if (!heading || heading !== course.cell_details?.[0] || !course.course_name
    || !subject?.startsWith(course.course_name) || heading.includes(course.course_name)) return [];
  return heading.split(/[,，、;；/]/).map(name => name.trim()).filter(Boolean);
};

const mergeSlot = rows => {
  const parts = new Map();
  for (const part of rows.flatMap(weekParts)) {
    const teachers = [...(part.teachers || [])].sort();
    const key = JSON.stringify([part.campus, part.campus_code, part.location, teachers]);
    const previous = parts.get(key);
    const weeks = distinct([...(previous?.weeks || []), ...part.weeks]).sort((a, b) => a - b);
    parts.set(key, { ...part, weeks });
  }
  const ordered = [...parts.values()].sort((a, b) => a.weeks[0] - b.weeks[0]);
  const merged = withArrangements(rows[0], ordered);
  // Don't guess which later sessions belong to simultaneous groups.
  if (new Set(merged.weeks).size !== merged.weeks.length) return rows;
  merged.title_details = distinct(rows.flatMap(row => row.title_details || []));
  merged.cell_details = distinct(rows.flatMap(row => row.cell_details || []));
  merged.tags = distinct(rows.flatMap(row => row.tags || []));
  merged.classes = distinct(rows.flatMap(timetableClasses));
  merged.course_nature = rows.map(courseNature).find(Boolean) || '';
  for (const key of ['assessment_type', 'grading_scheme']) {
    merged[key] = rows.find(row => row[key])?.[key];
  }
  return [merged];
};

// Both official multi-row schedules and v2.6.2 snapshots can contain several
// disjoint records for one class in exactly the same grid cell.
export const mergeTimetableCourses = (courses = []) => {
  const slots = new Map();
  for (const course of courses || []) {
    const identity = courseKey(course);
    const key = identity && !course.layer ? identity + slotKey(course) : course;
    if (!slots.has(key)) slots.set(key, []);
    slots.get(key).push(course);
  }
  return Array.from(slots.values()).flatMap(rows => rows.length > 1 ? mergeSlot(rows) : rows);
};

export const courseScheduleDetails = (course, courses = []) => {
  const identity = courseKey(course);
  const bySlot = new Map();
  if (identity) {
    for (const item of courses) {
      if (courseKey(item) !== identity) continue;
      const key = slotKey(item);
      // 归并后仍有同一时段的并行分组，不能替当前班猜测分组归属。
      bySlot.set(key, bySlot.has(key) ? null : item);
    }
  }
  const meetings = [...bySlot.values()].filter(Boolean);
  const selected = bySlot.get(slotKey(course)) || meetings.find(item => (
    sectionKey(item) === sectionKey(course)
    && (!course.start_time || !item.start_time)
    && item.weeks.some(week => course.weeks.includes(week))
  ));
  if (!selected) meetings.push(course);
  const slots = meetings.map(meeting => ({
    ...meeting, selected: meeting === (selected || course), parts: weekParts(meeting),
  })).sort((a, b) => Number(b.selected) - Number(a.selected) || a.weekday - b.weekday || a.start_section - b.start_section);
  return {
    slots,
    weeks: distinct(meetings.flatMap(item => item.weeks || [])).sort((a, b) => a - b),
    details: distinct(meetings.flatMap(item => item.title_details?.length ? item.title_details : item.cell_details || [])),
  };
};

export const courseMatchesWeek = (course, week) => (
  !week || course.recurrence_unknown || !Array.isArray(course.weeks) || !course.weeks.length
  || course.weeks.includes(week)
);

export const coursesForView = (courses, campusCode, campuses = [], week = null) => {
  const selected = campusCode && campusCode !== 'all' && campusCode !== '__all__' && campuses.length > 1;
  const campus = selected && campuses.find(item => item.code === campusCode);
  const matches = item => !selected || (!item.campus_code && !item.campus)
    || item.campus_code === campusCode || item.campus === campus?.name;
  const result = [];
  for (const course of courses || []) {
    if (!courseMatchesWeek(course, week)) continue;
    if (!week && selected && course.week_arrangements?.length) {
      const parts = course.week_arrangements.filter(matches);
      if (parts.length) result.push(withArrangements(course, parts));
      continue;
    }
    const current = courseAtWeek(course, week);
    if (current.agenda_event_id || matches(current)) result.push(current);
  }
  return result;
};
