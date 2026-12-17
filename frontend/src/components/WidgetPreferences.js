import React, { useState } from 'react';
import { Button, Card, Switch } from 'antd';
import { ArrowRightOutlined, PlusOutlined } from '@ant-design/icons';
import { Link } from 'react-router-dom';
import { addTimetableWidget, openNativeCompanionSettings } from '../services/nativeBridge';

const modes = [
  ['NEXT', '下节课', '只看下一堂的时间和教室。'],
  ['PAIR', '双课速览', '同一天最多两堂，留足空间看清地点。'],
  ['DETAIL', '详细课表', '按空间显示更多课程、教师和明日预告。'],
  ['COMBINED', '课考同览', '点按考试区，打开「我的考试」更新安排。'],
];

const lessons = [
  ['高等数学', '10:00–11:40', '一号教学楼 A101', '林老师'],
  ['大学物理', '14:00–15:40', '理学楼 205', '程老师'],
  ['工程制图', '16:00–17:40', '机电楼 401', '孙老师'],
];

function WidgetPreview({ mode, focus, scenario }) {
  return <div className="widget-example" aria-label="桌面课表示例">
    {scenario === '仅考试' ? <div className="widget-sample sample-exam-only">
      <strong>考试　今天</strong><b>18:30–20:30</b><b>线性代数</b><span>逸夫楼 201</span>
    </div> : <div className="widget-sample" data-mode={mode}>
      {focus ? <div className="sample-focus"><small>10:00</small><strong>A101</strong><span>一号教学楼</span><b>高等数学</b></div>
        : mode === 'NEXT' ? <div className="sample-next"><div>今天<strong>10:00</strong></div><div><b>高等数学</b><small>一号教学楼 A101</small></div></div>
          : <>
            <div className="sample-calendar"><b>周二　12/15</b>{mode !== 'PAIR' && <span>第 16 周</span>}<span>余 3 堂</span></div>
            {lessons.slice(0, mode === 'DETAIL' ? 3 : 2).map(([name, time, place, teacher]) =>
              <div key={name} className="sample-course"><b>{name}</b><small>{time}</small><span>{place}{mode === 'DETAIL' && <i> · {teacher}</i>}</span></div>)}
          </>}
      {mode === 'COMBINED' && <div className="sample-exam"><strong>考试　明天　09:00–11:00</strong><b>线性代数</b><span>逸夫楼 201</span></div>}
    </div>}
  </div>;
}

export default function WidgetPreferences({ modern, enabled, change }) {
  const [mode, setMode] = useState('DETAIL');
  const [focus, setFocus] = useState(false);
  const [scenario, setScenario] = useState('课与考');
  const selected = modes.find(([key]) => key === mode);
  return <>
    <Card className="system-settings-card widget-preferences" title={modern ? '添加小组件' : '桌面课表'}
      extra={modern && enabled && scenario !== '仅考试' && <button className="widget-preview-toggle" type="button" aria-pressed={focus} onClick={() => setFocus(!focus)}>
        {focus ? '常规预览' : '课前预览'}
      </button>}>
      {modern && <div className="widget-modes" role="group" aria-label="小组件用途">
        {modes.map(([key, title]) => <button key={key} type="button" aria-pressed={mode === key}
          onClick={() => { setMode(key); setFocus(false); setScenario('课与考'); }}>{title}</button>)}
      </div>}
      <div aria-live="polite">
        <WidgetPreview mode={scenario === '仅课程' ? 'DETAIL' : mode} scenario={scenario} focus={modern ? focus : enabled} />
        {mode !== 'COMBINED' && <div className="widget-caption">{modern ? selected[2] : enabled ? '课前 10 分钟至开课后 5 分钟 · 示例' : '常规课表 · 示例'}</div>}
      </div>
      {mode === 'COMBINED' && <div className="widget-scenarios" role="group" aria-label="预览场景">
        {['课与考', '仅考试', '仅课程'].map(label => <button key={label} type="button" aria-pressed={scenario === label}
          onClick={() => { setScenario(label); setFocus(false); }}>{label}</button>)}
      </div>}
      <Button type="primary" icon={<PlusOutlined />} onClick={() => addTimetableWidget(modern ? mode : null)}>
        {modern ? '添加「' + selected[1] + '」到桌面' : '添加桌面课表'}
      </Button>
    </Card>
    <Card className="system-settings-card" title="显示偏好">
      <div className="preference-row">
        <div><strong>课前放大教室号</strong><p>课前 10 分钟至开课后 5 分钟，适用于本机所有小组件。</p></div>
        <Switch aria-label="课前放大教室号" checked={enabled} onChange={value => { setFocus(false); change(value); }} />
      </div>
      <button className="preference-link" type="button" onClick={openNativeCompanionSettings}>后台同步与提醒<ArrowRightOutlined aria-hidden /></button>
      {modern && mode === 'COMBINED' && <Link className="preference-link" to="/exams">查看并同步考试<ArrowRightOutlined aria-hidden /></Link>}
    </Card>
  </>;
}
