import {
  isJournalCountOnlyUpdate,
  summarizeAcademicReportUpdate,
  summarizeAcademicReportSnapshot,
  summarizeResearchTrainingUpdate,
  summarizeScoreUpdate,
  summarizeTimetableUpdate,
} from './resourceUpdateSummary';

const weeklyLecture = {
  course_code: 'EX01', teaching_class_id: 'class-a', course_name: '示例课程',
  weekday: 4, start_section: 1, end_section: 2, weeks: [15, 16, 17], location: '实验楼 201',
};

test('a single-week room change survives splitting, merging and regenerated meeting IDs', () => {
  const original = { courses: [{ ...weeklyLecture, meeting_id: 'combined' }] };
  const split = { courses: [
    { ...weeklyLecture, meeting_id: 'new', weeks: [17], location: '实验楼 305' },
    { ...weeklyLecture, meeting_id: 'old', weeks: [15, 16] },
  ] };
  expect(summarizeTimetableUpdate(original, split)).toEqual([
    '示例课程（第17周 周四 第1–2节）：地点 实验楼 201 → 实验楼 305',
  ]);
  expect(summarizeTimetableUpdate(split, original)).toEqual([
    '示例课程（第17周 周四 第1–2节）：地点 实验楼 305 → 实验楼 201',
  ]);
  split.courses[0].location = weeklyLecture.location;
  expect(summarizeTimetableUpdate(original, split)).toEqual([]);
});

test('分段课次合为一条不触发变更，后续只报告实际变动的那一周', () => {
  const parts = [
    { weeks: [15, 16], location: '实验楼 201' }, { weeks: [17], location: '实验楼 305' },
  ];
  const before = { courses: parts.map(part => ({ ...weeklyLecture, ...part })) };
  const current = { courses: [{ ...weeklyLecture, location: '实验楼 201 / 实验楼 305', week_arrangements: parts }] };
  expect(summarizeTimetableUpdate(before, current)).toEqual([]);
  expect(summarizeTimetableUpdate({ courses: [weeklyLecture] }, current)).toEqual([
    '示例课程（第17周 周四 第1–2节）：地点 实验楼 201 → 实验楼 305',
  ]);
});

test('补全空班级和课程性质时静默，已知的班级变动仍会报告', () => {
  const missing = { courses: [{ ...weeklyLecture, classes: [], course_nature: '' }] };
  const current = { courses: [{ ...weeklyLecture, classes: ['示例一班'], course_nature: '必修' }] };
  expect(summarizeTimetableUpdate(missing, current)).toEqual([]);
  expect(summarizeTimetableUpdate(current, missing)).toEqual([]);
  const updated = { courses: [{ ...weeklyLecture, classes: ['示例二班'], course_nature: '必修' }] };
  expect(summarizeTimetableUpdate(current, updated).join('')).toContain('上课班级 示例一班 → 示例二班');
});

test('a missing week is reported as an unmatched arrangement without claiming a cancellation', () => {
  expect(summarizeTimetableUpdate(
    { courses: [weeklyLecture] }, { courses: [{ ...weeklyLecture, weeks: [15, 16] }] },
  )).toEqual(['示例课程（第17周 周四 第1–2节）：新课表暂未列出原安排（实验楼 201）']);
});

test('multiple slots in the same class are matched by week and sections even when reordered', () => {
  const afternoon = { ...weeklyLecture, start_section: 5, end_section: 6, location: '教室甲' };
  expect(summarizeTimetableUpdate(
    { courses: [weeklyLecture, afternoon] },
    { courses: [{ ...afternoon, location: '教室乙' }, weeklyLecture] },
  )).toEqual(['示例课程（第15–17周 周四 第5–6节）：地点 教室甲 → 教室乙']);
});

test('timetable summary ignores color, IDs, object key order and collection order', () => {
  const before = { courses: [{
    id: 'old', meeting_id: 'old-m', course_code: 'C1', course_name: '课程甲',
    color: '#112233', weeks: [1, 2], teachers: ['甲', '乙'],
  }] };
  const after = { courses: [{
    ...before.courses[0], id: 'new', meeting_id: 'new-m', color: '#445566',
    weeks: [2, 1], teachers: ['乙', '甲'],
  }] };
  expect(summarizeTimetableUpdate(before, after)).toEqual([]);
});

test('timetable summary describes a status or assessment change explicitly', () => {
  const course = { id: 'a', course_code: 'A1', course_name: '课程甲', preselected: true, assessment_type: '考试' };
  const confirmed = { courses: [{ ...course, preselected: false }] };
  expect(summarizeTimetableUpdate({ courses: [course] }, confirmed, confirmed, true)).toEqual([]);
  expect(summarizeTimetableUpdate({ courses: [course] }, { courses: [] }, { courses: [] }, true).join('')).not.toContain('未选中');
  expect(summarizeTimetableUpdate(
    { courses: [course] },
    { courses: [{ ...course, preselected: false, assessment_type: '考查' }] },
  )).toEqual(['课程甲：已选中（预选转确认），考核方式 考试 → 考查']);
});

test('预选课消失需排除课次移出当前视图、换班和转为未排课', () => {
  const course = { course_code: 'N', course_name: '课程甲', weeks: [1, 2], preselected: true };
  const removed = full => summarizeTimetableUpdate({ courses: [course] }, { courses: [] }, full).join('');
  expect(removed({ courses: [] })).toContain('可能未选中');
  expect(removed({ courses: [{ ...course, weeks: [4], teaching_class_id: 'B' }] })).not.toContain('未选中');
  expect(removed({ courses: [], unscheduled: [course] })).not.toContain('未选中');
  expect(removed({ courses: [], practices: [course] })).not.toContain('未选中');
  expect(removed({ courses: [], term_code: 'other' })).not.toContain('未选中');
  expect(summarizeTimetableUpdate({ unscheduled: [course] }, { courses: [{ ...course, preselected: false }] }).join('')).toContain('已选中');
  expect(summarizeTimetableUpdate({ practices: [course] }, { courses: [] }).join('')).toContain('可能未选中');
  expect(summarizeTimetableUpdate({ courses: [course] }, { courses: [{ ...course, preselected: undefined }] })).toEqual([]);
});

test('timetable update reports changed meetings and non-meeting arrangements', () => {
  const before = {
    courses: [
      { id: 'a', course_name: '课程甲', location: '旧教室', weeks: [1, 2], start_section: 1 },
      { id: 'b', course_name: '课程乙', location: '旧楼' },
    ],
    practices: [],
  };
  const after = {
    courses: [
      { id: 'a', course_name: '课程甲', location: '新教室', weeks: [1, 2], start_section: 1 },
      { id: 'c', course_name: '课程丙' },
    ],
    practices: [{ course_name: '实习' }],
  };
  expect(summarizeTimetableUpdate(before, after)).toEqual([
    '新增课程：课程丙',
    '移除课程：课程乙',
    '课程甲（第1–2周）：地点 旧教室 → 新教室',
    '集中实践安排发生变化',
  ]);
});

test('timetable update ignores an optional field disappearing from the official response', () => {
  const before = { courses: [{ id: 'a', course_code: 'A1', course_name: '课程甲', course_nature: '选修', location: 'A101' }] };
  const after = { courses: [{ id: 'a', course_code: 'A1', course_name: '课程甲', course_nature: '', location: 'A101' }] };
  expect(summarizeTimetableUpdate(before, after)).toEqual([]);
});

test('timetable update does not pretend a changed calendar or section definition is a new course', () => {
  expect(summarizeTimetableUpdate(
    { courses: [], weeks: [{ number: 1 }] },
    { courses: [], weeks: [{ number: 1 }, { number: 2 }] },
  )).toEqual(['校区、教学周或节次配置发生变化']);
});

test('a unique course whose generated ID changed with its section is reported as rescheduled', () => {
  expect(summarizeTimetableUpdate(
    { courses: [{ id: 'old-digest', course_code: 'A1', course_name: '课程甲', start_section: 1 }] },
    { courses: [{ id: 'new-digest', course_code: 'A1', course_name: '课程甲', start_section: 3 }] },
  )).toEqual(['课程甲：开始节次 1 → 3']);
});

test('score update summary includes course and GPA changes', () => {
  const before = {
    overall_gpa: 3.5,
    scores: [
      { code: 'A1', term: '2025-2026-1', name: '课程甲', score: '80', gpa: 3.0 },
    ],
  };
  const after = {
    overall_gpa: 3.8,
    scores: [
      { code: 'A1', term: '2025-2026-1', name: '课程甲', score: '85', gpa: 3.5 },
      { code: 'A2', term: '2025-2026-1', name: '课程乙', score: '90', gpa: 4.0 },
    ],
  };

  expect(summarizeScoreUpdate(before, after)).toEqual([
    '新增课程：课程乙',
    '课程甲：成绩 80 → 85，绩点 3 → 3.5',
    '总 GPA：3.5 → 3.8',
  ]);
});

test('score update summary identifies an official rank change without any course changes', () => {
  expect(summarizeScoreUpdate({ official_major_rank: 42 }, { official_major_rank: 37 }))
    .toEqual(['本专业绩点排名：第 42 名 → 第 37 名']);
  expect(summarizeScoreUpdate({}, { official_major_rank: 37 }))
    .toEqual(['本专业绩点排名：暂无 → 第 37 名']);
});

test('score update summary preserves legacy and duplicate course rows', () => {
  const before = { scores: [
    { name: '旧数据甲', term: '2024-2025-1', credit: 2, score: '70' },
    { name: '旧数据乙', term: '2024-2025-1', credit: 2, score: '80' },
    { code: 'DUP', term: '2024-2025-1', name: '重复一', score: '60' },
    { code: 'DUP', term: '2024-2025-1', name: '重复二', score: '61' },
  ] };
  const after = { scores: [
    { name: '旧数据甲', term: '2024-2025-1', credit: 2, score: '70' },
    { name: '旧数据乙', term: '2024-2025-1', credit: 2, score: '81' },
    { code: 'DUP', term: '2024-2025-1', name: '重复一', score: '60' },
    { code: 'DUP', term: '2024-2025-1', name: '重复二', score: '62' },
  ] };

  expect(summarizeScoreUpdate(before, after)).toEqual([
    '旧数据乙：成绩 80 → 81',
    '重复二：成绩 61 → 62',
  ]);
});

test('academic report summary includes credit and course status changes', () => {
  const before = {
    credit_summary: { total_passed: 20, total_remaining: 10 },
    categories: [{
      courses: [{
        course_code: 'A1', term_code: '2025-2026-1', course_name: '课程甲',
        is_passed: false, score: '58',
      }],
    }],
  };
  const after = {
    credit_summary: { total_passed: 22, total_remaining: 8 },
    categories: [{
      courses: [{
        course_code: 'A1', term_code: '2025-2026-1', course_name: '课程甲',
        is_passed: true, score: '85',
      }],
    }],
  };

  expect(summarizeAcademicReportUpdate(before, after)).toEqual([
    '已修学分：20 → 22',
    '待修学分：10 → 8',
    '课程甲：通过状态 未通过 → 已通过，成绩 58 → 85',
  ]);
});

test('academic report snapshot is honest when the old baseline is unavailable', () => {
  const items = summarizeAcademicReportSnapshot({
    credit_summary: { total_required: 160, total_passed: 80 },
    categories: [{ courses: [
      { course_code: 'A1', term_code: '2025-2026-1', course_name: '课程甲' },
    ] }],
  });
  expect(items).toContain('最新版包含 1 门计划课程');
  expect(items).toContain('旧基线未保留完整内容，无法逐门对比');
  expect(items.some(item => item.includes('新增'))).toBe(false);
});

test('academic report summary falls back to category requirement changes', () => {
  expect(summarizeAcademicReportUpdate(
    { categories: [{ name: '旧类别' }] },
    { categories: [{ name: '新类别' }] },
  )).toEqual(['培养计划的类别结构、培养要求或其他内容发生变化']);
});

test('academic report summary ignores category and course ordering changes', () => {
  const before = {
    categories: [
      { wid: 'b', name: '乙', courses: [{ course_code: 'B', course_name: '乙课' }], children: [] },
      { wid: 'a', name: '甲', courses: [{ course_code: 'A', course_name: '甲课' }], children: [] },
    ],
  };
  const after = {
    categories: [
      { wid: 'a', name: '甲', courses: [{ course_code: 'A', course_name: '甲课' }], children: [] },
      { wid: 'b', name: '乙', courses: [{ course_code: 'B', course_name: '乙课' }], children: [] },
    ],
  };
  expect(summarizeAcademicReportUpdate(before, after)).toEqual([]);
});

test('journal counters update quietly without hiding other changes to the research snapshot', () => {
  const topic = { record_id: 'r', advisor_name: '指导教师', journal_count: 2 };
  const before = {
    available: true, batch: { batch_id: '1' }, eligibility: { available: true },
    topics: [{ topic_id: 'A' }, { topic_id: 'B' }], confirmed_topics: [topic],
  };
  const row = { ...topic, journal_count: 3 };
  const after = { ...before, topics: [...before.topics].reverse(), confirmed_topics: [row], revision: 'next' };
  expect(isJournalCountOnlyUpdate(before, after)).toBe(true);
  for (const patch of [
    { batch: { batch_id: '2' } }, { eligibility: { available: false } }, { topics: [] },
    { confirmed_topics: [{ ...row, score: '优秀' }] }, { confirmed_topics: [{ ...row, has_attachment: true }] },
    { confirmed_topics: null }, { confirmed_topics: [{ ...row, advisor_name: '新导师' }] },
  ]) expect(isJournalCountOnlyUpdate(before, { ...after, ...patch })).toBe(false);
});

test('research training summary compares displayed and available snapshots', () => {
  const before = {
    batch: { batch_id: '1' },
    eligibility: { allowed: false },
    topics: [{ topic_id: 'A', title: '旧标题' }],
    confirmed_topics: [],
  };
  const after = {
    batch: { batch_id: '1' },
    eligibility: { allowed: true },
    topics: [
      { topic_id: 'A', title: '新标题' },
      { topic_id: 'B', title: '新增课题' },
    ],
    confirmed_topics: [{ topic_id: 'A' }],
  };

  expect(summarizeResearchTrainingUpdate(before, after)).toEqual([
    '新增 1 个课题',
    '1 个课题信息有变化',
    '报名资格发生变化',
    '已确认课题状态发生变化',
  ]);
});
