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
import { clearSystemMessagePromptMemory } from '../utils/systemMessagePrompt';

// This test covers the pure credit aggregation rule. Keep the page's remote
// course-outline integration outside this unit-test boundary so Jest never
// needs to load Axios' ESM entrypoint in the legacy react-scripts runtime.
jest.mock('../services/api', () => ({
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

test('存在选修学分缺口时培养计划页面可以正常渲染', async () => {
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

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <AcademicReportPage />
      </MemoryRouter>,
    );
    await new Promise(resolve => setTimeout(resolve, 0));
  });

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

  await act(async () => root.unmount());
  container.remove();
  global.IS_REACT_ACT_ENVIRONMENT = false;
});

test('培养计划差异弹窗合并稍后到达的教务消息且不再开第二个弹窗', async () => {
  clearSystemMessagePromptMemory();
  global.IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = window.matchMedia || (() => ({
    matches: false, addListener() {}, removeListener() {},
    addEventListener() {}, removeEventListener() {},
  }));
  global.ResizeObserver = global.ResizeObserver || class {
    observe() {} unobserve() {} disconnect() {}
  };
  columnSettings.load.mockImplementation(defaults => defaults);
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
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = () => act(async () => root.render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <AcademicReportPage />
    </MemoryRouter>,
  ));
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
    await act(async () => root.unmount());
    container.remove();
    info.mockRestore();
    global.IS_REACT_ACT_ENVIRONMENT = false;
  }
});
