import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { Modal } from 'antd';
import AcademicReportPage, {
  calcElectiveRemainingCredits,
  calcRequiredRemainingCredits,
} from './AcademicReportPage';
import { columnSettings, loadSetting } from '../utils/settings';
import { useCachedResource } from '../resources/ResourceStore';
import { getCourseOutlineOverview } from '../services/api';
import { clearSystemMessagePromptMemory } from '../utils/systemMessagePrompt';

// This test covers the pure credit aggregation rule. Keep the page's remote
// course-outline integration outside this unit-test boundary so Jest never
// needs to load Axios' ESM entrypoint in the legacy react-scripts runtime.
jest.mock('../services/api', () => ({
  getCourseOutlineOverview: jest.fn(),
  getCourseOutlineMetadata: jest.fn().mockResolvedValue({ items: [] }),
  getCourseOutlineMetadataSyncStatus: jest.fn(),
  startCourseOutlineMetadataSync: jest.fn(),
}));

jest.mock('../resources/ResourceStore', () => ({
  useCachedResource: jest.fn(),
  useResourceIdentity: () => 'test-account',
}));

jest.mock('../utils/settings', () => ({
  columnSettings: {
    load: jest.fn(defaults => defaults),
    save: jest.fn(),
    reset: jest.fn(),
  },
  loadSetting: jest.fn(),
  saveSetting: jest.fn(),
}));

const electiveNode = (overrides = {}) => ({
  wid: overrides.name || 'node',
  name: '选修类别',
  path: '选修类别',
  path_array: ['选修类别'],
  requirement_type: 'elective',
  required_credits: 0,
  earned_credits: 0,
  remaining_credits: 0,
  is_completed: true,
  children: [],
  ...overrides
});

beforeEach(() => {
  columnSettings.load.mockImplementation(defaults => defaults);
  loadSetting.mockReturnValue(true);
});

test('双重约束按子类最低差额和父类总量差额自底向上去重', () => {
  const parent = electiveNode({
    name: '通识选修类',
    required_credits: 10,
    earned_credits: 6,
    remaining_credits: 4,
    aggregate_remaining_credits: 4,
    requires_child_minimums_and_total: true,
    is_completed: false,
    children: [
      electiveNode({
        name: '带内部规则的子类',
        required_credits: 4,
        earned_credits: 2,
        remaining_credits: 2,
        is_completed: false,
        children: [
          electiveNode({
            name: '内部一',
            required_credits: 1,
            earned_credits: 1,
            remaining_credits: 0
          }),
          electiveNode({
            name: '内部二',
            required_credits: 1,
            earned_credits: 1,
            remaining_credits: 0
          })
        ]
      }),
      electiveNode({
        name: '已达标子类',
        required_credits: 4,
        earned_credits: 4,
        remaining_credits: 0
      })
    ]
  });

  // 子类自身缺 2，父类总量还缺 4；最终至少再修 4，而不是漏算为 2
  // 或重复累加为 6。
  expect(calcElectiveRemainingCredits([parent])).toBe(4);
});

test('已选课程占满学分后不再计入选课缺口', () => {
  const selectedButNotPassed = {
    wid: 'required-selected',
    name: '必修',
    path: '学科基础类 > 必修',
    path_array: ['学科基础类', '必修'],
    requirement_type: 'required',
    required_credits: 4.5,
    passed_credits: 0,
    selected_credits: 4.5,
    earned_credits: 4.5,
    remaining_credits: 0,
    is_completed: false,
    courses: [
      { credit: 2, is_selected: true, is_passed: false },
      { credit: 2.5, is_selected: true, is_passed: false },
    ],
    children: [],
  };

  expect(calcRequiredRemainingCredits([selectedButNotPassed])).toBe(0);
});

function prepareMobileScreen() {
  global.IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = window.matchMedia || (() => ({
    matches: false,
    addListener: jest.fn(),
    removeListener: jest.fn(),
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  }));
  global.ResizeObserver = global.ResizeObserver || class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = () => act(async () => root.render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <AcademicReportPage />
    </MemoryRouter>,
  ));
  const dispose = async () => {
    await act(async () => root.unmount());
    container.remove();
    global.IS_REACT_ACT_ENVIRONMENT = false;
  };
  return { container, render, dispose };
}

test('大纲不可用时课程详情仍分别显示培养计划、选课和成绩的学期', async () => {
  getCourseOutlineOverview.mockRejectedValueOnce(new Error('offline'));
  const course = { course_code: 'P1', course_name: '课程甲', plan_term_code: '2024-2025-2',
    select_term_code: '2025-2026-1', score_term_code: '2025-2026-2', is_passed: true };
  const data = { categories: [{ wid: 'core', name: '专业类', courses: [course] }] };
  useCachedResource.mockImplementation(resource => resource === 'academic-report' ? { data } : {});
  const { container, render, dispose } = prepareMobileScreen();
  try {
    await render();
    await act(async () => container.querySelector('.academic-mobile-course').click());
    expect(Array.from(document.querySelectorAll('.plan-course-terms div'), row => row.textContent)).toEqual([
      '计划学年学期2024-2025春季学期', '选课学年学期2025-2026秋季学期', '成绩学年学期2025-2026春季学期',
    ]);
    expect(document.body.textContent).toContain('大纲概览加载失败');
  } finally {
    await dispose();
  }
});

test('手机全部连续列出课程，本学期保留已通过的通识课，切换类别后不残留待完成条件', async () => {
  const term = '2026-2027-1';
  const elective = { course_name: '通识课程', course_code: 'GEN', course_nature: '选修', is_passed: true, score_term_code: term };
  const data = {
    current_term_code: term,
    categories: [
      { wid: 'major', name: '专业类', courses: [
        ...Array.from({ length: 12 }, (_, i) => ({ course_name: '往期课程' + i, is_passed: true, score_term_code: '2025-2026-1' })),
        { course_name: '下学期课程', select_term_code: '2026-2027-2', status: '已选课', is_selected: true },
        { course_name: '在修课程', select_term_code: term, is_selected: true },
        { course_name: '建议修读课程', plan_term_code: term, is_selected: false },
      ] },
      { wid: 'general', name: '科学素养类', courses: [elective] },
    ],
    outside_courses: [elective, { course_name: '目录外课程', course_code: 'OUT', is_passed: true, score_term_code: term }],
  };
  useCachedResource.mockImplementation(resource => resource === 'academic-report' ? { data } : {});
  const { container, render, dispose } = prepareMobileScreen();
  const visibleNames = () => Array.from(container.querySelectorAll('.academic-mobile-course strong'), node => node.textContent);
  const switchView = async name => {
    const tabs = container.querySelectorAll('.academic-focus-toolbar .ant-segmented-item-label');
    await act(async () => Array.from(tabs).find(tab => tab.textContent.includes(name)).click());
  };
  try {
    await render();
    expect(visibleNames()).toHaveLength(17);
    expect(visibleNames().slice(0, 3)).toEqual(['在修课程', '通识课程', '目录外课程']);
    await switchView('本学期');
    expect(visibleNames()).toEqual(['在修课程', '通识课程', '目录外课程']);
    expect(container.querySelector('.academic-mobile-list').textContent).toContain('科学素养类');
    await switchView('待完成');
    expect(visibleNames()).toEqual(['在修课程', '下学期课程', '建议修读课程']);
    const statuses = Array.from(container.querySelectorAll('.plan-status'), node => node.textContent);
    expect(statuses).toEqual(['已选课', '已选课', '未修读']);
    await act(async () => container.querySelector('.plan-category-trigger').click());
    const choices = document.querySelectorAll('.plan-category-sheet .plan-node__select');
    await act(async () => Array.from(choices).find(item => item.textContent.includes('科学素养类')).click());
    expect(visibleNames()).toEqual(['通识课程']);
  } finally {
    await dispose();
  }
});

test('存在选修学分缺口时培养计划页面可以正常渲染', async () => {
  useCachedResource.mockReturnValue({
    data: {
      categories: [electiveNode({
        wid: 'humanities-elective',
        name: '选修',
        path: '通识类 > 人文社会科学类 > 选修',
        path_array: ['通识类', '人文社会科学类', '选修'],
        required_credits: 2,
        remaining_credits: 2,
        is_completed: false,
      })],
      credit_summary: {},
      cache: { revision: 'test', saved_at: null, is_stale: false },
    },
    error: null,
    syncError: null,
    updateAvailable: false,
    availableRevision: '',
    availableData: null,
    applyAvailable: jest.fn(),
    applyData: jest.fn(),
    refresh: jest.fn(),
    reloadAndApply: jest.fn(),
  });

  const { container, render, dispose } = prepareMobileScreen();
  await render();

  expect(container.textContent).toContain('选修课还差');
  expect(container.textContent).toContain('还差 2 学分');
  const trigger = container.querySelector('.plan-category-trigger');
  await act(async () => trigger.click());
  const sheet = document.querySelector('.plan-category-sheet');
  const gap = Array.from(sheet.querySelectorAll('.ant-segmented-item-label')).find(label => label.textContent.includes('有缺口'));
  await act(async () => gap.click());
  expect(sheet.querySelector('.plan-node__title strong').textContent).toBe('人文社会科学类');
  expect(sheet.querySelector('.plan-node__nature').textContent).toBe('选修');
  expect(sheet.querySelector('.plan-node__path').textContent).toBe('通识类');
  expect(sheet.querySelector('.plan-node__gap').textContent).toBe('还差 2 学分');
  await act(async () => sheet.querySelector('.plan-node__select').click());
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(trigger.querySelector('strong').textContent).toBe('人文社会科学类');
  expect(trigger.querySelector('small').textContent).toBe('选修 · 通识类');
  expect(trigger.getAttribute('aria-label')).toContain('通识类 > 人文社会科学类 > 选修');
  await act(async () => trigger.click());
  await act(async () => sheet.querySelector('.plan-category-sheet__all').click());
  expect(trigger.textContent).toBe('全部类别');
  const summary = container.querySelector('.mobile-plan-summary');
  expect(summary.textContent).toContain('还差 2 学分');
  await act(async () => summary.click());
  expect(summary.getAttribute('aria-expanded')).toBe('true');
  expect(sheet.querySelector('.plan-node__title strong').textContent).toBe('人文社会科学类');
  expect(sheet.querySelector('.plan-node__nature').textContent).toBe('选修');

  await dispose();
});

test('培养计划差异弹窗合并稍后到达的教务消息且不再开第二个弹窗', async () => {
  clearSystemMessagePromptMemory();
  const report = {
    data: { categories: [], credit_summary: { total_required: 20 } },
    availableData: { categories: [], credit_summary: { total_required: 22 } },
    availableRevision: 'new-revision', updateAvailable: true,
    error: null, syncError: null, applyAvailable: jest.fn(), applyData: jest.fn(),
    refresh: jest.fn(), reloadAndApply: jest.fn(),
  };
  const messages = { data: { messages: [] } };
  useCachedResource.mockImplementation(resource => (
    resource === 'academic-report' ? report : messages
  ));
  const info = jest.spyOn(Modal, 'info').mockImplementation(() => ({ destroy: jest.fn() }));
  const { render, dispose } = prepareMobileScreen();
  try {
    await render();
    expect(document.body.textContent).toContain('要求学分：20 → 22');
    messages.availableData = { messages: [{
      id: 'official-plan', kind: 'reminder', title: '培养计划学分通知',
      content: '要求学分已调整', sent_at: '2026-09-24 08:00:00', read: false,
    }] };
    await render();
    expect(document.body.textContent).toContain('要求学分已调整');
    expect(document.querySelectorAll('.ant-modal-confirm')).toHaveLength(0);
    expect(info).not.toHaveBeenCalled();
  } finally {
    await dispose();
    info.mockRestore();
  }
});
