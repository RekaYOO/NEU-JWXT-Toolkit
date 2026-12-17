import React, { useEffect, useState } from 'react';
import { Button, Card, Space, Switch, Tag, Typography, message } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import { Link } from 'react-router-dom';
import {
  nativeShellInfo, openNativeCompanionSettings, openNativeNotificationPermission, openNativeBackgroundSettings, addTimetableWidget, setWidgetRoomFocus,
} from '../services/nativeBridge';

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
    return <Card className="system-settings-card widget-preferences" title="桌面课表">
      <div className="widget-example" aria-label="桌面课表示例">
        <div className="widget-example__tile">
          {enabled ? <><small>10:00</small><strong>A101</strong><span>一号教学楼</span><b>高等数学</b></> :
            <><div>高等数学<small>10:00–11:40</small><span>一号教学楼 A101</span></div>
              <div>大学物理<small>14:00–15:40</small><span>理学楼 205</span></div></>}
        </div>
        <span>{enabled ? '课前 10 分钟至开课后 5 分钟' : '常规课表'} · 示例</span>
      </div>
      <div className="widget-preference-row">
        <div><strong>课前放大教室号</strong><p>上课前 10 分钟放大教室号，开课 5 分钟后恢复。适用于本机所有课表小组件。</p></div>
        <Switch aria-label="课前放大教室号" checked={enabled} onChange={change} />
      </div>
      <Button type="primary" icon={<PlusOutlined />} onClick={addTimetableWidget}>添加桌面课表</Button>
    </Card>;
  }
  const permissionKnown = typeof shell.notifications_enabled === 'boolean';
  return (
    <>
    <Card title="通知权限" className="system-settings-card">
      <Space direction="vertical" size="middle">
        {permissionKnown && <Tag color={shell.notifications_enabled ? 'success' : 'default'}>
          {shell.notifications_enabled ? '系统已允许通知' : '系统通知未开启'}
        </Tag>}
        <Typography.Text type="secondary">
          允许系统通知后，可开启教务消息和成绩提醒。通知详情默认隐藏。
        </Typography.Text>
        <Space wrap>
          {permissionKnown && <Button type={shell.notifications_enabled ? 'default' : 'primary'} onClick={openNativeNotificationPermission}>
            {shell.notifications_enabled ? '系统通知设置' : '开启通知权限'}
          </Button>}
          <Button onClick={openNativeCompanionSettings}>提醒偏好与小组件</Button>
        </Space>
      </Space>
    </Card>
    <Card title="后台运行" className="system-settings-card">
      <Space direction="vertical" size="middle">
        <Typography.Text type="secondary">
          {shell.kind === 'local'
            ? '开启本机成绩追踪或创建自动选课任务，并授权通知后，本地版才会显示常驻通知并在后台运行。'
            : '自动选课等任务在服务端运行。开启提醒后，手机由系统定期唤醒检查新消息，无需常驻。'}
        </Typography.Text>
        <Typography.Text type="secondary">桌面课表后台同步默认关闭，可在「提醒偏好与小组件」中手动开启。</Typography.Text>
        <Space wrap>
          {permissionKnown && <Button onClick={openNativeBackgroundSettings}>系统电池与后台设置</Button>}
          {shell.kind === 'local' && <>
            <Link to="/grade-tracking">本机成绩追踪</Link>
            <Link to="/course-selection">自动选课任务</Link>
          </>}
        </Space>
      </Space>
    </Card>
    </>
  );
}
