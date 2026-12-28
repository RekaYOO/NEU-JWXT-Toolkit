import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { getAdminStatus, getRuntimeUpdate, getRuntimeUpdateJob, startRuntimeUpdateDownload,
  applyServerUpdate, installDesktopUpdate } from '../services/api';
import { checkNativeAppUpdate, installNativeAppUpdate, nativeShellInfo } from '../services/nativeBridge';
import { loadSetting, saveSetting } from '../utils/settings';

const Updates = createContext(null);
export const useProgramUpdates = () => useContext(Updates);
const interval = 6 * 3600000;
const retry = 15 * 60000;
const active = job => ['downloading', 'verifying', 'staged', 'requested', 'installing'].includes(job?.state);
const errorText = error => error?.response?.data?.detail || error?.message || '暂时无法检查更新';
const available = value => Boolean(!value?.error && (value?.available || value?.update_available));
const foreground = () => !document.hidden && navigator.onLine !== false;

// A target owns its request and timer. Switching routes only changes the view of it.
function useTarget({ enabled, native, current, cached, automatic, prepare, revoke, visible }) {
  const [release, setRelease] = useState(null);
  const [job, setJob] = useState(null);
  const [error, setError] = useState('');
  const [operation, setOperation] = useState('');
  const [due, setDue] = useState(0);
  const pending = useRef(false);
  const live = useRef(false);
  const busy = active(job);
  const denied = useCallback(reason => {
    if (native || !revoke || ![401, 403].includes(reason?.response?.status)) return false;
    revoke(false);
    return true;
  }, [native, revoke]);

  useEffect(() => {
    if (!enabled) {
      setRelease(null);
      setJob(null);
      setDue(0);
      setError('');
      return undefined;
    }
    live.current = true;
    return () => { live.current = false; };
  }, [enabled]);

  const accept = useCallback((value, mode) => {
    const time = Date.parse(value.checked_at) || (mode === 'cached' ? 0 : Date.now());
    const stamp = Math.min(time, Date.now());
    setRelease({ ...value, checked: stamp });
    setError(value.error || '');
    if (!native) setJob(value.job || null);
    const base = mode === 'cached' ? stamp : Date.now();
    setDue(base ? base + (value.error ? retry : interval) : 0);
    if (native && !value.error && mode !== 'cached') {
      const { current_version, latest_version, supported } = value;
      saveSetting('appRelease', { current_version, latest_version, supported, available: available(value), checked_at: new Date(stamp) });
    }
  }, [native]);

  const run = useCallback(async (action, operationName) => {
    if (!live.current || pending.current) return;
    pending.current = true;
    setOperation(operationName);
    setError('');
    try {
      await action();
    } catch (reason) {
      if (!live.current || denied(reason)) return;
      setError(errorText(reason));
      if (operationName === 'check') setDue(Date.now() + retry);
    } finally {
      pending.current = false;
      setOperation('');
    }
  }, [denied]);

  const check = useCallback((force = false) => run(async () => {
    const value = await (native ? checkNativeAppUpdate() : getRuntimeUpdate(force));
    if (live.current) accept(value, force);
  }, 'check'), [native, accept, run]);

  useEffect(() => {
    if (!enabled) return;
    if (native) {
      const saved = loadSetting('appRelease');
      if (saved && current && saved.current_version === current && Date.parse(saved.checked_at) > Date.now() - interval) {
        accept(saved, 'cached');
      }
    } else if (cached) void check('cached');
  }, [enabled, native, current, cached, accept, check]);

  useEffect(() => {
    if (!enabled || !automatic || !visible || busy || operation) return undefined;
    const timer = setTimeout(() => { if (foreground()) void check(); }, due ? Math.max(0, due - Date.now()) : 6000);
    return () => clearTimeout(timer);
  }, [enabled, automatic, visible, busy, operation, due, check]);

  const jobId = busy ? job.job_id : '';
  useEffect(() => {
    if (!enabled || !visible || !jobId) return undefined;
    let stopped = false;
    let failures = 0;
    let timer;
    const poll = async () => {
      try {
        const next = await getRuntimeUpdateJob(jobId);
        if (stopped) return;
        failures = 0;
        setError('');
        setJob(next);
        if (next.state === 'completed') {
          setRelease(last => ({ ...last, current_version: next.target_version || next.package_version || last?.current_version,
            available: false, update_available: false }));
          return;
        }
        if (!active(next)) return;
      } catch (reason) {
        if (stopped || denied(reason)) return;
        if (reason?.response?.status === 404) {
          setJob(null);
          setError('此任务已变更，请重新检查更新。');
          return;
        }
        failures += 1;
        if (failures >= 3) setError('正在等待服务恢复连接，稍后自动核对进度。');
      }
      timer = setTimeout(poll, Math.min(30000, 2500 * 2 ** failures));
    };
    timer = setTimeout(poll, 2000);
    return () => { stopped = true; clearTimeout(timer); };
  }, [enabled, visible, jobId, denied]);

  const latest = release?.latest_version;
  const capability = release?.capability;
  const download = useCallback(() => run(async () => {
    if (native) {
      try {
        const result = await installNativeAppUpdate(latest, percent => {
          if (live.current) setJob({ state: percent === 100 ? 'verifying' : 'downloading', bytes_downloaded: percent, bytes_total: 100 });
        });
        if (live.current) accept(result);
      } finally { setJob(null); }
      return;
    }
    // The Go checker needs a recent manifest. Never transfer consent to a newer tag.
    if (Date.now() - release.checked >= 9 * 60000) {
      const fresh = await getRuntimeUpdate(true);
      if (!live.current) return;
      accept(fresh);
      if (fresh.error || !available(fresh) || active(fresh.job)) return;
      if (latest !== fresh.latest_version || capability !== fresh.capability) throw new Error('版本或升级方式已变化，请重新确认。');
    }
    try {
      const result = capability === 'go-linux-auto' ? await applyServerUpdate(latest) : await startRuntimeUpdateDownload(latest);
      if (live.current) setJob(result);
    } catch (reason) {
      // The service may already be switching versions. Read the job without resending the request.
      if (cached && live.current && (!reason.response || reason.response.status >= 500)) {
        const snapshot = await getRuntimeUpdate('cached');
        if (live.current && snapshot.job && (snapshot.job.target_version || snapshot.job.package_version) === latest) {
          accept(snapshot, 'cached');
          return;
        }
      }
      throw reason;
    }
  }, 'download'), [native, latest, release, capability, accept, run, cached]);

  const install = () => run(async () => {
    const result = await installDesktopUpdate(job.job_id);
    if (!result?.restart_required) throw new Error('未确认安装结果');
    if (live.current) setJob({ ...job, state: 'selected', restart_required: true });
  }, 'install');

  const matchingPackage = job?.package_version && latest ? job.package_version === latest
    : !job?.sha256 || !release?.asset?.sha256 || job.sha256 === release.asset.sha256;
  const ready = job?.state === 'downloaded' && capability !== 'go-linux-auto' && matchingPackage;
  const restart = job?.state === 'selected' && (job.restart_required || (job.package_version && job.package_version !== release?.current_version));
  const installed = job?.state === 'completed' && (job.target_version || job.package_version || latest) === latest;
  const update = available(release) && !restart && !installed;
  const autoAttempt = useRef('');
  useEffect(() => {
    if (!enabled || !visible || !automatic || !prepare || !release?.can_install_on_restart || !update || busy || operation || ready || error
      || !latest || autoAttempt.current === latest || job?.package_version === latest || job?.state === 'install_unknown') return;
    autoAttempt.current = latest;
    void download();
  }, [enabled, visible, automatic, prepare, release, update, busy, operation, ready, error, latest, job, download]);

  return enabled ? { release, job, error, operation, busy, current: release?.current_version || current, latest,
    capability, ready, restart, update, check, download, install } : null;
}

export function ProgramUpdates({ children, runtime, serverMode, disabled, settingsOpen }) {
  const [admin, setAdmin] = useState(null);
  const [visible, setVisible] = useState(foreground);
  const [automatic, setAutomatic] = useState(() => loadSetting('autoCheckUpdates', true));
  const [prepare, setPrepare] = useState(() => loadSetting('autoPrepareUpdates', false));
  const [shell] = useState(nativeShellInfo);
  const native = shell?.kind === 'client' || shell?.kind === 'local';
  const remote = serverMode || shell?.kind === 'client';
  useEffect(() => {
    const update = () => setVisible(foreground());
    document.addEventListener('visibilitychange', update);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  useEffect(() => {
    if (disabled || !remote || !visible || (!settingsOpen && admin !== null)) return undefined;
    let current = true;
    let timer;
    const verify = async () => {
      try {
        const status = await getAdminStatus();
        if (current) setAdmin(status.eligible === true);
      } catch (reason) {
        if (!current) return;
        // A restart can interrupt this lookup while an authorized job is in progress.
        if ([401, 403, 404].includes(reason?.response?.status)) setAdmin(false);
        else timer = setTimeout(verify, 60000);
      }
    };
    void verify();
    return () => { current = false; clearTimeout(timer); };
  }, [disabled, remote, settingsOpen, visible]);
  const app = useTarget({ enabled: !disabled && native, native: true, current: shell?.version, automatic, visible });
  const host = useTarget({ enabled: !disabled && shell?.kind !== 'local' && (!remote || admin === true),
    cached: runtime?.update_snapshot, current: runtime?.version, automatic, visible, prepare: !remote && prepare, revoke: remote ? setAdmin : null });
  const toggle = value => { setAutomatic(value); saveSetting('autoCheckUpdates', value); };
  const togglePrepare = value => { setPrepare(value); saveSetting('autoPrepareUpdates', value); };
  const notice = host?.busy || app?.operation === 'download' ? '更新中' : host?.restart ? '待重启'
    : host?.ready ? '已下载' : app?.update || host?.update ? '有更新' : '';
  return <Updates.Provider value={{ app, host, admin, remote, automatic, toggle, prepare, togglePrepare, notice }}>{children}</Updates.Provider>;
}
