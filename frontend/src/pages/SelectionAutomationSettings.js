import React, { useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Divider, InputNumber, Modal, Radio, Select, Space, Spin, Typography, message } from 'antd';
import { QuestionCircleOutlined, SettingOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { getJwxkAutomationSettings, updateJwxkAutomationSettings } from '../services/api';
import { nativeShellInfo } from '../services/nativeBridge';
import { jwxkBatchAccessMeta, jwxkSelectionMode } from '../utils/jwxkModes';
import { ControlField, FieldGrid } from '../components/controls/ControlLayout';
import { ClockField } from '../components/controls/DateFields';

const { Paragraph, Text, Title } = Typography;

function AutomationForm({ settings, weight, change, saving, onHelp }) {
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
          <Title level={5}>
            投权时间
            <Button type="text" shape="circle" aria-label="了解策略投权模型" title="了解策略投权模型"
              icon={<QuestionCircleOutlined />} onClick={onHelp} />
          </Title>
          <label className="course-selection-setting-row">
            <b>执行方式</b>
            <Select value={settings.strategy_schedule_mode || 'interval'}
              onChange={value => change('strategy_schedule_mode', value)}
              options={[
                { value: 'interval', label: '按间隔持续重算' },
                { value: 'final_windows', label: '仅在临近结束时处理' },
              ]} />
          </label>
          {settings.strategy_schedule_mode !== 'final_windows' && <label className="course-selection-setting-row">
            <b>重算间隔</b>
            <Space className="course-selection-setting-control">
              <InputNumber min={10} max={1440} step={5} value={Math.max(10, Math.round(Number(settings.rebalance_seconds || 1800) / 60))}
                onChange={value => change('rebalance_seconds', Math.max(600, (Number(value) || 30) * 60))} />
              <Text>分钟</Text>
            </Space>
          </label>}
          <div className="course-selection-setting-row">
            <span><b>结束前再检查一次</b><small>仅运行中的任务会调整投权，其他情况只核对结果。</small></span>
            <div className="course-selection-setting-control course-selection-inline-control">
              <Radio.Group className="course-selection-setting-toggle" optionType="button" buttonStyle="solid"
                value={settings.force_final_rebalance ? 'on' : 'off'}
                onChange={event => change('force_final_rebalance', event.target.value === 'on')}
                options={[{ value: 'on', label: '开启' }, { value: 'off', label: '关闭' }]} />
              <Space>
                <Text type="secondary">结束前</Text>
                <InputNumber disabled={!settings.force_final_rebalance} min={1} max={1440} value={settings.final_check_minutes ?? 3}
                  onChange={value => change('final_check_minutes', Number(value) || 3)} />
                <Text>分钟</Text>
              </Space>
            </div>
          </div>
          {settings.strategy_schedule_mode === 'final_windows' && <Text type="secondary">仅在临近结束通知和最终检查时执行。</Text>}
        </section>
        <Divider />
      </>}
      <section className="course-selection-automation-section">
        <label className="course-selection-notification">
          <span><b>{mobileLocal ? '本轮系统通知' : '本轮邮件通知'}</b><small>开启后，选课登录失效时也会提醒你。</small></span>
          <Checkbox checked={settings.mail_enabled} onChange={event => change('mail_enabled', event.target.checked)} />
        </label>
        {notifications.map(([key, title, hint]) => <label className="course-selection-notification" key={key}>
          <span>{title}{hint && <small>{hint}</small>}</span>
          <Checkbox checked={!!settings[key]} disabled={!settings.mail_enabled} onChange={event => change(key, event.target.checked)} />
        </label>)}
        {weight && <>
          <div className="course-selection-setting-row">
            <span><b>临近结束的策略结果通知</b><small>超过最晚发送时间时，提前到当天该时刻提醒。</small></span>
            <FieldGrid>
              <ControlField label="结束前（分钟）">
                <InputNumber min={1} max={1440} value={settings.final_notice_minutes ?? 5}
                  onChange={value => change('final_notice_minutes', Number(value) || 5)} />
              </ControlField>
              <ControlField label="最晚发送时间">
                <ClockField allowClear={false} value={dayjs(`2000-01-01T${settings.final_notice_latest_time || '23:00'}`)}
                  onChange={value => value && change('final_notice_latest_time', value.format('HH:mm'))} />
              </ControlField>
            </FieldGrid>
          </div>
          <label className="course-selection-setting-row">
            <span><b>超额提醒阈值</b><small>例如 20% 表示容量 100、已投注人数达到 120 时提醒。</small></span>
            <Space className="course-selection-setting-control">
              <InputNumber min={0} max={10} step={0.05} value={settings.over_capacity_ratio}
                formatter={value => `${Number(value || 0) * 100}%`} parser={value => Number(String(value).replace('%', '')) / 100}
                onChange={value => change('over_capacity_ratio', value ?? 0.2)} />
              <Text type="secondary">超额人数 ÷ 容量</Text>
            </Space>
          </label>
        </>}
        {!settings.smtp_configured && <Text type="warning">{settings.smtp_status}</Text>}
      </section>
    </div>
  );
}

function SettingsDialog({ batch, onClose }) {
  const [settings, setSettings] = useState(null);
  const [saving, setSaving] = useState(false);
  const [modelHelpOpen, setModelHelpOpen] = useState(false);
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
    <>
      <Modal centered open width={660} title={`本轮自动化与通知 · ${batch.name || batch.code}`}
        styles={{ header: { paddingInlineEnd: 32 } }}
        confirmLoading={saving} onOk={save} okText="保存配置" cancelText="取消"
        okButtonProps={{ disabled: !settings }} cancelButtonProps={{ disabled: saving }}
        onCancel={() => { if (!saving) onClose(); }}>
        {settings ? (
          <AutomationForm settings={settings} weight={weight} saving={saving} onHelp={() => setModelHelpOpen(true)}
            change={(key, value) => setSettings(current => ({ ...current, [key]: value }))} />
        ) : <Spin />}
      </Modal>
      <Modal open={modelHelpOpen} title="策略投权模型怎样工作？" footer={<Button type="primary" onClick={() => setModelHelpOpen(false)}>我知道了</Button>} onCancel={() => setModelHelpOpen(false)} width={760}>
        <div className="course-selection-model-help">
          <Alert type="info" showIcon message="成功率是模型估计，仅供比较方案。最终结果以学校为准。" />
          <section><Title level={5}>怎样选课</Title><Paragraph>同一课号只算一门，优先选意愿高的班。排除确定冲突后，依次比较达标门数、意愿总分、中性情景收益，条件相同时选更省权重的方案。时间未知的课程会提示风险。</Paragraph></section>
          <section><Title level={5}>怎样分配权重</Title><Paragraph>每次刷新本轮目录和剩余权重，排除“全校课程查询”。按实际投注人数，未满的课（SAFE）只投最低权重，满员或超额的课（COMP）按意愿和竞争强度分配剩余预算，遵守学校的最低权重和步长。组外手动投权保留并占用预算。</Paragraph></section>
          <section><Title level={5}>怎样看建议</Title><Paragraph>OUT 表示未入选推荐组合。保守、中性、激进三种估计基于年级人数和全市场数据，只用于评估风险。仅在建议值变化时先撤回并核验，再按新值投放。</Paragraph></section>
          <section><Title level={5}>何时自动投权</Title><Paragraph>在“自动任务”启动后，按设定间隔或临近结束时重算。关闭页面后任务仍会运行。任务未运行时，最终检查只核对数据。</Paragraph></section>
        </div>
      </Modal>
    </>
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
