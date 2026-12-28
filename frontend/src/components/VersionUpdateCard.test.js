import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Modal } from 'antd';
import Card from './VersionUpdateCard';
import { ProgramUpdates } from './ProgramUpdates';
import { getAdminStatus, getRuntimeUpdate, getRuntimeUpdateJob, startRuntimeUpdateDownload, applyServerUpdate, installDesktopUpdate } from '../services/api';
import { checkNativeAppUpdate, nativeShellInfo } from '../services/nativeBridge';

jest.mock('../services/api', () => ({
  getAdminStatus: jest.fn(),
  installDesktopUpdate: jest.fn(),
  getRuntimeUpdate: jest.fn(),
  startRuntimeUpdateDownload: jest.fn(),
  getRuntimeUpdateJob: jest.fn(),
  applyServerUpdate: jest.fn(),
}));
jest.mock('../services/nativeBridge', () => ({
  nativeShellInfo: jest.fn(() => null),
  checkNativeAppUpdate: jest.fn(),
  installNativeAppUpdate: jest.fn(),
}));

function VersionUpdateCard({ canManageServer = false, ...props }) {
  getAdminStatus.mockResolvedValue({ eligible: canManageServer });
  return <ProgramUpdates {...props}><Card /></ProgramUpdates>;
}

describe('VersionUpdateCard', () => {
  let root;
  let container;
  beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    nativeShellInfo.mockReturnValue(null);
    getRuntimeUpdate.mockResolvedValue({
      current_version: '1.0.0', latest_version: '1.0.0', update_available: false,
      capability: 'none', release_url: 'https://github.com/RekaYOO/NEU-JWXT-Toolkit/releases/latest',
    });
    startRuntimeUpdateDownload.mockResolvedValue({ job_id: 'job', state: 'downloaded' });
    container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    jest.useRealTimers();
    delete document.hidden;
  });

  const tick = ms => act(async () => { jest.advanceTimersByTime(ms); });
  const visibility = hidden => act(async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  });

  test('automatic checks wait for the foreground and back off independently after failure', async () => {
    jest.useFakeTimers();
    await visibility(true);
    getRuntimeUpdate.mockRejectedValueOnce(new Error('网络中断'));
    await act(async () => root.render(<VersionUpdateCard />));
    await tick(60000);
    expect(getRuntimeUpdate).not.toHaveBeenCalled();
    await visibility(false);
    await tick(6000);
    expect(getRuntimeUpdate).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('网络中断');
    await tick(14 * 60000);
    expect(getRuntimeUpdate).toHaveBeenCalledTimes(1);
    await tick(60000);
    expect(container.textContent).toContain('已是最新');
    await visibility(true);
    await tick(7 * 3600000);
    expect(getRuntimeUpdate).toHaveBeenCalledTimes(2);
    await visibility(false);
    await tick(1);
    expect(getRuntimeUpdate).toHaveBeenCalledTimes(3);
    expect(startRuntimeUpdateDownload).not.toHaveBeenCalled();
  });

  test('manual mode restores the existing job locally, pauses hidden polling and stops after completion', async () => {
    jest.useFakeTimers();
    localStorage.setItem('neu_toolbox:autoCheckUpdates', 'false');
    getRuntimeUpdate.mockResolvedValueOnce({ current_version: '1.0.0', job: { job_id: 'a', state: 'installing' } });
    getRuntimeUpdateJob.mockResolvedValueOnce({ job_id: 'a', state: 'completed', target_version: '2.0.0' });
    await act(async () => root.render(<VersionUpdateCard runtime={{ update_snapshot: true }} />));
    expect(getRuntimeUpdate).toHaveBeenCalledWith('cached');
    await visibility(true);
    await tick(30000);
    expect(getRuntimeUpdateJob).not.toHaveBeenCalled();
    await visibility(false);
    await tick(2000);
    await tick(12 * 3600000);
    expect(getRuntimeUpdateJob).toHaveBeenCalledTimes(1);
    expect(getRuntimeUpdate).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('当前版本：2.0.0');
    await act(async () => container.querySelector('button').click());
    expect(getRuntimeUpdate).toHaveBeenLastCalledWith(true);
  });

  test('only opt-in Windows preparation downloads automatically and never starts the installer', async () => {
    jest.useFakeTimers();
    getRuntimeUpdate.mockResolvedValue({ current_version: '1.0.0', latest_version: '2.0.0', update_available: true,
      can_install_on_restart: true, capability: 'go-manual' });
    await act(async () => root.render(<VersionUpdateCard />));
    await tick(6000);
    expect(startRuntimeUpdateDownload).not.toHaveBeenCalled();
    await act(async () => container.querySelector('[aria-label="自动下载更新包"]').click());
    expect(startRuntimeUpdateDownload).toHaveBeenCalledWith('2.0.0');
    expect(startRuntimeUpdateDownload).toHaveBeenCalledTimes(1);
    expect(installDesktopUpdate).not.toHaveBeenCalled();
    expect(container.textContent).toContain('安装更新');
  });

  test('an expired check cannot transfer download consent to another release', async () => {
    jest.useFakeTimers();
    const release = { current_version: '1.0.0', latest_version: '2.0.0', capability: 'go-manual', update_available: true };
    getRuntimeUpdate.mockResolvedValueOnce(release).mockResolvedValueOnce({ ...release, latest_version: '3.0.0' });
    await act(async () => root.render(<VersionUpdateCard />));
    await tick(6000);
    await tick(600000);
    await act(async () => container.querySelector('.version-update-actions button').click());
    expect(container.textContent).toContain('最新版本：3.0.0');
    expect(container.textContent).toContain('重新确认');
    expect(startRuntimeUpdateDownload).not.toHaveBeenCalled();
  });

  test('a lost submission response reads the accepted task once without resending', async () => {
    const release = { current_version: '1.0.0', latest_version: '2.0.0', capability: 'go-manual', update_available: true, checked_at: new Date().toISOString() };
    getRuntimeUpdate.mockResolvedValueOnce(release).mockResolvedValueOnce({ ...release,
      job: { job_id: 'accepted', state: 'downloading', package_version: '2.0.0', bytes_total: 100, bytes_downloaded: 40 } });
    startRuntimeUpdateDownload.mockRejectedValueOnce(new Error('连接中断'));
    await act(async () => root.render(<VersionUpdateCard runtime={{ update_snapshot: true }} />));
    await act(async () => container.querySelector('.version-update-actions button').click());
    expect(container.textContent).toContain('已下载 40%');
    expect(getRuntimeUpdate).toHaveBeenLastCalledWith('cached');
    expect(startRuntimeUpdateDownload).toHaveBeenCalledTimes(1);
  });

  test('container updates show the image workflow without a native package action', async () => {
    getRuntimeUpdate.mockResolvedValueOnce({ latest_version: '3.0.0', capability: 'go-container', update_available: true });
    await act(async () => root.render(<VersionUpdateCard serverMode canManageServer />));
    await act(async () => container.querySelector('button').click());
    expect(container.textContent).toContain('更新镜像');
    expect(container.querySelector('.version-update-actions button')).toBeNull();
  });

  test('a temporarily unreachable administrator endpoint recovers, but explicit loss of access clears the panel', async () => {
    jest.useFakeTimers();
    getAdminStatus.mockRejectedValueOnce(new Error('服务重启'));
    await act(async () => root.render(<VersionUpdateCard serverMode canManageServer />));
    expect(container.textContent).toBe('');
    await tick(60000);
    expect(container.textContent).toContain('服务端更新');
    getAdminStatus.mockRejectedValueOnce({ response: { status: 403 } });
    await act(async () => root.render(<VersionUpdateCard serverMode canManageServer settingsOpen />));
    expect(container.textContent).toBe('');
    await tick(60000);
    expect(getRuntimeUpdate).not.toHaveBeenCalled();
  });

  test('offline or preview mode cannot start any update calls', async () => {
    jest.useFakeTimers();
    nativeShellInfo.mockReturnValue({ kind: 'client', version: '1.0.0' });
    await act(async () => root.render(<VersionUpdateCard disabled serverMode canManageServer />));
    await tick(3600000);
    expect(getAdminStatus).not.toHaveBeenCalled();
    expect(getRuntimeUpdate).not.toHaveBeenCalled();
    expect(checkNativeAppUpdate).not.toHaveBeenCalled();
  });

  test('shows current and latest versions', async () => {
    await act(async () => root.render(<VersionUpdateCard />));
    expect(getRuntimeUpdate).not.toHaveBeenCalled();
    await act(async () => container.querySelector('button').click());
    expect(container.textContent).toContain('当前版本：1.0.0');
    expect(container.textContent).toContain('已是最新');
  });

  test('Go download explains the backup and directory replacement workflow', async () => {
    getRuntimeUpdate.mockResolvedValueOnce({ current_version: '2.2.4', latest_version: '3.0.0', update_available: true, capability: 'go-manual' });
    await act(async () => root.render(<VersionUpdateCard />));
    await act(async () => container.querySelector('button').click());
    expect(container.textContent).toContain('先备份、停止程序');
    expect(container.textContent).not.toContain('install.sh');
    const download = [...container.querySelectorAll('button')].find(button => button.textContent.includes('下载更新'));
    await act(async () => download.click());
    expect(startRuntimeUpdateDownload).toHaveBeenCalledTimes(1);
  });

  test('shows a release-check error instead of claiming the app is current', async () => {
    getRuntimeUpdate.mockResolvedValueOnce({
      current_version: '1.0.0', latest_version: null, update_available: false,
      capability: 'none', error: '无法连接 GitHub Release',
    });
    await act(async () => root.render(<VersionUpdateCard />));
    await act(async () => container.querySelector('button').click());
    expect(container.textContent).toContain('无法连接 GitHub Release');
    expect(container.textContent).not.toContain('已是最新');
  });

  test('desktop download rejection remains visible on the desktop card', async () => {
    getRuntimeUpdate.mockResolvedValueOnce({ update_available: true, capability: 'go-manual' });
    startRuntimeUpdateDownload.mockRejectedValueOnce(new Error('无法创建下载任务'));
    await act(async () => root.render(<VersionUpdateCard />));
    await act(async () => container.querySelector('button').click());
    const download = [...container.querySelectorAll('button')].find(button => button.textContent.includes('下载更新'));
    await act(async () => download.click());
    expect(container.textContent).toContain('无法创建下载任务');
    expect(download.disabled).toBe(false);
  });

  test('client APK metadata error is not shown as up to date', async () => {
    nativeShellInfo.mockReturnValue({ kind: 'client', version: '1.0.0' });
    checkNativeAppUpdate.mockResolvedValue({ available: false, error: 'APK 清单不可用' });
    await act(async () => root.render(<VersionUpdateCard />));
    await act(async () => container.querySelector('button').click());
    const panel = container.querySelector('[aria-label="手机客户端更新"]');
    expect(panel.textContent).toContain('APK 清单不可用');
    expect(panel.textContent).not.toContain('已是最新');
  });

  test('client can check both its APK and the connected server before the scheduled check', async () => {
    nativeShellInfo.mockReturnValue({ kind: 'client', version: '1.0.0' });
    checkNativeAppUpdate.mockResolvedValue({ current_version: '1.0.0', latest_version: '1.1.0', available: true });
    getRuntimeUpdate.mockResolvedValue({ current_version: '2.0.0', latest_version: '2.1.0', update_available: true, capability: 'linux-auto' });
    await act(async () => root.render(<VersionUpdateCard canManageServer />));
    expect(checkNativeAppUpdate).not.toHaveBeenCalled();
    expect(getRuntimeUpdate).not.toHaveBeenCalled();
    await act(async () => container.querySelector('button').click());
    expect(checkNativeAppUpdate).toHaveBeenCalledWith();
    expect(getRuntimeUpdate).toHaveBeenCalledWith(true);
    expect(container.textContent).toContain('下载并安装客户端');
    expect(container.textContent).toContain('下载并升级服务端');
  });

  test('client shows the server result while the APK check is still pending', async () => {
    nativeShellInfo.mockReturnValue({ kind: 'client', version: '1.0.0' });
    let resolveApp;
    checkNativeAppUpdate.mockReturnValue(new Promise(resolve => { resolveApp = resolve; }));
    getRuntimeUpdate.mockResolvedValue({
      current_version: '1.0.0', latest_version: '2.0.0',
      update_available: true, capability: 'linux-auto',
    });
    await act(async () => root.render(<VersionUpdateCard canManageServer />));
    await act(async () => container.querySelector('button').click());
    expect(container.querySelector('[aria-label="连接的服务端更新"]').textContent)
      .toContain('最新版本：2.0.0');
    await act(async () => resolveApp({ available: false }));
  });

  test('ordinary Android users can check their APK but cannot see or check the server', async () => {
    nativeShellInfo.mockReturnValue({ kind: 'client', version: '1.0.0' });
    checkNativeAppUpdate.mockResolvedValue({ available: true, latest_version: '1.1.0' });
    await act(async () => root.render(<VersionUpdateCard />));
    await act(async () => container.querySelector('button').click());
    expect(container.querySelector('[aria-label="连接的服务端更新"]')).toBeNull();
    expect(container.textContent).toContain('下载并安装客户端');
    expect(getRuntimeUpdate).not.toHaveBeenCalled();
  });

  test('ordinary browser users do not get a remote version card', async () => {
    await act(async () => root.render(<VersionUpdateCard serverMode />));
    expect(container.textContent).toBe('');
    expect(getRuntimeUpdate).not.toHaveBeenCalled();
  });

  test('server check permission rejection hides the server without hiding APK results', async () => {
    nativeShellInfo.mockReturnValue({ kind: 'client', version: '1.0.0' });
    checkNativeAppUpdate.mockResolvedValue({ available: true, latest_version: '1.1.0' });
    getRuntimeUpdate.mockRejectedValueOnce({ response: { status: 403 } });
    await act(async () => root.render(<VersionUpdateCard canManageServer />));
    expect(container.querySelector('[aria-label="连接的服务端更新"]')).not.toBeNull();
    await act(async () => container.querySelector('button').click());
    expect(container.querySelector('[aria-label="连接的服务端更新"]')).toBeNull();
    expect(container.textContent).toContain('下载并安装客户端');
  });

  test('Go server upgrade only submits the confirmed version after approval', async () => {
    const confirm = jest.spyOn(Modal, 'confirm');
    let options;
    confirm.mockImplementation(value => { options = value; return { destroy: jest.fn() }; });
    try {
      getRuntimeUpdate.mockResolvedValue({ current_version: '2.4.4', latest_version: '2.5.0', update_available: true, capability: 'go-linux-auto' });
      applyServerUpdate.mockResolvedValue({ job_id: 'a'.repeat(32), state: 'requested', target_version: '2.5.0' });
      await act(async () => root.render(<VersionUpdateCard serverMode canManageServer />));
      await act(async () => container.querySelector('button').click());
      const upgrade = [...container.querySelectorAll('button')].find(button => button.textContent.includes('下载并升级'));
      await act(async () => upgrade.click());
      expect(options.title).toContain('2.5.0');
      expect(applyServerUpdate).not.toHaveBeenCalled();
      await act(async () => options.onOk());
      expect(applyServerUpdate).toHaveBeenCalledWith('2.5.0');
      expect(startRuntimeUpdateDownload).not.toHaveBeenCalled();
      expect(container.textContent).toContain('等待服务端更新器接管');
    } finally { confirm.mockRestore(); }
  });

  test('client shows the server failure history and permits another manual attempt', async () => {
    nativeShellInfo.mockReturnValue({ kind: 'client', version: '1.0.0' });
    checkNativeAppUpdate.mockResolvedValue({ available: false });
    getRuntimeUpdate.mockResolvedValue({
      current_version: '1.0.0', latest_version: '2.0.0',
      update_available: true, capability: 'linux-auto',
      job: {
        job_id: 'a'.repeat(32), state: 'failed', error: '更新器未接管任务',
        history: [
          { state: 'requested', at: '2026-09-28T10:00:00Z', message: '等待服务端更新器接管' },
          { state: 'failed', at: '2026-09-28T10:02:00Z', message: '更新失败' },
        ],
      },
    });
    await act(async () => root.render(<VersionUpdateCard canManageServer />));
    await act(async () => container.querySelector('button').click());
    const panel = container.querySelector('[aria-label="连接的服务端更新"]');
    expect(panel.querySelector('[aria-label="更新过程"] li')).not.toBeNull();
    expect(panel.textContent).toContain('更新器未接管任务');
    expect(panel.querySelector('button').disabled).toBe(false);
    expect(startRuntimeUpdateDownload).not.toHaveBeenCalled();
  });

  test('client distinguishes downloaded-only server packages from an installed update', async () => {
    nativeShellInfo.mockReturnValue({ kind: 'client', version: '1.0.0' });
    checkNativeAppUpdate.mockResolvedValue({ available: false });
    getRuntimeUpdate.mockResolvedValue({
      current_version: '1.0.0', latest_version: '2.0.0',
      update_available: true, capability: 'linux-manual',
      job: { job_id: 'a'.repeat(32), state: 'downloaded', path: '/var/lib/neu-jwxt-toolkit/updates/2.0.0/package.tar.gz' },
    });
    await act(async () => root.render(<VersionUpdateCard canManageServer />));
    await act(async () => container.querySelector('button').click());
    const panel = container.querySelector('[aria-label="连接的服务端更新"]');
    expect(panel.textContent).toContain('更新包已下载，请手动安装');
    expect(panel.textContent).toContain('自动更新器未运行');
    expect(panel.textContent).not.toContain('更新已完成');
  });

  test.each([true, false])('desktop shows the actual staging result after a download: %s', async prepared => {
    const job = { job_id: 'a'.repeat(32), state: 'downloaded', path: 'C:/updates/toolbox.zip',
      ...(prepared ? { prepared_path: 'C:/updates/new-program' } : { message: '暂存目录不可用；已下载的更新包仍可手动安装' }) };
    getRuntimeUpdate.mockResolvedValue({ current_version: '1.0.0', latest_version: '2.0.0', update_available: true, capability: 'go-manual', job });
    await act(async () => root.render(<VersionUpdateCard />));
    await act(async () => container.querySelector('button').click());
    expect(container.textContent).toContain(`更新包位置：${job.path}`);
    expect(container.textContent).toContain(prepared ? '新版已暂存，尚未安装' : job.message);
    expect(container.textContent.includes('暂存目录：C:/updates/new-program')).toBe(prepared);
  });

  test('client accepts a server job without claiming success or polling it twice', async () => {
    jest.useFakeTimers();
    const confirm = jest.spyOn(Modal, 'confirm');
    let approve;
    confirm.mockImplementation(options => { approve = options.onOk; return { destroy: jest.fn() }; });
    try {
      nativeShellInfo.mockReturnValue({ kind: 'client', version: '1.0.0' });
      checkNativeAppUpdate.mockResolvedValue({ available: false });
      getRuntimeUpdate.mockResolvedValue({
        current_version: '1.0.0', latest_version: '2.0.0',
        update_available: true, capability: 'linux-auto',
      });
      startRuntimeUpdateDownload.mockResolvedValue({
        job_id: 'a'.repeat(32), state: 'downloading', version: '2.0.0',
        bytes_downloaded: 25, bytes_total: 100,
        history: [{ state: 'downloading', at: '2026-09-28T10:00:00Z', message: '正在下载更新包' }],
      });
      getRuntimeUpdateJob.mockResolvedValue({
        job_id: 'a'.repeat(32), state: 'failed', error: '更新器校验失败',
      });
      await act(async () => root.render(<VersionUpdateCard canManageServer />));
      await act(async () => container.querySelector('button').click());
      const panel = container.querySelector('[aria-label="连接的服务端更新"]');
      await act(async () => panel.querySelector('button').click());
      await act(async () => approve());
      expect(panel.textContent).toContain('已下载 25%');
      expect(panel.textContent).not.toContain('更新已完成');
      await act(async () => {
        jest.advanceTimersByTime(2000);
        await Promise.resolve();
      });
      expect(getRuntimeUpdateJob).toHaveBeenCalledTimes(1);
      expect(panel.textContent).toContain('更新器校验失败');
    } finally {
      confirm.mockRestore();
      jest.useRealTimers();
    }
  });
});
