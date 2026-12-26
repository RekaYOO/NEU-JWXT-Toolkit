import React, { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Divider, InputNumber, Modal, Radio, Space, Spin, Typography, message } from 'antd';
import { SettingOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { getJwxkAutomationSettings, updateJwxkAutomationSettings } from '../services/api';
import { nativeShellInfo } from '../services/nativeBridge';
import { jwxkBatchAccessMeta, jwxkSelectionMode } from '../utils/jwxkModes';
import { ClockField } from '../components/controls/DateFields';

const { Text, Title } = Typography;

function AutomationForm({ settings, weight, change, saving }) {
  const final = settings.strategy_schedule_mode === 'final_windows';
  const minutes = (key, value, min = 1) => <InputNumber min={min} max={1440} precision={0} value={value}
    onChange={next => change(key, key === 'rebalance_seconds' ? (next ?? 30) * 60 : next ?? min)} />;
  const mobileLocal = nativeShellInfo()?.kind === 'local';
  const notifications = [
    ...(!weight ? [
      ['notify_grab_result', '抢到课程'],
      ['notify_grab_attention', '需要你处理', '提交待核验、须知待确认或选课受限。'],
      ['notify_grab_overdue', '开抢 3 分钟仍未达标'],
      ['notify_vacancy', '满员后出现空位'],
    ] : [
      ['notify_final_rebalance', '策略计算结果'],
      ['notify_over_capacity', '超过容量提醒阈值'],
      ['notify_underfilled_warning', '结束前已投注人数不足 10 人'],
    ]),
    ['notify_capacity_transition', '课程从有余量变为满员'],
    ['notify_round_start', '任务检测到轮次开放'],
    ['notify_round_end', '任务结束时汇总'],
  ];
  return (
    <div className="course-selection-automation-form" inert={saving ? '' : undefined}>
      {weight && <>
        <section className="course-selection-automation-section">
          <Title level={5}>自动投权</Title>
          <Radio.Group optionType="button" buttonStyle="solid" className="course-selection-setting-toggle"
            value={settings.strategy_schedule_mode || 'interval'} onChange={event => change('strategy_schedule_mode', event.target.value)}
            options={[{ value: 'interval', label: '定时重算' }, { value: 'final_windows', label: '临近截止' }]} />
          {final ? <>
            <label className="course-selection-setting-row"><b>首次投权</b><span>截止前 {minutes('final_notice_minutes', settings.final_notice_minutes ?? 5)} 分钟</span></label>
            <label className="course-selection-setting-row">
              <span><b>首次最晚时间（北京）</b><small>若计划时间更晚，提前到当日此时执行。</small></span>
              <ClockField allowClear={false} value={dayjs('2000-01-01T' + (settings.final_notice_latest_time || '23:00'))}
                onChange={value => value && change('final_notice_latest_time', value.format('HH:mm'))} />
            </label>
          </> : <label className="course-selection-setting-row"><b>重算间隔</b>
            <span>{minutes('rebalance_seconds', Math.round((settings.rebalance_seconds || 1800) / 60), 10)} 分钟</span></label>}
          <div className="course-selection-setting-row">
            <Checkbox checked={settings.force_final_rebalance} onChange={event => change('force_final_rebalance', event.target.checked)}>截止前再调整一次</Checkbox>
            {settings.force_final_rebalance && <span>截止前 {minutes('final_check_minutes', settings.final_check_minutes ?? 3)} 分钟</span>}
          </div>
          <details className="course-selection-model-help">
            <summary aria-label="了解策略投权模型">按当前人数分配</summary>
            <p>先满足各组目标，再比意愿总分。同课号只投一个班，避开明确冲突。</p>
            <p>未满班只投最低值。按学校步长把余量分给意愿加权收益增加最多的班。三种情景仅供试算。</p>
          </details>
        </section>
        <Divider />
      </>}
      <section className="course-selection-automation-section">
        <label className="course-selection-notification">
          <span><b>{mobileLocal ? '本轮系统通知' : '本轮邮件通知'}</b><small>开启后，选课登录失效时也会提醒你。</small></span>
          <Checkbox checked={settings.mail_enabled} onChange={event => change('mail_enabled', event.target.checked)} />
        </label>
        {settings.mail_enabled && notifications.map(([key, title, hint]) => <label className="course-selection-notification" key={key}>
          <span>{title}{hint && <small>{hint}</small>}</span>
          <Checkbox checked={!!settings[key]} onChange={event => change(key, event.target.checked)} />
        </label>)}
        {weight && settings.mail_enabled && settings.notify_over_capacity && (
          <label className="course-selection-setting-row">
            <span><b>超额提醒阈值</b><small>例如 20% 表示容量 100、已投注人数达到 120 时提醒。</small></span>
            <Space className="course-selection-setting-control">
              <InputNumber min={0} max={10} step={0.05} value={settings.over_capacity_ratio}
                formatter={value => `${Number(value || 0) * 100}%`} parser={value => Number(String(value).replace('%', '')) / 100}
                onChange={value => change('over_capacity_ratio', value ?? 0.2)} />
            </Space>
          </label>
        )}
        {!settings.smtp_configured && <Text type="warning">{settings.smtp_status}</Text>}
      </section>
    </div>
  );
}

function SettingsDialog({ batch, onClose }) {
  const [settings, setSettings] = useState(null);
  const [saving, setSaving] = useState(false);
  const active = useRef(false);
  const weight = batch.selection_type_code === '04';

  useEffect(() => {
    active.current = true;
    let cancelled = false;
    getJwxkAutomationSettings(batch.code).then(result => {
      if (!cancelled) setSettings(result);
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
    if (weight && settings.strategy_schedule_mode === 'final_windows' && settings.force_final_rebalance
      && settings.final_notice_minutes <= settings.final_check_minutes) return message.error('请把首次投权设在最终检查之前');
    setSaving(true);
    try {
      await updateJwxkAutomationSettings(batch.code, settings);
      if (!active.current) return;
      message.success('本轮自动化配置已保存');
      onClose();
    } catch (error) {
      if (!active.current) return;
      message.error(error.message || '保存自动化配置失败');
      setSaving(false);
    }
  };

  return (
    <Modal centered open width={660} title={`本轮自动化与通知 · ${batch.name || batch.code}`}
      styles={{ header: { paddingInlineEnd: 32 } }}
      confirmLoading={saving} onOk={save} okText="保存配置" cancelText="取消"
      okButtonProps={{ disabled: !settings }} cancelButtonProps={{ disabled: saving }}
      onCancel={() => { if (!saving) onClose(); }}>
      {settings ? (
        <AutomationForm settings={settings} weight={weight} saving={saving}
          change={(key, value) => setSettings(current => ({ ...current, [key]: value }))} />
      ) : <Spin />}
    </Modal>
  );
}

export default function SelectionAutomationSettings({ batch, authenticated, workspace = false }) {
  const [open, setOpen] = useState(false);
  const close = React.useCallback(() => setOpen(false), []);
  const canConfigure = batch.snapshot ? batch.automation_configurable === true
    : jwxkBatchAccessMeta(batch, authenticated).kind === 'account_selectable';
  if (!canConfigure || !jwxkSelectionMode(batch.selection_type_code).taskTypes.length) return null;

  return <>
    <Button type={workspace ? 'text' : 'default'} icon={workspace && <SettingOutlined />}
      aria-label="自动化与通知" title="自动化与通知" onClick={() => setOpen(true)}>自动化与通知</Button>
    {open && <SettingsDialog batch={batch} onClose={close} />}
  </>;
}
