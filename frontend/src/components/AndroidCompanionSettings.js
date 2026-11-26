import React, { useEffect, useState } from 'react';
import { Button, Card, Space, Tag, Typography } from 'antd';
import { Link } from 'react-router-dom';
import {
  nativeShellInfo, openNativeCompanionSettings, openNativeNotificationPermission, openNativeBackgroundSettings,
} from '../services/nativeBridge';

export default function AndroidCompanionSettings() {
  const [shell, setShell] = useState(nativeShellInfo);
  useEffect(() => {
    const refresh = () => setShell(nativeShellInfo());
    window.addEventListener('neu-native-companion-change', refresh);
    return () => window.removeEventListener('neu-native-companion-change', refresh);
  }, []);
  if (!shell?.desktop_companion) return null;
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
