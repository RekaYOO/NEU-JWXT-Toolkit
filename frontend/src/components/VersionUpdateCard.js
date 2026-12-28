import React from 'react';
import { Button, Card, Modal, Switch, Tag, Typography } from 'antd';
import { CloudDownloadOutlined, LinkOutlined, ReloadOutlined } from '@ant-design/icons';
import { ActionGroup } from './controls/ControlLayout';
import { useProgramUpdates } from './ProgramUpdates';

const { Text } = Typography;
const repository = 'https://github.com/RekaYOO/NEU-JWXT-Toolkit';
const guide = repository + '/blob/main/docs/部署/Go运行包.md';
const states = {
  downloading: '正在下载更新包', verifying: '正在校验更新包', staged: '更新包已准备',
  requested: '等待服务端更新器接管', installing: '正在检查并安装新版本',
  downloaded: '更新包已下载，请手动安装', selected: '安装记录：已选定新版程序',
  install_unknown: '安装结果待核对，请检查启动版本', completed: '更新已完成', failed: '更新失败',
};
const time = value => new Date(value).toLocaleString('zh-CN', { hour12: false });

function JobStatus({ job, restart, installable }) {
  const { state, path, prepared_path, history } = job;
  const downloaded = state === 'downloaded';
  const progress = state === 'downloading' && job.bytes_total > 0;
  const percent = progress && Math.min(100, Math.round(100 * job.bytes_downloaded / job.bytes_total));
  return <div className="version-update-status">
    <div role="status">
      {progress ? <><Text strong>已下载 {percent}%</Text><progress max="100" value={percent} aria-label="下载进度" /></>
        : restart ? '新版已选定。退出程序后，请从原目录的「启动工具箱」重新打开。'
        : <Text strong type={state === 'failed' ? 'danger' : undefined}>
          {downloaded && (prepared_path || installable) ? '新版已暂存，尚未安装' : states[state]}
        </Text>}
    </div>
    {job.error && <Text type="danger">{job.error}</Text>}
    {downloaded && !prepared_path && job.message && <Text type="secondary">{job.message}</Text>}
    {downloaded && path && <Text type="secondary">更新包位置：{path}</Text>}
    {downloaded && prepared_path && <Text type="secondary">暂存目录：{prepared_path}</Text>}
    {history?.length > 0 && <details><summary>更新过程 {job.target_version || job.package_version}</summary>
      <ol className="version-update-history" aria-label="更新过程">
        {history.map((entry, index) => <li key={index}><time dateTime={entry.at}>{time(entry.at)}</time>
          <span>{entry.message || states[entry.state]}</span></li>)}
      </ol>
    </details>}
  </div>;
}

function UpdatePanel({ target, title, apk, remote, paired }) {
  const { release, job, error, current, latest, busy, operation, capability, ready, restart, update } = target;
  const automatic = ['linux-auto', 'go-linux-auto'].includes(capability);
  const manual = capability === 'go-manual' || capability === 'linux-manual';
  const container = capability === 'go-container';
  const installable = ready && release?.can_install_on_restart;
  const unsupported = release?.supported === false;
  const version = job?.package_version || job?.target_version;
  const showJob = job?.state === 'downloaded' ? ready : job && (busy || restart || !version || version === latest || !latest || (job.state === 'completed' && !update));
  const canDownload = update && !ready && (apk || manual || automatic);
  const start = () => {
    if (installable) {
      Modal.confirm({ title: '安装并在下次启动时使用新版？', content: '请先备份数据。确认后将重新校验更新包并试运行新版，当前程序会继续运行。',
        okText: '确认安装', cancelText: '取消', onOk: target.install });
    } else if (automatic) {
      Modal.confirm({ title: `升级服务端至 ${latest}？`, content: '更新会保留现有配置和数据。服务会短暂重启，期间所有用户的连接可能中断。',
        okText: '确认升级', cancelText: '取消', onOk: target.download });
    } else void target.download();
  };
  const label = installable ? '安装更新' : apk ? (release?.downloaded ? '继续安装' : paired ? '下载并安装客户端' : '下载并安装')
    : automatic ? (paired ? '下载并升级服务端' : '下载并升级') : paired ? '下载服务端更新' : '下载更新';
  const hint = container ? '请在宿主机更新镜像并重新创建容器，保留 /data 数据卷。'
    : capability === 'linux-manual' ? '旧服务的自动更新器未运行，请按部署说明迁移。'
    : manual && remote ? '请在服务器上按部署说明升级。标准安装可启用客户端升级。'
    : manual && !release.can_install_on_restart && update ? '请先备份、停止程序，再替换程序目录并保留原数据目录。'
    : unsupported ? '当前安装包不支持覆盖更新。'
    : release?.downloaded ? '安装包已校验，请在系统安装器中确认。' : '';
  return <section className="version-update-panel" aria-label={title + '更新'}>
    <div className="version-update-panel__heading"><Text strong>{title}</Text>
      {operation === 'check' ? <Tag>检查中</Tag> : busy ? <Tag color="blue">更新中</Tag>
        : restart ? <Tag color="blue">待重启</Tag> : ready ? <Tag color="blue">已下载</Tag>
        : update ? <Tag color="blue">有新版本</Tag> : latest && !error && !unsupported ? <Tag color="green">已是最新</Tag> : null}
      {release?.checked > 0 && !unsupported && <time>上次检查 {time(release.checked)}</time>}
    </div>
    <div className="version-update-version"><span>当前版本：<b>{current || '未检查'}</b></span><span>最新版本：<b>{latest || '—'}</b></span></div>
    {showJob && <JobStatus job={job} restart={restart} installable={installable} />}
    {error && <Text role="status" type="danger">{error}</Text>}
    {hint && <Text type="secondary">{hint}</Text>}
    <ActionGroup className="version-update-actions">
      {(canDownload || installable) && <Button type="primary" icon={<CloudDownloadOutlined />} loading={operation === 'download' || operation === 'install'}
        disabled={busy || !!operation} onClick={start}>{label}</Button>}
      <Button icon={<LinkOutlined />} href={release?.release_url || repository + '/releases/latest'} target="_blank" rel="noreferrer">更新说明</Button>
      {(container || (remote && manual)) && <Button href={guide} target="_blank" rel="noreferrer">查看部署说明</Button>}
    </ActionGroup>
  </section>;
}

export default function VersionUpdateCard() {
  const updates = useProgramUpdates();
  if (!updates?.host && !updates?.app) return null;
  const { app, host, remote, automatic, toggle, prepare, togglePrepare } = updates;
  const paired = !!app && remote;
  const targets = [app, host].filter(Boolean);
  const check = () => targets.forEach(target => { if (!target.busy) void target.check(true); });
  return <Card title={app && host ? '应用与服务版本' : remote && host ? '服务端更新' : '应用版本'} className="system-settings-card"
    extra={<Button icon={<ReloadOutlined />} loading={targets.some(target => target.operation === 'check')}
      disabled={targets.every(target => target.busy || target.operation)} onClick={check}>检查更新</Button>}>
    {app && <UpdatePanel title={paired ? '手机客户端' : '手机本地版'} apk target={app} paired={paired} />}
    {host && <UpdatePanel title={remote ? '连接的服务端' : '本机程序'} target={host} remote={remote} paired={paired} />}
    <div className="preference-row version-preference">
      <div><strong>自动检查更新</strong><p>在本机使用时每 6 小时检查一次</p></div>
      <Switch aria-label="自动检查更新" checked={automatic} onChange={toggle} />
    </div>
    {automatic && !remote && host?.release?.can_install_on_restart && <div className="preference-row">
      <div><strong>自动下载更新包</strong><p>下载并校验后提醒我安装</p></div>
      <Switch aria-label="自动下载更新包" checked={prepare} onChange={togglePrepare} />
    </div>}
  </Card>;
}
