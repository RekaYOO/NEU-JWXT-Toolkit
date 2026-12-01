import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Card, Modal, Space, Tag, Typography, message } from 'antd';
import { ActionGroup } from './controls/ControlLayout';
import { CloudDownloadOutlined, LinkOutlined, ReloadOutlined } from '@ant-design/icons';
import { getRuntimeUpdate, getRuntimeUpdateJob, startRuntimeUpdateDownload, installDesktopUpdate, applyServerUpdate } from '../services/api';
import { checkNativeAppUpdate, installNativeAppUpdate, nativeShellInfo } from '../services/nativeBridge';

const { Text } = Typography;
const stateText = state => ({
  downloading: '正在下载更新包', verifying: '正在校验更新包',
  staged: '更新包已准备', requested: '等待服务端更新器接管',
  installing: '正在检查并安装新版本', downloaded: '更新包已下载，请手动安装',
  selected: '安装记录：当时已选定新版程序', install_unknown: '安装结果待核对，请检查启动版本',
  completed: '更新已完成', failed: '更新失败',
}[state] || '尚未检查');
const errorText = reason => reason?.response?.data?.detail || reason?.message || '版本检查失败';
const activeStates = ['downloading', 'verifying', 'staged', 'requested', 'installing'];
const serverUpgradeGuide = 'https://github.com/RekaYOO/NEU-JWXT-Toolkit/blob/main/docs/部署/Go运行包.md#已有-go-服务一键升级与回退';
const serverUpgradeHint = '可在服务器启用客户端升级功能。手工部署也可按部署说明升级。';
const automaticServerUpdate = capability => capability === 'go-linux-auto' || capability === 'linux-auto';
const formatTime = value => {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
};

export default function VersionUpdateCard({ serverMode = false, canManageServer = false } = {}) {
  const shellInfo = nativeShellInfo();
  const isClient = shellInfo?.kind === 'client';
  const isLocal = shellInfo?.kind === 'local';
  const nativeApp = isClient || isLocal;
  const [snapshot, setSnapshot] = useState(null);
  const [serverSnapshot, setServerSnapshot] = useState(null);
  const [appSnapshot, setAppSnapshot] = useState(null);
  const [job, setJob] = useState(null);
  const [serverJob, setServerJob] = useState(null);
  const [checking, setChecking] = useState(false);
  const [selectedJob, setSelectedJob] = useState('');
  const [installing, setInstalling] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [serverDownloading, setServerDownloading] = useState(false);
  const [error, setError] = useState('');
  const [appError, setAppError] = useState('');
  const [serverError, setServerError] = useState('');
  const [serverAccessDenied, setServerAccessDenied] = useState(false);
  const showServer = canManageServer && !serverAccessDenied && (isClient || serverMode);
  const allowServerRequest = useRef(false);
  useEffect(() => {
    allowServerRequest.current = showServer;
    return () => { allowServerRequest.current = false; };
  }, [showServer]);
  const revokeServerAccess = useCallback(reason => {
    if (!(isClient || serverMode) || ![401, 403].includes(reason?.response?.status)) return false;
    allowServerRequest.current = false;
    setServerAccessDenied(true);
    setServerSnapshot(null);
    setServerJob(null);
    setSnapshot(null);
    setJob(null);
    return true;
  }, [isClient, serverMode]);

  // Checking is always explicit. Only a manually started server job is polled.
  const check = useCallback(async (force = false) => {
    setChecking(true); setError(''); setAppError(''); setServerError('');
    if (isClient) {
      await Promise.all([
        checkNativeAppUpdate().then(
          value => { setAppSnapshot(value?.error ? null : value || null); setAppError(value?.error || ''); },
          reason => { setAppSnapshot(null); setAppError(errorText(reason)); },
        ),
        showServer && getRuntimeUpdate(force).then(value => {
          if (!allowServerRequest.current) return;
          setServerSnapshot(value || null);
          setServerJob(value?.job || null);
          if (value?.error) setServerError(value.error);
        }, reason => {
          if (revokeServerAccess(reason)) return;
          setServerSnapshot(null);
          setServerError(errorText(reason));
        }),
      ]);
      setChecking(false);
      return;
    }
    try {
      const value = nativeApp ? await checkNativeAppUpdate() : await getRuntimeUpdate(force);
      if (serverMode && !allowServerRequest.current) return;
      setSnapshot(value || null);
      if (!nativeApp) setJob(value?.job || null);
      if (value?.error) setError(value.error);
    } catch (reason) {
      if (!revokeServerAccess(reason)) { setSnapshot(null); setError(errorText(reason)); }
    }
    finally { setChecking(false); }
  }, [isClient, nativeApp, serverMode, showServer, revokeServerAccess]);

  const refreshCompletedVersion = useCallback(async () => {
    try {
      const value = await getRuntimeUpdate(true);
      if ((isClient || serverMode) && !allowServerRequest.current) return;
      if (isClient) setServerSnapshot(value);
      else setSnapshot(value);
    } catch (reason) { revokeServerAccess(reason); }
  }, [isClient, serverMode, revokeServerAccess]);
  const pollJob = useCallback((jobId, state, setter, setJobError) => {
    if (!jobId || !activeStates.includes(state)) return undefined;
    let timer;
    let stopped = false;
    let failures = 0;
    const poll = async () => {
      let terminal = false;
      try {
        const next = await getRuntimeUpdateJob(jobId);
        if (stopped) return;
        setter(next);
        failures = 0;
        setJobError('');
        terminal = !activeStates.includes(next.state);
        if (next.state === 'completed') void refreshCompletedVersion();
      } catch (reason) {
        if (stopped) return;
        if (revokeServerAccess(reason)) return;
        if (reason?.response?.status === 404) {
          setter(null);
          setJobError('此任务已变更，请重新检查更新。');
          return;
        }
        failures += 1;
        if (failures >= 3) setJobError('暂时无法读取更新进度，服务可能正在重启；恢复连接后会继续检查。');
      }
      if (!stopped && !terminal) timer = window.setTimeout(poll, 2500);
    };
    timer = window.setTimeout(poll, 2000);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [refreshCompletedVersion, revokeServerAccess]);
  const jobId = job?.job_id;
  const jobState = job?.state;
  const serverJobId = serverJob?.job_id;
  const serverJobState = serverJob?.state;
  useEffect(() => !serverMode || showServer ? pollJob(jobId, jobState, setJob, setError) : undefined, [jobId, jobState, pollJob, serverMode, showServer]);
  useEffect(() => showServer ? pollJob(serverJobId, serverJobState, setServerJob, setServerError) : undefined, [serverJobId, serverJobState, pollJob, showServer]);

  const startServerDownload = async (targetVersion = '') => {
    if ((isClient || serverMode) && !allowServerRequest.current) return;
    const setDownloadError = isClient ? setServerError : setError;
    setServerDownloading(true); setDownloadError('');
    try {
      const value = targetVersion ? await applyServerUpdate(targetVersion) : await startRuntimeUpdateDownload();
      if ((isClient || serverMode) && !allowServerRequest.current) return;
      if (isClient) setServerJob(value);
      else setJob(value);
      message.info('更新任务已开始，请在下方查看实际进度');
    } catch (reason) {
      if (!revokeServerAccess(reason)) setDownloadError(errorText(reason));
    }
    finally { setServerDownloading(false); }
  };
  const downloadApp = async () => {
    setDownloading(true); setAppError('');
    try {
      const value = await installNativeAppUpdate();
      setAppSnapshot(value || appSnapshot);
      if (isLocal) setSnapshot(value || snapshot);
      message.success('客户端更新包已准备，请按系统提示完成安装');
    } catch (reason) { setAppError(errorText(reason)); }
    finally { setDownloading(false); }
  };
  const downloadServer = () => {
    const release = isClient ? serverSnapshot : snapshot;
    if (automaticServerUpdate(release?.capability)) {
      const goUpdater = release.capability === 'go-linux-auto';
      Modal.confirm({
        title: `升级服务端至 ${release.latest_version}？`,
        content: '更新会保留现有配置和数据。服务会短暂重启，期间所有用户的连接可能中断。',
        okText: '确认升级', cancelText: '取消', onOk: () => startServerDownload(goUpdater ? release.latest_version : ''),
      });
      return;
    }
    return startServerDownload();
  };

  const renderStatus = (value, status, valueError) => (
    <div className="version-update-status" aria-live="polite">
      {status && <Text strong type={value?.state === 'failed' ? 'danger' : undefined}>{value?.state === 'downloaded' && value.prepared_path ? '新版已暂存，尚未安装' : status}</Text>}
      {value?.state === 'downloading' && value.bytes_total > 0 && (
        <Text type="secondary">已下载 {Math.min(100, Math.round((value.bytes_downloaded || 0) / value.bytes_total * 100))}%</Text>
      )}
      {value?.history?.length > 0 && <ol className="version-update-history" aria-label="更新过程">
        {value.history.map((entry, index) => <li key={`${entry.state}-${entry.at}-${index}`}>
          <time dateTime={entry.at}>{formatTime(entry.at)}</time>
          <span>{entry.message || stateText(entry.state)}</span>
        </li>)}
      </ol>}
      {value?.error && <Text type="danger">{value.error}</Text>}
      {value?.state === 'downloaded' && !value.prepared_path && value.message && <Text type="secondary">{value.message}</Text>}
      {value?.state === 'downloaded' && value.path && <Text type="secondary" style={{ overflowWrap: 'anywhere' }}>更新包位置：{value.path}</Text>}
      {value?.state === 'downloaded' && value.prepared_path && <Text type="secondary" style={{ overflowWrap: 'anywhere' }}>暂存目录：{value.prepared_path}</Text>}
      {valueError && <Text type="danger">{valueError}</Text>}
    </div>
  );
  const renderServerPanel = () => {
    const available = Boolean(serverSnapshot?.available || serverSnapshot?.update_available);
    const status = serverJob ? stateText(serverJob.state) : '';
    const busy = activeStates.includes(serverJob?.state) || serverDownloading;
    return <section className="version-update-panel" aria-label="连接的服务端更新">
      <div className="version-update-panel__heading"><Text strong>连接的服务端</Text>{serverJob?.state === 'completed' ? <Tag color="green">更新完成</Tag> : available ? <Tag color="blue">有新版本</Tag> : serverSnapshot && !serverError ? <Tag color="green">已是最新</Tag> : null}</div>
       <div className="version-update-version"><span>当前版本：<b>{serverSnapshot?.current_version || '未检查'}</b></span><span>最新版本：<b>{serverSnapshot?.latest_version || '—'}</b></span></div>
      {renderStatus(serverJob, status, serverError)}
      <ActionGroup className="version-update-actions">
        {available && serverSnapshot?.capability !== 'none' && <Button type="primary" icon={<CloudDownloadOutlined />} loading={serverDownloading} disabled={busy || (serverJob?.state === 'completed' && (!serverJob.target_version || serverJob.target_version === serverSnapshot.latest_version))} onClick={downloadServer}>{automaticServerUpdate(serverSnapshot.capability) ? '下载并升级服务端' : '下载服务端更新'}</Button>}
        <Button icon={<LinkOutlined />} href={serverSnapshot?.release_url || 'https://github.com/RekaYOO/NEU-JWXT-Toolkit/releases/latest'} target="_blank" rel="noreferrer">查看服务端 Release</Button>
        {serverSnapshot?.capability === 'go-manual' && <Button href={serverUpgradeGuide} target="_blank" rel="noreferrer">查看部署说明</Button>}
      </ActionGroup>
       <Text type="secondary" className="version-update-hint">{serverSnapshot?.capability === 'go-manual'
         ? serverUpgradeHint
         : serverSnapshot?.capability === 'linux-manual'
         ? '此服务端的自动更新器未运行。点击后只会下载更新包，需要在服务器解压并执行 sudo ./install.sh --upgrade。'
         : automaticServerUpdate(serverSnapshot?.capability)
         ? '确认后开始升级，安装结果和失败原因会显示在上方。'
         : '检查更新后可查看当前连接支持的更新操作。'}</Text>
     </section>;
  };

  if (isClient) {
    return <Card title={showServer ? '应用与服务版本' : '应用版本'} className="system-settings-card" extra={<Button icon={<ReloadOutlined />} loading={checking} onClick={() => check(true)}>检查更新</Button>}>
      <Space direction="vertical" size={14} style={{ width: '100%' }}>
        <section className="version-update-panel" aria-label="手机客户端更新">
          <div className="version-update-panel__heading"><Text strong>手机客户端</Text>{appSnapshot?.available ? <Tag color="blue">有新版本</Tag> : appSnapshot && !appError ? <Tag color="green">已是最新</Tag> : null}</div>
           <div className="version-update-version"><span>当前版本：<b>{shellInfo?.version || '未知'}</b></span><span>最新版本：<b>{appSnapshot?.latest_version || '—'}</b></span></div>
          {appError && <Text type="danger">{appError}</Text>}
          <ActionGroup className="version-update-actions">
            {appSnapshot?.available && <Button type="primary" icon={<CloudDownloadOutlined />} loading={downloading} onClick={downloadApp}>下载并安装客户端</Button>}
            <Button icon={<LinkOutlined />} href={appSnapshot?.release_url || 'https://github.com/RekaYOO/NEU-JWXT-Toolkit/releases/latest'} target="_blank" rel="noreferrer">查看客户端 Release</Button>
          </ActionGroup>
          <Text type="secondary" className="version-update-hint">APK 只在你点击下载后获取，并由 Android 系统安装器确认。</Text>
        </section>
        {showServer && renderServerPanel()}
      </Space>
    </Card>;
  }
  if (serverMode && !showServer) return null;

  const current = snapshot?.current_version || shellInfo?.version || '未知';
  const latest = snapshot?.latest_version;
  const available = Boolean(snapshot?.available || snapshot?.update_available);
  const capability = snapshot?.capability || (nativeApp ? 'android-install' : 'none');
  const status = job ? stateText(job.state) : '';
  const busy = activeStates.includes(job?.state) || downloading || serverDownloading;
  const goServer = snapshot?.profile === 'server' && capability === 'go-manual';
  const releaseUrl = snapshot?.release_url || 'https://github.com/RekaYOO/NEU-JWXT-Toolkit/releases/latest';
  return <Card title={serverMode ? '服务端更新' : '应用版本'} className="system-settings-card" extra={<Button icon={<ReloadOutlined />} loading={checking} onClick={() => check(true)}>检查更新</Button>}>
    <div className="version-update-single">
      <div className="version-update-panel__heading">{available ? <Tag color="blue">有新版本</Tag> : snapshot && !error ? <Tag color="green">已是最新</Tag> : <Tag>尚未检查</Tag>}</div>
       <div className="version-update-version"><span>当前版本：<b>{current}</b></span><span>最新版本：<b>{latest || '—'}</b></span></div>
      {renderStatus(job, status, error)}
      {selectedJob && selectedJob === job?.job_id && <Text role="status">新版已选定。退出程序后，请从原目录的「启动工具箱」重新打开。</Text>}
      <ActionGroup className="version-update-actions">
        {snapshot?.can_install_on_restart && job?.state === 'downloaded' && job.job_id !== selectedJob && <Button loading={installing} onClick={() => Modal.confirm({
          title: '安装并在下次启动时使用新版？', content: '请先备份数据。确认后将重新校验更新包并试运行新版；当前程序不会退出。', okText: '确认安装', cancelText: '取消',
          onOk: async () => {
            setInstalling(true); setError('');
            try { const result = await installDesktopUpdate(job.job_id); if (!result?.restart_required) throw new Error('未确认安装结果'); setJob(previous => previous?.job_id === job.job_id ? { ...previous, state: 'selected' } : previous); setSelectedJob(job.job_id); }
            catch (reason) { setError(errorText(reason)); }
            finally { setInstalling(false); }
          },
        })}>安装更新</Button>}
        {available && capability !== 'none' && <Button type="primary" icon={<CloudDownloadOutlined />} loading={downloading || serverDownloading} disabled={busy || (job?.state === 'completed' && (!job.target_version || job.target_version === latest))} onClick={() => { if (nativeApp) return downloadApp(); return downloadServer(); }}>{automaticServerUpdate(capability) ? '下载并升级' : capability === 'android-install' ? '下载并安装' : '下载更新'}</Button>}
        <Button icon={<LinkOutlined />} href={releaseUrl} target="_blank" rel="noreferrer">查看 Release</Button>
        {goServer && <Button href={serverUpgradeGuide} target="_blank" rel="noreferrer">查看部署说明</Button>}
      </ActionGroup>
      <Text type="secondary" className="version-update-hint">{goServer ? serverUpgradeHint : capability === 'go-manual'
        ? '更新包下载并校验后，请先备份、停止程序，再替换程序目录并保留原数据目录。'
        : capability === 'linux-manual'
        ? '自动更新器未运行，下载完成后需在服务器解压并执行 sudo ./install.sh --upgrade。'
        : '更新仅在点击后开始，任务进度和结果显示在上方。'}</Text>
    </div>
  </Card>;
}
