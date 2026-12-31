import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { message, Modal } from 'antd';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import SelectionAutomationTask, { bidEstimate, bidModel } from './SelectionAutomationTask';
import CourseSelectionWorkspacePage, {
  clearExperimentSelectionsForClasses, scheduleOverlayForCourse,
  filterCatalogGroupsByOnlineMode, taskRefreshDelay, isHumanitiesElectiveSelectionBatch,
  selectionRecordsFromResponse, taskStartActionLabel,
} from './CourseSelectionWorkspacePage';
import { useCachedResource } from '../resources/ResourceStore';
import {
  checkJwxkCatalogEligibility, deselectJwxkCourse, getJwxkCatalogFilterOptions, getJwxkSelected, getJwxkStatus, getJwxkTaskImpact,
  readJwxkPlan, saveJwxkPlan, previewJwxkPlan, searchJwxkCatalog, searchJwxkCourses, listJwxkAutomationTasks, createJwxkAutomationTask,
  actionJwxkAutomationTask, getJwxkWeightBudget, getJwxkWeightConfig, planJwxkWeights, applyJwxkWeights, getJwxkAutomationSettings, updateJwxkAutomationSettings,
} from '../services/api';

let mockTimetableProps;

jest.mock('../services/api', () => ({
  checkJwxkCatalogEligibility: jest.fn(),
  getJwxkCatalogFilterOptions: jest.fn(),
  getJwxkSelected: jest.fn(),
  getJwxkTaskImpact: jest.fn(),
  deselectJwxkCourse: jest.fn(),
  getJwxkStatus: jest.fn(),
  listJwxkAutomationTasks: jest.fn(),
  getJwxkAutomationSettings: jest.fn(),
  updateJwxkAutomationSettings: jest.fn(),
  createJwxkAutomationTask: jest.fn(),
  actionJwxkAutomationTask: jest.fn(),
  readJwxkPlan: jest.fn(),
  saveJwxkPlan: jest.fn(),
  previewJwxkPlan: jest.fn(),
  searchJwxkCatalog: jest.fn(),
  searchJwxkCourses: jest.fn().mockResolvedValue({ courses: [] }),
  getJwxkWeightBudget: jest.fn(),
  getJwxkWeightConfig: jest.fn(),
  planJwxkWeights: jest.fn(),
  applyJwxkWeights: jest.fn(),
}));
jest.mock('../resources/ResourceStore', () => ({ useCachedResource: jest.fn() }));
jest.mock('./TimetablePage', () => props => {
  mockTimetableProps = props;
  return <div
    data-testid="selection-timetable"
    data-initial-view-mode={props.initialViewMode}
    data-auto-current-week={String(Boolean(props.autoSelectCurrentWeekOnOpen))}
  />;
});
jest.mock('../components/CourseOutlineDrawer', () => () => null);

test('selected experiment time is added to the timetable overlay without adding alternatives', () => {
  const overlay = scheduleOverlayForCourse({
    class_id: 'class', course_code: 'C1', course_name: '用户体验', schedules: [],
    experiment_schedules: [
      { schedule_id: 'exp-1', project_name: '实验一', weekday: 4, start_section: 7, end_section: 8, weeks: [13] },
      { schedule_id: 'exp-2', project_name: '实验一', weekday: 5, start_section: 7, end_section: 8, weeks: [13] },
    ],
    selected_experiment_schedule_ids: ['exp-2'],
  }, 'preview', 'test');

  expect(overlay).toHaveLength(1);
  expect(overlay[0]).toMatchObject({
    course_name: '用户体验 · 实验一', weekday: 5, course_type: '实验',
  });
  expect(overlay[0].tags).toContain('实验预览');
});

test('duplicate official feeds keep the record authoritative for the active round', () => {
  const duplicate = {
    class_id: 'class', course_code: 'C1', course_name: '重复结果',
    record_batch_code: 'batch', record_term_code: '2026-2027-1',
    selected_count: 59, capacity: 60,
  };
  const grab = selectionRecordsFromResponse({
    selected: [{ ...duplicate, current_batch_record: true }],
    volunteered: [{ ...duplicate, current_batch_record: false }],
  }, '02');
  const weight = selectionRecordsFromResponse({
    selected: [{ ...duplicate, current_batch_record: false }],
    volunteered: [{ ...duplicate, current_batch_record: true, devoted_weight: 20 }],
  }, '04');

  expect(grab.merged).toHaveLength(1);
  expect(grab.merged[0].selection_record_type).toBe('selected');
  expect(weight.merged).toHaveLength(1);
  expect(weight.merged[0].selection_record_type).toBe('volunteered');
});

test('an incomplete official feed cannot clear a confirmed course or prove a withdrawal', () => {
  const partial = { selected: [], volunteered: [], unavailable_feeds: ['selected'] };
  expect(() => selectionRecordsFromResponse(partial, '02')).toThrow('未完整');
  expect(() => selectionRecordsFromResponse({ selected: null }, '02')).toThrow('未完整');
  expect(() => selectionRecordsFromResponse({ volunteered: null }, '04')).toThrow('未完整');
  expect(() => selectionRecordsFromResponse({ selected: [], selection_type_code: '04' }, '02')).toThrow('选课方式已变化');
  expect(selectionRecordsFromResponse(partial, '04').merged).toEqual([]);
  const held = { class_id: 'grab', selection_record_type: 'selected', operation_allowed: true };
  const bid = { class_id: 'bid', devoted_weight: 25, current_batch_record: true };
  const refreshed = selectionRecordsFromResponse({ ...partial, volunteered: [bid] }, '04', [held]);
  expect(refreshed.warning).toContain('暂时无法更新');
  expect(refreshed.merged).toEqual([
    { ...held, operation_allowed: false, check_original_bid: false }, { ...bid, selection_record_type: 'volunteered' },
  ]);
  for (const feed of ['volunteered', 'general_volunteered']) {
    const result = { ...partial, unavailable_feeds: [feed] };
    expect(() => selectionRecordsFromResponse(result, '04')).toThrow('未完整');
    expect(selectionRecordsFromResponse(result, '02').merged).toEqual([]);
    const old = { ...bid, selection_record_type: 'volunteered', record_selection_type_code: '04', current_batch_record: false, operation_allowed: true };
    const retained = selectionRecordsFromResponse(result, '02', [old]);
    expect(retained.merged).toEqual([{ ...old, operation_allowed: false, check_original_bid: false }]);
    expect(retained.warning).toContain('志愿');
  }
});

test('paused automation tasks expose a clear continue action', () => {
  expect(taskStartActionLabel({ status: 'paused', task_type: 'selection' }))
    .toBe('继续抢课任务');
  expect(taskStartActionLabel({ status: 'paused', task_type: 'vacancy_swap' }))
    .toBe('继续追踪空位');
  expect(taskStartActionLabel({ status: 'paused', task_type: 'weight_strategy' }))
    .toBe('继续本轮投权');
  expect(taskStartActionLabel({ status: 'needs_review', task_type: 'selection' }))
    .toBe('继续抢课任务');
});

test('手动投点沿用策略的竞争尺度，市场不完整时降级，未满与未知容量不报概率', () => {
  const course = { capacity: 150, weight_participant_count: 176, devoted_weight: 50 };
  const budget = { total: 105, usage_known: true, remaining: 50, minimum: 5, market_bidders: 10150, market_peak: 350, grade_size: 5000 };
  const model = bidModel(budget, 55);
  expect(model.unit).toBeCloseTo(105 / 2.03);
  expect(bidEstimate(model, course)).toBe('模型估计 99.8%');
  expect(bidEstimate(model, course, 5)).toBe('模型估计 45.4%');
  expect(bidEstimate(model, { ...course, capacity: 200 })).toBe('当前未满');
  expect(bidEstimate(model, { ...course, capacity: null })).toBeNull();
  expect(bidEstimate(model, { ...course, weight_participant_count: null })).toBeNull();
  expect(bidEstimate(bidModel({ ...budget, market_peak: 6000 }, 55), course)).toMatch(/^模型粗估/);
  expect(bidModel({ minimum: 5, remaining: 50, usage_known: false }, 55)).toEqual({ rough: true, unit: 105 });
});

test('实际投点按教学班去重，多组共享预算，待核验时保留原执行清单', async () => {
  const node = document.createElement('div');
  const root = createRoot(node);
  const task = {
    task_type: 'weight_strategy', status: 'waiting', groups: ['a', 'b', 'c'].map(group_id => ({ group_id, name: group_id, target_count: 1 })),
    active_weight_group_ids: ['a', 'b'],
    items: ['a', 'b', 'c'].map(plan_group_id => ({ class_id: plan_group_id === 'c' ? 'other' : 'shared', plan_group_id, course_name: '课程' })),
    weight_status: { phase: 'idle', budget: 100, used: 100, recommendation: [{ class_id: 'shared', weight: 100, action: 'keep' }] },
  };
  const liveWeights = { remaining: 40, bids: [{ class_id: 'shared', devoted_weight: 50 }, { class_id: 'other', devoted_weight: 10 }] };
  const render = () => act(async () => root.render(<SelectionAutomationTask task={task} liveWeights={liveWeights} />));
  await render();
  expect(node.querySelector('.bid-budget').textContent).toContain('50 / 90 点');
  const heads = [...node.querySelectorAll('.jwxk-weight-group .jwxk-task-head')];
  expect(heads[0].textContent).toContain('已投 50 点');
  expect(heads[1].textContent).toContain('已投 50 点');
  expect(heads[2].textContent).toContain('未参与');
  await act(async () => heads[0].click());
  liveWeights.bids = [];
  await render();
  expect(node.querySelector('.jwxk-bid b').textContent).toBe('未投权');
  expect(node.querySelector('.jwxk-bid small').textContent).toBe('建议 100 点');
  task.weight_status.inflight = { class_id: 'shared' };
  await render();
  expect(node.querySelector('.jwxk-bid').textContent).toBe('待核验');
  expect(task.weight_status.recommendation[0].weight).toBe(100);
  await act(async () => root.unmount());
});

test('weight task shows verified changes, pending withdrawals and untouched alternatives by class', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const task = {
    name: '投权', status: 'waiting', task_type: 'weight_strategy',
    groups: [{ group_id: 'g', name: '专业方向', target_count: 2 }],
    items: ['a', 'b', 'c', 'd'].map(class_id => ({ class_id, plan_group_id: 'g', course_name: class_id, course_code: class_id })),
    weight_status: {
      budget: 100, used: 95,
      recommendation: [
        { class_id: 'a', current_weight: 50, weight: 95, action: 'change', current_participant_count: 78, current_capacity: 40, recommendation_reason: '按竞争强度分配' },
        { class_id: 'b', weight: 0, current_weight: 45, withdraw_only: true },
        { class_id: 'c', weight: 0, already_selected: true },
        { class_id: 'd', weight: 0, action: 'alternative' },
      ],
    },
  };
  const render = () => act(async () => root.render(<SelectionAutomationTask task={task} />));
  await render();
  expect(container.textContent).toContain('95 / 100 点');
  expect(container.textContent).toContain('78 / 40');
  expect(container.querySelector('.jwxk-basis').open).toBe(false);
  const labels = () => [...container.querySelectorAll('.jwxk-bid b')].map(node => node.textContent);
  expect(labels()).toEqual(['50 → 95 点', '仅撤回', '已选中', '备选班']);
  task.weight_status.inflight = { class_id: 'b', action: 'drop' };
  await render();
  expect(labels()[1]).toBe('待核验');
  task.weight_status.inflight = null;
  task.weight_status.recommendation[0].verified_weight = 95;
  task.weight_status.recommendation[1].verified_weight = 0;
  await render();
  expect(labels()).toEqual(['已投 95 点', '已撤回', '已选中', '备选班']);
  await act(async () => root.unmount());
});

test('weight groups expand independently and distinguish estimates from verified bids', async () => {
  const rootNode = document.createElement('div');
  const root = createRoot(rootNode);
  const onGroup = jest.fn();
  const task = {
    task_type: 'weight_strategy', status: 'waiting', grade_size: 160,
    groups: ['a', 'b'].map(group_id => ({ group_id, name: group_id, target_count: 1 })),
    items: ['a', 'b'].map(class_id => ({ class_id, plan_group_id: class_id, course_name: class_id })),
    weight_status: { budget: 100, used: 100, recommendation: [
      { class_id: 'a', weight: 95, classification: 'COMP', scenario_bids: { conservative: 80, neutral: 95, aggressive: 70 },
        forecast_participants: { conservative: 75, neutral: 75, aggressive: 95 }, current_participant_count: 70, scenario_scales: { current: 95, conservative: 40, neutral: 95, aggressive: 70 } },
      { class_id: 'b', weight: 5, classification: 'SAFE', verified_weight: 5, scenario_success_rates: { neutral: 1 },
        forecast_participants: { conservative: 20, neutral: 20, aggressive: 23 } },
    ] },
  };
  const render = () => act(async () => root.render(<SelectionAutomationTask task={{ ...task }} onGroup={onGroup} />));
  await render();
  const heads = rootNode.querySelectorAll('.jwxk-weight-group .jwxk-task-head');
  expect(heads).toHaveLength(2);
  expect(rootNode.querySelectorAll('footer')).toHaveLength(1);
  expect(rootNode.querySelector('.jwxk-task-row')).toBeNull();
  expect(heads[1].textContent).toContain('已投 5 点');
  await act(async () => heads[0].click());
  expect(onGroup).toHaveBeenLastCalledWith('a');
  await render();
  const rows = rootNode.querySelectorAll('tbody tr');
  expect([...rows].map(row => [...row.cells].map(cell => cell.textContent))).toEqual([
    ['当前', '70', '95', '63.2%'], ['保守 ×0.8', '75', '80', '86.5%'], ['中性 ×1', '75', '95', '63.2%'], ['激进 ×1.6', '95', '70', '63.2%'],
  ]);
  await act(async () => heads[1].click());
  expect(heads[0].getAttribute('aria-expanded')).toBe('false');
  expect(rootNode.querySelector('.jwxk-basis').textContent).not.toContain('%');
  await act(async () => heads[1].click());
  expect(rootNode.querySelector('.jwxk-task-row')).toBeNull();
  await act(async () => root.unmount());
});

test('one row per candidate distinguishes the confirmed class and the latest capacity', async () => {
  const task = {
    name: '抢选', status: 'waiting', task_id: 'test', task_type: 'selection',
    groups: [{ group_id: 'g', name: '选修', target_count: 2 }],
    group_results: { g: {
      confirmed_class_ids: ['b'], confirmed_course_codes: ['X'], success_count: 1,
      current_class_id: 'c', candidate_status: 'full',
      last_participant_snapshot: { selected_count: 30, capacity: 30 },
    } },
    items: ['a', 'b', 'c'].map((id, i) => ({
      plan_group_id: 'g', course_code: i === 2 ? 'Y' : 'X', class_id: id,
      teacher: id, utility: 7 + i, capacity: 20, selected_count: 11,
    })),
  };
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(<SelectionAutomationTask task={task} />));
  const rows = [...container.querySelectorAll('.jwxk-task-row')].map(row => row.textContent);
  expect(rows).toHaveLength(3);
  expect(rows[0]).toContain('30 / 30');
  expect(rows[0]).toContain('已满');
  expect(rows[1]).toContain('已选中');
  expect(rows[2]).toContain('同课号已选');
  await act(async () => root.unmount());
});

test('one group changes from setup to a single confirmed class without stale capacity or controls', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const group = { group_id: 'g', name: '必修', target_count: 1 };
  const items = ['甲', '乙'].map((teacher, i) => ({
    course_code: 'X', course_name: '课程甲', teacher, plan_group_id: 'g', class_id: 'c' + i,
    utility: 10 - i, selected_count: 0, capacity: 110,
  }));
  await act(async () => root.render(<SelectionAutomationTask group={{ ...group, items }} />));
  expect(container.textContent).toContain('创建任务');
  expect(container.textContent).not.toContain('执行记录');
  const task = { task_type: 'selection', task_id: 'id', groups: [group], items, status: 'draft' };
  await act(async () => root.render(<SelectionAutomationTask task={task} startLabel="启动抢选" />));
  expect(container.textContent).toContain('启动抢选');
  expect(container.textContent).not.toContain('创建任务');
  await act(async () => root.render(<SelectionAutomationTask task={{ ...task, selection_policy: 'upgrade' }} />));
  const steps = container.querySelectorAll('.jwxk-upgrade-steps span');
  expect(steps[0].textContent).toMatch(/意愿值从高到低.*没抢到.*下一顺位/);
  expect(steps[1].textContent).toMatch(/抢到保底课.*选满.*持续检查.*有空位且可选.*退掉保底课.*再抢高意愿课/);
  expect(container.textContent).toContain('可能失去原名额');
  const confirmed = { success_count: 1, confirmed_course_codes: ['X'], current_class_id: 'c1',
    last_participant_snapshot: { selected_count: 91, capacity: 110 } };
  const results = [{ state: 'confirmed', class_id: 'c1', group_id: 'g', course_code: 'X' }];
  for (const result of [confirmed, { ...confirmed, confirmed_class_ids: ['c1'] }]) {
    await act(async () => root.render(<SelectionAutomationTask task={{ ...task, results, status: 'success', group_results: { g: result } }} />));
    expect(container.querySelectorAll('.jwxk-task-row')).toHaveLength(1);
    expect(container.querySelector('.jwxk-task-row').textContent).toContain('乙');
    expect(container.textContent).not.toMatch(/110|启动抢选|暂停|取消任务|立即检查/);
    expect(container.textContent).toContain('查看已选结果');
  }
  await act(async () => root.unmount());
});

test('collapsed tasks show eligible first choices including ties, then only confirmed courses', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const task = {
    task_type: 'selection', status: 'running', selection_policy: 'preferred',
    groups: [{ group_id: 'g', name: '通识', target_count: 1 }],
    items: ['C', 'B', 'A', 'A'].map((code, index) => ({
      class_id: String(index), plan_group_id: 'g', course_code: code, utility: code === 'C' ? 5 : 10,
    })),
  };
  await act(async () => root.render(<SelectionAutomationTask task={task} expanded={false} />));
  expect(container.querySelector('.jwxk-task-preview').textContent).toBe('A、B');
  const done = { ...task, status: 'success', group_results: { g: { confirmed_course_codes: ['B'] } } };
  await act(async () => root.render(<SelectionAutomationTask task={done} expanded={false} />));
  expect(container.querySelector('.jwxk-task-preview').textContent).toBe('B');
  await act(async () => root.unmount());
});

test('a pending upgrade can still be checked after its group was removed', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const task = { task_type: 'selection', task_id: 'id', groups: null, items: [], status: 'paused',
    selection_policy: 'upgrade', upgrade: { from: { class_id: 'c1' }, to: { class_id: 'c2' } } };
  const action = jest.fn();
  await act(async () => root.render(<SelectionAutomationTask task={task} onAction={action} />));
  const check = container.querySelector('.jwxk-task footer .ant-btn-primary');
  expect(check.textContent).toContain('核验');
  await act(async () => check.click());
  expect(action).toHaveBeenCalledWith(task, 'start');
  await act(async () => root.unmount());
});

test('自动投权区分学校重算计划、截止调整与后台核验', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const task = { task_type: 'weight_strategy', status: 'waiting', next_attempt_at: '2026-12-28T10:23:21Z' };
  const render = async (weight_status, execution = {}) => {
    await act(async () => root.render(<SelectionAutomationTask task={{ ...task, weight_status, execution }} />));
    return container.querySelector('.jwxk-task-time')?.textContent;
  };
  try {
    const round_end_at = '2026-12-30T05:00:00Z';
    const next_rebalance_at = '2026-12-28T10:42:48.014Z';
    expect(await render({ next_rebalance_at, round_end_at })).toMatch(/下次重算 .*18:42:48/);
    expect(container.querySelector('footer').textContent).toMatch(/下次检查 .*18:23:21/);
    expect(await render({ scheduled_at: '2026-12-30T04:57:00Z', round_end_at })).toMatch(/截止调整 .*12:57:00/);
    expect(await render({ round_end_at })).toMatch(/轮次结束 .*13:00:00/);
    expect(await render({})).toBeUndefined();
    expect(await render({ next_rebalance_at }, { state: 'error' })).toMatch(/下次重试 .*18:23:21/);
  } finally {
    await act(async () => root.unmount());
  }
});

test('the task page wakes for the earliest scheduled round or live task', () => {
  const now = Date.parse('2026-12-24T11:00:00+08:00');
  const scheduled = minutes => ({ status: 'waiting', execution: { stage_code: 'scheduled' },
    next_attempt_at: new Date(now + minutes * 60_000).toISOString() });
  expect(taskRefreshDelay([{ status: 'draft' }, { status: 'paused' }, { status: 'needs_review' }], now)).toBe(0);
  expect(taskRefreshDelay([scheduled(180), scheduled(30)], now)).toBe(30 * 60_000);
  expect(taskRefreshDelay([scheduled(180), { status: 'waiting' }], now)).toBe(1000);
  const weight = { status: 'waiting', task_type: 'weight_strategy', weight_status: { next_rebalance_at: scheduled(30).next_attempt_at }, next_attempt_at: scheduled(30).next_attempt_at };
  expect(taskRefreshDelay([weight], now)).toBe(5_000);
  expect(taskRefreshDelay([weight], now + 1_798_000)).toBe(2_000);
  expect(taskRefreshDelay([weight, { status: 'running' }], now)).toBe(1000);
  expect(taskRefreshDelay([scheduled(0)], now)).toBe(1000);
  expect(taskRefreshDelay([{ ...scheduled(4), execution: { stage_code: 'waiting_start' } }], now)).toBe(240_000);
  expect(taskRefreshDelay([{ ...scheduled(30), manual_check_requested_at: 'pending' }], now)).toBe(1000);
});

test('an early start counts down to the next backend check, then shows the recheck before opening', async () => {
  jest.useFakeTimers();
  const task = { name: '通识选修', task_type: 'selection', status: 'waiting',
    execution: { stage_code: 'scheduled', opens_at: '2026-12-25T13:00:00+08:00' },
    next_attempt_at: '2026-12-25T12:55:00+08:00', poll_interval_seconds: 1 };
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    jest.setSystemTime(new Date('2026-12-25T12:30:00+08:00'));
    await act(async () => root.render(<SelectionAutomationTask task={task} />));
    expect(container.textContent).toContain('已启动');
    expect(container.textContent).toContain('25 分钟后开始轮询');
    expect(container.textContent).not.toContain('秒基础间隔');
    expect(container.textContent).toContain('13:00:00');
    expect(container.textContent).toContain('12:55:00');
    act(() => jest.advanceTimersByTime(1000));
    expect(container.textContent).toContain('24 分钟 59 秒后');
    jest.setSystemTime(new Date('2026-12-25T12:54:59+08:00'));
    act(() => jest.advanceTimersByTime(1000));
    expect(container.textContent).toContain('等待后台核验轮次');
    jest.setSystemTime(new Date('2026-12-25T12:59:30+08:00'));
    const waiting = { ...task, task_type: 'weight_strategy', start_at: '2026-12-25 13:00:00',
      execution: { stage_code: 'waiting_start' }, next_attempt_at: '2026-12-25T04:59:45Z' };
    await act(async () => root.render(<SelectionAutomationTask task={waiting} />));
    expect(container.textContent).toContain('已启动');
    expect(container.textContent).toContain('15 秒后再次核验');
    expect(container.textContent).toContain('13:00:00');
    expect(container.textContent).toContain('立即检查');
    await act(async () => root.render(<SelectionAutomationTask task={{ ...waiting, status: 'paused' }} />));
    expect(container.textContent).not.toContain('秒后');
  } finally {
    await act(async () => root.unmount());
    jest.useRealTimers();
  }
});

test('humanities elective rounds expose a local online-course filter', () => {
  expect(isHumanitiesElectiveSelectionBatch({
    name: '轮次23 2022-2025级人文类选修课程选课',
  })).toBe(true);
  expect(isHumanitiesElectiveSelectionBatch({
    batch_name: '2022-2025级人文类选修课程', selection_type: '人文类选修课程选课',
  })).toBe(true);
  expect(isHumanitiesElectiveSelectionBatch({
    name: '轮次26 人文选修课补选',
  })).toBe(true);
  expect(isHumanitiesElectiveSelectionBatch({ name: '轮次23 专业选修课程选课' })).toBe(false);
  const groups = [{
    group_id: 'g', course_name: '人文课', classes: [
      { class_id: 'online', course_name: '大学英语在线式' },
      { class_id: 'offline', course_name: '大学英语' },
    ],
  }];
  expect(filterCatalogGroupsByOnlineMode(groups, 'online')[0].classes.map(item => item.class_id))
    .toEqual(['online']);
  expect(filterCatalogGroupsByOnlineMode(groups, 'offline')[0].classes.map(item => item.class_id))
    .toEqual(['offline']);
  expect(filterCatalogGroupsByOnlineMode(groups, 'all')).toBe(groups);
});

describe('selection workspace independent resource loading', () => {
  let root;
  let container;
  let resource;
  const batch = {
    code: 'batch', name: '选修轮次', state: 'ended', selection_type_code: '02',
    term_code: '2026-2027-1',
  };
  const groups = [{
    group_id: 'course', course_code: 'C1', course_name: '测试选修课',
    classes: [{
      class_id: 'class', course_code: 'C1', course_name: '测试选修课',
      schedules: [{ weekday: 1, start_section: 1, end_section: 2, weeks: [1] }],
    }],
  }];
  let navigateTo;
  function Workspace() {
    navigateTo = useNavigate();
    return <CourseSelectionWorkspacePage />;
  }
  const render = async () => {
    await act(async () => {
      root.render(<MemoryRouter initialEntries={['/selection/batch']}>
        <Routes><Route path="/selection/:batchCode" element={<Workspace />} /></Routes>
      </MemoryRouter>);
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
  };

  beforeEach(() => {
    global.IS_REACT_ACT_ENVIRONMENT = true;
    jest.clearAllMocks();
    mockTimetableProps = null;
    getJwxkTaskImpact.mockResolvedValue([]);
    window.matchMedia = jest.fn(() => ({
      matches: false, addListener: jest.fn(), removeListener: jest.fn(),
      addEventListener: jest.fn(), removeEventListener: jest.fn(),
    }));
    resource = { data: null, loading: true, syncState: 'running' };
    useCachedResource.mockImplementation(() => resource);
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch, items: [], groups: [] });
    previewJwxkPlan.mockResolvedValue({ results: [] });
    getJwxkStatus.mockResolvedValue({ batches: [batch] });
    listJwxkAutomationTasks.mockResolvedValue({ tasks: [] });
    getJwxkWeightBudget.mockReset();
    getJwxkSelected.mockResolvedValue({ selected: [], volunteered: [] });
    searchJwxkCatalog.mockImplementation(async payload => ({
      cache_hit: payload.local_only, groups, total: 1, scope: 'ALL',
    }));
    checkJwxkCatalogEligibility.mockResolvedValue({
      results: [{ class_id: 'class', status: 'selectable' }],
    });
    getJwxkCatalogFilterOptions.mockResolvedValue({
      course_natures: [], course_categories: [], general_elective_categories: [],
      campuses: [], departments: [], sections: [], scopes: [],
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      message.destroy();
      root.unmount();
    });
    container.remove();
  });

  test.each([
    ['02', '抢到课程', 'notify_grab_result'],
    ['02', '轮次结束信息汇报', 'notify_round_report'],
    ['04', '轮次结束信息汇报', 'notify_round_report'],
    ['04', '自动投权结果', 'notify_final_rebalance'],
    ['04', '投权需要你处理', 'notify_weight_attention'],
    ['04', '固定权重课程状态变化', 'notify_pinned_weight'],
  ])('the empty task view edits round %s settings and preserves changes on save failure', async (type, label, key) => {
    const round = { ...batch, selection_type_code: type, access_scope: 'account', account_selectable: true };
    getJwxkStatus.mockResolvedValue({ service_authenticated: true, batches: [round] });
    const settings = { mail_enabled: true, smtp_configured: true, [key]: true };
    getJwxkAutomationSettings.mockResolvedValue(settings);
    updateJwxkAutomationSettings.mockRejectedValueOnce(new Error('保存失败')).mockResolvedValue({});
    await render();
    const trigger = () => container.querySelector('button[aria-label="自动化与通知"]');
    const tab = container.querySelectorAll('.jwxk-workspace-tabs button')[2];
    const settingsButton = trigger();
    expect(settingsButton).not.toBeNull();
    await act(async () => tab.click());
    expect(trigger()).toBe(settingsButton);
    expect(getJwxkAutomationSettings).not.toHaveBeenCalled();
    await act(async () => trigger().click());
    expect(getJwxkAutomationSettings).toHaveBeenCalledWith('batch');
    const form = document.querySelector('.course-selection-automation-form');
    const option = [...form.querySelectorAll('.course-selection-notification')].find(row => row.textContent.startsWith(label));
    expect(!!form.querySelector('[aria-label="了解策略投权模型"]')).toBe(type === '04');
    const save = form.closest('.ant-modal').querySelector('.ant-modal-footer .ant-btn-primary');
    await act(async () => option.click());
    await act(async () => save.click());
    expect(document.body.contains(form)).toBe(true);
    expect(option.querySelector('input').checked).toBe(false);
    await act(async () => save.click());
    expect(updateJwxkAutomationSettings).toHaveBeenLastCalledWith('batch', { ...settings, [key]: false });
    expect(document.body.contains(form)).toBe(false);
    expect(tab.getAttribute('aria-current')).toBe('page');
    expect(createJwxkAutomationTask).not.toHaveBeenCalled();
    expect(saveJwxkPlan).not.toHaveBeenCalled();
  });

  test('deadline-only settings keep the extra adjustment exclusive to the interval tab', async () => {
    const round = { ...batch, selection_type_code: '04', access_scope: 'account', account_selectable: true, end_time: '2027-01-01 00:01:00' };
    const settings = { strategy_schedule_mode: 'interval', rebalance_seconds: 900, force_final_rebalance: true,
      final_notice_minutes: 3, final_check_minutes: 5, final_notice_latest_time: '22:30' };
    getJwxkStatus.mockResolvedValue({ service_authenticated: true, batches: [round] });
    getJwxkAutomationSettings.mockResolvedValue(settings);
    updateJwxkAutomationSettings.mockResolvedValue({});
    await render();
    await act(async () => container.querySelectorAll('.jwxk-workspace-tabs button')[2].click());
    await act(async () => container.querySelector('[aria-label="自动化与通知"]').click());
    const form = document.querySelector('.course-selection-automation-form');
    const pick = index => act(async () => form.querySelectorAll('.ant-segmented-item input')[index].click());
    const minutes = () => [...form.querySelectorAll('.ant-input-number-input')].map(input => input.value);
    expect(minutes()).toEqual(['15', '5']);
    await pick(1);
    expect(form.textContent).not.toContain('截止前再调整一次');
    expect(minutes()).toEqual(['3']);
    expect(form.textContent).toContain('只在截止前执行');
    expect(form.querySelector('.ant-picker')).toBeNull();
    expect(form.textContent).toContain('12-31 23:58');
    await act(async () => form.querySelector('[role=switch]').click());
    expect(form.textContent).toContain('最晚执行（北京）');
    expect(form.textContent).toContain('12-31 22:30');
    await pick(0);
    expect(minutes()).toEqual(['15', '5']);
    await pick(1);
    await act(async () => form.closest('.ant-modal').querySelector('.ant-modal-footer .ant-btn-primary').click());
    expect(updateJwxkAutomationSettings).toHaveBeenCalledWith('batch', { ...settings, strategy_schedule_mode: 'final_windows', final_notice_latest_enabled: true });
  });

  test('only a previously eligible snapshot can show local settings until a live denial arrives', async () => {
    const cached = { ...batch, snapshot: true, automation_configurable: true, can_enter: false };
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch: cached, items: [], groups: [] });
    let resolveStatus;
    getJwxkStatus.mockReturnValue(new Promise(resolve => { resolveStatus = resolve; }));
    await render();
    await act(async () => container.querySelectorAll('.jwxk-workspace-tabs button')[2].click());
    const button = () => container.querySelector('button[aria-label="自动化与通知"]');
    expect(button()).not.toBeNull();
    await act(async () => resolveStatus({ service_authenticated: true, batches: [
      { ...batch, access_scope: 'account', account_selectable: false },
    ] }));
    expect(button()).toBeNull();
    expect(getJwxkAutomationSettings).not.toHaveBeenCalled();
  });

  test('editing preferences in the shared sidebar reorders the task preview without creating a task', async () => {
    const match = window.matchMedia;
    window.matchMedia = query => ({ ...match(query), matches: query === '(min-width: 1200px)' });
    const group = { group_id: 'g', name: '通识', target_count: 1 };
    const items = ['甲', '乙', '丙'].map((name, index) => ({
      plan_group_id: 'g', course_name: name, course_code: name, class_id: name, utility: index === 2 ? 5 : 8,
    }));
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch, items, groups: [group] });
    saveJwxkPlan.mockRejectedValueOnce(new Error('保存超时')).mockResolvedValue({ revision: 1 });
    await render();
    const open = [...container.querySelectorAll('button')].find(button => button.textContent === '设置本组抢选');
    await act(async () => open.click());
    const board = container.querySelector('.jwxk-task');
    const policy = [...board.querySelectorAll('.ant-segmented-item')].find(item => item.textContent === '只等首选');
    await act(async () => policy.click());
    expect(board.querySelectorAll('.is-first')).toHaveLength(2);
    expect(board.querySelector('select')).toBeNull();
    const sidebar = container.querySelector('.jwxk-plan-aside');
    expect(sidebar.querySelector('.jwxk-plan-candidates').open).toBe(true);
    const actions = sidebar.querySelector('.jwxk-group-summary');
    expect(actions.lastElementChild.getAttribute('aria-label')).toBe('删除当前方案组');
    expect(actions.lastElementChild.previousElementSibling.textContent).toBe('名称与目标');
    const preference = sidebar.querySelector('.jwxk-utility[aria-label^="丙"]');
    expect(preference.querySelectorAll('input[type="radio"]')).toHaveLength(10);
    expect(preference.querySelector(':checked').value).toBe('5');
    await act(async () => preference.querySelector('input[value="10"]').click());
    expect(preference.querySelector(':checked').value).toBe('10');
    expect(sidebar.querySelectorAll('.jwxk-utility')[2]).toBe(preference);
    expect(board.querySelector('.jwxk-plan-course-link').textContent).toBe('丙');
    expect(board.querySelectorAll('.is-first')).toHaveLength(1);
    expect(board.textContent.match(/本次不抢/g)).toHaveLength(2);
    expect(saveJwxkPlan.mock.calls[0][0].items.map(row => row.utility)).toEqual([8, 8, 10]);
    const create = board.querySelector('footer .ant-btn-primary');
    expect(create.disabled).toBe(true);
    const retry = [...container.querySelectorAll('button')].find(button => button.textContent === '重试保存');
    await act(async () => retry.click());
    expect(create.disabled).toBe(false);
    expect(saveJwxkPlan.mock.calls[1][0].items).toEqual(saveJwxkPlan.mock.calls[0][0].items);
    const tabs = container.querySelectorAll('.jwxk-workspace-tabs button');
    await act(async () => tabs[0].click());
    await act(async () => tabs[2].click());
    expect(container.querySelector('.jwxk-task').textContent.match(/本次不抢/g)).toHaveLength(2);
    expect(createJwxkAutomationTask).not.toHaveBeenCalled();
  });

  test('the board starts with an overview, opens one task at a time and keeps editing in the group panel', async () => {
    const planGroups = ['未建任务的组', '已选满的组', '抢选中的组'].map(name => ({ group_id: name, name, target_count: 1 }));
    const items = planGroups.map(({ name }) => ({ class_id: name, course_name: name + '的课程', course_code: name, plan_group_id: name }));
    const tasks = planGroups.slice(1).map((group, i) => ({
      task_type: 'selection', task_id: 'task' + i, status: i ? 'running' : 'success', groups: [group], items: [items[i + 1]],
    }));
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch, items, groups: planGroups });
    listJwxkAutomationTasks.mockResolvedValue({ tasks });
    await render();
    await act(async () => container.querySelectorAll('.jwxk-workspace-tabs button')[2].click());
    const board = container.querySelector('.jwxk-task-board');
    const headings = board.querySelectorAll('.jwxk-task-head');
    expect(headings).toHaveLength(2);
    expect(headings[0].textContent).toContain('抢选中的组');
    expect(board.querySelector('[aria-expanded="true"]')).toBeNull();
    expect(board.querySelector('footer')).toBeNull();
    expect(headings[0].textContent).toContain('抢选中的组的课程');
    await act(async () => headings[0].click());
    expect(headings[0].getAttribute('aria-expanded')).toBe('true');
    expect(board.textContent).toContain('立即检查');
    expect(board.textContent).not.toContain('未建任务的组');
    expect(board.querySelector('[aria-label="当前方案组"]')).toBeNull();
    await act(async () => container.querySelector('.jwxk-plan-trigger').click());
    const editor = document.querySelector('.jwxk-plan-modal');
    expect(editor.querySelector('.jwxk-plan-group-select').textContent).toContain('抢选中的组 · 目标 1 门');
    await choosePlanGroup(editor, '未建任务的组');
    expect(editor.textContent).toContain('未建任务的组的课程');
    expect(actionJwxkAutomationTask).not.toHaveBeenCalled();
    expect(editor.querySelector('.jwxk-task')).toBeNull();
    expect(editor.textContent).not.toMatch(/已完成|运行中/);
    await act(async () => editor.querySelector('.ant-modal-close').click());
    await act(async () => headings[1].click());
    expect(headings[0].getAttribute('aria-expanded')).toBe('false');
    expect(board.textContent).toContain('查看已选结果');
    expect(board.textContent).not.toContain('立即检查');
    await act(async () => headings[1].click());
    expect(board.querySelector('footer')).toBeNull();
    expect(createJwxkAutomationTask).not.toHaveBeenCalled();
    expect(saveJwxkPlan).not.toHaveBeenCalled();
  });

  test('refresh keeps task order and pausing one running group only operates on its task ID', async () => {
    const planGroups = ['专业选修', '通识选修'].map(name => ({ group_id: name, name, target_count: 1 }));
    const items = planGroups.map(({ name }) => ({ class_id: name, plan_group_id: name, course_code: name, course_name: name + '课' }));
    const tasks = planGroups.map((group, i) => ({
      batch_code: 'batch', task_type: 'selection', task_id: 'id' + i, status: 'running',
      created_at: `2026-12-25T10:0${i}:00Z`, groups: [group], items: [items[i]],
    }));
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch, groups: planGroups, items });
    listJwxkAutomationTasks.mockResolvedValue({ tasks });
    await render();
    await act(async () => container.querySelectorAll('.jwxk-workspace-tabs button')[2].click());
    const board = container.querySelector('.jwxk-task-board');
    const titles = () => [...board.querySelectorAll('.jwxk-task-title strong')].map(node => node.textContent);
    expect(titles()).toEqual(['通识选修', '专业选修']);
    await act(async () => board.querySelector('button').click());
    listJwxkAutomationTasks.mockClear().mockResolvedValue({ tasks: [...tasks].reverse() });
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(listJwxkAutomationTasks).toHaveBeenCalled();
    expect(titles()).toEqual(['通识选修', '专业选修']);
    const paused = { ...tasks[1], status: 'paused' };
    actionJwxkAutomationTask.mockResolvedValueOnce(paused);
    listJwxkAutomationTasks.mockResolvedValue({ tasks: [paused, tasks[0]] });
    const pause = [...board.querySelectorAll('footer button')].find(button => button.textContent.replace(/\s/g, '') === '暂停');
    await act(async () => pause.click());
    expect(actionJwxkAutomationTask).toHaveBeenCalledTimes(1);
    expect(actionJwxkAutomationTask).toHaveBeenCalledWith('id1', 'pause', {});
    expect(board.querySelector('[aria-expanded="true"]').textContent).toContain('通识选修已暂停');
    expect(board.querySelector('[aria-expanded="false"]').textContent).toContain('专业选修运行中');
    expect(board.textContent).toContain('继续抢课任务');
  });

  test.each([409, undefined])('reconciles an existing draft after a conflict or lost response (%s)', async status => {
    const group = { group_id: 'g', name: '选修组', target_count: 1 };
    const item = { ...groups[0].classes[0], plan_group_id: 'g', teaching_class_type: 'FANKC' };
    const plan = { batch_code: 'batch', batch, groups: [group], items: [item] };
    readJwxkPlan.mockResolvedValue(plan);
    createJwxkAutomationTask.mockImplementationOnce(async () => {
      listJwxkAutomationTasks.mockResolvedValue({ tasks: [{ ...plan, task_type: 'selection', task_id: 'existing', status: 'draft' }] });
      throw Object.assign(new Error('创建失败'), { response: status ? { status } : undefined });
    });
    await render();
    await act(async () => container.querySelector('.jwxk-plan-trigger').click());
    const click = async label => {
      const button = [...document.querySelectorAll('button')].find(node => node.textContent === label);
      expect(button).toBeDefined();
      await act(async () => button.click());
    };
    await click('设置本组抢选');
    await click('创建任务草稿');
    expect(createJwxkAutomationTask).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.jwxk-task').textContent).toContain('启动抢选');
    expect(document.querySelector('.ant-message-error')).toBeNull();
  });

  test('连接恢复后自动补读失败的已选和目录，不重放操作', async () => {
    getJwxkSelected.mockRejectedValueOnce(new Error('读取已选失败'));
    searchJwxkCatalog.mockRejectedValueOnce(new Error('无缓存')).mockRejectedValueOnce(new Error('目录读取失败'));
    await render();
    expect(container.textContent).toContain('目录读取失败');
    jest.useFakeTimers();
    try {
      getJwxkStatus.mockClear().mockResolvedValueOnce({ service_authenticated: true, batches: [batch] });
      await act(async () => window.dispatchEvent(new CustomEvent('neu-jwxk-connection-status', { detail: {
        service_authenticated: false, service_auth_state: 'service_unavailable', error_code: 'SERVICE_RECOVERY_PENDING', retry_after_seconds: 3,
      } })));
      expect(container.textContent).toContain('正在恢复选课连接');
      await act(async () => { jest.advanceTimersByTime(3000); });
      expect(getJwxkStatus).toHaveBeenCalledTimes(1);
      expect(getJwxkSelected).toHaveBeenCalledTimes(2);
      expect(container.textContent).not.toContain('目录读取失败');
      expect(container.textContent).toContain('测试选修课');
      expect(actionJwxkAutomationTask).not.toHaveBeenCalled();
      expect(deselectJwxkCourse).not.toHaveBeenCalled();
      expect(applyJwxkWeights).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  test('the visible workspace rechecks opening and closing against school time without starting a task', async () => {
    await render();
    const opening = Date.parse('2026-12-27T09:00:00+08:00');
    const initial = { ...batch, state: 'not_started', begin_time: '2026-12-27 09:00:00', end_time: '2026-12-27 09:01:00' };
    jest.useFakeTimers();
    try {
      const update = offsetMs => ({ official_time: opening + offsetMs, batches: [{
        ...initial, state: offsetMs < 0 ? 'not_started' : offsetMs < 60000 ? 'active' : 'ended',
      }] });
      getJwxkStatus.mockClear().mockResolvedValueOnce(update(1000)).mockResolvedValueOnce(update(61000));
      await act(async () => window.dispatchEvent(new CustomEvent('neu-jwxk-connection-status', { detail: update(-10000) })));
      const tick = ms => act(async () => { jest.advanceTimersByTime(ms); });
      await tick(9999);
      expect(getJwxkStatus).not.toHaveBeenCalled();
      await tick(1001);
      expect(container.querySelector('.jwxk-capacity-refresh-status')).not.toBeNull();
      await tick(60000);
      expect(container.querySelector('.jwxk-capacity-refresh-status')).toBeNull();
      expect(getJwxkStatus).toHaveBeenCalledTimes(2);
      expect(actionJwxkAutomationTask).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('权重页切换立即核对，前台轻量更新，过期请求和跨轮志愿不会覆盖本轮', async () => {
    const round = { ...batch, state: 'active', selection_type_code: '04' };
    const course = { class_id: 'a', course_code: 'A', course_name: '逻辑学', plan_group_id: 'g', capacity: 150, weight_participant_count: 176 };
    const task = { task_type: 'weight_strategy', task_id: 'w', status: 'waiting', items: [course],
      groups: [{ group_id: 'g', name: '通用', target_count: 1 }],
      weight_status: { phase: 'idle', used: 100, budget: 105, recommendation: [{ class_id: 'a', action: 'keep', weight: 100 }] } };
    let points = 50;
    const roster = () => ({ selected: [], volunteered: [{ ...course, devoted_weight: points, current_batch_record: true },
      { ...course, devoted_weight: 100, record_batch_relation: 'other', current_batch_record: false }] });
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch: round, groups: task.groups, items: task.items });
    getJwxkStatus.mockResolvedValue({ batches: [round] });
    getJwxkSelected.mockImplementation(async () => roster());
    getJwxkWeightBudget.mockImplementation(async () => ({ minimum: 5, remaining: 105 - points, usage_known: true, total: 105, market_bidders: 10150, market_peak: 350, grade_size: 5000 }));
    listJwxkAutomationTasks.mockResolvedValue({ tasks: [task] });
    await render();
    const tab = index => act(async () => container.querySelectorAll('.jwxk-workspace-tabs button')[index].click());
    const tick = ms => act(async () => { jest.advanceTimersByTime(ms); });
    jest.useFakeTimers();
    try {
      await tab(1);
      let finish;
      const old = roster();
      getJwxkSelected.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await tick(10000);
      points = 40;
      await tab(2);
      await act(async () => finish(old));
      await tick(300);
      expect(container.querySelector('.jwxk-bid b').textContent).toBe('已投 40 点');
      expect(container.querySelector('.jwxk-bid small').textContent).toBe('建议 100 点');
      points = 50;
      await tick(10000);
      expect(getJwxkSelected.mock.calls.at(-1)[1].observe).toBe(true);
      await tick(300);
      const board = container.querySelector('.jwxk-task-board');
      expect(board.textContent).toContain('模型估计 99.8%');
      expect(board.textContent).toContain('按建议 >99.9%');
      expect(board.textContent).toContain('50 / 105 点');
      getJwxkSelected.mockRejectedValueOnce(new Error('offline'));
      await tick(10000);
      expect(board.querySelector('.jwxk-bid').textContent).toBe('待核验');
      expect(board.textContent).not.toContain('保持 100 点');
      const requests = getJwxkSelected.mock.calls.length;
      await tick(10000);
      expect(getJwxkSelected).toHaveBeenCalledTimes(requests);
      expect(applyJwxkWeights).not.toHaveBeenCalled();
      expect(actionJwxkAutomationTask).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('等待重算的任务独立显示实际权重、只读试算与两种点数的概率，拒绝旧版本建议', async () => {
    const round = { ...batch, state: 'active', selection_type_code: '04' };
    const group = { group_id: 'g', name: '通用', target_count: 3 };
    const items = [[100, 104], [863, 900], [185, 150]].map(([weight_participant_count, capacity], index) => ({
      weight_participant_count, capacity, plan_group_id: 'g', course_name: '课程' + index, class_id: 'class' + index,
      course_code: 'code' + index, utility: 5,
    }));
    const task = { task_type: 'weight_strategy', task_id: 'w', status: 'waiting', items, groups: [group],
      grade_size: 5000, revision: 3, weight_status: { phase: 'idle' } };
    const preview = { task_id: 'w', revision: 3, market_at: '2026-12-30T03:20:00Z',
      courses: items.map((item, i) => ({ ...item, weight: [5, 5, 95][i] })) };
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch: round, groups: [group], items });
    getJwxkStatus.mockResolvedValue({ batches: [round] });
    getJwxkSelected.mockImplementation(async (_, options) => ({ selected: [], weight_preview: options.previewTask && preview,
      volunteered: items.map((item, i) => ({ ...item, devoted_weight: [5, 5, 50][i], current_batch_record: true })) }));
    getJwxkWeightBudget.mockResolvedValue({ total: 105, remaining: 45, minimum: 5, usage_known: true, market_bidders: 7740, market_peak: 1200 });
    listJwxkAutomationTasks.mockImplementation(async () => ({ tasks: [{ ...task }] }));
    await render();
    const tab = index => act(async () => container.querySelectorAll('.jwxk-workspace-tabs button')[index].click());
    await tab(2);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });
    const board = container.querySelector('.jwxk-task-board');
    const rows = board.querySelectorAll('.jwxk-task-row');
    expect(board.textContent).toContain('60 / 105 点');
    expect(board.textContent).toContain('市场试算');
    expect(rows[0].textContent).toContain('建议保持');
    expect(rows[1].textContent).toContain('当前未满');
    expect(rows[2].querySelector('.jwxk-task-course').textContent).toContain('意愿 5');
    expect(rows[2].querySelector('.jwxk-bid').textContent).toBe('已投 50 点建议 95 点');
    expect(rows[2].textContent).toContain('模型估计 97.0% · 按建议 99.9%');
    await tab(1);
    task.revision = 4;
    await tab(2);
    expect(container.querySelector('.jwxk-task-board').textContent).not.toContain('建议 95 点');
    expect(container.querySelector('.jwxk-task-board').textContent).toContain('已投 50 点');
    expect(actionJwxkAutomationTask).not.toHaveBeenCalled();
    expect(planJwxkWeights).not.toHaveBeenCalled();
    expect(applyJwxkWeights).not.toHaveBeenCalled();
  });

  test('工作栏只展示学校核实的总额，余额为零也正常显示', async () => {
    await render();
    const round = { ...batch, state: 'active', selection_type_code: '04' };
    const text = () => container.querySelector('.round-budget').textContent;
    jest.useFakeTimers();
    try {
      getJwxkWeightBudget.mockResolvedValueOnce({ remaining: 35, total: 35, usage_known: false })
        .mockResolvedValueOnce({ remaining: 0, total: 100, usage_known: true });
      await act(async () => window.dispatchEvent(new CustomEvent('neu-jwxk-connection-status', { detail: { batches: [round] } })));
      await act(async () => { jest.advanceTimersByTime(200); });
      expect(text()).toBe('剩余权重 35 点');
      await act(async () => { jest.advanceTimersByTime(30000); });
      expect(text()).toBe('剩余权重 0 / 100 点');
    } finally {
      jest.useRealTimers();
    }
  });

  test('only visible candidates refresh in a draft or paused task without running an action', async () => {
    const round = { ...batch, state: 'active' };
    const task = { task_type: 'selection', task_id: 'task', groups: [{ group_id: 'g', target_count: 1 }],
      items: ['a', 'b'].map(id => ({ class_id: id, utility: 5, course_code: id, course_name: id,
        teaching_class_type: 'FANKC', plan_group_id: 'g', capacity: 30, selected_count: 30 })) };
    let intersect;
    const previous = window.IntersectionObserver;
    window.IntersectionObserver = class {
      constructor(callback) { intersect = callback; }
      observe() {}
      disconnect() {}
    };
    jest.useFakeTimers();
    const show = async (target, isIntersecting) => act(async () => intersect([{ target, isIntersecting }]));
    const tick = async ms => act(async () => { jest.advanceTimersByTime(ms); });
    try {
      searchJwxkCourses.mockResolvedValue({ courses: [{ class_id: 'a', course_code: 'a', selected_count: 28, capacity: 30 }] });
      const renderTask = status => act(async () => root.render(<SelectionAutomationTask task={{ ...task, status }} batch={round} />));
      await renderTask('draft');
      const row = container.querySelector('[data-market-class="a"]');
      await tick(12000);
      expect(searchJwxkCourses).not.toHaveBeenCalled();
      await show(row, true);
      await tick(300);
      expect(row.textContent).toContain('28 / 30');
      expect(row.textContent).not.toContain('已满');
      await show(row, false);
      await tick(12000);
      expect(searchJwxkCourses).toHaveBeenCalledTimes(1);
      task.rejected_classes = { a: 'FULL' };
      await renderTask('paused');
      await show(row, true);
      expect(row.textContent).not.toContain('28 / 30');
      await tick(300);
      expect(row.textContent).toContain('有空位，继续任务后核验');
      expect(searchJwxkCourses.mock.calls.map(([args]) => args.keyword)).toEqual(['a', 'a']);
      expect(actionJwxkAutomationTask).not.toHaveBeenCalled();
      expect(saveJwxkPlan).not.toHaveBeenCalled();
    } finally {
      window.IntersectionObserver = previous;
      jest.useRealTimers();
    }
  });

  test('report loading does not block the catalog, and completion does not reload the workspace', async () => {
    await render();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(container.textContent).toContain('测试选修课');
    expect(container.textContent).toContain('方案组');
    expect(container.textContent).not.toContain('我的方案');
    expect(readJwxkPlan).toHaveBeenCalledTimes(1);
    expect(checkJwxkCatalogEligibility).toHaveBeenCalledWith(
      'batch', ['class'], {},
    );
    expect(searchJwxkCatalog.mock.calls.map(([args]) => args.local_only)).toEqual([true, false]);
    const searches = searchJwxkCatalog.mock.calls.length;
    resource = { data: { categories: [] }, loading: false };
    await render();
    expect(readJwxkPlan).toHaveBeenCalledTimes(1);
    expect(searchJwxkCatalog).toHaveBeenCalledTimes(searches);
  });

  test('failed background catalog read is visible instead of masquerading as no courses', async () => {
    searchJwxkCatalog.mockImplementation(async payload => {
      if (payload.local_only) return { cache_hit: true, groups: [], total: 0, scope: 'ALL' };
      throw new Error('尚未取得本轮课程范围');
    });
    await render();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(container.textContent).toContain('尚未取得本轮课程范围');
    expect(container.textContent).not.toContain('当前条件下没有课程');
    expect(searchJwxkCatalog).toHaveBeenLastCalledWith(expect.objectContaining({ local_only: false }), {});
    searchJwxkCatalog.mockClear().mockResolvedValue({ groups, total: 1, scope: 'ALL' });
    const retry = container.querySelector('.ant-alert-action button');
    await act(async () => retry.click());
    expect(searchJwxkCatalog).toHaveBeenCalledTimes(1);
    expect(searchJwxkCatalog).toHaveBeenCalledWith(expect.objectContaining({ local_only: false }), {});
    expect(container.textContent).not.toContain('尚未取得本轮课程范围');
    expect(container.textContent).toContain('测试选修课');
  });

  test('keeps special filters inside the more-filters modal', async () => {
    await render();
    expect(container.textContent).not.toContain('不上时间');
    const moreFilters = [...container.querySelectorAll('button')]
      .find(button => button.textContent.includes('更多筛选'));
    await act(async () => {
      moreFilters.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 50));
    });
    expect(document.body.textContent).toContain('课程筛选');
    expect(document.body.textContent).toContain('特殊筛选');
    expect(document.body.textContent).not.toContain('不上时间');
    expect(document.body.textContent).toContain('不上早八');
    expect(document.body.textContent).toContain('不上晚十');
    expect(document.body.textContent).toContain('不上实验');
    expect(document.body.textContent).toContain('学分排序');
    expect(document.body.textContent).toContain('考核方式');
    const toggle = name => [...document.querySelectorAll('.jwxk-special-filter-group button')]
      .find(button => button.textContent.includes(name));
    await act(async () => toggle('仅后半学期').click());
    await act(async () => toggle('仅前半学期').click());
    await act(async () => toggle('不上实验').click());
    expect(toggle('仅后半学期').getAttribute('aria-pressed')).toBe('false');
    await act(async () => document.querySelector('.jwxk-catalog-filters .ant-btn-primary').click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 130)); });
    expect(searchJwxkCatalog.mock.calls.at(-1)[0]).toMatchObject({
      page_number: 1, special_filters: ['first_half', 'no_experiment'], local_only: false,
    });
    expect(container.querySelector('.jwxk-active-filters').textContent).toContain('仅前半学期');
  });

  test('时间无冲突与红字共用个人课表和已投课次，课表变化立即移除不再匹配的教学班', async () => {
    const round = { ...batch, selection_type_code: '04', allow_conflict: true };
    getJwxkStatus.mockResolvedValue({ batches: [round] });
    const course = groups[0].classes[0];
    const meeting = week => ({ ...course.schedules[0], weeks: [week] });
    const classes = [course,
      { ...course, class_id: 'adjacent', conflict: true, schedules: [meeting(2)] },
      { ...course, class_id: 'overlaps-bid', schedules: [meeting(3)] },
      { ...course, class_id: 'unknown', schedules: [] },
    ];
    searchJwxkCatalog.mockResolvedValue({ groups: [{ ...groups[0], classes }], total: 1, scope: 'ALL' });
    getJwxkSelected.mockResolvedValue({ selection_type_code: '04', selected: [], volunteered: [{
      class_id: 'bid', course_code: 'B', course_name: '已投课程', schedules: [meeting(3)], current_batch_record: true, devoted_weight: 10,
    }] });
    await render();
    const baseline = weeks => act(async () => mockTimetableProps.onPersonalCoursesChange([
      { ...meeting(1), weeks, course_code: 'E', course_name: '实验' },
    ], { ready: true, termCode: batch.term_code }));
    await baseline([1]);
    const group = container.querySelector('.jwxk-course-group');
    await act(async () => group.click());
    expect(group.querySelectorAll('.jwxk-inline-class.has-conflict')).toHaveLength(2);
    expect(container.textContent).toContain('允许冲突选课');
    await act(async () => container.querySelector('[aria-label="课程状态"]').closest('.ant-select')
      .querySelector('.ant-select-selector').dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    await act(async () => [...document.querySelectorAll('.ant-select-item-option')]
      .find(option => option.textContent === '时间无冲突').click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 140)); });
    const payload = searchJwxkCatalog.mock.calls.at(-1)[0];
    expect(payload.filters.SFCT).toBeUndefined();
    expect(payload.time_check.occupied.map(item => item.course_code)).toEqual(['E', 'B']);
    expect(container.querySelectorAll('.jwxk-inline-class')).toHaveLength(1);
    expect(container.textContent).toContain('官方冲突待确认');
    expect(container.querySelector('.jwxk-inline-class.has-conflict')).toBeNull();
    await baseline([1, 2]);
    expect(container.querySelector('.jwxk-course-group')).toBeNull();
  });

  test('catalog refresh also asks the embedded personal timetable to rebuild its conflict baseline', async () => {
    await render();
    expect(mockTimetableProps.preferredTermCode).toBe(batch.term_code);
    expect(mockTimetableProps.selectionTermName).toBe(batch.term_code);
    expect(mockTimetableProps.initialViewMode).toBe('week');
    expect(mockTimetableProps.autoSelectCurrentWeekOnOpen).toBe(true);
    const initialSignal = mockTimetableProps.refreshSignal;
    const refresh = container.querySelector('.jwxk-header-refresh');
    await act(async () => {
      refresh.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    expect(mockTimetableProps.refreshSignal).toBe(initialSignal + 1);
  });

  test('catalog preview controls cancel the selected class and return to its course', async () => {
    const previousScroll = Element.prototype.scrollIntoView;
    const scrollTargets = [];
    Element.prototype.scrollIntoView = function () { scrollTargets.push(this); };
    try {
      await render();
      const group = container.querySelector('.jwxk-course-group');
      await act(async () => group.click());
      const preview = [...group.querySelectorAll('button')]
        .find(item => item.textContent === '聚焦到课表位置');
      expect(preview).toBeTruthy();
      await act(async () => preview.click());
      expect(container.querySelector('.jwxk-schedule-preview-controls').textContent)
        .toContain('测试选修课');
      expect(mockTimetableProps.overlayCourses.some(item => item.layer === 'preview')).toBe(true);
      expect(mockTimetableProps.selectionFocus.id).toBe(mockTimetableProps.overlayCourses.find(item => item.layer === 'preview').source_id);
      await act(async () => {
        container.querySelector('.jwxk-schedule-preview-controls button').click();
        await new Promise(resolve => setTimeout(resolve, 120));
      });
      expect(container.querySelector('.jwxk-schedule-preview-controls')).toBeNull();
      expect(scrollTargets.at(-1).closest('.jwxk-course-group')).toBe(group);
    } finally {
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  test('plan management is expanded by default inside the same sidebar', async () => {
    const match = window.matchMedia;
    window.matchMedia = query => ({ ...match(query), matches: query === '(min-width: 1200px)' });
    await render();
    const aside = container.querySelector('.jwxk-catalog-layout > .jwxk-plan-aside');
    expect(aside.querySelector('.jwxk-plan-panel.is-managing')).not.toBeNull();
    expect(aside.querySelector('[aria-label="新建方案组"]')).not.toBeNull();
    expect(aside.querySelector('.jwxk-group-summary')).toBeNull();
    expect(aside.textContent).not.toContain('管理方案');
    expect(aside.textContent).not.toContain('名称与目标');
  });

  test('creating a plan group uses an inline sidebar editor instead of another window', async () => {
    const match = window.matchMedia;
    window.matchMedia = query => ({ ...match(query), matches: query === '(min-width: 1200px)' });
    await render();
    const aside = container.querySelector('.jwxk-catalog-layout > .jwxk-plan-aside');
    const create = aside.querySelector('button[aria-label="新建方案组"]');
    await act(async () => {
      create.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(aside.querySelector('.jwxk-plan-inline-editor')).not.toBeNull();
    expect(aside.querySelector('.jwxk-plan-panel.is-managing')).not.toBeNull();
    expect(document.body.querySelector('.ant-modal')).toBeNull();
  });

  test('a bid replacing a candidate on the timetable still participates in plan conflict checks', async () => {
    const round = { ...batch, selection_type_code: '04' };
    const group = { group_id: 'g', name: '投权组', target_count: 1 };
    const item = { ...groups[0].classes[0], plan_group_id: 'g', teaching_class_type: 'FANKC', utility: 8 };
    const match = window.matchMedia;
    window.matchMedia = query => ({ ...match(query), matches: query === '(min-width: 1200px)' });
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch: round, groups: [group], items: [item] });
    getJwxkStatus.mockResolvedValue({ batches: [round] });
    getJwxkSelected.mockResolvedValue({ selection_type_code: '04', selected: [], volunteered: [{ ...item, current_batch_record: true, devoted_weight: 65 }] });
    await render();
    const baseline = courses => act(async () => mockTimetableProps.onPersonalCoursesChange(courses, { ready: true, termCode: batch.term_code }));
    await baseline([]);
    expect(mockTimetableProps.overlayCourses.map(row => row.layer)).toEqual(['pending']);
    expect(container.querySelector('.jwxk-plan-editor-tags').textContent).toBe('已投 65 点无时间冲突');
    await baseline([{ ...item.schedules[0], course_code: 'C2', course_name: '其他课' }]);
    expect(container.querySelector('.jwxk-plan-editor-tags').textContent).not.toContain('无时间冲突');
    expect(container.querySelector('.jwxk-plan-editor-tags').textContent).toContain('时间冲突');
  });

  test('方案组直接提示跨组重叠课程，复查失败可原位重试', async () => {
    const planGroups = ['专业选修', '体育课'].map(name => ({ group_id: name, name, target_count: 1 }));
    const items = [
      { ...groups[0].classes[0], plan_group_id: '专业选修' },
      { ...groups[0].classes[0], class_id: 'other', course_name: '羽毛球', course_code: 'PE', plan_group_id: '体育课' },
    ];
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch, groups: planGroups, items });
    await render();
    await act(async () => mockTimetableProps.onPersonalCoursesChange([], { ready: true, termCode: batch.term_code }));
    await act(async () => container.querySelector('.jwxk-plan-trigger').click());
    const panel = document.querySelector('.jwxk-plan-modal');
    const check = panel.querySelector('[aria-label="检查冲突"]');
    expect(check.textContent).toBe('检查冲突');
    expect(panel.querySelector('.jwxk-plan-editor-tags').textContent).toContain('跨组冲突 · 羽毛球');
    previewJwxkPlan.mockRejectedValueOnce(new Error('本次核验失败'));
    await act(async () => check.click());
    expect(panel.textContent).toContain('本次核验失败');
    expect(check.textContent).toBe('重新检查');
    await act(async () => check.click());
    expect(check.textContent).toBe('检查冲突');
    expect(panel.querySelector('.jwxk-plan-editor-tags').textContent).toContain('羽毛球');
    expect(panel.textContent).not.toContain('本次核验失败');
    expect(saveJwxkPlan).not.toHaveBeenCalled();
  });

  async function choosePlanGroup(panel, name) {
    await act(async () => panel.querySelector('[aria-label="当前方案组"]').closest('.ant-select')
      .querySelector('.ant-select-selector').dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    await act(async () => [...document.querySelectorAll('.ant-select-item-option .jwxk-plan-option')]
      .find(option => option.firstChild.textContent === name).click());
  }

  test('切组后改名和删除只作用于当前组，删除需先确认组名', async () => {
    const planGroups = ['通识', '体育', '专业'].map(name => ({ group_id: name, name, target_count: 1 }));
    const items = planGroups.map(({ name }) => ({ class_id: name, course_name: name + '课', plan_group_id: name }));
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch, groups: planGroups, items });
    saveJwxkPlan.mockResolvedValue({ revision: 1 });
    await render();
    await act(async () => container.querySelector('.jwxk-plan-trigger').click());
    const panel = document.querySelector('.jwxk-plan-modal');
    await choosePlanGroup(panel, '体育');
    await act(async () => panel.querySelector('[aria-label="编辑方案组"]').click());
    const input = panel.querySelector('.jwxk-plan-inline-editor input');
    expect(input.value).toBe('体育');
    expect(document.activeElement).not.toBe(input);
    await act(async () => input.focus());
    expect(input.selectionStart).toBe(input.selectionEnd);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '球类');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => panel.querySelector('button[type="submit"]').click());
    const saved = () => saveJwxkPlan.mock.calls.at(-1)[0];
    expect(saved().groups[1]).toEqual({ group_id: '体育', name: '球类', target_count: 1 });
    expect(saved().items[1].plan_group_name).toBe('球类');
    const confirm = jest.spyOn(Modal, 'confirm').mockImplementation(() => ({}));
    try {
      await act(async () => panel.querySelector('[aria-label="删除当前方案组"]').click());
      const { title, onOk } = confirm.mock.calls[0][0];
      expect(title).toContain('球类');
      expect(saveJwxkPlan).toHaveBeenCalledTimes(1);
      await act(async () => onOk());
      expect(saved().groups.map(group => group.name)).toEqual(['通识', '专业']);
      expect(saved().items.map(item => item.class_id)).toEqual(['通识', '专业']);
      expect(panel.querySelector('.jwxk-plan-group-select').textContent).toContain('专业 · 目标 1 门');
      expect(deselectJwxkCourse).not.toHaveBeenCalled();
    } finally {
      confirm.mockRestore();
    }
  });

  test('方案组在门数、学分和全选之间切换，保存时只发送当前目标', async () => {
    const round = { ...batch, selection_type_code: '04' };
    const group = { group_id: 'g', name: '通识', target_count: 2 };
    const items = ['c1', 'c2'].map(class_id => ({ class_id, course_code: 'C', course_name: '通识课', plan_group_id: 'g', credits: 2.5 }));
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch: round, groups: [group], items });
    saveJwxkPlan.mockResolvedValue({ revision: 1 });
    getJwxkStatus.mockResolvedValue({ batches: [round] });
    getJwxkWeightConfig.mockResolvedValue({ grade_size: 5000 });
    await render();
    const click = text => act(async () => [...document.querySelectorAll('button, .jwxk-goal .ant-segmented-item')]
      .find(node => node.textContent.replace(/\s/g, '') === text).click());
    const edit = () => act(async () => document.querySelector('[aria-label="编辑方案组"]').click());
    await act(async () => container.querySelector('.jwxk-plan-trigger').click());
    const summary = document.querySelector('.jwxk-group-summary');
    expect([...summary.querySelectorAll('button')].map(button => button.getAttribute('aria-label') || button.textContent))
      .toEqual(['检查冲突', '整理未分组', '编辑方案组', '删除当前方案组']);
    expect(summary.querySelector('[aria-label="编辑方案组"]').textContent).toBe('');
    expect(summary.querySelector('[aria-label="删除当前方案组"]').textContent).toBe('');
    await edit();
    expect(document.querySelector('[aria-label="删除当前方案组"]')).toBeNull();
    expect(document.querySelector('[aria-label="目标门数"]').value).toBe('2');
    await click('按学分');
    expect(document.querySelectorAll('.jwxk-goal button')).toHaveLength(2);
    expect(document.querySelector('[aria-label="目标学分"]').value).toBe('2');
    await act(async () => document.querySelector('[aria-label="减少目标学分"]').click());
    expect(document.querySelector('[aria-label="目标学分"]').value).toBe('1.75');
    await click('按门数');
    expect(document.querySelector('[aria-label="目标门数"]').value).toBe('2');
    await click('按学分');
    expect(document.querySelector('[aria-label="目标学分"]').value).toBe('1.75');
    await act(async () => document.querySelector('[aria-label="增加目标学分"]').click());
    await act(async () => document.querySelector('[aria-label="增加目标学分"]').click());
    await click('保存');
    const saved = () => saveJwxkPlan.mock.calls.at(-1)[0].groups[0];
    expect(saved()).toEqual({ group_id: 'g', name: '通识', target_mode: 'credits', target_credits: 2.25 });
    await edit();
    expect(document.querySelector('[aria-label="目标学分"]').value).toBe('2.25');
    await click('全选');
    await click('保存');
    expect(saved()).toEqual({ group_id: 'g', name: '通识', target_mode: 'all' });
    expect(document.querySelector('.jwxk-plan-group-select').textContent).toContain('全选 1 门');
    await click('单次策略投权');
    expect(document.querySelector('.jwxk-weight-modal').textContent).not.toContain('启动自动投权');
    await click('生成建议');
    expect(planJwxkWeights.mock.calls[0][0].groups).toEqual([saved()]);
    expect(createJwxkAutomationTask).not.toHaveBeenCalled();
    expect(actionJwxkAutomationTask).not.toHaveBeenCalled();
    expect(applyJwxkWeights).not.toHaveBeenCalled();
  });

  test('ignores a personal-timetable callback for a different selection term', async () => {
    await render();
    const staleCallback = mockTimetableProps.onPersonalCoursesChange;
    await act(async () => {
      staleCallback([{ course_code: 'OLD' }], { ready: true, termCode: '2025-2026-2' });
    });
    expect(container.textContent).not.toContain('OLD');
    expect(mockTimetableProps.onPersonalCoursesChange).toBe(staleCallback);
  });

  test('clears only the removed courses from saved experiment times', () => {
    expect(clearExperimentSelectionsForClasses(['class'], {
      class: ['exp-1'], other: ['exp-2'],
    })).toEqual({ other: ['exp-2'] });
  });

  test.each(['启动自动投权', '保存草稿'])('从任务页直接%s，无需手动测算或投权', async action => {
    const round = { ...batch, selection_type_code: '04', state: 'open' };
    const groups = ['one', 'two'].map(group_id => ({ group_id, name: group_id, target_count: 1 }));
    const items = groups.map(({ group_id }) => ({ class_id: group_id, course_name: group_id, course_code: group_id,
      plan_group_id: group_id, teaching_class_type: 'FANKC', utility: 5 }));
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch: round, groups, items });
    getJwxkStatus.mockResolvedValue({ batches: [round] });
    getJwxkWeightConfig.mockResolvedValue({ grade_size: 4800 });
    let task;
    listJwxkAutomationTasks.mockImplementation(async () => ({ tasks: task ? [task] : [] }));
    createJwxkAutomationTask.mockImplementationOnce(async input => {
      task = { ...input, task_id: 'w', revision: 3, status: 'draft' };
      return task;
    });
    actionJwxkAutomationTask.mockImplementation(async () => {
      task = { ...task, revision: 4, status: 'waiting' };
      return task;
    });
    await render();
    await act(async () => container.querySelectorAll('.jwxk-workspace-tabs button')[2].click());
    const click = label => act(async () => [...document.querySelectorAll('button')].find(row => row.textContent === label).click());
    await click('配置自动投权');
    expect(document.querySelector('.jwxk-weight-modal').textContent).not.toContain('生成建议');
    await act(async () => document.querySelectorAll('.jwxk-weight-group-picker input')[1].click());
    await act(async () => {
      const input = document.querySelector('[aria-label="自动投权上限"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '80');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(action);
    expect(task.weight_limit).toBe(80);
    expect(task.groups).toEqual([groups[0]]);
    expect(task.items.map(item => item.class_id)).toEqual(['one']);
    expect(task.grade_size).toBe(4800);
    if (action === '启动自动投权') {
      expect(actionJwxkAutomationTask).toHaveBeenCalledWith('w', 'start', { revision: 3, group_ids: ['one'] });
    } else expect(actionJwxkAutomationTask).not.toHaveBeenCalled();
    expect(planJwxkWeights).not.toHaveBeenCalled();
    expect(applyJwxkWeights).not.toHaveBeenCalled();
  });

  test('weight start chooses a subset and resume restores it without dropping the other bindings', async () => {
    const round = { ...batch, selection_type_code: '04', state: 'open' };
    const groups = ['one', 'two'].map(group_id => ({ group_id, name: group_id, target_count: 1 }));
    const items = groups.map(({ group_id }) => ({ class_id: group_id, course_name: group_id, course_code: group_id,
      plan_group_id: group_id, teaching_class_type: 'FANKC', utility: 5 }));
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch: round, groups, items });
    getJwxkStatus.mockResolvedValue({ batches: [round] });
    let task = { groups, items, task_type: 'weight_strategy', batch_code: 'batch', task_id: 'w', revision: 6, status: 'draft' };
    listJwxkAutomationTasks.mockImplementation(async () => ({ tasks: [task] }));
    actionJwxkAutomationTask.mockImplementation(async (_, action, options) => {
      task = action === 'start' ? { ...task, active_weight_group_ids: options.group_ids, status: 'waiting' }
        : { ...task, status: 'paused', revision: 8 };
      return task;
    });
    await render();
    await act(async () => container.querySelectorAll('.jwxk-workspace-tabs button')[2].click());
    const click = label => act(async () => [...document.querySelectorAll('button')].find(row => row.textContent === label).click());
    const checks = () => [...document.querySelectorAll('.jwxk-weight-group-picker input')];
    await click('启动本轮投权');
    expect(actionJwxkAutomationTask).not.toHaveBeenCalled();
    await act(async () => checks()[1].click());
    await click('启动所选 1 组');
    expect(actionJwxkAutomationTask).toHaveBeenCalledWith('w', 'start', { revision: 6, group_ids: ['one'] });
    expect(container.querySelector('.jwxk-weight-group[data-excluded]').textContent).toContain('未参与');
    await click('暂停本轮');
    await click('继续本轮投权');
    expect(checks().map(input => input.checked)).toEqual([true, false]);
    await act(async () => checks()[0].click());
    expect(document.querySelector('.jwxk-weight-modal .ant-btn-primary').disabled).toBe(true);
    await act(async () => checks()[1].click());
    await click('启动所选 1 组');
    expect(actionJwxkAutomationTask).toHaveBeenLastCalledWith('w', 'start', { revision: 8, group_ids: ['two'] });
  });

  test('weight setup restores the bound subset and changing a bid never submits over budget', async () => {
    const round = { ...batch, selection_type_code: '04' };
    const planGroups = ['g', 'other'].map(group_id => ({ group_id, name: group_id, target_count: 2 }));
    const items = ['a', 'b', 'c'].map(class_id => ({ class_id, course_code: class_id, course_name: class_id,
      plan_group_id: class_id === 'c' ? 'other' : 'g', teaching_class_type: 'FANKC', utility: 5 }));
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch: round, groups: planGroups, items });
    getJwxkStatus.mockResolvedValue({ batches: [round] });
    getJwxkWeightConfig.mockResolvedValue({ grade_size: 5000 });
    listJwxkAutomationTasks.mockResolvedValue({ tasks: [{ task_type: 'weight_strategy', task_id: 'w',
      grade_size: 360, bound_group_ids: ['g'], groups: [planGroups[0]], status: 'draft', items: items.slice(0, 2) }] });
    const courses = items.slice(0, 2).map(row => ({ ...row, bid: 50, weight: 50 }));
    planJwxkWeights.mockResolvedValue({ groups: [planGroups[0]], items: courses, courses,
      budget: 100, budget_used: 100, used: 100, minimum: 5, step: 5 });
    await render();
    const button = name => [...document.querySelectorAll('button')].find(row => row.textContent === name);
    await act(async () => container.querySelector('.jwxk-plan-trigger').click());
    await act(async () => button('单次策略投权').click());
    await act(async () => button('生成建议').click());
    const request = planJwxkWeights.mock.calls[0][0];
    expect(request.grade_size).toBe(360);
    expect(request.items.map(row => row.class_id)).toEqual(['a', 'b']);
    const field = name => document.querySelector(`[aria-label="${name}"]`);
    await act(async () => field('a加点').click());
    expect(field('a投权').value).toBe('55');
    expect(field('a固定点数').getAttribute('aria-checked')).toBe('true');
    expect(field('b投权').value).toBe('45');
    expect(button('核对投权').disabled).toBe(false);
    await act(async () => field('a减点').click());
    expect(document.querySelector('.bid-budget').textContent).toContain('剩余 0 点');
    await act(async () => button('恢复建议').click());
    expect(field('a投权').value).toBe('50');
    expect(field('b投权').value).toBe('50');
    expect(button('核对投权').disabled).toBe(false);
    expect(applyJwxkWeights).not.toHaveBeenCalled();
  });

  const grabRound = { ...batch, state: 'active', can_enter: true };
  const grabCourse = {
    ...groups[0].classes[0], selection_source: 'yxkcyx', record_batch_code: 'batch',
    current_batch_record: true, operation_allowed: true, selected_count: 21, capacity: 40,
  };
  const openResults = async (result, round = grabRound) => {
    getJwxkStatus.mockResolvedValue({ batches: [round] });
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch: round, items: [], groups: [] });
    getJwxkSelected.mockResolvedValue(result);
    await render();
    await act(async () => container.querySelectorAll('.jwxk-workspace-tabs button')[1].click());
  };
  const refreshResults = () => act(async () => container.querySelector('.jwxk-header-refresh').click());

  test('退选时逐项确认相关任务，只有确认退选才提交选择', async () => {
    await openResults({ selected: [grabCourse], volunteered: [] });
    getJwxkTaskImpact.mockResolvedValueOnce([
      { task_id: 'swap', batch_code: 'batch', name: '换入网球', effect: '有空位时会尝试选入网球', review_key: 'swap-drop' },
      { task_id: 'later', batch_code: 'next', batch_name: '第二轮补选', name: '通识补选', effect: '可能重新抢选', review_key: 'next-retry' },
    ]);
    const confirm = jest.spyOn(Modal, 'confirm').mockImplementation(() => ({}));
    const node = document.createElement('div');
    const dialog = createRoot(node);
    try {
      await act(async () => container.querySelector('.jwxk-result-card button').click());
      expect(getJwxkTaskImpact).toHaveBeenCalledWith({ batch_code: 'batch', term_code: batch.term_code, bid: false,
        items: [{ course_code: 'C1', class_id: 'class', withdraw_only: true }] });
      const { content, onOk } = confirm.mock.calls[0][0];
      await act(async () => dialog.render(content));
      const boxes = node.querySelectorAll('input[type="checkbox"]');
      expect(Array.from(boxes, checkbox => checkbox.checked)).toEqual([true, true]);
      expect(node.textContent).toContain('可能重新抢选');
      expect(node.textContent).toContain('第二轮补选');
      await act(async () => boxes[1].click());
      expect(deselectJwxkCourse).not.toHaveBeenCalled();
      expect(actionJwxkAutomationTask).not.toHaveBeenCalled();
      deselectJwxkCourse.mockResolvedValueOnce({ success: false });
      await act(async () => onOk());
      expect(deselectJwxkCourse).toHaveBeenCalledWith(expect.objectContaining({ pause_tasks: { 'swap-drop': true, 'next-retry': false } }));
    } finally {
      await act(async () => dialog.unmount());
      confirm.mockRestore();
    }
  });

  test('关联任务读取失败时可重试，预览期间不发退选请求', async () => {
    await openResults({ selected: [grabCourse], volunteered: [] });
    getJwxkTaskImpact.mockRejectedValueOnce(new Error('offline'));
    const confirm = jest.spyOn(Modal, 'confirm').mockImplementation(() => ({}));
    try {
      const button = container.querySelector('.jwxk-result-card button');
      await act(async () => button.click());
      expect(confirm).not.toHaveBeenCalled();
      await act(async () => button.click());
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(deselectJwxkCourse).not.toHaveBeenCalled();
    } finally { confirm.mockRestore(); }
  });

  test('a failed roster read retains cards as read-only and a partial market refresh does not claim fresh counts', async () => {
    const result = { selected: [grabCourse], volunteered: [] };
    await openResults(result);
    const card = () => container.querySelector('.jwxk-result-card');
    expect(card().querySelector('button')).not.toBeNull();
    getJwxkSelected.mockResolvedValueOnce({ ...result, selected: [], unavailable_feeds: ['selected'] });
    await refreshResults();
    expect(card().textContent).toContain('测试选修课');
    expect(card().querySelector('button')).toBeNull();
    expect(container.querySelector('.jwxk-results').textContent).toContain('刷新');
    getJwxkSelected.mockResolvedValueOnce({ ...result, market_requested: true, market_complete: false });
    await refreshResults();
    expect(container.querySelector('.jwxk-results').textContent).toContain('人数');
    expect(container.querySelector('.jwxk-results .ant-alert').textContent).toContain('人数');
    expect(container.querySelector('.jwxk-header-refresh').textContent).not.toContain('·');
    expect(card().querySelector('button')).not.toBeNull();
    await refreshResults();
    expect(container.querySelector('.jwxk-results .ant-alert')).toBeNull();
  });

  test('returning to results can refresh counts before a superseded request resolves', async () => {
    const result = { selected: [grabCourse], volunteered: [] };
    await openResults(result);
    let release;
    getJwxkSelected.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await refreshResults();
    getJwxkSelected.mockResolvedValueOnce(result).mockResolvedValueOnce({
      ...result, selected: [{ ...grabCourse, selected_count: 32 }],
    });
    const tabs = container.querySelectorAll('.jwxk-workspace-tabs button');
    await act(async () => tabs[0].click());
    await act(async () => tabs[1].click());
    await act(async () => release({ ...result, selected: [] }));
    expect(container.querySelector('.jwxk-result-card').textContent).toContain('已选人数 32');
  });

  test('a pending withdrawal stays tied to the confirmed class and cannot remove a new round’s record', async () => {
    const prior = { ...grabCourse, record_batch_relation: 'other', record_batch_code: 'prior', current_batch_record: false };
    await openResults({ selected: [prior], volunteered: [] });
    let release;
    deselectJwxkCourse.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const confirm = jest.spyOn(Modal, 'confirm').mockImplementation(() => ({}));
    try {
      await act(async () => container.querySelector('.jwxk-result-card button').click());
      const dialog = confirm.mock.calls[0][0];
      expect(dialog.content).toContain('跨轮次');
      let pending;
      await act(async () => {
        pending = dialog.onOk();
        await dialog.onOk();
      });
      expect(deselectJwxkCourse).toHaveBeenCalledTimes(1);
      const next = { ...grabRound, code: 'next' };
      getJwxkStatus.mockResolvedValue({ batches: [next] });
      readJwxkPlan.mockResolvedValue({ batch_code: 'next', batch: next, items: [], groups: [] });
      getJwxkSelected.mockResolvedValue({ selected: [{ ...grabCourse, record_batch_code: 'next', course_name: '新轮次的课' }], volunteered: [] });
      await act(async () => navigateTo('/selection/next'));
      await act(async () => {
        release({ success: true });
        await pending;
        await dialog.onOk();
      });
      expect(deselectJwxkCourse).toHaveBeenCalledTimes(1);
      expect(deselectJwxkCourse).toHaveBeenCalledWith(expect.objectContaining({
        batch_code: 'batch', class_id: 'class', course_code: 'C1', record_batch_code: 'prior',
      }));
      expect(container.querySelector('.jwxk-results').textContent).toContain('新轮次的课');
    } finally {
      confirm.mockRestore();
    }
  });

  test('a bid removed during budget loading cannot reopen a stale weight editor', async () => {
    const bid = { ...grabCourse, record_selection_type_code: '04', selection_source: 'fakcyx',
      teaching_class_type: 'FANKC', devoted_weight: 25, weight_participant_count: 34 };
    await openResults({ selected: [], volunteered: [bid] }, { ...grabRound, selection_type_code: '04' });
    let release;
    getJwxkWeightConfig.mockResolvedValue({});
    getJwxkWeightBudget.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await act(async () => container.querySelector('.jwxk-result-card button').click());
    getJwxkSelected.mockResolvedValueOnce({ selected: [], volunteered: [] });
    await refreshResults();
    await act(async () => release({ minimum: 5, step: 5, remaining: 75 }));
    expect(document.querySelector('.bid-stepper')).toBeNull();
    expect(applyJwxkWeights).not.toHaveBeenCalled();
  });

  test('withdrawal verification distinguishes two classes of one course', async () => {
    const otherClass = { ...grabCourse, class_id: 'other', teacher: '另一班教师' };
    await openResults({ selected: [grabCourse, otherClass], volunteered: [] });
    deselectJwxkCourse.mockResolvedValueOnce({ success: true, queued: true });
    getJwxkSelected.mockResolvedValueOnce({ selected: [otherClass], volunteered: [] });
    const confirm = jest.spyOn(Modal, 'confirm').mockImplementation(() => ({}));
    try {
      await act(async () => container.querySelector('.jwxk-result-card button').click());
      await act(async () => {
        await confirm.mock.calls[0][0].onOk();
        await new Promise(resolve => setTimeout(resolve, 300));
      });
      expect(container.querySelectorAll('.jwxk-result-card')).toHaveLength(1);
      expect(container.querySelector('.jwxk-result-card').textContent).toContain('另一班教师');
    } finally {
      confirm.mockRestore();
    }
  });

  test('a rejected withdrawal keeps the candidate in its original plan group', async () => {
    const match = window.matchMedia;
    window.matchMedia = query => ({ ...match(query), matches: query === '(min-width: 1200px)' });
    const round = { ...grabRound, selection_type_code: '04' };
    const bid = { ...grabCourse, plan_group_id: 'g', selection_source: 'fakcyx', teaching_class_type: 'FANKC', devoted_weight: 25 };
    getJwxkStatus.mockResolvedValue({ batches: [round] });
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch: round, items: [bid], groups: [{ group_id: 'g', name: '通识', target_count: 1 }] });
    getJwxkSelected.mockResolvedValue({ selection_type_code: '04', selected: [], volunteered: [bid] });
    deselectJwxkCourse.mockResolvedValueOnce({ success: false, state: 'rejected' });
    await render();
    const button = name => [...document.querySelectorAll('button')].find(row => row.textContent.replace(/\s/g, '') === name);
    await act(async () => container.querySelector('.jwxk-plan-editor-item button[aria-label^="移出"]').click());
    await act(async () => button('移出并退选').click());
    expect(deselectJwxkCourse).toHaveBeenCalledWith(expect.objectContaining({ class_id: 'class', devoted_weight: 25 }));
    expect(saveJwxkPlan).not.toHaveBeenCalled();
    expect(container.querySelector('.jwxk-plan-aside').textContent).toContain('测试选修课');
  });

  test('weight results keep a same-term grab, an unattributed course and a current bid distinct', async () => {
    const round = { ...batch, selection_type_code: '04', state: 'active', can_enter: true };
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch: round, items: [], groups: [] });
    getJwxkStatus.mockResolvedValue({ batches: [round] });
    const grab = { ...groups[0].classes[0], record_batch_relation: 'other', record_selection_type_code: '02',
      current_batch_record: false, confirmed_for_term: true, operation_allowed: false, selected_count: 21, capacity: 40 };
    const unknown = { ...grab, class_id: 'uncertain', course_code: 'C2', course_name: '已排课程',
      record_batch_relation: 'unknown', record_selection_type_code: '', selected_count: 0, capacity: 0 };
    const bid = { class_id: 'bid', course_code: 'C3', course_name: '投权课程', teaching_class_type: 'FANKC',
      record_batch_relation: 'current', record_selection_type_code: '04', current_batch_record: true,
      devoted_weight: 25, weight_participant_count: 34, capacity: 30, operation_allowed: true };
    getJwxkSelected.mockResolvedValue({ selected: [grab, unknown], volunteered: [grab, bid], complete: true });
    await render();
    const group = container.querySelector('.jwxk-course-group');
    await act(async () => group.click());
    const catalogRow = group.querySelector('.jwxk-inline-class');
    expect(catalogRow.textContent).toContain('抢选成功');
    expect(catalogRow.textContent).not.toMatch(/立即投权|投放权重|调整权重|退选/);
    await act(async () => container.querySelectorAll('.jwxk-workspace-tabs button')[1].click());
    const section = name => container.querySelector(`.jwxk-results [aria-label="${name}"]`);
    expect(container.querySelectorAll('.jwxk-results article')).toHaveLength(3);
    const other = section('其他轮次');
    expect(other.textContent).toContain('抢选成功');
    expect(other.textContent).toContain('已选人数 21 / 容量 40');
    expect(other.textContent).not.toMatch(/投注|可选容量/);
    expect(other.querySelector('button')).toBeNull();
    expect(section('未注明轮次').textContent).not.toMatch(/人数|容量|抢选|投权/);
    const current = section('本轮权重选课');
    expect(current.textContent).toContain('已投 25 点');
    expect(current.textContent).toContain('34 / 30超额 4 人');
    expect(current.textContent).toContain('预估成功率');
    expect(other.querySelector('.jwxk-bid-stats')).toBeNull();
    expect(current.textContent).toContain('调整权重');
  });

  test('本轮手动志愿按实际投点估算成功率，快读改点时只沿用同一教学班的人数', async () => {
    const round = { ...batch, selection_type_code: '04', state: 'active' };
    const bid = { class_id: 'a', course_code: 'A', course_name: '逻辑学', record_batch_code: 'batch', current_batch_record: true };
    let points = 50;
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch: round, groups: [], items: [] });
    getJwxkStatus.mockResolvedValue({ batches: [round] });
    getJwxkWeightBudget.mockImplementation(async () => ({ total: 105, remaining: 105 - points, minimum: 5,
      usage_known: true, market_bidders: 7740, market_peak: 1200, grade_size: 5000 }));
    getJwxkSelected.mockImplementation(async (_, { includeMarket }) => ({ selected: [], volunteered: [
      { ...bid, devoted_weight: points, ...(includeMarket ? { capacity: 150, weight_participant_count: 185 }
        : bid.class_id === 'a' ? { capacity: 0, weight_participant_count: 0 } : {}) },
      { ...bid, class_id: 'other', record_batch_code: 'old', record_batch_relation: 'other', current_batch_record: false,
        devoted_weight: 95, capacity: 150, weight_participant_count: 185 },
    ] }));
    await render();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)); });
    const tick = ms => act(async () => { jest.advanceTimersByTime(ms); });
    jest.useFakeTimers();
    try {
      await act(async () => container.querySelectorAll('.jwxk-workspace-tabs button')[1].click());
      await tick(300);
      const current = container.querySelector('[aria-label="本轮权重选课"]');
      expect(current.textContent).toContain('预估成功率97.0%');
      expect(container.querySelector('[aria-label="其他轮次"]').textContent).not.toContain('成功率');
      points = 80;
      await tick(10000);
      await tick(300);
      expect(current.textContent).toContain('已投 80 点');
      expect(current.textContent).toContain('预估成功率99.6%');
      bid.class_id = 'b';
      await tick(10000);
      expect(current.textContent).not.toContain('185 / 150');
      expect(current.textContent).toContain('预估成功率—');
      expect(planJwxkWeights).not.toHaveBeenCalled();
      expect(applyJwxkWeights).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  test('an admitted course from another mode can only be dropped as an enrollment, even when mirrored', async () => {
    const admitted = { ...grabCourse, record_batch_relation: 'other', record_batch_code: 'weight', record_selection_type_code: '04', current_batch_record: false };
    await openResults({ selected: [admitted], volunteered: [{ ...admitted, selection_source: 'xgxkyx', devoted_weight: 50 }] });
    const card = container.querySelector('.jwxk-result-card');
    expect(container.querySelectorAll('.jwxk-result-card')).toHaveLength(1);
    expect(card.textContent).toContain('权重选课 · 已选');
    expect(card.textContent).not.toMatch(/调整权重|撤回志愿/);
    const confirm = jest.spyOn(Modal, 'confirm').mockImplementation(() => ({}));
    try {
      await act(async () => card.querySelector('button').click());
      expect(confirm.mock.calls[0][0].content).toContain('跨轮次退选');
      expect(deselectJwxkCourse).not.toHaveBeenCalled();
      deselectJwxkCourse.mockResolvedValueOnce({ success: false });
      await act(async () => confirm.mock.calls[0][0].onOk());
      expect(deselectJwxkCourse).toHaveBeenCalledWith(expect.objectContaining({ batch_code: 'batch', selection_source: 'yxkcyx', record_batch_code: 'weight', devoted_weight: undefined }));
    } finally { confirm.mockRestore(); }
  });

  test('查看抢选结果时，原投权轮次先截止，只保留当前轮次许可的撤回', async () => {
    const deadline = Date.parse('2026-12-27T09:00:00+08:00');
    const status = offset => ({ official_time: deadline + offset, batches: [
      { ...grabRound, end_time: '2026-12-27 12:00:00' },
      { ...grabRound, code: 'earlier', name: '第一轮投权', selection_type_code: '04', end_time: '2026-12-27 09:00:00',
        state: offset < 0 ? 'active' : 'ended', can_enter: offset < 0 },
    ] });
    const bid = { class_id: 'C', course_code: 'C', course_name: '跨轮志愿', record_batch_code: 'earlier',
      selection_source: 'xgxkyx', record_batch_relation: 'other', record_selection_type_code: '04',
      current_batch_record: false, operation_allowed: true, devoted_weight: 25 };
    getJwxkStatus.mockResolvedValue(status(-10000));
    getJwxkSelected.mockResolvedValue({ selection_type_code: '02', selected: [], volunteered: [bid] });
    await render();
    await act(async () => container.querySelectorAll('.jwxk-workspace-tabs button')[1].click());
    const card = () => container.querySelector('.jwxk-result-card').textContent;
    expect(card()).toContain('调整权重');
    jest.useFakeTimers();
    try {
      getJwxkStatus.mockClear().mockResolvedValue(status(1000));
      await act(async () => window.dispatchEvent(new CustomEvent('neu-jwxk-connection-status', { detail: status(-5000) })));
      await act(async () => jest.advanceTimersByTime(6000));
      expect(getJwxkStatus).toHaveBeenCalledTimes(1);
      expect(card()).toContain('撤回志愿');
      expect(card()).not.toContain('调整权重');
      expect(getJwxkTaskImpact).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  test('editing from grab results rechecks the exact original bid and submits to its own weight round', async () => {
    const original = { ...grabRound, code: 'weight', selection_type_code: '04', name: '原投权轮次' };
    const bid = { class_id: 'C', course_name: '跨轮志愿', course_code: 'C', teaching_class_type: 'XGKC', selection_source: 'xgxkyx',
      record_batch_code: original.code, record_selection_type_code: '04', record_batch_relation: 'other',
      devoted_weight: 25, current_batch_record: false, operation_allowed: true };
    getJwxkStatus.mockResolvedValue({ batches: [grabRound, original, { ...original, code: 'closed', state: 'ended', can_enter: false }] });
    getJwxkWeightConfig.mockResolvedValue({});
    getJwxkWeightBudget.mockResolvedValue({ minimum: 5, step: 5, remaining: 5 });
    let points = 30;
    getJwxkSelected.mockImplementation(async code => code === 'weight'
      ? { selection_type_code: '04', term_code: batch.term_code, complete: true, selected: [], volunteered: [
        { ...bid, current_batch_record: true, record_batch_relation: 'current', devoted_weight: points },
      ] }
      : { selection_type_code: '02', selected: [grabCourse], volunteered: [
        { ...bid, operation_allowed: false, check_original_bid: true }, { ...bid, class_id: 'old', record_batch_code: 'closed' },
      ] });
    await render();
    await act(async () => container.querySelectorAll('.jwxk-workspace-tabs button')[1].click());
    const button = label => [...document.querySelectorAll('button')].find(row => row.textContent === label);
    const cards = container.querySelectorAll('[aria-label="其他轮次"] .jwxk-result-card');
    expect(cards[0].textContent).toContain('调整权重');
    expect(cards[0].textContent).not.toContain('撤回志愿');
    expect(cards[1].textContent).toContain('撤回志愿');
    expect(cards[1].textContent).not.toContain('调整权重');
    const withdrawal = jest.spyOn(Modal, 'confirm').mockImplementation(() => ({}));
    try {
      await act(async () => cards[1].querySelector('button').click());
      expect(withdrawal.mock.calls[0][0].content).toContain('原轮次已结束');
      expect(getJwxkTaskImpact).toHaveBeenLastCalledWith(expect.objectContaining({ batch_code: 'closed', bid: true }));
      expect(deselectJwxkCourse).not.toHaveBeenCalled();
    } finally { withdrawal.mockRestore(); }
    await act(async () => button('调整权重').click());
    expect(document.querySelector('.bid-stepper')).toBeNull();
    points = 25;
    await act(async () => button('调整权重').click());
    expect(getJwxkWeightConfig).toHaveBeenCalledWith(batch.term_code, 'weight');
    expect(getJwxkWeightBudget).toHaveBeenCalledWith('weight', expect.any(Object));
    expect(document.querySelectorAll('.bid-stepper')).toHaveLength(1);
    expect(document.querySelector('.jwxk-weight-plan .ant-modal-title').textContent).toContain('原投权轮次');
    await act(async () => document.querySelector('[aria-label="跨轮志愿加点"]').click());
    const confirm = jest.spyOn(Modal, 'confirm').mockImplementation(() => ({}));
    try {
      await act(async () => button('核对投权').click());
      expect(confirm.mock.calls[0][0].title).toContain('原投权轮次');
      expect(applyJwxkWeights).not.toHaveBeenCalled();
      applyJwxkWeights.mockResolvedValueOnce({ completed: true });
      await act(async () => confirm.mock.calls[0][0].onOk());
      expect(applyJwxkWeights).toHaveBeenCalledWith({ batch_code: 'weight', term_code: batch.term_code,
        items: [expect.objectContaining({ class_id: 'C', weight: 30, current_weight: 25 })] });
      expect(getJwxkTaskImpact).toHaveBeenCalledWith({ batch_code: 'weight', term_code: batch.term_code, bid: true,
        items: [{ course_code: 'C', class_id: 'C', withdraw_only: false }] });
    } finally { confirm.mockRestore(); }
  });

  test('transfers between existing bids at full budget and confirms only changed classes', async () => {
    const round = { ...batch, selection_type_code: '04', state: 'open' };
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch: round, items: [], groups: [] });
    getJwxkStatus.mockResolvedValue({ batches: [round] });
    const volunteered = ['A', 'B', 'C', 'external'].map((name, index) => ({ class_id: name, course_name: name,
      course_code: name, teaching_class_type: 'FANKC', devoted_weight: [50, 45, 5, 30][index], current_batch_record: index < 3 }));
    getJwxkSelected.mockResolvedValue({ selected: [], volunteered, complete: true });
    getJwxkWeightConfig.mockResolvedValue({});
    getJwxkWeightBudget.mockResolvedValue({ minimum: 5, step: 5, remaining: 0 });
    await render();
    await act(async () => container.querySelectorAll('.jwxk-workspace-tabs button')[1].click());
    const button = label => [...document.querySelectorAll('button')].find(row => row.textContent === label);
    await act(async () => button('调整权重').click());
    expect(document.querySelectorAll('.bid-stepper')).toHaveLength(3);
    expect(button('核对投权').disabled).toBe(true);
    expect(document.querySelector('[aria-label="C减点"]').disabled).toBe(true);
    await act(async () => document.querySelector('[aria-label="A加点"]').click());
    expect(document.querySelector('[aria-label="B投权"]').value).toBe('40');
    await act(async () => {
      button('核对投权').click();
      await new Promise(resolve => setTimeout(resolve, 50));
    });
    expect(document.querySelectorAll('.bid-confirm > div')).toHaveLength(2);
    expect(document.querySelector('.bid-confirm').textContent).toContain('撤回 50 点，投 55 点');
    expect(applyJwxkWeights).not.toHaveBeenCalled();
    await act(async () => document.querySelector('.ant-modal-confirm .ant-btn-default').click());
  });

  test('held-only comparison leaves bids intact until adoption, saves the changed pin and keeps unspent points', async () => {
    const round = { ...batch, selection_type_code: '04', state: 'open' };
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch: round, groups: [], items: [] });
    getJwxkStatus.mockResolvedValue({ batches: [round] });
    const volunteered = ['A', 'B'].map(class_id => ({ class_id, course_name: class_id, course_code: class_id,
      teaching_class_type: 'FANKC', devoted_weight: 40, current_batch_record: true }));
    getJwxkSelected.mockResolvedValue({ selected: [], volunteered, complete: true });
    getJwxkWeightConfig.mockResolvedValue({ grade_size: 120, pinned: { A: 40 } });
    getJwxkWeightBudget.mockResolvedValue({ minimum: 5, step: 5, remaining: 20 });
    planJwxkWeights.mockResolvedValue({ budget: 100, used: 100,
      items: volunteered.map((row, i) => ({ ...row, current_weight: 40, bid: i ? 45 : 55 })) });
    applyJwxkWeights.mockResolvedValue({ completed: true });
    await render();
    await act(async () => container.querySelectorAll('.jwxk-workspace-tabs button')[1].click());
    const button = label => [...document.querySelectorAll('button')].find(row => row.textContent === label);
    const field = label => document.querySelector('[aria-label="' + label + '"]');
    await act(async () => button('调整权重').click());
    expect(field('A固定点数').getAttribute('aria-checked')).toBe('true');
    await act(async () => field('A固定点数').click());
    expect(button('核对固定设置').disabled).toBe(false);
    await act(async () => field('A固定点数').click());
    await act(async () => button('测算建议').click());
    expect(planJwxkWeights).toHaveBeenCalledWith(expect.objectContaining({ held_only: true, grade_size: 120 }));
    expect(field('A投权').value).toBe('40');
    await act(async () => button('解锁并采纳全部').click());
    expect(field('B投权').value).toBe('45');
    expect(field('A固定点数').getAttribute('aria-checked')).toBe('false');
    await act(async () => button('还原').click());
    expect(field('A固定点数').getAttribute('aria-checked')).toBe('true');
    await act(async () => field('A采纳 55 点').click());
    expect(field('B投权').value).toBe('40');
    expect(document.querySelector('.bid-budget').textContent).toContain('剩余 5 点');
    await act(async () => field('A加点').click());
    await act(async () => {
      button('核对投权').click();
      await new Promise(resolve => setTimeout(resolve, 50));
    });
    expect(applyJwxkWeights).not.toHaveBeenCalled();
    await act(async () => document.querySelector('.ant-modal-confirm .ant-btn-primary').click());
    expect(applyJwxkWeights.mock.calls[0][0].items).toEqual([expect.objectContaining({ class_id: 'A', weight: 60, pinned: true, was_pinned: true })]);
  });

  test.each([false, true])('restores an unfinished weight application, including withdraw-only targets: %s', async withdrawOnly => {
    const weightBatch = { ...batch, selection_type_code: '04' };
    readJwxkPlan.mockResolvedValue({ batch_code: 'batch', batch: weightBatch, items: [], groups: [] });
    getJwxkStatus.mockResolvedValue({ batches: [weightBatch] });
    const items = [{ class_id: 'class', course_code: 'C1', course_name: '待核验课程', teaching_class_type: 'FANKC', weight: 20 }];
    if (withdrawOnly) items.push({ class_id: 'old-class', course_code: 'C2', course_name: '待撤回课程', teaching_class_type: 'FANKC', weight: 0, withdraw_only: true });
    getJwxkWeightConfig.mockResolvedValue({ grade_size: 5000, pending_application: {
      recovery: true, budget: 20, used: 20, minimum: 5, step: 1, items, courses: items, groups: [], warnings: [],
    } });
    applyJwxkWeights.mockResolvedValue({ completed: false, results: [] });
    await render();
    await act(async () => container.querySelector('.jwxk-plan-trigger').click());
    const open = [...document.querySelectorAll('button')].find(button => button.textContent === '单次策略投权');
    expect(open).toBeDefined();
    await act(async () => {
      open.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 50));
    });
    expect(getJwxkWeightConfig).toHaveBeenCalledWith('2026-2027-1', 'batch');
    expect(document.body.textContent).toContain('继续未完成的投权方案');
    expect(document.body.textContent).not.toContain('代理值：保守');
    expect(document.body.querySelector('input[aria-label="待核验课程投权"]').disabled).toBe(true);
    const resume = [...document.body.querySelectorAll('button')].find(button => button.textContent === '继续核验并完成');
    await act(async () => {
      resume.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 50));
    });
    const confirm = [...document.body.querySelectorAll('.ant-modal-confirm button')].find(button => button.textContent === '确认并逐项提交');
    expect(confirm).toBeDefined();
    if (withdrawOnly) expect(document.body.textContent).toContain('仅撤回原志愿，本次不再投放');
    await act(async () => {
      confirm.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 100));
    });
    expect(applyJwxkWeights).toHaveBeenCalledWith({ batch_code: 'batch', term_code: '2026-2027-1', items });
    expect(document.body.textContent).toContain('继续未完成的投权方案');
  });
});
