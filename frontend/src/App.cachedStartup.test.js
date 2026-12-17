import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { checkStatus, getAccessStatus, getClientBootstrap, getOfflineStatus } from './services/api';
import { Modal } from 'antd';

jest.mock('./services/api', () => ({
  checkStatus: jest.fn(),
  getAccessStatus: jest.fn(),
  getClientBootstrap: jest.fn(),
  getOfflineStatus: jest.fn(),
}));
jest.mock('./layouts/MainLayout', () => {
  const { Outlet } = require('react-router-dom');
  return () => <Outlet />;
});
jest.mock('./pages/TimetablePage', () => {
  const { useResourceRecoveryMode, useResourceIdentity } = require('./resources/ResourceStore');
  return () => <div data-testid="timetable" data-identity={useResourceIdentity()}>{useResourceRecoveryMode() ? '只读课表' : '在线课表'}</div>;
});

describe('cached timetable while the native backend is still starting', () => {
  let root;
  let container;
  beforeEach(() => {
    jest.clearAllMocks();
    global.IS_REACT_ACT_ENVIRONMENT = true;
    sessionStorage.clear();
    localStorage.clear();
    window.NeuNative = { getShellInfo: () => JSON.stringify({ kind: 'local', server_url: '本机' }) };
    getAccessStatus.mockReturnValue(new Promise(() => {}));
    localStorage.setItem('neu-toolbox-timetable-recovery-namespace', 'account:abc123');
    localStorage.setItem('neu_toolbox:defaultTimetableOnOpen', 'true');
    window.history.replaceState({}, '', '/');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    sessionStorage.clear();
    localStorage.clear();
    delete window.NeuNative;
    global.IS_REACT_ACT_ENVIRONMENT = false;
  });

  test('opens the default read-only timetable before even the first API response', async () => {
    await act(async () => root.render(<App />));
    expect(window.location.pathname).toBe('/timetable');
    expect(container.textContent).toContain('只读课表');
    expect(container.querySelector('.loading')).toBeNull();
    expect(getAccessStatus).toHaveBeenCalledTimes(1);
    expect(getClientBootstrap).not.toHaveBeenCalled();
  });

  test.each(['20990001', null])('switches from recovery to the confirmed cache identity: %s', async username => {
    let resolveBootstrap;
    getAccessStatus.mockResolvedValue({
      required: false,
      configured: true,
      authenticated: true,
    });
    getClientBootstrap.mockReturnValue(new Promise(resolve => {
      resolveBootstrap = resolve;
    }));

    await act(async () => root.render(<App />));
    await act(async () => Promise.resolve());
    expect(container.textContent).toContain('只读课表');
    expect(container.querySelector('.loading')).toBeNull();

    await act(async () => {
      resolveBootstrap({
        runtime: { profile: 'development' },
        auth: { is_logged_in: true, current_user: username },
      });
      await Promise.resolve();
    });
    expect(container.querySelector('.loading')).toBeNull();
    expect(container.textContent).toContain('在线课表');
    expect(container.querySelector('[data-testid="timetable"]').dataset.identity).toBe(username || '');
  });

  test.each(['manual logout', 'missing cache', 'another page'])(
    'does not turn cache recovery into an authentication bypass: %s', async reason => {
      if (reason === 'manual logout') sessionStorage.setItem('neu_manual_logout', '1');
      if (reason === 'missing cache') localStorage.removeItem('neu-toolbox-timetable-recovery-namespace');
      if (reason === 'another page') window.history.replaceState({}, '', '/scores');
      await act(async () => root.render(<App />));
      expect(container.querySelector('[data-testid="timetable"]')).toBeNull();
      expect(container.querySelector('.loading')).not.toBeNull();
    },
  );

  test('a background recovery switches the existing timetable to online without navigation', async () => {
    getAccessStatus.mockResolvedValue({ required: false, authenticated: true });
    const recovering = { is_logged_in: false, current_user: '20990001', recovery: { status: 'recovering' } };
    getClientBootstrap.mockResolvedValue({ runtime: { profile: 'development' }, auth: recovering });
    checkStatus.mockResolvedValue(recovering);
    await act(async () => root.render(<App />));
    expect(container.textContent).toContain('只读课表');

    await act(async () => {
      window.dispatchEvent(new CustomEvent('neu-auth-confirmed', {
        detail: { is_logged_in: true, current_user: '20990001', connection_revision: 'renewed' },
      }));
    });
    expect(window.location.pathname).toBe('/timetable');
    expect(container.textContent).toContain('在线课表');
    expect(container.querySelector('[data-testid="timetable"]').dataset.identity).toBe('20990001');
  });

  test('a late authentication error rechecks live status before showing a login dialog', async () => {
    const confirm = jest.spyOn(Modal, 'confirm');
    try {
      getAccessStatus.mockResolvedValue({ required: false, authenticated: true });
      const online = { is_logged_in: true, current_user: '20990001', connection_revision: 'initial' };
      getClientBootstrap.mockResolvedValue({ runtime: { profile: 'development' }, auth: online });
      checkStatus.mockResolvedValue({ ...online, connection_revision: 'renewed' });
      getOfflineStatus.mockResolvedValue({ available: false });
      await act(async () => root.render(<App />));
      await act(async () => {
        window.dispatchEvent(new CustomEvent('neu-auth-required', { detail: { current_user: '20990001' } }));
      });
      expect(checkStatus).toHaveBeenCalledTimes(1);
      expect(confirm).not.toHaveBeenCalled();
      expect(container.textContent).toContain('在线课表');
    } finally {
      confirm.mockRestore();
    }
  });
});
