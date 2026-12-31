import { gpaCourseGradingScale, isGpaCoursePending, selectGpaBusinessColumnKeys, simulationGpaChanged } from './GPACalculator';
import { displayedImpact, gpaImpactColumn } from './scoreTableColumns';

jest.mock('../services/api', () => ({}));

test('空绩点和零分双向编辑均标记为模拟修改', () => {
  expect(simulationGpaChanged(null, 0)).toBe(true);
  expect(simulationGpaChanged('0.00', '')).toBe(true);
  expect(simulationGpaChanged('0.00', 0)).toBe(false);
  expect(simulationGpaChanged(undefined, ' ')).toBe(false);
});

test('GPA 业务列严格跟随成绩页的可见状态与顺序', () => {
  const scoreColumns = [
    { key: 'term_display', visible: true },
    { key: 'name', visible: true },
    { key: 'grading_scale', visible: false },
    { key: 'exam_type', visible: true },
  ];

  expect(selectGpaBusinessColumnKeys(scoreColumns, [
    'name', 'term_display', 'grading_scale', 'exam_type',
  ])).toEqual(['term_display', 'name', 'exam_type']);
});

test('GPA 不把来源和操作混入成绩页业务列映射', () => {
  expect(selectGpaBusinessColumnKeys([
    { key: 'name', visible: true },
    { key: 'source', visible: true },
    { key: 'action', visible: true },
  ], ['name'])).toEqual(['name']);
});

test('GPA 模拟器不显示成绩列，即使成绩明细启用了该列', () => {
  expect(selectGpaBusinessColumnKeys([
    { key: 'credit', visible: true }, { key: 'score', visible: true }, { key: 'gpa', visible: true },
  ], ['credit', 'score', 'gpa'])).toEqual(['credit', 'gpa']);
});

test('培养计划课程的成绩分制优先使用导入快照并兼容元数据补全', () => {
  expect(gpaCourseGradingScale({ code: 'A100', gradingScale: '等级制' }, {
    A100: { grading_scale: '百分制' },
  })).toBe('等级制');
  expect(gpaCourseGradingScale({ code: 'A100' }, {
    A100: { grading_scale: '百分制' },
  })).toBe('百分制');
  expect(gpaCourseGradingScale({ code: 'A200' }, {})).toBe('分制待定');
});

test('待输入课程必须同时填写有效学分和绩点', () => {
  expect(isGpaCoursePending({ credit: 2, gpa: null })).toBe(true);
  expect(isGpaCoursePending({ credit: 0, gpa: 3.5 })).toBe(true);
  expect(isGpaCoursePending({ credit: 2, gpa: 0 })).toBe(false);
  expect(isGpaCoursePending({ credit: 2, gpa: 3.5 })).toBe(false);
});

test.each(['mean_adjust_delta', 'exclude_delta'])('%s 的范围匹配显示精度，缺失值不当成零', key => {
  const { onFilter, sorter } = gpaImpactColumn(key);
  const zero = JSON.stringify({ min: 0, max: 0 });
  expect(onFilter(zero, { [key]: -0.000001 })).toBe(true);
  expect(onFilter(zero, { [key]: null })).toBe(false);
  expect(onFilter(JSON.stringify({ min: 0.96, max: 0.96 }), { [key]: 0.9600000000000002 })).toBe(true);
  expect(displayedImpact(-0.00005)).toBe(-0.0001);
  expect(sorter({ [key]: null }, { [key]: 1 }, 'ascend')).toBeGreaterThan(0);
  expect(sorter({ [key]: null }, { [key]: 1 }, 'descend')).toBeLessThan(0);
});
