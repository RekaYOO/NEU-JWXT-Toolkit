import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import SystemSettingsPage from './SystemSettingsPage';
import { ProgramUpdates } from '../components/ProgramUpdates';
import {
  getAutomationDefaults, resetAutomationDefaults, saveAutomationDefaults, getAuthRecoverySettings, updateAuthRecoverySettings,
  getAdminStatus, getAdminAccounts, getSystemCacheSettings, getSystemMailSettings, updateSystemCacheSettings,
} from '../services/api';

jest.mock('./LogsPage', () => () => null);
jest.mock('../resources/ResourceStore', () => ({ useResourceIdentity: () => 'student' }));
jest.mock('../resources/BrowserTimetableStore', () => ({
  clearBrowserAvatarCache: jest.fn(), clearBrowserTimetableCache: jest.fn(),
}));
jest.mock('../services/api', () => ({
  getAutomationDefaults: jest.fn(),
  resetAutomationDefaults: jest.fn(),
  saveAutomationDefaults: jest.fn(),
  getAuthRecoverySettings: jest.fn(),
  getAdminStatus: jest.fn(),
  getAdminAccounts: jest.fn(),
  updateAuthRecoverySettings: jest.fn(),
  getSystemCacheSettings: jest.fn().mockResolvedValue({ cache: {} }),
  getSystemMailSettings: jest.fn().mockResolvedValue({}),
  testSystemMail: jest.fn(),
  updateSystemCacheSettings: jest.fn(),
  updateSystemMailSettings: jest.fn(),
}));

describe('recovery link lifetime settings', () => {
  let container;
  let root;
  beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });
  beforeEach(() => {
    jest.clearAllMocks();
    getSystemCacheSettings.mockResolvedValue({ cache: {} });
    getSystemMailSettings.mockResolvedValue({});
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete window.NeuNative;
  });
  const render = async (config, tab = 'mail') => {
    getAuthRecoverySettings.mockResolvedValue(config);
    await act(async () => root.render(
      <MemoryRouter initialEntries={[`/system-settings?tab=${tab}`]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <SystemSettingsPage />
      </MemoryRouter>
    ));
  };

  test('keeps unsaved selection defaults separate and saves only the current template', async () => {
    const defaults = { strategy_schedule_mode: 'interval', mail_enabled: false };
    getAutomationDefaults.mockImplementation(async profile => profile.endsWith('supplement') ? { ...defaults, defaults, inherited: true } : defaults);
    saveAutomationDefaults.mockImplementation(async (profile, settings) => settings);
    resetAutomationDefaults.mockResolvedValue({ ...defaults, defaults, inherited: true });
    await render({}, 'selection');
    const pick = label => act(async () => [...container.querySelectorAll('.ant-segmented-item')]
      .find(node => node.textContent === label).click());
    await pick('权重选课');
    await pick('临近截止');
    await pick('补选轮次');
    expect(container.textContent).toContain('沿用权重选课的常规设置');
    expect(container.textContent).not.toContain('递补下一顺位');
    await pick('临近截止');
    const follow = () => container.querySelector('[aria-label="跟随常规轮次"]');
    expect(follow().getAttribute('aria-checked')).toBe('false');
    await pick('抢选');
    expect(container.textContent).toContain('递补下一顺位');
    await pick('权重选课');
    expect(container.textContent).toContain('只在截止前执行');
    await act(async () => follow().click());
    await act(async () => container.querySelector('.automation-defaults .ant-btn-primary').click());
    expect(resetAutomationDefaults).toHaveBeenCalledWith('weight_supplement');
    await pick('常规轮次');
    expect(container.textContent).toContain('只在截止前执行');
    await act(async () => container.querySelector('.automation-defaults .ant-btn-primary').click());
    expect(getAutomationDefaults.mock.calls.map(args => args[0])).toEqual(['grab', 'weight', 'weight_supplement', 'supplement']);
    expect(saveAutomationDefaults).toHaveBeenCalledTimes(1);
    expect(saveAutomationDefaults).toHaveBeenCalledWith('weight', expect.objectContaining({ strategy_schedule_mode: 'final_windows' }));
  });

  test.each(['client', 'local'])('shows Android %s permissions and refreshes after returning from settings', async kind => {
    let allowed = false;
    window.NeuNative = {
      getShellInfo: () => JSON.stringify({ kind, desktop_companion: true, notifications_enabled: allowed }),
      openNotificationPermission: jest.fn(),
      openBackgroundSettings: jest.fn(),
      openCompanionSettings: jest.fn(),
    };
    await render({}, '');
    const button = label => [...container.querySelectorAll('button')].find(node => node.textContent === label);
    expect(window.NeuNative.openNotificationPermission).not.toHaveBeenCalled();
    await act(async () => button('通知与后台').click());
    expect(container.textContent).toContain('系统通知未开启');
    expect(container.textContent).toContain(kind === 'local' ? '本机成绩追踪' : '手机由系统定期唤醒');
    await act(async () => button('开启通知权限').click());
    await act(async () => button('系统电池与后台设置').click());
    expect(window.NeuNative.openNotificationPermission).toHaveBeenCalledTimes(1);
    expect(window.NeuNative.openBackgroundSettings).toHaveBeenCalledTimes(1);
    allowed = true;
    await act(async () => window.dispatchEvent(new Event('neu-native-companion-change')));
    expect(button('系统通知设置')).toBeTruthy();
  });
  test.each(['client', 'local'])('Android %s keeps room focus independent of notification permission', async kind => {
    let enabled = true;
    window.NeuNative = {
      getShellInfo: () => JSON.stringify({ kind, desktop_companion: true, widget_room_focus: enabled }),
      setWidgetRoomFocus: jest.fn(value => { enabled = value; }),
      addTimetableWidget: jest.fn(), openNotificationPermission: jest.fn(),
    };
    await render({}, 'widget');
    expect(container.textContent).toContain('课前 10 分钟至开课后 5 分钟 · 示例');
    await act(async () => container.querySelector('[aria-label="课前放大教室号"]').click());
    expect(window.NeuNative.setWidgetRoomFocus).toHaveBeenCalledWith(false);
    expect(container.textContent).toContain('常规课表 · 示例');
    await act(async () => container.querySelector('.widget-preferences .ant-btn').click());
    expect(window.NeuNative.addTimetableWidget).toHaveBeenCalledTimes(1);
    expect(window.NeuNative.openNotificationPermission).not.toHaveBeenCalled();
    expect(getSystemCacheSettings).not.toHaveBeenCalled();
    expect(getSystemMailSettings).not.toHaveBeenCalled();
    expect(container.textContent.includes('邮件与登录恢复')).toBe(kind === 'client');
  });
  test.each(['client', 'local'])('Android %s previews each mode and pins only the selection', async kind => {
    const preferences = Object.fromEntries(['NEXT', 'PAIR', 'DETAIL'].map(key => [key, { tomorrow: true, focus: true, exams: true, periods: true }]));
    window.NeuNative = {
      getShellInfo: () => JSON.stringify({ kind, desktop_companion: true, widget_room_focus: true, widget_modes: true, widget_preferences: preferences }),
      setWidgetOptions: jest.fn((key, tomorrow, focus, exams, periods) => {
        preferences[key] = { tomorrow, focus, exams, periods };
        return true;
      }),
      pinWidgetMode: jest.fn(), setWidgetRoomFocus: jest.fn(),
    };
    await render({}, 'widget');
    expect(container.querySelectorAll('.widget-modes button')).toHaveLength(3);
    for (const [index, mode] of ['NEXT', 'PAIR', 'DETAIL'].entries()) {
      await act(async () => container.querySelectorAll('.widget-modes button')[index].click());
      expect(container.querySelector('.widget-sample').dataset.mode).toBe(mode);
      expect(container.querySelectorAll('.sample-course')).toHaveLength(mode === 'DETAIL' ? 3 : 0);
      expect(container.querySelectorAll('.sample-duo')).toHaveLength(mode === 'PAIR' ? 2 : 0);
      expect(Boolean(container.querySelector('[aria-label="按早午晚分段"]'))).toBe(mode === 'PAIR');
    }
    expect(container.querySelector('.sample-exam').textContent).toContain('09:00–11:00');
    expect(container.querySelectorAll('.sample-exam time')).toHaveLength(2);
    const scenarios = container.querySelectorAll('.widget-scenarios button');
    await act(async () => scenarios[3].click());
    expect(container.querySelector('.sample-exam-only').textContent).toContain('18:30–20:30');
    expect(container.querySelector('.sample-course')).toBeNull();
    await act(async () => scenarios[1].click());
    expect(container.querySelector('.sample-focus').textContent).toContain('A101');
    expect(container.querySelector('.sample-focus').textContent).toContain('一号楼');
    expect(window.NeuNative.setWidgetRoomFocus).not.toHaveBeenCalled();
    expect(window.NeuNative.pinWidgetMode).not.toHaveBeenCalled();
    await act(async () => container.querySelector('.widget-preferences .ant-btn').click());
    expect(window.NeuNative.pinWidgetMode).toHaveBeenCalledWith('DETAIL');
    expect(container.textContent).toContain('未弹出确认框');
    expect(container.querySelector('a.preference-link').getAttribute('href')).toBe('/exams');
    await act(async () => container.querySelector('[aria-label="同时显示考试"]').click());
    expect(window.NeuNative.setWidgetOptions).toHaveBeenCalledWith('DETAIL', true, true, false, true);
    expect(container.querySelector('.sample-exam')).toBeNull();
    expect(preferences.PAIR.exams).toBe(true);
  });
  const submit = async () => {
    const input = container.querySelector('#link_ttl_hours');
    await act(async () => {
      input.closest('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  };

  test('defaults to three hours when loading an older configuration', async () => {
    await render({ public_base_url: 'https://toolkit.example.com' });
    expect(container.querySelector('#link_ttl_hours').value).toBe('3');
    expect(container.textContent).toContain('恢复链接有效期（小时）');
  });

  test('loads and saves the duration with the existing recovery URL', async () => {
    const config = { public_base_url: 'https://toolkit.example.com', link_ttl_hours: 6 };
    await render(config);
    expect(container.querySelector('#link_ttl_hours').value).toBe('6');
    updateAuthRecoverySettings.mockResolvedValue({ success: true, config: { ...config, link_ttl_hours: 4 } });
    const input = container.querySelector('#link_ttl_hours');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '4');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await submit();
    expect(updateAuthRecoverySettings).toHaveBeenCalledWith({ ...config, link_ttl_hours: 4 });
    expect(input.value).toBe('4');
  });

  test('does not submit an empty duration', async () => {
    await render({ public_base_url: '', link_ttl_hours: 3 });
    const input = container.querySelector('#link_ttl_hours');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await submit();
    expect(updateAuthRecoverySettings).not.toHaveBeenCalled();
    expect(container.textContent).toContain('请输入 1 到 168 小时的整数');
  });

  test.each(['client', 'local'])('Android %s saves exam reuse locally without writing server resources', async kind => {
    const policy = { enabled: true, interval_minutes: 360, epoch: 3 };
    window.NeuNative = {
      getShellInfo: () => JSON.stringify({ kind, widget_exam_cache: policy }),
      setWidgetExamCache: jest.fn((epoch, enabled, minutes) => {
        Object.assign(policy, { enabled, interval_minutes: minutes });
        return true;
      }),
    };
    getSystemCacheSettings.mockResolvedValue({ cache: { scores: { enabled: true, interval_minutes: 5 } } });
    await render({}, 'cache');
    const input = container.querySelector('[aria-label="考试安排检查间隔（分钟）"]');
    expect(input.value).toBe('360');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '720');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => container.querySelector('[aria-label="考试安排复用缓存"]').click());
    await act(async () => {
      container.querySelector('.system-settings-cache-card .ant-btn-primary').click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(window.NeuNative.setWidgetExamCache).toHaveBeenCalledWith(3, false, 720);
    expect(updateSystemCacheSettings).not.toHaveBeenCalled();
  });

  test('shows actual freshness behavior and saves account cache settings', async () => {
    const cache = { scores: { enabled: false, interval_minutes: 60 } };
    getSystemCacheSettings.mockResolvedValue({ cache });
    updateSystemCacheSettings.mockResolvedValue({ cache });
    await render({ public_base_url: '', link_ttl_hours: 3 }, 'cache');
    expect(container.textContent).toContain('快照仍保留用于离线查看');
    expect(container.textContent).toContain('仅影响当前账号');
    expect(container.textContent).not.toContain('考试安排');
    const save = Array.from(container.querySelectorAll('button')).find(button => button.textContent.includes('保存缓存配置'));
    await act(async () => {
      save.click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(updateSystemCacheSettings).toHaveBeenCalledWith({ resources: cache });
  });

  test('shows management only after the server verifies the configured school account', async () => {
    getAuthRecoverySettings.mockResolvedValue({});
    const page = identity => <MemoryRouter initialEntries={['/system-settings?tab=admin']} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <ProgramUpdates key={identity} serverMode settingsOpen><SystemSettingsPage adminIdentity={identity} serverMode /></ProgramUpdates>
    </MemoryRouter>;
    getAdminStatus.mockResolvedValue({ eligible: false });
    await act(async () => root.render(page('ordinary')));
    expect(container.textContent).not.toContain('站点管理');
    expect(getAdminAccounts).not.toHaveBeenCalled();
    getAdminStatus.mockResolvedValue({ eligible: true });
    getAdminAccounts.mockResolvedValue({ accounts: [{ account: '20990001', enabled: true }] });
    await act(async () => root.render(page('owner')));
    expect(container.textContent).toContain('20990001');
    expect(getAdminAccounts).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.admin-content input[type="password"]')).toBeNull();
    await act(async () => root.render(page('')));
    expect(container.textContent).not.toContain('站点管理');
  });
});
