import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { message } from 'antd';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import MainLayout from './MainLayout';
import { setPluginRegistry } from '../plugins/registry';
import {
  shutdownRuntime,
  getUserAvatarCache,
  requestCacheRefresh,
  waitForCacheRefreshJob,
  logout,
} from '../services/api';
import {
  readBrowserAvatarCache,
  subscribeBrowserAvatarCache,
  writeBrowserAvatarCache,
} from '../resources/BrowserTimetableStore';

jest.mock('../services/api', () => ({
  getUserAvatarCache: jest.fn().mockResolvedValue(null),
  requestCacheRefresh: jest.fn().mockResolvedValue({}),
  logout: jest.fn().mockResolvedValue({ success: true }),
  shutdownRuntime: jest.fn().mockResolvedValue({ success: true }),
  waitForCacheRefreshJob: jest.fn(),
}));

jest.mock('../resources/BrowserTimetableStore', () => ({
  readBrowserAvatarCache: jest.fn().mockResolvedValue(null),
  subscribeBrowserAvatarCache: jest.fn(() => () => {}),
  writeBrowserAvatarCache: jest.fn().mockResolvedValue(true),
}));

const renderLayout = async (runtimeProfile, userInfo = '测试用户') => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const switchAccount = async identity => act(async () => {
    root.render(
      <MemoryRouter
        initialEntries={['/scores']}
        future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
      >
        <Routes>
          <Route
            path="/"
            element={(
              <MainLayout
                runtimeProfile={runtimeProfile}
                userInfo={identity}
                onLogout={jest.fn()}
              />
            )}
          >
            <Route path="scores" element={<div>成绩页面</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
  });
  await switchAccount(userInfo);
  return {
    container,
    switchAccount,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
};

const click = async (element) => {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
};

describe('MainLayout desktop lifecycle controls', () => {
  beforeAll(() => {
    global.IS_REACT_ACT_ENVIRONMENT = true;
  });

  beforeEach(() => {
    shutdownRuntime.mockReset();
    shutdownRuntime.mockResolvedValue({ success: true });
    logout.mockReset();
    logout.mockResolvedValue({ success: true });
    getUserAvatarCache.mockReset();
    getUserAvatarCache.mockResolvedValue(null);
    requestCacheRefresh.mockReset();
    requestCacheRefresh.mockResolvedValue({});
    waitForCacheRefreshJob.mockReset();
    readBrowserAvatarCache.mockReset();
    readBrowserAvatarCache.mockResolvedValue(null);
    subscribeBrowserAvatarCache.mockReset();
    subscribeBrowserAvatarCache.mockImplementation(() => () => {});
    writeBrowserAvatarCache.mockReset();
    writeBrowserAvatarCache.mockResolvedValue(true);
    URL.createObjectURL = jest.fn(() => 'blob:test-avatar');
    URL.revokeObjectURL = jest.fn();
    window.matchMedia = jest.fn().mockImplementation((query) => ({
      matches: true,
      media: query,
      onchange: null,
      addListener: jest.fn(),
      removeListener: jest.fn(),
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      dispatchEvent: jest.fn(),
    }));
  });

  test('keeps gesture bindings local to one user and the shortcut hidden without a sensor', async () => {
    const key = 'neu_toolbox:plugin-entries/first';
    const previous = window.NeuNative;
    const setShakeLevel = jest.fn();
    window.NeuNative = { hasShakeSensor: () => true, setShakeLevel };
    localStorage.setItem(key, JSON.stringify({ 摇一摇: 'library', level: 3 }));
    setPluginRegistry({ host_api: 2, plugins: [
      { id: 'library', enabled: true, shortcut: true, export_tool: { title: '图书馆' } },
    ] });
    const page = await renderLayout('server', 'first');
    try {
      expect(setShakeLevel).toHaveBeenLastCalledWith(3);
      expect(page.container.textContent).not.toContain('图书馆');
      await page.switchAccount('second');
      expect(setShakeLevel).toHaveBeenLastCalledWith(0);
      expect(page.container.textContent).toContain('图书馆');
    } finally {
      await page.unmount();
    }
    window.NeuNative = previous;
    const browser = await renderLayout('server', 'first');
    try {
      expect(browser.container.textContent).not.toContain('图书馆');
    } finally {
      await browser.unmount();
      localStorage.removeItem(key);
      setPluginRegistry({ host_api: 1, plugins: [] });
    }
  });

  test('shows a dedicated exit button only for the desktop runtime', async () => {
    const desktop = await renderLayout('desktop');
    expect(desktop.container.querySelector('button[aria-label="退出桌面程序"]')).toBeTruthy();
    await desktop.unmount();

    const development = await renderLayout('development');
    expect(development.container.querySelector('button[aria-label="退出桌面程序"]')).toBeNull();
    await development.unmount();
  });

  test('opens from the inner left edge and closes with a swipe inside the mobile menu', async () => {
    const matchMedia = window.matchMedia.getMockImplementation();
    window.matchMedia.mockImplementation(query => ({ ...matchMedia(query), matches: false }));
    const page = await renderLayout('server');
    const content = page.container.querySelector('.main-layout');
    const toggle = page.container.querySelector('button[aria-label="打开导航"]');
    const touch = (target, type, x, y) => {
      const point = { identifier: 1, clientX: x, clientY: y };
      target.dispatchEvent(new TouchEvent(type, {
        bubbles: true, touches: type === 'touchend' ? [] : [point], changedTouches: [point],
      }));
    };
    const swipe = (target, start, end, vertical = 100) => act(async () => {
      touch(target, 'touchstart', start, 100);
      touch(target, 'touchmove', start + 4, vertical);
      touch(target, 'touchend', end, vertical);
    });
    await swipe(content, 3, 100);
    await swipe(content, 100, 200);
    await swipe(content, 26, 140, 150);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    const horizontalContent = document.createElement('div');
    horizontalContent.className = 'timetable-mobile';
    content.appendChild(horizontalContent);
    await swipe(horizontalContent, 26, 140);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    horizontalContent.remove();
    await swipe(content, 26, 140);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await swipe(document.querySelector('.mobile-nav-drawer'), 185, 65);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await page.unmount();
  });

  test('requires confirmation before requesting graceful shutdown', async () => {
    const page = await renderLayout('desktop');
    await click(page.container.querySelector('button[aria-label="退出桌面程序"]'));
    expect(document.body.textContent).toContain('退出桌面程序？');
    expect(shutdownRuntime).not.toHaveBeenCalled();

    const confirm = [...document.querySelectorAll('button')].find(
      button => button.textContent.trim() === '退出程序',
    );
    await click(confirm);
    expect(shutdownRuntime).toHaveBeenCalledTimes(1);
    expect(page.container.textContent).toContain('本地服务已退出');
    await page.unmount();
  });

  test('treats a missing server avatar as a cache miss and refreshes in background', async () => {
    requestCacheRefresh.mockResolvedValueOnce({ status: 'started', job_id: 'avatar-job' });
    waitForCacheRefreshJob.mockResolvedValue({ status: 'completed' });
    getUserAvatarCache
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    const page = await renderLayout('development');
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 850));
    });

    expect(requestCacheRefresh).toHaveBeenCalledWith('avatar', { reason: 'page_swr' });
    expect(waitForCacheRefreshJob).toHaveBeenCalledWith('avatar-job', {
      isCurrent: expect.any(Function),
      intervalMs: 750,
      timeoutMs: 30000,
    });
    expect(getUserAvatarCache).toHaveBeenCalledTimes(2);
    await page.unmount();
  });

  test('does not reread the server for its own browser write or an already displayed revision', async () => {
    const cached = {
      blob: new Blob(['avatar'], { type: 'image/png' }),
      revision: 'avatar-revision',
      token: 'avatar-token',
      stale: false,
    };
    let browserUpdate;
    subscribeBrowserAvatarCache.mockImplementation((_identity, callback) => {
      browserUpdate = callback;
      return () => {};
    });
    getUserAvatarCache.mockResolvedValue(cached);

    const page = await renderLayout('development');
    await act(async () => {
      for (let index = 0; index < 4; index += 1) await Promise.resolve();
    });
    expect(getUserAvatarCache).toHaveBeenCalledTimes(1);

    readBrowserAvatarCache.mockResolvedValue(cached);
    await act(async () => browserUpdate());
    expect(getUserAvatarCache).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new CustomEvent('neu-cache-event', {
        detail: { resource: 'avatar', changed: true, revision: 'avatar-revision' },
      }));
      await Promise.resolve();
    });
    expect(getUserAvatarCache).toHaveBeenCalledTimes(1);
    await page.unmount();
  });

  test('replaces an old photo at expiry even when the school reuses the attachment token', async () => {
    jest.useFakeTimers();
    const old = { blob: new Blob(['old']), token: 'same', revision: 'r1', fresh_for_ms: 60000 };
    const next = { ...old, revision: 'r2', blob: new Blob(['new']) };
    getUserAvatarCache.mockResolvedValueOnce(old).mockResolvedValueOnce(next);
    requestCacheRefresh.mockResolvedValueOnce({ status: 'started', job_id: 'photo' });
    waitForCacheRefreshJob.mockResolvedValueOnce({ status: 'completed', revision: 'r2' });
    const page = await renderLayout('development');
    try {
      expect(requestCacheRefresh).not.toHaveBeenCalled();
      await act(async () => { jest.advanceTimersByTime(60000); });
      expect(requestCacheRefresh).toHaveBeenCalledTimes(1);
      expect(getUserAvatarCache).toHaveBeenLastCalledWith('测试用户', 'r2');
      expect(URL.createObjectURL).toHaveBeenLastCalledWith(next.blob);
      expect(writeBrowserAvatarCache).toHaveBeenLastCalledWith('测试用户', next);
      await page.unmount();
      jest.advanceTimersByTime(60000);
      expect(requestCacheRefresh).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test('defers an expired avatar until visible and respects a disabled cache without a refresh loop', async () => {
    jest.useFakeTimers();
    const hidden = jest.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const cached = { revision: 'r1', blob: new Blob(['content']), fresh_for_ms: 1000 };
    getUserAvatarCache.mockResolvedValueOnce(cached).mockResolvedValue({ ...cached, fresh_for_ms: 0, stale: true });
    requestCacheRefresh.mockResolvedValue({ status: 'started', job_id: 'photo' });
    waitForCacheRefreshJob.mockResolvedValue({ status: 'completed', revision: 'r1' });
    const page = await renderLayout('development');
    try {
      await act(async () => { jest.advanceTimersByTime(2000); });
      expect(requestCacheRefresh).not.toHaveBeenCalled();
      hidden.mockReturnValue(false);
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(requestCacheRefresh).toHaveBeenCalledTimes(1);
      await act(async () => { jest.advanceTimersByTime(120000); });
      expect(requestCacheRefresh).toHaveBeenCalledTimes(1);
      await act(async () => { window.dispatchEvent(new Event('neu-avatar-policy')); });
      expect(requestCacheRefresh).toHaveBeenCalledTimes(2);
    } finally {
      await page.unmount();
      hidden.mockRestore();
      jest.useRealTimers();
    }
  });

  test('manual avatar refresh reports the verified revision and keeps the last photo on failure', async () => {
    const cached = { revision: 'r1', blob: new Blob(['old']) };
    const updated = { revision: 'r2', blob: new Blob(['new']) };
    const success = jest.spyOn(message, 'success').mockImplementation(() => {});
    const warning = jest.spyOn(message, 'warning').mockImplementation(() => {});
    const info = jest.spyOn(message, 'info').mockImplementation(() => {});
    getUserAvatarCache.mockResolvedValueOnce(cached).mockResolvedValue(updated);
    requestCacheRefresh.mockResolvedValue({ status: 'started', job_id: 'manual' });
    waitForCacheRefreshJob.mockResolvedValueOnce({ status: 'failed' })
      .mockResolvedValue({ status: 'completed', revision: 'r2' });
    const page = await renderLayout('development');
    const avatar = page.container.querySelector('[title="点击刷新头像"]');
    try {
      await click(avatar);
      expect(requestCacheRefresh).toHaveBeenCalledWith('avatar', { force: true, reason: 'manual' });
      expect(warning).toHaveBeenCalled();
      expect(success).not.toHaveBeenCalled();
      expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
      await click(avatar);
      expect(success).toHaveBeenCalledWith('头像已更新');
      await click(avatar);
      expect(info).toHaveBeenCalledWith('头像已是最新');
      expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
    } finally {
      await page.unmount();
      success.mockRestore();
      warning.mockRestore();
      info.mockRestore();
    }
  });

  test('rechecks after same-account recovery without depending on the browser mirror', async () => {
    const cached = { revision: 'r1', blob: new Blob(['old']) };
    getUserAvatarCache.mockResolvedValue(cached);
    writeBrowserAvatarCache.mockRejectedValue(new Error('unavailable'));
    const page = await renderLayout('development', 'user');
    await act(async () => {
      for (const current_user of ['someone-else', 'user']) {
        window.dispatchEvent(new CustomEvent('neu-auth-recovered', { detail: { current_user } }));
      }
    });
    expect(requestCacheRefresh).toHaveBeenCalledTimes(1);
    await page.unmount();
  });

  test('ignores avatar notifications until account identity is known', async () => {
    const page = await renderLayout('development', '');
    await act(async () => {
      window.dispatchEvent(new CustomEvent('neu-cache-event', { detail: { resource: 'avatar', changed: true } }));
    });
    expect(getUserAvatarCache).not.toHaveBeenCalled();
    expect(readBrowserAvatarCache).not.toHaveBeenCalled();
    await page.unmount();
  });

  test('discards an avatar notification result after an account switch', async () => {
    const page = await renderLayout('development', 'first');
    let finish;
    getUserAvatarCache.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await act(async () => {
      window.dispatchEvent(new CustomEvent('neu-cache-event', { detail: { resource: 'avatar', changed: true } }));
    });
    await page.switchAccount('second');
    await act(async () => finish({ blob: new Blob(['first']), revision: 'old' }));
    expect(writeBrowserAvatarCache).not.toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    await page.unmount();
  });

  test('leaves the workbench immediately when server logout is unavailable', async () => {
    logout.mockRejectedValueOnce(new Error('session lock'));
    const onLogout = jest.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter
          initialEntries={['/scores']}
          future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
        >
          <Routes>
            <Route
              path="/"
              element={(
                <MainLayout
                  runtimeProfile="development"
                  userInfo="测试用户"
                  onLogout={onLogout}
                />
              )}
            >
              <Route path="scores" element={<div>成绩页面</div>} />
            </Route>
          </Routes>
        </MemoryRouter>,
      );
    });
    await click(container.querySelector('button[aria-label="打开用户菜单"]'));
    const item = [...document.querySelectorAll('[role="menuitem"]')].find(
      element => element.textContent.includes('退出登录'),
    );
    await click(item);
    expect(onLogout).toHaveBeenCalledTimes(1);
    expect(logout).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    container.remove();
  });
});
