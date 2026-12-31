import React, { useState } from 'react';
import { Button, Card, Switch, message } from 'antd';
import { ArrowRightOutlined, PlusOutlined } from '@ant-design/icons';
import { Link } from 'react-router-dom';
import { addTimetableWidget, openNativeCompanionSettings, saveWidgetOptions } from '../services/nativeBridge';

const modes = [
  ['NEXT', '下节课', '3 × 1'],
  ['PAIR', '双课速览', '2 × 2'],
  ['DETAIL', '详细课表', '4 × 3'],
];

const lessons = [
  ['高等数学', '10:00–11:40', '一号楼', 'A101'],
  ['大学物理', '14:00–15:40', '理学楼', '205'],
  ['工程制图', '16:00–17:40', '机电楼', '401'],
];

function WidgetPreview({ mode, scenario, options }) {
  const detail = mode === 'DETAIL';
  const pair = mode === 'PAIR';
  const focus = scenario === '课前';
  const tomorrow = scenario === '明天';
  const examOnly = scenario === '仅考试';
  const courses = pair && options.periods ? tomorrow ? lessons.slice(0, 1) : lessons.slice(1) : lessons.slice(0, pair ? 2 : 3);
  const exams = <div className="sample-exam">
    <div className="sample-calendar"><strong>考试安排</strong><span>共2场</span></div>
    {[[examOnly ? '今天' : '明天', examOnly ? '18:30–20:30' : '09:00–11:00', '线性代数', '逸夫楼 201'],
      ['12/18', '14:00–16:00', '大学英语', '一号楼 A305']].map(([day, time, name, place]) =>
      <div key={name}><strong>{day}</strong><time>{time}</time><b>{name}</b><span>{place}</span></div>)}
  </div>;
  return <div className="widget-example" aria-label="桌面课表示例">
    {examOnly ? <div className="widget-sample sample-exam-only" data-mode={mode}>
      {exams}
    </div> : <div className="widget-sample" data-mode={mode}>
      {focus ? <div className="sample-focus"><strong>A101</strong><div><time>10:00</time><b>高等数学</b><span>浑南 一号楼</span></div></div>
        : pair && courses.length === 1 ? <div className="sample-single"><div className="sample-calendar"><strong>明天</strong><span>共 1 堂</span></div>
          <div><time>10:00–11:40</time><b>高等数学</b></div>
          <div className="sample-location"><span>一号楼</span><strong>A101</strong></div></div>
        : mode === 'NEXT' ? <div className="sample-next">
            <b>{tomorrow ? '明天' : '今天'}</b><b>高等数学</b>
            <time>10:00</time><small>浑南 一号楼</small>
            <strong>A101</strong></div>
          : <>
            <div className="sample-calendar"><b>{tomorrow ? '明天' : '周二　12/15'}</b>{detail && <span>第 16 周</span>}<span>{tomorrow ? '共' : '余'} {courses.length} 堂</span></div>
            {courses.map(([name, time, building, room]) => pair
              ? <div key={name} className="sample-duo"><b>{name}</b><time>{time}</time>
                  <div className="sample-location"><span>{building}</span><strong>{room}</strong></div></div>
              : <div key={name} className="sample-course"><b>{name}</b><time>{time}</time><span>{building} {room}</span></div>)}
          </>}
      {detail && options.exams && exams}
    </div>}
  </div>;
}

export default function WidgetPreferences({ shell, change, refresh }) {
  const [mode, setMode] = useState('DETAIL');
  const [scenario, setScenario] = useState('常规');
  const [requested, setRequested] = useState(false);
  const modern = shell.widget_modes;
  const options = shell.widget_preferences?.[mode] || { focus: shell.widget_room_focus };
  const [, title, size] = modes.find(([key]) => key === mode);
  const scenarios = ['常规', options.focus && '课前', options.tomorrow && '明天', options.exams && '仅考试'].filter(Boolean);
  const update = (key, value) => {
    setScenario('常规');
    if (!shell.widget_preferences) return change(value);
    try {
      if (saveWidgetOptions(mode, { ...options, [key]: value })) {
        refresh();
        if (key === 'exams' && value) window.dispatchEvent(new Event('neu-widget-exams'));
        return;
      }
    } catch { refresh(); }
    message.error('偏好未保存，请重试');
  };
  const add = () => {
    setRequested(true);
    try {
      if (options.exams) window.dispatchEvent(new CustomEvent('neu-widget-exams', { detail: 'adding' }));
      addTimetableWidget(modern ? mode : null);
    } catch {
      message.warning('请从手机桌面的小组件列表添加');
    }
  };
  const preference = (key, label, description) => <div className="preference-row">
    <div><strong>{label}</strong>{description && <p>{description}</p>}</div>
    <Switch aria-label={label} checked={options[key]} onChange={value => update(key, value)} />
  </div>;
  return <>
    <Card className="system-settings-card widget-preferences" title={modern ? '添加小组件' : '桌面课表'}
      extra={modern && <span className="widget-dimensions">建议 {size}</span>}>
      {modern && <div className="widget-modes" role="group" aria-label="小组件用途">
        {modes.map(([key, name]) => <button key={key} type="button" aria-pressed={mode === key}
          onClick={() => { setMode(key); setRequested(false); setScenario('常规'); }}>{name}</button>)}
      </div>}
      <div aria-live="polite">
        <WidgetPreview mode={mode} scenario={modern ? scenarios.includes(scenario) ? scenario : '常规' : options.focus ? '课前' : '常规'} options={options} />
        {!modern && <div className="widget-caption">{options.focus ? '课前 10 分钟至开课后 5 分钟 · 示例' : '常规课表 · 示例'}</div>}
      </div>
      {modern && scenarios.length > 1 && <div className="widget-scenarios" role="group" aria-label="预览场景">
        {scenarios.map(label => <button key={label} type="button" aria-pressed={scenario === label}
          onClick={() => setScenario(label)}>{label}</button>)}
      </div>}
      <Button type="primary" icon={<PlusOutlined />} onClick={add}>
        {modern ? '添加「' + title + '」到桌面' : '添加桌面课表'}
      </Button>
      {requested && <div role="status" className="widget-caption">未弹出确认框？长按桌面空白处，选择小组件 → NEU 工具箱 → {title}。</div>}
    </Card>
    <Card className="system-settings-card widget-options" title={shell.widget_preferences ? title + '偏好' : '显示偏好'}>
      {mode === 'PAIR' && shell.widget_preferences && preference('periods', '按早午晚分段', '本时段无课时顺延到下一时段。')}
      {shell.widget_preferences && preference('tomorrow', '显示明日课程')}
      {preference('focus', '课前放大教室号', '课前 10 分钟至开课后 5 分钟')}
      {shell.widget_preferences && preference('exams', mode === 'DETAIL' ? '同时显示考试' : '无课时显示考试')}
      {options.exams && <Link className="preference-link" to="/exams"><span>我的考试</span>
        <small>{shell.widget_exam_checked ? '同步于 ' + new Date(shell.widget_exam_checked).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '查看并同步'}</small><ArrowRightOutlined aria-hidden /></Link>}
      <button className="preference-link" type="button" onClick={openNativeCompanionSettings}>后台同步与提醒<ArrowRightOutlined aria-hidden /></button>
    </Card>
  </>;
}
