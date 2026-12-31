import { createFeatureFixtures } from './featureFixtures.mjs';

const term = { code: '2026-2027-1', name: '2026–2027 学年秋季学期', current: true };
const spring = { code: '2025-2026-2', name: '2025–2026 学年春季学期' };
const autumn = { code: '2025-2026-1', name: '2025–2026 学年秋季学期' };
const courses = [
  ['DEMO101', '数据结构与算法', 4, 93], ['DEMO102', '离散数学', 3, 88],
  ['DEMO103', '计算机组成原理', 3.5, 91], ['DEMO104', '概率论与数理统计', 3, 86],
  ['DEMO105', '面向对象程序设计', 3, 95], ['DEMO106', '数据库系统原理', 3, 90],
  ['DEMO107', '线性代数', 3, 87], ['DEMO108', '学术英语与写作', 2, 92],
  ['DEMO109', '高等数学', 5, 89], ['DEMO110', '数字逻辑', 3, 85],
  ['DEMO111', '认知科学导论', 2, 94], ['DEMO112', '可视化设计基础', 2, 96],
  ['DEMO201', '操作系统', 4], ['DEMO202', '计算机网络', 3.5],
  ['DEMO203', '软件工程实践', 3], ['DEMO204', '人机交互设计', 2],
  ['DEMO205', '信息检索与推荐', 2], ['DEMO206', '数字制造入门', 2],
].map(([code, name, credit, score], index) => ({
  code, name, credit, score, term: index < 6 ? spring : index < 12 ? autumn : term,
  elective: [10, 11, 15, 16, 17].includes(index),
}));
const scores = courses.filter(course => course.score).map((course, index) => ({
  teacher: ['陈老师、王老师', '林老师', '徐老师', '张老师'][index % 4],
  code: course.code, name: course.name, credit: course.credit, score: String(course.score),
  score_value: course.score, gpa: (course.score - 50) / 10, term: course.term.code, term_display: course.term.name,
  course_type: course.elective ? '选修' : '必修', course_nature: course.elective ? '选修' : '必修',
  course_category: course.elective ? '通识选修' : '专业基础', exam_type: course.elective ? '考查' : '考试', is_passed: true,
}));
const planCourse = (course, selected) => ({
  course_code: course.code, course_name: course.name, credit: course.credit,
  course_nature: course.elective ? '选修' : '必修',
  status: course.score ? '已通过' : selected ? '已选课' : '未修读',
  is_passed: Boolean(course.score), is_selected: selected, is_planned: !course.score && !selected,
  term_code: course.term.code, plan_term_code: course.term.code, score: course.score,
  select_term_code: selected || course.score ? course.term.code : '', score_term_code: course.score ? course.term.code : '',
});
const category = (wid, name, required, type, members, parent) => {
  const rows = members.map(index => planCourse(courses[index], index >= 12));
  const earned = rows.reduce((total, row) => total + (row.is_passed ? row.credit : 0), 0);
  const selected = rows.reduce((total, row) => total + (row.is_selected ? row.credit : 0), 0);
  const pathArray = parent ? [parent, name] : [name];
  return { wid, name, path: pathArray.join(' > '), path_array: pathArray, requirement_type: type,
    required_credits: required, earned_credits: earned, selected_credits: selected, remaining_credits: required - earned,
    courses: rows, children: [] };
};
const foundations = category('foundation', '学科基础必修', 36, 'required', [0, 1, 2, 3, 4, 5, 6, 8, 9], '专业教育');
const core = category('core', '专业核心必修', 14, 'required', [12, 13, 14], '专业教育');
const general = category('general', '通识教育', 16, 'elective', [10, 11, 15, 17]);
const language = category('language', '公共基础', 4, 'required', [7]);
const practice = category('practice', '实践与拓展', 4, 'elective', [16]);
const creditTotals = [foundations, core, general, language, practice].reduce((totals, item) => ({
  total_required: totals.total_required + item.required_credits,
  total_passed: totals.total_passed + item.earned_credits,
  total_selected: totals.total_selected + item.selected_credits,
  total_remaining: totals.total_remaining + item.remaining_credits,
}), { total_required: 0, total_passed: 0, total_selected: 0, total_remaining: 0 });
const report = {
  current_term_code: term.code,
  categories: [
    { ...category('major', '专业教育', 50, 'required', []), earned_credits: foundations.earned_credits, selected_credits: core.selected_credits,
      remaining_credits: 50 - foundations.earned_credits, children: [foundations, core] },
    general, language, practice,
  ],
  credit_summary: { ...creditTotals, completion_rate: 100 * creditTotals.total_passed / creditTotals.total_required },
  cache: { revision: 'demo-plan', dependency_revisions: { scores: 'demo-scores' }, is_stale: false },
};
const gradingScales = Object.fromEntries(courses.map(course => [course.code, '百分制']));
const gpaPolicy = { mode: 'from_2025', default_mode: 'from_2025', report_available: true,
  general_elective_codes: courses.filter(course => course.elective).map(course => course.code), grading_scales: gradingScales };
const outlineItems = courses.map(course => ({ course_code: course.code, course_name: course.name, credits: course.credit,
  hours: course.credit * 16, department: course.elective ? '创新创业学院' : '计算机科学与工程学院', level: '本科' }));
const outlineSections = {
  teaching: [{ title: '主要教学内容', kind: 'table', columns: ['教学单元', '学时', '主要内容'], rows: [
    { 教学单元: '线性结构', 学时: '16', 主要内容: '线性表、栈、队列和字符串' },
    { 教学单元: '树与图', 学时: '24', 主要内容: '二叉树、查找树、图的遍历与最短路径' },
    { 教学单元: '排序与检索', 学时: '24', 主要内容: '比较排序、散列表和综合实验' },
  ] }],
  assessment: [{ title: '考核组成', kind: 'table', columns: ['项目', '权重'], rows: [
    { 项目: '期末考试', 权重: '60%' }, { 项目: '实验作业', 权重: '25%' }, { 项目: '平时表现', 权重: '15%' },
  ] }],
  governance: [{ title: '历史附件', kind: 'attachments', items: [{ name: '数据结构与算法教学大纲（演示）.pdf' }] }],
};
const today = new Date();
const year = today.getFullYear();
const activityYear = today < new Date(year, 7, 31) ? year - 1 : year;
const activities = [
  ['科技节', '校园导航算法挑战赛', '2026-11-14', '信息楼 B202', '竞赛', '二等奖', true],
  ['创意节', '未来校园交互设计工作坊', '2026-11-07', '设计工坊 201', '工作坊', '', true],
  ['科普节', '开源硬件与传感器实验', '2026-10-24', '工程训练中心', '实践活动', '', true],
  ['创业节', '从校园需求到产品原型', '2026-10-17', '创新空间 302', '路演', '', false],
  ['科技节', '校园数据可视化大赛', '2026-09-26', '信息楼 A301', '竞赛', '优秀奖', true],
  ['科普节', '科学计算开放实验室', '2026-09-19', '实验中心 106', '科普参观', '', false],
].map(([section, name, date, location, category, award, certificate_available], index) => ({
  id: `demo-activity-${index + 1}`, section, name, location, category, award, certificate_available,
  start_time: `${activityYear}${date.slice(4)}T14:00:00`, activity_time: `${activityYear}${date.slice(4)} 14:00–16:00`,
  status: '已参与', description: `完成${name}的现场签到、实践任务与活动交流。`,
}));
const scheduleProfiles = [
  ['#c7e0f5', '林老师'], ['#dce9c7', '周老师'], ['#dfd5ed', '许老师'],
  ['#f8e6c6', '沈老师'], ['#c4edf0', '顾老师'], ['#f5d6d5', '程老师'],
];
const lectureWeeks = Array.from({ length: 16 }, (_, index) => index + 1);
const oddWeeks = lectureWeeks.filter(week => week % 2 !== 0);
const evenWeeks = lectureWeeks.filter(week => week % 2 === 0);
const showcaseWeek = [11];
const sections = [
  ['08:30', '09:15'], ['09:25', '10:10'], ['10:30', '11:15'], ['11:25', '12:10'],
  ['14:00', '14:45'], ['14:55', '15:40'], ['16:00', '16:45'], ['16:55', '17:40'],
  ['18:30', '19:15'], ['19:25', '20:10'],
].map(([start_time, end_time], index) => ({ number: index + 1, start_time, end_time }));
const schedules = [
  [12, 1, 1, 2, '信息楼 A203'], [13, 1, 5, 6, '信息楼 B302'],
  [14, 2, 3, 4, '信息楼 A305'], [15, 2, 7, 8, '设计工坊 201'],
  [17, 3, 3, 4, '工程训练中心 106', lectureWeeks.filter(week => week >= 5)],
  [15, 3, 3, 4, '设计工坊 202', showcaseWeek], [16, 3, 3, 4, '信息楼 A301', showcaseWeek],
  [14, 3, 5, 6, '软件实验室 305', oddWeeks], [12, 3, 5, 6, '系统实验室 307', evenWeeks],
  [12, 4, 1, 2, '信息楼 A203'], [16, 4, 5, 6, '信息楼 A301'],
  [13, 5, 3, 4, '网络实验室 208', oddWeeks], [14, 5, 3, 4, '软件实验室 305', evenWeeks],
  [17, 5, 7, 8, '工程训练中心 106', lectureWeeks.filter(week => week >= 9 && week <= 14)],
];
const dayMs = 86_400_000;
const beijingDate = new Date(Date.now() + 8 * 3_600_000);
const currentSunday = Math.floor(beijingDate.getTime() / dayMs) - beijingDate.getUTCDay();
const isoWeekDate = (index, offset) => new Date((currentSunday + (index - 10) * 7 + offset) * dayMs).toISOString().slice(0, 10);
const agenda = {
  revision: 1, moves: [], events: [
    { id: 'demo-agenda-review', title: '学习小组 · 算法复盘', selection_mode: 'week', weekday: 3, weeks: [9, 11, 13, 15],
      start_time: '16:00', end_time: '17:30', location: '图书馆研讨间 A3', note: '带上实验报告和错题笔记', important: '小组讨论' },
    { id: 'demo-agenda-lab', title: '提交网络实验报告', selection_mode: 'date', dates: [isoWeekDate(10, 5)],
      start_time: '14:00', end_time: '14:45', location: '计算机实验中心', important: '截止提醒' },
  ],
};
const personal = { term_code: term.code, campuses: [{ code: '00', name: '南湖校区' }],
  weeks: Array.from({ length: 18 }, (_, index) => ({ number: index + 1, name: `第${index + 1}周`, current: index === 10,
    start_date: isoWeekDate(index, 0), end_date: isoWeekDate(index, 6) })),
  sections, unscheduled: [], practices: [], is_fresh: true,
  courses: schedules.map(([index, weekday, start_section, end_section, location, weeks = lectureWeeks], position) => ({
    id: `demo-schedule-${position}`, color: scheduleProfiles[index - 12][0],
    course_code: courses[index].code, course_name: courses[index].name,
    weekday, start_section, end_section, weeks, location,
    start_time: sections[start_section - 1].start_time, end_time: sections[end_section - 1].end_time,
    teachers: [scheduleProfiles[index - 12][1]], classes: ['计算机科学与技术 2501 班'],
    campus: '南湖校区', course_nature: courses[index].elective ? '选修' : '必修',
  })),
};
const timetable = { terms: [term, spring, autumn], current: term.code, personal: [personal] };
const batch = { code: 'demo', name: '秋季学期选课方案', state: 'ended', term_code: term.code,
  selection_type_code: '02', access_scope: 'account', account_selectable: true };
const groups = courses.slice(12).map((course, index) => ({ group_id: course.code, course_code: course.code,
  course_name: course.name, credits: course.credit, score_scale: '百分制',
  exam_type: course.elective ? '考查' : '考试', department: '计算机学院',
  course_nature: course.elective ? '选修' : '必修',
  class_count: 1, classes: [{ class_id: `demo-class-${index}`, course_code: course.code,
    course_name: course.name, credit: course.credit, teaching_class_type: course.elective ? 'XGKC' : 'FAKC',
    teacher: ['王老师', '赵老师', '周老师'][index % 3], location: `教学楼 ${201 + index}`, capacity: 50, selected_count: 24 + index * 3,
    schedules: [{ weekday: index % 5 + 1, start_section: 3, end_section: 4, weeks: [[1, 5, 9], [9, 11], [1, 11]][index % 3], location: `教学楼 ${201 + index}` }],
  }] }));
const planGroup = { group_id: 'demo-electives', name: '秋季通识选修', target_count: 1 };
const selectionPlan = groups.slice(3).map(group => ({ ...group.classes[0], plan_group_id: planGroup.group_id }));

const previewSelectionPlan = ({ term_code, meetings = [] }) => {
  const available = term_code === personal.term_code;
  const baseline = available ? personal.courses : [];
  const results = meetings.map(candidate => {
    const known = candidate.weeks?.length && candidate.weekday && candidate.start_section && candidate.end_section;
    const matches = known ? [...baseline, ...meetings].flatMap(other => {
      if (other === candidate || (candidate.course_code && other.course_code === candidate.course_code)
        || candidate.weekday !== other.weekday || !(candidate.start_section <= other.end_section
          && candidate.end_section >= other.start_section)) return [];
      const overlap = candidate.weeks.filter(week => other.weeks?.includes(week));
      return overlap.length ? [{ baseline_meeting_id: other.id || other.candidate_id, baseline_course_name: other.course_name,
        source: baseline.includes(other) ? 'personal_timetable' : 'selection_plan', status: 'conflict', reason: 'section_overlap',
        overlapping_weeks: overlap, weekday: other.weekday, start_section: other.start_section, end_section: other.end_section }] : [];
    }) : [];
    return { candidate_id: candidate.source_id || candidate.candidate_id, candidate_meeting_id: candidate.candidate_id,
      status: matches.length ? 'conflict' : available && known ? 'clear' : 'unknown', matches };
  });
  return { term_code, baseline_available: available, baseline_stale: !available, results };
};

const auth = { is_logged_in: true, current_user: 'ONLINE-DEMO', network_mode: 'direct' };
const demoSessionKey = 'neu_pages_demo_session';
const demoAuthSnapshot = () => (
  typeof window !== 'undefined' && window.sessionStorage.getItem(demoSessionKey) === '1'
    ? auth
    : { ...auth, is_logged_in: false, current_user: null }
);
const runtime = { profile: 'demo' };
const scoresResult = { scores, total_courses: scores.length, source: 'local', calculated_gpa: 4.04,
  overall_gpa: 4.02, official_major_rank: 18, gpa_policy: gpaPolicy, cache: { revision: 'demo-scores', is_stale: false } };
const scoreDetail = (params = {}) => {
  const score = scores.find(item => item.code === params.course_code && item.term === params.term);
  if (!score) return null;
  return { detail: {
    score: score.score, grade_point: score.gpa.toFixed(2), pass: score.is_passed,
    item_scores: [
      { code: 'final', name: score.exam_type === '考查' ? '课程项目' : '期末考试', value: score.score_value - 2, pass: true },
      { code: 'lab', name: '实践作业', value: score.score_value + 3, pass: true },
      { code: 'class', name: '平时表现', value: score.score_value + 3, pass: true },
    ],
  } };
};
const cacheEvents = { events: [], cursor: '' };
const metadata = courses.map(course => ({ course_code: course.code, grading_scale: '百分制',
  assessment_method: course.elective ? '考查' : '考试', status: 'success', needs_sync: false }));
const festivalStatus = { network_mode: 'follow', effective_network_mode: 'direct',
  primary_authenticated: true, service_authenticated: true, service_auth_state: 'authenticated' };
const festivalResult = { available: true, source: 'remote', activities, total: activities.length, warnings: [] };
const festivalSnapshot = { ...festivalResult, source: 'local', cache: { revision: 'demo-festivals', is_stale: false } };
let festivalCache = festivalSnapshot;
const outlineFields = [
  { key: 'KKDWDM', label: '开课单位', enabled: true, options: [
    { label: '计算机科学与工程学院', value: 'cs' }, { label: '创新创业学院', value: 'innovation' },
  ] },
  { key: 'KCCCDM', label: '课程层次', enabled: true, options: [{ label: '本科', value: 'undergrad' }] },
  { key: 'KCJBDM', label: '课程级别', enabled: true, options: [
    { label: '专业基础', value: 'core' }, { label: '通识选修', value: 'elective' },
  ] },
];

const matchesRange = (range, value) => !range?.length || (value >= range[0] && value <= range[1]);
const outlineSearch = ({ keyword = '', filters = {}, page = 1, page_size = 20 } = {}) => {
  const query = keyword.trim().toLowerCase();
  const items = outlineItems.filter((item, index) => {
    const elective = courses[index].elective;
    return `${item.course_code} ${item.course_name}`.toLowerCase().includes(query)
      && (!filters.KKDWDM || filters.KKDWDM === (elective ? 'innovation' : 'cs'))
      && (!filters.KCCCDM || filters.KCCCDM === 'undergrad')
      && (!filters.KCJBDM || filters.KCJBDM === (elective ? 'elective' : 'core'))
      && matchesRange(filters.XF, item.credits) && matchesRange(filters.XS, item.hours);
  });
  return { items: items.slice((page - 1) * page_size, page * page_size), total: items.length, page, page_size };
};

const outlineOverview = ({ course_code } = {}) => {
  const index = courses.findIndex(course => course.code === course_code);
  if (index < 0) return null;
  const course = courses[index];
  return { ...outlineItems[index], assessment_method: course.elective ? '考查' : '考试', grading_scale: '百分制',
    course_nature: course.elective ? '选修' : '必修', applicable_majors: '计算机科学与技术、软件工程',
    textbooks: index === 0 ? ['数据结构（C 语言版）', '算法设计与分析'] : [`${course.name}课程讲义（演示）`],
    introduction: index === 0
      ? '从线性表、树和图入手学习数据的组织方式，掌握查找、排序和图算法，并通过上机实验比较时间与空间开销。课程以校园路线规划和文本检索为例，训练将实际需求转换为数据模型的能力。'
      : `以案例讨论、课堂练习和阶段项目理解${course.name}的核心知识，并训练文献阅读与实践能力。` };
};

const personalForTerm = ({ term_code } = {}) => term_code && term_code !== term.code
  ? { ...personal, term_code, weeks: [], courses: [] }
  : personal;
const timetableTargets = {
  class: [{ id: 'class-2501', name: '计算机科学与技术 2501 班' }],
  teacher: scheduleProfiles.map(([, teacher], index) => ({ id: `teacher-${index}`, name: teacher })),
  room: [...new Set(schedules.map(entry => entry[4]))].map((name, index) => {
    const building = name.split(' ')[0];
    const floor = name.match(/(\d)\d{2}$/)[1];
    const type = building === '信息楼' ? '多媒体教室' : '实验室';
    return { id: `room-${index}`, name,
      details: { campus: '南湖校区', building, floor: `${floor}层`, type, capacity: 48 + index * 4 },
      filter_values: { campus: '00', building, floor, room_type: type, has_schedule: 'yes' } };
  }),
};
const timetableContext = ({ mode = 'personal', target_id = '', term_code } = {}) => ({
  ...personalForTerm({ term_code }), mode, target_id,
});
const timetableSchedule = request => {
  const { mode, target_id, week, campus_code } = request;
  const payload = timetableContext(request);
  const target = timetableTargets[mode]?.find(item => item.id === target_id);
  const items = payload.courses.filter(course => (
    (mode === 'personal' || mode === 'class' || (mode === 'teacher' && course.teachers.includes(target?.name))
      || (mode === 'room' && course.location === target?.name))
    && (!week || course.weeks.includes(week))
  ));
  return { ...payload, courses: items, week: week || null, campus_code };
};
const matchingTargets = ({ mode, keyword = '', filters = {} }) => (timetableTargets[mode] || []).filter(target => (
  (target.name.includes(keyword.trim()) || target.id.includes(keyword.trim()))
  && Object.entries(filters).every(([key, value]) => !value || ['min_capacity', 'max_capacity'].includes(key)
    || target.filter_values?.[key] === value)
  && (!filters.min_capacity || target.details?.capacity >= filters.min_capacity)
  && (!filters.max_capacity || target.details?.capacity <= filters.max_capacity)
));
const searchTimetableTargets = ({ page = 1, page_size = 50, ...query } = {}) => {
  const items = matchingTargets(query);
  return { items: items.slice((page - 1) * page_size, page * page_size), total: items.length, page };
};
const timetableFilterOptions = ({ mode, keys = [], filters } = {}) => {
  const targets = matchingTargets({ mode, filters });
  const fields = keys.length ? keys : [...new Set(targets.flatMap(target => Object.keys(target.filter_values || {})))];
  const options = Object.fromEntries(fields.map(key => {
    const values = new Map(targets.filter(target => target.filter_values?.[key])
      .map(target => [target.filter_values[key], target.details[key === 'room_type' ? 'type' : key] || target.filter_values[key]]));
    return [key, [...values].map(([value, label]) => ({ value, label }))];
  }));
  return { options, relations: targets.map(target => target.filter_values).filter(Boolean) };
};
const saveAgenda = ({ events, moves } = {}, params) => {
  if (params?.term_code !== term.code) return { revision: 1, events: [], moves: [] };
  Object.assign(agenda, { events, moves, revision: agenda.revision + 1 });
  return agenda;
};
const roomIsFree = (room, slots) => slots.reduce((matches, slot, index) => {
  const free = !personal.courses.some(course => course.location === room.name
    && course.weekday % 7 >= (slot.weekday_start ?? slot.weekday ?? 7) % 7
    && course.weekday % 7 <= (slot.weekday_end ?? slot.weekday ?? 6) % 7
    && course.weeks.some(week => week >= (slot.week_start ?? slot.week ?? 1) && week <= (slot.week_end ?? slot.week ?? 30))
    && course.start_section <= slot.end_section && course.end_section >= slot.start_section);
  return index && slot.joiner === 'or' ? matches || free : matches && free;
}, true);
const officialRoomAvailability = ({ date, start_section, end_section, ...query }) => {
  const week = personal.weeks.find(entry => entry.start_date <= date && date <= entry.end_date)?.number;
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
  const items = matchingTargets({ ...query, mode: 'room' });
  return { source: 'official', items: week && query.term_code === term.code
    ? items.filter(room => roomIsFree(room, [{ week, weekday, start_section, end_section }])) : [] };
};
const scanRoomAvailability = ({ slots = [], cursor = 0, ...query }) => {
  const rooms = matchingTargets({ ...query, mode: 'room' });
  const room = rooms[cursor];
  return { items: room && query.term_code === term.code && roomIsFree(room, slots) ? [room] : [],
    cursor: cursor + 1, scanned: room ? 1 : 0, candidate_total: rooms.length,
    complete: cursor + 1 >= rooms.length, scanned_room_ids: room ? [room.id] : [] };
};
const catalogSearch = ({ keyword = '' } = {}) => {
  const query = keyword.trim().toLowerCase();
  const matches = groups.filter(group => `${group.course_code} ${group.course_name}`.toLowerCase().includes(query));
  return { groups: matches, total: matches.length, cache_hit: true, scope: 'ALL' };
};
const loginDemo = ({ username, password } = {}) => {
  if (username !== 'demo' || password !== 'demo2026') {
    return { success: false, message: '演示账号或密码不正确' };
  }
  if (typeof window !== 'undefined') window.sessionStorage.setItem(demoSessionKey, '1');
  return { success: true, username: auth.current_user };
};
const automationDefaults = {
  batch_code: batch.code, mail_enabled: false, notify_round_report: false, notify_grab_result: true, notify_grab_attention: true,
  notify_weight_attention: false, notify_pinned_weight: false,
  smtp_configured: false, smtp_status: '演示设置仅在当前页面生效，邮件发送已关闭。',
};
const templates = { grab: { ...automationDefaults }, weight: { ...automationDefaults } };
const supplementBases = { supplement: 'grab', weight_supplement: 'weight' };
const template = profile => {
  const base = templates[supplementBases[profile]];
  return base ? { ...(templates[profile] || base), defaults: base, profile, inherited: !templates[profile] } : templates[profile];
};
let override;
const roundSettings = () => ({ ...templates.grab, ...override, profile: 'grab', defaults: templates.grab, inherited: !override });
const unavailableOperations = new Set([
  'POST /api/webvpn/qr/start',
  'POST /api/experiment-courses/select', 'POST /api/experiment-courses/deselect',
  'POST /api/research-training/enroll', 'POST /api/research-training/cancel',
  'POST /api/course-selection/jwxk/courses/select', 'POST /api/course-selection/jwxk/courses/deselect',
  'POST /api/course-selection/official-withdrawal/deselect',
  'POST /api/export/festival-activities/certificates/archive',
  'POST /api/export/festival-activities/certificates/single',
  'PUT /api/system-settings/mail', 'POST /api/system-settings/mail/test',
]);

const responses = new Map(Object.entries({
  ...createFeatureFixtures({ term, terms: [term, spring, autumn], courses, date: offset => isoWeekDate(10, offset) }),
  'GET /api/access/status': { required: false, authenticated: true },
  'GET /api/client/bootstrap': () => {
    const snapshot = demoAuthSnapshot();
    return { schema_version: 1, auth: snapshot, runtime, timetable: snapshot.is_logged_in ? timetable : null };
  },
  'GET /api/client/updates': () => ({ schema_version: 1, auth: demoAuthSnapshot(), cache: cacheEvents, pending_auth: null }),
  'GET /api/health': runtime,
  'GET /api/status': demoAuthSnapshot,
  'POST /api/login': loginDemo,
  'POST /api/webvpn/password/start': values => {
    const result = loginDemo(values);
    return result.success ? { ...result, status: 'authenticated' } : result;
  },
  'POST /api/logout': () => {
    if (typeof window !== 'undefined') window.sessionStorage.removeItem(demoSessionKey);
    return { success: true };
  },
  'GET /api/auth/pending': {},
  'GET /api/offline/status': { available: false },
  'GET /api/plugins': {
    host_api: 1, can_manage: false,
    plugins: [{ id: 'festival-activities', version: '1.0.0', enabled: true, stylesheet: 'index.css',
      export_tool: { title: '四节活动', description: '查看参加记录、按日期批量导出证书', offline_resource: 'festival-activities' } }],
  },
  'GET /api/cache/events': cacheEvents,
  'GET /api/user/avatar/cache': null,
  'GET /api/user/avatar': null,
  'GET /api/system-messages/cache': { messages: [] },
  'POST /api/cache/refresh/avatar': { status: 'fresh' },
  'POST /api/cache/refresh/scores': { status: 'fresh' },
  'POST /api/cache/refresh/academic-report': { status: 'fresh' },
  'POST /api/cache/refresh/system-messages': { status: 'fresh' },
  'POST /api/export/festival-activities/cache/refresh': () => {
    festivalCache = festivalSnapshot;
    return { status: 'fresh' };
  },
  'GET /api/scores': scoresResult,
  'GET /api/scores/cache': scoresResult,
  'GET /api/scores/details/cache': (_body, params) => scoreDetail(params),
  'POST /api/scores/refresh': scoresResult,
  'GET /api/gpa-policy': gpaPolicy,
  'GET /api/academic-report': report,
  'GET /api/academic-report/cache': report,
  'GET /api/academic-report/summary': report.credit_summary,
  'POST /api/academic-report/refresh': report,
  'POST /api/course-outlines/metadata/read': ({ course_codes = [] } = {}) => ({
    items: metadata.filter(item => course_codes.includes(item.course_code)),
  }),
  'GET /api/course-outlines/search-schema': { fields: outlineFields },
  'POST /api/course-outlines/search': outlineSearch,
  'POST /api/course-outlines/detail/overview': outlineOverview,
  'POST /api/course-outlines/detail/sections': ({ group, course_code } = {}) => ({
    sections: course_code === 'DEMO101' && Object.hasOwn(outlineSections, group)
      ? outlineSections[group] : [],
  }),
  'GET /api/export/festival-activities/status': festivalStatus,
  'GET /api/export/festival-activities': festivalResult,
  'GET /api/export/festival-activities/cache': () => festivalCache,
  'DELETE /api/export/festival-activities/cache': () => {
    festivalCache = { available: false, activities: [] };
    return { success: true };
  },
  'GET /api/timetable/terms': timetable,
  'GET /api/timetable/bootstrap': timetable,
  'GET /api/timetable/personal': (_body, params) => personalForTerm(params),
  'GET /api/timetable/agenda': (_body, params) => params?.term_code === term.code
    ? agenda : { revision: 1, events: [], moves: [] },
  'PUT /api/timetable/agenda': saveAgenda,
  'POST /api/timetable/targets/search': searchTimetableTargets,
  'POST /api/timetable/targets/filter-options': timetableFilterOptions,
  'POST /api/timetable/context': timetableContext,
  'POST /api/timetable/schedule': timetableSchedule,
  'POST /api/timetable/rooms/official-availability': officialRoomAvailability,
  'POST /api/timetable/rooms/availability': scanRoomAvailability,
  'POST /api/timetable/sync': { jobs: [] },
  'GET /api/course-selection/official-withdrawal': { term_code: term.code, entry_available: false,
    entry_status: 'closed', courses: [], penalty_rules: {} },
  'GET /api/course-selection/jwxk/status': { batches: [batch], ...festivalStatus },
  'GET /api/course-selection/jwxk/catalog/archives': { archives: [] },
  'POST /api/course-selection/jwxk/automation/impact': [],
  'GET /api/course-selection/jwxk/automation/tasks': { tasks: [] },
  ...Object.fromEntries([...Object.keys(templates), ...Object.keys(supplementBases)].flatMap(profile => [
    ['GET /api/course-selection/jwxk/automation-defaults/' + profile, () => template(profile)],
    ['PUT /api/course-selection/jwxk/automation-defaults/' + profile, settings => { templates[profile] = settings; return template(profile); }],
    ...(supplementBases[profile] ? [['DELETE /api/course-selection/jwxk/automation-defaults/' + profile, () => { delete templates[profile]; return template(profile); }]] : []),
  ])),
  'GET /api/course-selection/jwxk/batches/demo/automation-settings': roundSettings,
  'PUT /api/course-selection/jwxk/batches/demo/automation-settings': settings => { override = settings; return roundSettings(); },
  'DELETE /api/course-selection/jwxk/batches/demo/automation-settings': () => { override = undefined; return roundSettings(); },
  'POST /api/course-selection/jwxk/plan/read': { batch, batch_code: batch.code, items: selectionPlan, groups: [planGroup], experiment_selections: {} },
  'POST /api/course-selection/jwxk/plan/preview': previewSelectionPlan,
  'POST /api/course-selection/jwxk/selected': { selected: [], volunteered: [] },
  'POST /api/course-selection/jwxk/catalog/search': catalogSearch,
  'POST /api/course-selection/jwxk/catalog/filter-options': {
    course_natures: ['必修', '选修'].map(value => ({ value, label: value })),
    departments: [{ value: '计算机学院', label: '计算机学院' }],
  },
  'POST /api/course-selection/jwxk/catalog/eligibility': ({ class_ids = [] } = {}) => ({
    results: class_ids.map(class_id => ({ class_id, status: 'unavailable', reason: '模拟选课轮次已结束' })),
  }),
}));

export function getDemoResponse(method = '', path, data, params) {
  const key = `${method.toUpperCase()} ${path}`;
  if (unavailableOperations.has(key)) {
    return { status: 403, data: { detail: '此操作需要实际服务，仅可在安装版中使用。' } };
  }
  if (!responses.has(key)) return null;
  const response = responses.get(key);
  const body = typeof response === 'function' ? response(data ?? undefined, params) : response;
  return { status: body == null ? 204 : 200, data: structuredClone(body) };
}
