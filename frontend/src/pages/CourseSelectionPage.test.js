import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import CourseSelectionPage from './CourseSelectionPage';
import { getJwxkCatalogArchives, getJwxkStatus, reloginJwxk, updateJwxkSettings,
  getJwxkAutomationSettings, updateJwxkAutomationSettings } from '../services/api';

jest.mock('../services/api', () => ({
  getJwxkStatus: jest.fn(),
  reloginJwxk: jest.fn(),
  getJwxkCatalogArchives: jest.fn(),
  updateJwxkSettings: jest.fn(),
  getJwxkAutomationSettings: jest.fn(),
  updateJwxkAutomationSettings: jest.fn(),
  isWebVPNCampusNetworkBlocked: jest.fn(() => false),
}));
let mockAuthCallbacks;
let mockContinuePending;
jest.mock('../components/ServiceConnection', () => ({
  ...jest.requireActual('../components/ServiceConnection'),
  ServiceWebVPNLogin: require('react').forwardRef((props, ref) => {
    mockAuthCallbacks = props;
    require('react').useImperativeHandle(ref, () => ({ close: jest.fn(), open: jest.fn(), continuePending: mockContinuePending }));
    return null;
  }),
}));
jest.mock('../components/WebVPNAuthModal', () => () => null);
jest.mock('../services/nativeBridge', () => ({ nativeShellInfo: () => ({ kind: 'client' }) }));

describe('CourseSelectionPage mobile recovery notice', () => {
  let container;
  let root;
  const localStatus = {
    network_mode: 'follow', effective_network_mode: 'webvpn',
    primary_authenticated: true, service_authenticated: false,
    service_auth_state: 'checking', message: '正在核验选课系统会话', batches: [],
  };
  const render = async () => act(async () => {
    root.render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <CourseSelectionPage />
      </MemoryRouter>,
    );
  });
  const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  };

  beforeEach(() => {
    global.IS_REACT_ACT_ENVIRONMENT = true;
    window.matchMedia = jest.fn(() => ({
      matches: false,
      addListener: jest.fn(),
      removeListener: jest.fn(),
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    }));
    getJwxkCatalogArchives.mockResolvedValue({ archives: [] });
    getJwxkStatus.mockResolvedValue({
      service_authenticated: false,
      primary_authenticated: true,
      service_auth_state: 'login_required',
      network_mode: 'webvpn',
      effective_network_mode: 'webvpn',
      message: '选课系统的 WebVPN 登录已失效，请使用账号密码或微信扫码恢复。',
      batches: [],
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    jest.useRealTimers();
    container.remove();
    jest.clearAllMocks();
    mockContinuePending = jest.fn().mockResolvedValue(true);
    global.IS_REACT_ACT_ENVIRONMENT = false;
  });

  test.each(['02', '04'])('closing and saving automation settings keeps round %s usable', async type => {
    const batch = { code: 'round', name: '测试轮次', selection_type_code: type, state: 'active', account_selectable: true };
    getJwxkStatus.mockResolvedValue({ ...localStatus, service_authenticated: true, batches: [batch] });
    const settings = { mail_enabled: true, smtp_configured: true };
    getJwxkAutomationSettings.mockResolvedValue(settings);
    updateJwxkAutomationSettings.mockResolvedValue(settings);
    await render();
    const open = [...container.querySelectorAll('button')].find(button => button.textContent === '自动化与通知');
    await act(async () => open.click());
    const modal = () => document.querySelector('.course-selection-automation-form').closest('.ant-modal');
    await act(async () => modal().querySelector('.ant-modal-close').click());
    expect(updateJwxkAutomationSettings).not.toHaveBeenCalled();
    await act(async () => open.click());
    await act(async () => modal().querySelector('.ant-modal-footer .ant-btn-primary').click());
    expect(updateJwxkAutomationSettings).toHaveBeenCalledWith('round', settings);
    expect(container.contains(open)).toBe(true);
    expect(getJwxkAutomationSettings).toHaveBeenCalledTimes(2);
  });

  test('local settings stay scoped to the open account round when an earlier read finishes late', async () => {
    const round = { state: 'active', selection_type_code: '02', access_scope: 'account', account_selectable: true };
    getJwxkStatus.mockResolvedValue({ ...localStatus, service_auth_state: 'service_unavailable', batches: [
      { ...round, code: 'first' }, { ...round, code: 'second', selection_type_code: '04' },
      { ...round, code: 'public', access_scope: 'public' }, { ...round, code: 'blocked', account_selectable: false },
      { ...round, code: 'unsupported', selection_type_code: '99' },
    ] });
    const first = deferred();
    const second = { mail_enabled: true, smtp_configured: true, final_check_minutes: 4 };
    getJwxkAutomationSettings.mockReturnValueOnce(first.promise).mockResolvedValueOnce(second);
    updateJwxkAutomationSettings.mockResolvedValue(second);
    await render();
    const triggers = container.querySelectorAll('button[aria-label="自动化与通知"]');
    expect(triggers).toHaveLength(2);
    const save = () => document.querySelector('.ant-modal-footer .ant-btn-primary');
    await act(async () => triggers[0].click());
    expect(save().disabled).toBe(true);
    await act(async () => document.querySelector('.ant-modal-close').click());
    await act(async () => triggers[1].click());
    await act(async () => first.resolve({ mail_enabled: false }));
    await act(async () => save().click());
    expect(updateJwxkAutomationSettings).toHaveBeenCalledTimes(1);
    expect(updateJwxkAutomationSettings).toHaveBeenCalledWith('second', second);
  });

  test('keeps the message in its own column and places recovery actions after it', async () => {
    await act(async () => {
      root.render(
        <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
          <CourseSelectionPage />
        </MemoryRouter>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const alert = container.querySelector('.course-selection-auth-alert');
    const content = alert?.querySelector('.ant-alert-content');
    const action = alert?.querySelector('.ant-alert-action');
    expect(alert).not.toBeNull();
    expect(content?.textContent).toContain('WebVPN 登录已失效');
    expect(action?.textContent).toContain('账号密码恢复');
    expect(action?.textContent).toContain('扫码恢复（智慧东大 / 微信）');
    expect(content.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test('automatically resumes a preserved SMS challenge instead of asking for credentials again', async () => {
    getJwxkStatus.mockResolvedValue({
      ...localStatus,
      service_auth_state: 'interaction_required',
      message: '自动恢复已继续到学校的验证码或短信验证，请完成验证。',
    });
    await render();
    await act(async () => { await Promise.resolve(); });
    expect(mockContinuePending).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('继续验证码或短信验证');
    expect(container.textContent).not.toContain('账号密码恢复');
  });

  test('uses the relogin action and continues the saved-password challenge', async () => {
    mockContinuePending = jest.fn().mockResolvedValue(true);
    getJwxkStatus.mockResolvedValue({ ...localStatus, can_relogin: true, service_auth_state: 'login_required' });
    reloginJwxk.mockResolvedValue({ ...localStatus, service_auth_state: 'interaction_required' });
    await render();
    const relogin = [...container.querySelectorAll('button')].find(button => button.textContent === '重新登录');
    await act(async () => relogin.click());
    expect(reloginJwxk).toHaveBeenCalledTimes(1);
    expect(reloginJwxk).toHaveBeenCalledWith();
    expect(mockContinuePending).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain('账号密码恢复');
  });

  test('shows the resolved follow route before the remote probe finishes', async () => {
    const probe = deferred();
    getJwxkStatus.mockResolvedValueOnce(localStatus).mockReturnValueOnce(probe.promise);
    await render();
    expect(getJwxkStatus).toHaveBeenNthCalledWith(1, { params: { probe: false }, timeout: 5000 });
    expect(container.querySelector('.service-route-control').textContent).toContain('当前有效线路：WebVPN（正在核验）');
    expect(container.querySelector('input[value="follow"]').checked).toBe(true);
    await act(async () => probe.resolve({ ...localStatus, service_auth_state: 'not_in_selection_round', message: '当前未开放选课' }));
    expect(container.textContent).toContain('当前未开放选课');
    expect(container.querySelector('.service-route-control').textContent).not.toContain('正在核验');
  });

  test('probe timeout preserves the resolved route and recovers on a read-only check', async () => {
    jest.useFakeTimers();
    const probe = deferred();
    getJwxkStatus.mockResolvedValueOnce(localStatus).mockReturnValueOnce(probe.promise)
      .mockResolvedValueOnce({ ...localStatus, service_authenticated: true });
    await render();
    await act(async () => probe.reject(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' })));
    expect(container.textContent).toContain('正在恢复选课连接');
    expect(container.querySelector('.service-route-control').textContent).toContain('当前有效线路：WebVPN');
    expect(container.querySelector('.service-route-control').textContent).not.toContain('正在核验');
    expect(container.textContent).not.toContain('账号密码恢复');
    await act(async () => { jest.advanceTimersByTime(3000); });
    expect(container.querySelector('.course-selection-auth-alert')).toBeNull();
    expect(getJwxkStatus).toHaveBeenCalledTimes(3);
    expect(reloginJwxk).not.toHaveBeenCalled();
  });

  test('等待共享的密码冷却并自动显示恢复后的轮次，旧版未带间隔的核验失败也可复查', async () => {
    jest.useFakeTimers();
    getJwxkStatus.mockResolvedValueOnce(localStatus)
      .mockResolvedValueOnce({ ...localStatus, can_relogin: true, service_auth_state: 'login_required', error_code: 'SERVICE_AUTH_REQUIRED' })
      .mockResolvedValueOnce({ ...localStatus, service_auth_state: 'service_unavailable', error_code: 'SERVICE_RECOVERY_PENDING', retry_after_seconds: 5 })
      .mockResolvedValueOnce({ ...localStatus, service_authenticated: true, batches: [{ name: '恢复后的轮次', code: 'active', state: 'active' }] });
    await render();
    expect(container.textContent).toContain('正在恢复选课连接');
    expect(container.textContent).not.toContain('重新登录');
    await act(async () => { jest.advanceTimersByTime(2000); });
    await act(async () => { jest.advanceTimersByTime(4999); });
    expect(getJwxkStatus).toHaveBeenCalledTimes(3);
    await act(async () => { jest.advanceTimersByTime(1); });
    expect(container.textContent).toContain('恢复后的轮次');
    expect(container.querySelector('.course-selection-auth-alert')).toBeNull();
    expect(reloginJwxk).not.toHaveBeenCalled();
  });

  test('学校限流期和页面隐藏期间等待，恢复后只续接已有短信验证', async () => {
    jest.useFakeTimers();
    const hidden = jest.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    try {
      getJwxkStatus.mockResolvedValueOnce(localStatus)
        .mockResolvedValueOnce({ ...localStatus, service_auth_state: 'service_unavailable', error_code: 'SERVICE_RATE_LIMIT', retry_after_seconds: 90 })
        .mockResolvedValueOnce({ ...localStatus, service_auth_state: 'interaction_required', retry_after_seconds: 2 });
      await render();
      expect(container.textContent).toContain('学校限制了请求频率');
      await act(async () => { jest.advanceTimersByTime(89999); });
      expect(getJwxkStatus).toHaveBeenCalledTimes(2);
      hidden.mockReturnValue(true);
      await act(async () => { jest.advanceTimersByTime(10000); });
      expect(getJwxkStatus).toHaveBeenCalledTimes(2);
      hidden.mockReturnValue(false);
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      await act(async () => { jest.advanceTimersByTime(120000); });
      expect(getJwxkStatus).toHaveBeenCalledTimes(3);
      expect(mockContinuePending).toHaveBeenCalledTimes(1);
      expect(reloginJwxk).not.toHaveBeenCalled();
    } finally { hidden.mockRestore(); }
  });

  test('连续失败时最多自动复查三次，然后恢复手动操作', async () => {
    jest.useFakeTimers();
    getJwxkStatus.mockResolvedValueOnce(localStatus).mockResolvedValue({ ...localStatus,
      service_auth_state: 'login_required', retry_after_seconds: 2, can_relogin: true });
    await render();
    for (const ms of [2000, 4000, 8000, 60000]) {
      await act(async () => { jest.advanceTimersByTime(ms); });
    }
    expect(getJwxkStatus).toHaveBeenCalledTimes(5);
    expect(container.textContent).toContain('重新登录');
    expect(reloginJwxk).not.toHaveBeenCalled();
  });

  test('切换线路时取消进行中的恢复，旧线路的短信挑战不会弹出', async () => {
    jest.useFakeTimers();
    const pending = deferred();
    const direct = { ...localStatus, network_mode: 'direct', effective_network_mode: 'direct' };
    getJwxkStatus.mockResolvedValueOnce(localStatus).mockResolvedValueOnce({ ...localStatus,
      service_auth_state: 'service_unavailable', retry_after_seconds: 2 }).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ...direct, service_authenticated: true });
    updateJwxkSettings.mockResolvedValue(direct);
    await render();
    await act(async () => { jest.advanceTimersByTime(2000); });
    const { signal } = getJwxkStatus.mock.calls[2][0];
    await act(async () => container.querySelector('input[value="direct"]').click());
    expect(signal.aborted).toBe(true);
    await act(async () => pending.resolve({ ...localStatus, service_auth_state: 'interaction_required' }));
    expect(mockContinuePending).not.toHaveBeenCalled();
    expect(container.querySelector('.course-selection-auth-alert')).toBeNull();
  });

  test.each(['not_in_selection_round', 'service_unavailable', 'login_required'])(
    'keeps authenticated service result %s and ignores an earlier expired response',
    async state => {
      const probe = deferred();
      getJwxkStatus.mockResolvedValueOnce(localStatus).mockReturnValueOnce(probe.promise);
      await render();
      await act(async () => mockAuthCallbacks.onAuthenticated({
        success: true, status: 'authenticated', service_auth_state: state,
      }));
      await act(async () => probe.resolve({
        ...localStatus, service_auth_state: 'login_required', message: '过期的登录失效结果',
      }));
      expect(getJwxkStatus).toHaveBeenCalledTimes(2);
      expect(container.textContent).not.toContain('过期的登录失效结果');
      if (state !== 'not_in_selection_round') {
        expect(container.textContent).toContain('正在恢复选课连接');
        return;
      }
      expect(container.textContent).not.toContain('账号密码恢复');
      expect(container.textContent).toContain('不在学校开放的选课轮次中');
    },
  );

  test('route change ignores the old probe result', async () => {
    const oldProbe = deferred();
    getJwxkStatus.mockResolvedValueOnce(localStatus).mockReturnValueOnce(oldProbe.promise)
      .mockResolvedValueOnce({ ...localStatus, network_mode: 'direct', effective_network_mode: 'direct', service_authenticated: true });
    updateJwxkSettings.mockResolvedValue({ ...localStatus, network_mode: 'direct', effective_network_mode: 'direct' });
    await render();
    await act(async () => container.querySelector('input[value="direct"]').click());
    await act(async () => oldProbe.resolve({
      ...localStatus, service_auth_state: 'login_required', message: '旧线路结果',
    }));
    expect(updateJwxkSettings).toHaveBeenCalledWith('direct');
    expect(container.querySelector('.service-route-control').textContent).toContain('当前有效线路：直连');
    expect(container.textContent).not.toContain('旧线路结果');
    expect(container.querySelector('.service-route-control').textContent).not.toContain('正在核验');
  });

  test('a failed route save ends the superseded probe loading state', async () => {
    const oldProbe = deferred();
    getJwxkStatus.mockResolvedValueOnce(localStatus).mockReturnValueOnce(oldProbe.promise);
    updateJwxkSettings.mockRejectedValue(new Error('network'));
    await render();
    await act(async () => container.querySelector('input[value="direct"]').click());
    expect(container.textContent).toContain('线路设置未能确认');
    expect(container.querySelector('.service-route-control').textContent).not.toContain('正在核验');
    await act(async () => oldProbe.resolve(localStatus));
    expect(container.textContent).toContain('线路设置未能确认');
  });

  test('blocks batch refresh while the route preference is being saved', async () => {
    const saved = deferred();
    updateJwxkSettings.mockReturnValueOnce(saved.promise);
    await render();
    await act(async () => container.querySelector('input[value="direct"]').click());
    const refresh = container.querySelector('.course-selection-heading button');
    expect(refresh.disabled).toBe(true);
    const requestCount = getJwxkStatus.mock.calls.length;
    await act(async () => refresh.click());
    expect(getJwxkStatus).toHaveBeenCalledTimes(requestCount);
    await act(async () => saved.reject(new Error('network')));
    expect(refresh.disabled).toBe(false);
  });

  test('campus restriction cannot be overwritten by an earlier probe', async () => {
    const probe = deferred();
    getJwxkStatus.mockResolvedValueOnce(localStatus).mockReturnValueOnce(probe.promise);
    await render();
    await act(async () => mockAuthCallbacks.onBlocked());
    await act(async () => probe.resolve(localStatus));
    expect(container.textContent).toContain('校园网环境下学校 WebVPN 不可用');
    expect(container.querySelector('.service-route-control').textContent).not.toContain('正在核验');
  });
});
