export function createFeatureFixtures({ term, terms, courses, date }) {
  const examDates = [date(8), date(10)];
  const exams = [courses[12], courses[13]].map((course, index) => ({
    task_id: `demo-exam-${index}`, course_name: course.name,
    exam_time_description: `${examDates[index]} 09:00–11:00`, exam_status: 0,
    exam_place: `信息楼 A${203 + index}`, exam_seat_no: String(12 + index),
    exam_type: '期末考试', teachers: ['林老师', '周老师'][index],
  }));
  const calendar = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//NEU Toolkit//Demo exams//ZH',
    ...exams.flatMap((exam, index) => {
      const examDate = examDates[index].replaceAll('-', '');
      return ['BEGIN:VEVENT', `UID:${exam.task_id}@neu-toolkit.invalid`, `DTSTAMP:${examDate}T000000Z`,
        `DTSTART:${examDate}T010000Z`, `DTEND:${examDate}T030000Z`,
        `SUMMARY:演示考试 ${exam.course_name}`, `LOCATION:${exam.exam_place}`, 'END:VEVENT'];
    }), 'END:VCALENDAR', '',
  ].join('\r\n');

  const experimentCourse = { task_id: 'demo-networks', course_no: courses[13].code,
    course_name: `${courses[13].name}实验`, center_name: '计算机实验中心', credit: 1,
    experiment_hours: 16, selected_count: 1, must_do_count: 2, is_complete: false };
  const selectedProject = { project_code: 'NET-01', project_name: '校园网分段与路由配置',
    must_do: true, is_selected: true, select_status: '实验一班', selected_round_id: 'route-1' };
  const pendingProject = { project_code: 'NET-02', project_name: '网络故障定位与流量分析', must_do: true, is_selected: false };
  const experimentSnapshot = { available: true, term: term.code, cache: { revision: 'demo-experiments', is_stale: false },
    courses: [{ ...experimentCourse, projects: [selectedProject, pendingProject] }],
    selected_results: [{ ...experimentCourse, ...selectedProject, week: '11', day: '五', time: '3-4',
      round_name: '实验一班', location: '网络实验室 208', teacher: '周老师' }] };

  const researchTopics = [
    ['校园步行路线推荐', '无障碍出行与路径规划', '沈老师'],
    ['面向图书馆目录的语义检索', '信息检索与推荐系统', '顾老师'],
    ['教学楼能耗数据可视化', '校园建筑能耗分析', '许老师'],
  ].map(([title, project_name, advisor_name], index) => ({
    topic_id: `demo-topic-${index}`, title, project_name, advisor_name, college: '计算机学院',
    major: '计算机科学与技术', capacity: 4, registered_count: index + 1, can_enroll: false,
    introduction: `以${project_name}为背景，完成数据分析、原型实现与效果评估。`,
    requirements: '具备基础编程能力，每周参加一次小组讨论。',
  }));
  const research = { available: true, cache: { revision: 'demo-research', is_stale: false },
    batch: { batch_id: 'demo-research-batch', name: '秋季科研训练', max_topics: 2, rank_limit_percent: 40, allow_failed_courses: false },
    eligibility: { available: true, major_rank: '18.75', gpa: '4.02' },
    topics: researchTopics, total: researchTopics.length, favorite_topic_ids: [researchTopics[1].topic_id],
    favorite_topics: [researchTopics[1]], confirmed_topics: [] };

  const evaluationCourses = courses.slice(12, 15).map((course, index) => ({
    task_id: 'demo-term-evaluation', xspjid: `demo-eval-${index}`, course_name: course.name,
    department: '计算机学院', teacher_name: ['林老师', '周老师', '许老师'][index],
    course_type_name: '理论课', is_evaluated: index === 2, avg_score: index === 2 ? 96 : null,
  }));
  const level_json = [{ value: 1, mc: '优秀', df: 100 }, { value: 2, mc: '良好', df: 90 },
    { value: 3, mc: '合格', df: 75 }, { value: 4, mc: '有待改进', df: 60 }];
  const evaluationFixtures = Object.fromEntries(evaluationCourses.map(course => [
    `GET /api/evaluation/courses/${course.xspjid}/indicators`, {
      indicators: ['讲解清晰，课堂组织有序', '课程内容与学习目标一致'].map((zbmc, index) => ({
        zbid: `demo-indicator-${index}`, zbmc, evaltype: 1, sfdx: 1, sfbt: 1, weight: 50, fz: 50,
        level_json, ...(course.is_evaluated ? { dfdj: 1, score: 48 } : {}),
      })),
    },
  ]));

  const documents = [
    { name: '成绩单', documents: [{ id: 'transcript-zh', name: '中文成绩单', semester_limit: 3 },
      { id: 'transcript-en', name: '英文成绩单', semester_limit: 3 }] },
    { name: '学籍证明', documents: [{ id: 'enrollment-zh', name: '中文学籍证明', semester_limit: 3 },
      { id: 'enrollment-en', name: '英文学籍证明', semester_limit: 3 }] },
  ];
  let tracking = { enabled: false, interval_minutes: 30, start_hour: 9, end_hour: 21 };
  let lastCheck = null;
  let appearance = { revision: 0, selected: '', templates: [], site_default: 'blue', effective: 'blue' };
  let cache = Object.fromEntries(['scores', 'academic-report', 'research-training', 'experiment-courses']
    .map(resource => [resource, { enabled: true, interval_minutes: 30 }]));
  let recovery = { public_base_url: '', link_ttl_hours: 3 };

  return {
    'GET /api/exams/terms': { current: term.code, terms: terms.map(item => ({
      item_code: item.code, item_name: item.name, selected: Boolean(item.current),
    })) },
    'GET /api/exams': (_body, params) => params?.term_code === term.code
      ? { exams, total: exams.length, upcoming: exams.length } : { exams: [], total: 0 },
    'GET /api/exams/export-ics': () => new Blob([calendar], { type: 'text/calendar' }),
    'GET /api/experiment-courses/cache': experimentSnapshot,
    'GET /api/experiment-courses': experimentSnapshot,
    'POST /api/cache/refresh/experiment-courses': { status: 'fresh' },
    'GET /api/experiment-courses/demo-networks/rounds': { rounds: [{
      round_id: 'net-analysis-1', round_name: '实验二班', teacher: '周老师', location: '网络实验室 208',
      week: '12', day: '五', time: '3-4', capacity: 24, selected_count: 16,
      can_select: false, select_status: '演示班次',
    }] },
    'GET /api/research-training/books': { books: null },
    'GET /api/research-training/cache': () => research,
    'GET /api/research-training': () => research,
    'GET /api/research-training/confirmed': { topics: [] },
    'POST /api/cache/refresh/research-training': { status: 'fresh' },
    ...Object.fromEntries(researchTopics.map(topic => [`GET /api/research-training/topics/${topic.topic_id}`, topic])),
    'POST /api/research-training/favorite': ({ topic_id, favorite } = {}) => {
      const ids = new Set(research.favorite_topic_ids);
      if (favorite) ids.add(topic_id);
      else ids.delete(topic_id);
      research.favorite_topic_ids = [...ids];
      research.favorite_topics = researchTopics.filter(topic => ids.has(topic.topic_id));
      return { favorite_topic_ids: research.favorite_topic_ids, favorite_topics: research.favorite_topics };
    },
    'GET /api/evaluation/tasks': { tasks: [{ task_id: 'demo-term-evaluation', task_name: '秋季课堂教学评价',
      total_count: 3, pending_count: 2, evaluated_count: 1, term: term.code }] },
    'GET /api/evaluation/tasks/demo-term-evaluation/courses': { courses: evaluationCourses },
    ...evaluationFixtures,
    'POST /api/evaluation/submit': { success: false, message: '在线演示仅预览评教，提交请使用安装版。' },
    'GET /api/export/academic-documents': { groups: documents },
    'POST /api/export/academic-documents/generate': ({ document_id } = {}) => {
      const document = documents.flatMap(group => group.documents).find(item => item.id === document_id);
      if (!document) return null;
      const transcript = document.id.startsWith('transcript');
      const rows = courses.filter(course => course.score).slice(0, 5)
        .map(course => `<tr><td>${course.name}</td><td>${course.credit}</td><td>${course.score}</td></tr>`).join('');
      return new Blob([`<!doctype html><meta charset="utf-8"><title>${document.name} · 演示样本</title><h1>${document.name} · 演示样本</h1><p>DEMO SAMPLE · 虚构数据，仅供界面演示</p><p>学生：演示学生 / Demo Student</p><p>专业：计算机科学与技术</p>${transcript ? `<table><thead><tr><th>课程</th><th>学分</th><th>成绩</th></tr></thead><tbody>${rows}</tbody></table>` : '<p>学籍状态：在读（示例）</p>'}`], { type: 'text/html;charset=utf-8' });
    },
    'GET /api/grade-tracking/config': () => tracking,
    'PUT /api/grade-tracking/config': values => ({ config: (tracking = { ...tracking, ...values }) }),
    'PATCH /api/grade-tracking/enabled': ({ enabled } = {}) => ({ config: (tracking = { ...tracking, enabled }) }),
    'GET /api/grade-tracking/status': () => ({ enabled: tracking.enabled, stage: tracking.enabled ? 'monitoring' : 'disabled',
      message: lastCheck ? '模拟检查完成，暂无新成绩' : '可手动检查模拟成绩', last_success_at: lastCheck }),
    'POST /api/grade-tracking/check': () => {
      lastCheck = new Date().toISOString();
      return { success: true };
    },
    'GET /api/runtime/update': { capability: 'none', available: false, current_version: '在线演示' },
    'GET /api/system-settings/cache': () => ({ cache }),
    'PUT /api/system-settings/cache': ({ resources } = {}) => ({ cache: (cache = { ...cache, ...resources }) }),
    'GET /api/system-settings/mail': { enabled: false, smtp_password_configured: false },
    'GET /api/system-settings/auth-recovery': () => recovery,
    'PUT /api/system-settings/auth-recovery': values => ({ config: (recovery = { ...recovery, ...values }) }),
    'GET /api/appearance': () => appearance,
    'PUT /api/appearance': ({ selected, templates }) => (appearance = {
      ...appearance, selected, templates, effective: selected || 'blue', revision: appearance.revision + 1,
    }),
    'GET /api/logs/summary': { categories: {}, total_files: 0, total_size_mb: 0, period_days: 7 },
    'GET /api/logs/files': [],
    'GET /api/logs/content': { entries: [] },
    'GET /api/logs/tail': { entries: [] },
    'GET /api/logs/search': { results: [] },
    'DELETE /api/logs/cleanup': { deleted_count: 0 },
  };
}
