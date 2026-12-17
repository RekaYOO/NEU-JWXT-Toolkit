import React, { useEffect, useState } from 'react';
import { Button, Card, message } from 'antd';
import { RightOutlined } from '@ant-design/icons';
import { Link } from 'react-router-dom';
import {
  nativeShellInfo, openNativeCompanionSettings, openNativeNotificationPermission, openNativeBackgroundSettings, setWidgetRoomFocus,
} from '../services/nativeBridge';
import WidgetPreferences from './WidgetPreferences';

export default function AndroidCompanionSettings({ widget = false }) {
  const [shell, setShell] = useState(nativeShellInfo);
  useEffect(() => {
    const refresh = () => setShell(nativeShellInfo());
    window.addEventListener('neu-native-companion-change', refresh);
    return () => window.removeEventListener('neu-native-companion-change', refresh);
  }, []);
  if (!shell?.desktop_companion) return null;
  if (widget) {
    const enabled = shell.widget_room_focus;
    const change = value => {
      try {
        if (setWidgetRoomFocus(value)) {
          setShell(nativeShellInfo());
          return;
        }
      } catch {
        setShell(nativeShellInfo());
      }
      message.error('未能保存桌面课表设置，请重试');
    };
    return <WidgetPreferences shell={shell} change={change} refresh={() => setShell(nativeShellInfo())} />;
  }
  const permissionKnown = typeof shell.notifications_enabled === 'boolean';
  return <>
    <Card title="通知权限" className="system-settings-card">
      <div className="preference-row">
        <div><strong>{permissionKnown ? shell.notifications_enabled ? '系统已允许通知' : '系统通知未开启' : '系统通知'}</strong>
          <p>教务消息与成绩提醒默认隐藏详情。</p></div>
        {permissionKnown && <Button type={shell.notifications_enabled ? 'default' : 'primary'} onClick={openNativeNotificationPermission}>
          {shell.notifications_enabled ? '系统通知设置' : '开启通知权限'}
        </Button>}
      </div>
      <button type="button" className="preference-link" onClick={openNativeCompanionSettings}>提醒偏好与小组件<RightOutlined aria-hidden /></button>
    </Card>
    <Card title="后台运行" className="system-settings-card">
      <div className="preference-row"><div><strong>{shell.kind === 'local' ? '本机任务' : '服务端任务'}</strong>
        <p>{shell.kind === 'local' ? '开启本机成绩追踪或自动选课并授权通知后，任务运行时会显示常驻通知。'
          : '自动选课在服务端运行。开启提醒后，手机由系统定期唤醒，无需常驻。'}</p></div></div>
      {shell.kind === 'local' && <>
        <Link className="preference-link" to="/grade-tracking">本机成绩追踪<RightOutlined aria-hidden /></Link>
        <Link className="preference-link" to="/course-selection">自动选课任务<RightOutlined aria-hidden /></Link>
      </>}
      {permissionKnown && <button className="preference-link" type="button" onClick={openNativeBackgroundSettings}>系统电池与后台设置<RightOutlined aria-hidden /></button>}
    </Card>
  </>;
}
