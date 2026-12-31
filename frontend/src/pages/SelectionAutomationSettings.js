import React, { useEffect, useRef, useState } from 'react';
import { Button, Card, Checkbox, InputNumber, Modal, Segmented, Spin, Switch, Typography, message } from 'antd';
import { SettingOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { getAutomationDefaults, resetAutomationDefaults, saveAutomationDefaults, getJwxkAutomationSettings, resetJwxkAutomationSettings, updateJwxkAutomationSettings } from '../services/api';
import { nativeShellInfo } from '../services/nativeBridge';
import { jwxkBatchAccessMeta, jwxkSelectionMode } from '../utils/jwxkModes';
import { ClockField } from '../components/controls/DateFields';
import './SelectionAutomationSettings.css';

const { Text } = Typography;
const profiles = { grab: '抢选', weight: '权重选课', supplement: '补选（抢选）', weight_supplement: '补选（权重）' };

function plannedTime(settings, batch) {
  // 学校通常返回北京时间，也兼容带时区的时间戳。用同一个日历日比较最晚时刻。
  const beijing = text => {
    if (!text) return NaN;
    const iso = text.replace(' ', 'T');
    return Date.parse(/(Z|[+-]\d{2}:\d{2})$/i.test(iso) ? iso : iso + '+08:00') + 8 * 3600000;
  };
  const end = beijing(batch.end_time);
  if (!Number.isFinite(end)) return '等待学校公布截止时间';
  const planned = new Date(end - (settings.final_notice_minutes || 5) * 60000);
  if (settings.final_notice_latest_enabled) {
    const [hour, minute] = (settings.final_notice_latest_time || '23:00').split(':');
    const latest = new Date(planned);
    if (latest.setUTCHours(hour, minute, 0, 0) < planned) planned.setTime(+latest);
  }
  const start = beijing(batch.begin_time);
  if (start > planned) planned.setTime(start);
  return '计划执行 ' + planned.toISOString().slice(5, 16).replace('T', ' ') + '（北京）';
}

function AutomationForm({ settings, weight, change, saving, batch }) {
  const final = settings.strategy_schedule_mode === 'final_windows';
  const minutes = (key, label, fallback, unit = 1) => <label className="course-selection-setting-row">
    {label}
    <span><InputNumber controls={false} inputMode="numeric" min={unit === 60 ? 10 : 1} max={1440} precision={0}
      value={Math.round(settings[key] / unit) || fallback} onChange={next => change(key, (next ?? fallback) * unit)} />分钟</span>
  </label>;
  const mobileLocal = nativeShellInfo()?.kind === 'local';
  const notifications = [
    ...(!weight ? [
      ['notify_grab_result', '抢到课程'],
      ['notify_grab_attention', '需要你处理', '提交待核验、须知待确认或选课受限。'],
      ['notify_grab_overdue', '开抢 3 分钟仍未达标'],
      ['notify_vacancy', '满员后出现空位'],
    ] : [
      ['notify_final_rebalance', '自动投权结果', '学校确认新投、调点、换班或撤回后汇总。点数不变时静默。'],
      ['notify_weight_attention', '投权需要你处理', '任务中断、须知待确认或投权结果待核验。'],
      ['notify_pinned_weight', '固定权重课程状态变化', '满额、超额、回落或投权记录变化时提醒。即使没有自动任务，也会在本轮开放期间每 5 分钟检查。'],
      ['notify_over_capacity', '超过容量提醒阈值'],
      ['notify_underfilled_warning', '结束前已投注人数不足 10 人'],
    ]),
    ['notify_capacity_transition', '课程从有余量变为满员'],
    ['notify_round_start', '任务检测到轮次开放'],
    ['notify_round_end', '任务结束时汇总'],
    ['notify_round_report', '轮次结束信息汇报', weight ? '截止后汇总已投点数、已录取课程与待核验项。' : '学校截止后按轮次汇总，含提前完成的任务。'],
  ];
  return (
    <div className="course-selection-automation-form" inert={saving ? '' : undefined}>
      {!weight && <section className="course-selection-automation-section">
        <b>检查间隔</b>
        {[
          ['fallback_seconds', '未抢到，递补下一顺位', 1, 30],
          ['vacancy_seconds', '空位、换优与换课检查', 2, 300],
        ].map(([key, title, min, max]) => <label key={key} className="course-selection-setting-row">
          {title}<span>每 <InputNumber aria-label={title} min={min} max={max} precision={0} controls={false} inputMode="numeric"
            value={settings[key] ?? (min === 1 ? 1 : 3)} onChange={value => change(key, value ?? min)} /> 秒</span>
        </label>)}
        <small>开放即核验，目标在开放后 50 毫秒提交首选。核验耗时较长时，通过后立即提交。遇到限流自动延长等待，结果未确认时先核验。</small>
      </section>}
      {weight && <section className="course-selection-automation-section">
        <Segmented block aria-label="自动投权时间" value={settings.strategy_schedule_mode || 'interval'}
          onChange={value => change('strategy_schedule_mode', value)}
          options={[{ value: 'interval', label: '定时重算' }, { value: 'final_windows', label: '临近截止' }]} />
        {final ? <>
          {minutes('final_notice_minutes', '只在截止前执行', 5)}
          <label className="course-selection-notification">限制最晚执行时间
            <Switch aria-label="限制最晚执行时间" checked={!!settings.final_notice_latest_enabled} onChange={value => change('final_notice_latest_enabled', value)} />
          </label>
          {settings.final_notice_latest_enabled && <label className="course-selection-setting-row">最晚执行（北京）
            <ClockField allowClear={false} value={dayjs('2000-01-01T' + (settings.final_notice_latest_time || '23:00'))}
              onChange={value => value && change('final_notice_latest_time', value.format('HH:mm'))} />
          </label>}
          {batch && <div className="bid-deadline">{plannedTime(settings, batch)}</div>}
        </> : <>
          {minutes('rebalance_seconds', '重算间隔', 30, 60)}
          <label className="course-selection-notification">截止前再调整一次
            <Checkbox checked={settings.force_final_rebalance} onChange={event => change('force_final_rebalance', event.target.checked)} />
          </label>
          {settings.force_final_rebalance && minutes('final_check_minutes', '最后一次提前', 3)}
        </>}
        <details className="course-selection-model-help">
          <summary aria-label="了解策略投权模型">按当前人数分配</summary>
          <p>全选覆盖每个课号。按学分先计入已选和固定投点的课程，再按意愿从高到低选，达到或超过目标就停。同课号只投一个班，避开明确冲突。</p>
          <p>未满班只投最低值。用年级人数估算人均投几门，按当前竞争和意愿分配余量。三种情景供对照。</p>
        </details>
      </section>}
      <section className="course-selection-automation-section">
        <label className="course-selection-notification">
          <span><b>{batch && '本轮'}{mobileLocal ? '系统通知' : '邮件通知'}</b><small>开启后，选课登录失效时也会提醒你。</small></span>
          <Checkbox checked={settings.mail_enabled} onChange={event => change('mail_enabled', event.target.checked)} />
        </label>
        {settings.mail_enabled && notifications.map(([key, title, hint]) => <label className="course-selection-notification" key={key}>
          <span>{title}{hint && <small>{hint}</small>}</span>
          <Checkbox checked={!!settings[key]} onChange={event => change(key, event.target.checked)} />
        </label>)}
        {weight && settings.mail_enabled && settings.notify_over_capacity && (
          <label className="course-selection-setting-row">
            <span><b>超额提醒阈值</b><small>例如 20% 表示容量 100、已投注人数达到 120 时提醒。</small></span>
            <InputNumber controls={false} min={0} max={10} step={0.05} value={settings.over_capacity_ratio}
              formatter={value => `${Number(value || 0) * 100}%`} parser={value => Number(String(value).replace('%', '')) / 100}
              onChange={value => change('over_capacity_ratio', value ?? 0.2)} />
          </label>
        )}
        {!settings.smtp_configured && <Text type="warning">{settings.smtp_status}</Text>}
      </section>
    </div>
  );
}

export function AutomationDefaults() {
  const [mode, setMode] = useState('grab');
  const [supplement, setSupplement] = useState(false);
  const child = mode === 'weight' ? 'weight_supplement' : 'supplement';
  const profile = supplement ? child : mode;
  const [drafts, setDrafts] = useState({});
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const settings = drafts[profile];
  const follow = supplement && settings?.inherited;
  const current = follow ? { ...settings, ...settings.defaults } : settings;
  const change = patch => setDrafts(previous => ({ ...previous, [profile]: { ...previous[profile], ...patch } }));
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (settings) return undefined;
    let active = true;
    setError('');
    getAutomationDefaults(profile).then(result => {
      if (active) setDrafts(previous => ({ ...previous, [profile]: result }));
    }).catch(error => {
      if (active) setError(error.message || '读取模板失败');
    });
    return () => { active = false; };
  }, [profile, settings, retry]);
  const save = async () => {
    setSaving(true);
    try {
      const saved = follow ? await resetAutomationDefaults(profile) : await saveAutomationDefaults(profile, settings);
      setDrafts(previous => {
        const next = { ...previous, [profile]: saved };
        if (!supplement && previous[child]) next[child] = { ...previous[child], ...(previous[child].inherited && saved), defaults: saved };
        return next;
      });
      message.success(profiles[profile] + '默认配置已保存');
    } catch (error) {
      message.error(error.message || '保存模板失败');
    } finally {
      setSaving(false);
    }
  };
  return <Card className="system-settings-card automation-defaults" title="选课自动化默认配置"
    extra={<Button type="primary" loading={saving} disabled={!settings} onClick={save}>保存模板</Button>}>
    <div className="automation-templates">
      <Segmented block value={mode} disabled={saving} onChange={setMode}
        options={[{ value: 'grab', label: '抢选' }, { value: 'weight', label: '权重选课' }]} />
      <Segmented block value={supplement ? 'extra' : 'normal'} disabled={saving} onChange={value => setSupplement(value === 'extra')}
        options={[{ value: 'normal', label: '常规轮次' }, { value: 'extra', label: '补选轮次' }]} />
    </div>
    {supplement && settings ? <label className="course-selection-notification automation-inherit">
      沿用{profiles[mode]}的常规设置
      <Switch aria-label="跟随常规轮次" checked={follow} disabled={saving} onChange={inherited => change({ inherited })} />
    </label> : <Text type="secondary">跟随模板的轮次和运行中任务会同步更新。</Text>}
    {settings ? <AutomationForm key={profile} weight={mode === 'weight'} settings={current} saving={saving}
      change={(key, value) => change({ ...current, inherited: false, [key]: value })} />
      : error ? <div>{error} <Button onClick={() => setRetry(value => value + 1)}>重试</Button></div> : <Spin />}
  </Card>;
}

function SettingsDialog({ batch, onClose, onSaved }) {
  const [settings, setSettings] = useState(null);
  const [saving, setSaving] = useState(false);
  const [follow, setFollow] = useState(false);
  const active = useRef(false);
  const weight = batch.selection_type_code === '04';

  useEffect(() => {
    active.current = true;
    let cancelled = false;
    getJwxkAutomationSettings(batch.code).then(result => {
      if (cancelled) return;
      setSettings(result);
      setFollow(!!result.inherited);
    }).catch(error => {
      if (cancelled) return;
      message.error(error.message || '读取本轮自动化配置失败');
      onClose();
    });
    return () => {
      active.current = false;
      cancelled = true;
    };
  }, [batch.code, onClose]);

  const save = async () => {
    if (!settings || saving) return;
    if (follow && settings.inherited) return onClose();
    setSaving(true);
    try {
      if (follow) await resetJwxkAutomationSettings(batch.code);
      else await updateJwxkAutomationSettings(batch.code, settings);
      if (!active.current) return;
      message.success('本轮自动化配置已保存');
      onClose();
      if (weight) onSaved?.();
    } catch (error) {
      if (!active.current) return;
      message.error(error.message || '保存自动化配置失败');
      setSaving(false);
    }
  };

  return (
    <Modal centered open width={480} title={weight ? '自动投权与通知' : '本轮自动化与通知'}
      styles={{ header: { paddingInlineEnd: 32 } }}
      confirmLoading={saving} onOk={save} okText="保存配置" cancelText="取消"
      okButtonProps={{ disabled: !settings }} cancelButtonProps={{ disabled: saving }}
      onCancel={() => { if (!saving) onClose(); }}>
      {settings ? <>
        {settings.defaults && <label className="course-selection-notification automation-inherit">
          跟随{profiles[settings.profile]}默认配置
          <Switch aria-label="跟随默认配置" checked={follow} disabled={saving} onChange={setFollow} />
        </label>}
        <AutomationForm batch={batch} settings={follow ? { ...settings, ...settings.defaults } : settings}
          weight={weight} saving={saving} change={(key, value) => {
            setSettings(previous => ({ ...previous, ...(follow && previous.defaults), [key]: value }));
            setFollow(false);
          }} />
      </> : <Spin />}
    </Modal>
  );
}

export default function SelectionAutomationSettings({ batch, authenticated, workspace = false, onSaved }) {
  const [open, setOpen] = useState(false);
  const close = React.useCallback(() => setOpen(false), []);
  const canConfigure = batch.snapshot ? batch.automation_configurable === true
    : jwxkBatchAccessMeta(batch, authenticated).kind === 'account_selectable';
  if (!canConfigure || !jwxkSelectionMode(batch.selection_type_code).taskTypes.length) return null;

  return <>
    <Button type={workspace ? 'text' : 'default'} icon={workspace && <SettingOutlined />}
      aria-label="自动化与通知" title="自动化与通知" onClick={() => setOpen(true)}>自动化与通知</Button>
    {open && <SettingsDialog batch={batch} onClose={close} onSaved={onSaved} />}
  </>;
}
