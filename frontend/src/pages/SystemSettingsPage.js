import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Button, Card, Checkbox, Col, Form, Input, InputNumber, Modal, Row, Select, Space, Spin, Switch, Tabs, Typography, message } from 'antd';
import { FileTextOutlined, MailOutlined, SaveOutlined, SettingOutlined } from '@ant-design/icons';
import LogsPage from './LogsPage';
import {
  getAuthRecoverySettings,
  getAdminStatus,
  getSystemCacheSettings,
  getSystemMailSettings,
  testSystemMail,
  updateAuthRecoverySettings,
  updateSystemCacheSettings,
  updateSystemMailSettings,
} from '../services/api';
import { clearBrowserAvatarCache, clearBrowserTimetableCache } from '../resources/BrowserTimetableStore';
import { useResourceIdentity } from '../resources/ResourceStore';
import { nativeShellInfo, openNativeServerSettings } from '../services/nativeBridge';
import VersionUpdateCard from '../components/VersionUpdateCard';
import AndroidCompanionSettings from '../components/AndroidCompanionSettings';
import SystemMessagesPanel from '../components/SystemMessagesPanel';
import AppearanceSettings from '../theme/AppearanceSettings';
import SiteManagementPanel from './SiteManagementPanel';
import './SystemSettingsPage.css';
import PluginManager from '../plugins/PluginManager';

const { Title, Text } = Typography;
const shellInfo = nativeShellInfo();

const CACHE_RESOURCE_META = {
  scores: { name: '成绩数据', summary: '成绩列表、绩点和课程成绩变化所使用的本地数据。' },
  'score-details': { name: '成绩详情', summary: '总成绩刷新后自动补齐缺失课程，并保留已有分项供离线读取。' },
  'academic-report': { name: '培养计划', summary: '培养方案、课程要求和完成情况，用于培养计划与 GPA 模拟。' },
  'research-training': { name: '科研训练', summary: '科研训练项目和报名记录。' },
  'festival-activities': { name: '四节活动', summary: '四节活动、报名状态和可导出活动数据。' },
  'personal-timetable': { name: '我的课表', summary: '当前及紧邻下一学期的个人课表，优先显示本地数据并在后台更新。' },
  'timetable-index': { name: '课表学期索引', summary: '当前学期与紧邻下一学期目录，用于课表首屏快速定位，不直接替代课表内容。' },
  avatar: { name: '用户头像', summary: '登录后显示的个人头像资源。' },
  'course-outline-metadata': { name: '大纲元数据', summary: '课程大纲中的考核方式和成绩分制，不保存完整大纲正文。' },
};

const CacheSettings = () => {
  const [form] = Form.useForm();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [resources, setResources] = useState([]);
  useEffect(() => { getSystemCacheSettings().then(data => { const rows = Object.entries(data.cache || {}).map(([resource, value]) => ({ resource, ...value })); setResources(rows); form.setFieldsValue({ resources: rows }); }).catch(() => message.error('缓存配置加载失败')).finally(() => setLoading(false)); }, [form]);
  const save = async () => { try { const values = await form.validateFields(); setSaving(true); const result = await updateSystemCacheSettings({ resources: Object.fromEntries((values.resources || []).map(item => [item.resource, { enabled: item.enabled, interval_minutes: item.interval_minutes }])) }); const rows = Object.entries(result.cache || {}).map(([resource, value]) => ({ resource, ...value })); setResources(rows); form.setFieldsValue({ resources: rows }); message.success('缓存配置已保存'); } catch (error) { if (!error.errorFields) message.error(error.response?.data?.detail || '缓存配置保存失败'); } finally { setSaving(false); } };
  if (loading) return <Spin />;
  return <Form form={form} layout="vertical"><Card className="system-settings-card system-settings-cache-card" title="缓存策略" extra={<Button type="primary" icon={<SaveOutlined />} loading={saving} onClick={save}>保存缓存配置</Button>}><Text type="secondary" className="system-settings-description">关闭新鲜度复用后，已有快照始终标记为待检查，在线访问会请求更新；快照仍保留用于离线查看和网络失败时展示。启用时，检查间隔控制快照的新鲜度；主动刷新和数据变更可提前触发检查。这些设置仅影响当前账号。</Text><div className="system-cache-list">{resources.map((item, index) => { const meta = CACHE_RESOURCE_META[item.resource] || { name: '其他数据', summary: '该项缓存由系统功能自动使用。' }; return <Card size="small" className="system-cache-item" key={item.resource}><Row gutter={[16, 4]} align="middle"><Col xs={24} md={10}><div className="system-cache-item__meta"><strong>{meta.name}</strong><div className="system-cache-resource-key">{item.resource}</div><Text type="secondary">{meta.summary}</Text></div></Col><Col xs={12} md={6}><Form.Item name={['resources', index, 'enabled']} label="新鲜度复用" valuePropName="checked" className="system-cache-item__status"><Switch checkedChildren="启用" unCheckedChildren="关闭" /></Form.Item></Col><Col xs={12} md={8}><Form.Item name={['resources', index, 'interval_minutes']} label="检查间隔（分钟）" rules={[{ required: true, type: 'integer', min: 1, max: 52560000, message: '请输入 1 到 52560000 的整数' }]}><InputNumber min={1} max={52560000} precision={0} style={{ width: '100%' }} /></Form.Item></Col></Row><Form.Item name={['resources', index, 'resource']} hidden><Input /></Form.Item></Card>; })}</div></Card></Form>;
};

const BrowserTimetableCacheCard = () => {
  const identity = useResourceIdentity();
  const [clearing, setClearing] = useState('');
  const clear = (kind) => {
    if (!identity) {
      message.info('登录后才能清除当前账号的本机课表缓存');
      return;
    }
    Modal.confirm({
      title: kind === 'timetable' ? '清除本机课表缓存？' : '清除本机头像缓存？',
      content: kind === 'timetable'
        ? '只会删除当前浏览器保存的课表快照，不影响服务器缓存和教务系统数据。'
        : '只会删除当前浏览器保存的头像，不影响服务器头像缓存和登录状态。',
      okText: '清除',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: async () => {
        setClearing(kind);
        try {
          if (kind === 'timetable') await clearBrowserTimetableCache(identity);
          else await clearBrowserAvatarCache(identity);
          message.success(kind === 'timetable' ? '本机课表缓存已清除' : '本机头像缓存已清除');
        } catch (error) {
          message.error(error?.message || '本机课表缓存清除失败');
        } finally {
          setClearing('');
        }
      },
    });
  };
  return <Card title="本机浏览器缓存" className="system-settings-card" extra={<Space className="system-settings-card-actions" wrap><Button danger loading={clearing === 'timetable'} onClick={() => clear('timetable')}>清除课表缓存</Button><Button loading={clearing === 'avatar'} onClick={() => clear('avatar')}>清除头像缓存</Button></Space>}>
    <Text type="secondary" className="system-settings-description">课表和头像会在登录后优先从当前账号的浏览器缓存显示，再由服务器缓存和官方数据在后台静默核验。这里的清除操作只影响本机，不会删除服务器缓存、登录凭据或教务系统数据。</Text>
  </Card>;
};

const SystemMailForm = () => {
  const [form] = Form.useForm(); const [loading, setLoading] = useState(true); const [saving, setSaving] = useState(false); const [testing, setTesting] = useState(false); const [passwordConfigured, setPasswordConfigured] = useState(false);
  useEffect(() => { getSystemMailSettings().then(config => { const { smtp_password_configured, ...fields } = config; setPasswordConfigured(Boolean(smtp_password_configured)); form.setFieldsValue(fields); }).catch(() => message.error('邮件配置加载失败')).finally(() => setLoading(false)); }, [form]);
  const save = async () => { const values = await form.validateFields(); setSaving(true); try { const result = await updateSystemMailSettings(values); setPasswordConfigured(Boolean(result.config.smtp_password_configured)); form.setFieldsValue({ smtp_password: undefined, clear_smtp_password: false }); message.success('邮件配置已保存'); } catch (error) { message.error(error.response?.data?.detail || '邮件配置保存失败'); } finally { setSaving(false); } };
  if (loading) return <Spin />;
  const test = async () => { setTesting(true); try { await testSystemMail(); message.success('测试邮件已发送'); } catch (error) { message.error(error.response?.data?.detail || '测试邮件发送失败'); } finally { setTesting(false); } };
  return <Form form={form} layout="vertical" className="system-settings-form" onFinish={save} initialValues={{ smtp_port: 465, smtp_security: 'ssl', clear_smtp_password: false }}><Row gutter={[16, 4]}><Col xs={24} md={16}><Form.Item name="smtp_host" label="SMTP 服务器"><Input placeholder="例如 smtp.qq.com" autoComplete="off" /></Form.Item></Col><Col xs={24} md={8}><Form.Item name="smtp_port" label="端口"><InputNumber min={1} max={65535} style={{ width: '100%' }} /></Form.Item></Col><Col xs={24} md={12}><Form.Item name="smtp_security" label="连接安全"><Select options={[{ value: 'ssl', label: 'SSL/TLS' }, { value: 'starttls', label: 'STARTTLS' }, { value: 'none', label: '无加密（不推荐）' }]} /></Form.Item></Col><Col xs={24} md={12}><Form.Item name="smtp_username" label="SMTP 用户名"><Input autoComplete="username" placeholder="通常为完整邮箱地址" /></Form.Item></Col><Col xs={24}><Form.Item name="smtp_password" label={passwordConfigured ? 'SMTP 密码（留空则保持不变）' : 'SMTP 密码或授权码'}><Input.Password autoComplete="new-password" placeholder="推荐使用邮箱授权码" /></Form.Item>{passwordConfigured && <Form.Item name="clear_smtp_password" valuePropName="checked"><Checkbox>清除已保存的 SMTP 密码</Checkbox></Form.Item>}</Col><Col xs={24} md={12}><Form.Item name="from_email" label="发件地址"><Input type="email" placeholder="sender@example.com" /></Form.Item></Col><Col xs={24} md={12}><Form.Item name="to_email" label="接收地址"><Input type="email" placeholder="me@example.com" /></Form.Item></Col></Row><Space className="system-settings-form-actions" wrap><Button htmlType="submit" icon={<SaveOutlined />} loading={saving}>保存邮件配置</Button><Button icon={<MailOutlined />} loading={testing} onClick={test}>发送测试邮件</Button></Space></Form>;
};

const AuthRecoverySettings = () => {
  const [form] = Form.useForm();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    getAuthRecoverySettings()
      .then(config => form.setFieldsValue(config))
      .catch(() => message.error('远程登录恢复配置加载失败'))
      .finally(() => setLoading(false));
  }, [form]);
  const save = async () => {
    const values = await form.validateFields();
    setSaving(true);
    try {
      const result = await updateAuthRecoverySettings(values);
      form.setFieldsValue(result.config);
      message.success('远程登录恢复配置已保存');
    } catch (error) {
      message.error(error.response?.data?.detail || '远程登录恢复配置保存失败');
    } finally {
      setSaving(false);
    }
  };
  if (loading) return <Spin />;
  return <Form form={form} layout="vertical" className="system-settings-form" onFinish={save} initialValues={{ link_ttl_hours: 3 }}>
    <Form.Item name="public_base_url" label="重新登录地址（可选）" extra="填写从邮件可访问的站点根地址。认证失效时，成绩追踪和自动选课会发送独立的一次性恢复链接；留空则只通知你进入系统手动登录。">
      <Input type="url" inputMode="url" autoCapitalize="none" autoCorrect="off" placeholder="https://jwxt.example.com" />
    </Form.Item>
    <Form.Item
      name="link_ttl_hours"
      label="恢复链接有效期（小时）"
      tooltip="从链接创建时计时，仅影响新生成的链接。"
      rules={[{ required: true, type: 'integer', min: 1, max: 168, message: '请输入 1 到 168 小时的整数' }]}
    >
      <InputNumber min={1} max={168} step={1} style={{ width: '100%', maxWidth: 240 }} />
    </Form.Item>
    <div className="system-settings-form-actions"><Button htmlType="submit" icon={<SaveOutlined />} loading={saving}>保存恢复配置</Button></div>
  </Form>;
};

const NativeServerSettings = () => shellInfo?.kind === 'client' ? (
  <Card title="配套服务端" className="system-settings-card" extra={(
    <Button icon={<SettingOutlined />} onClick={openNativeServerSettings}>更换服务端</Button>
  )}>
    <Text>{shellInfo.server_url || '尚未配置'}</Text>
  </Card>
) : null;

export default function SystemSettingsPage({ adminIdentity = '', serverMode = false, onSiteThemeSaved } = {}) {
  const [params, setParams] = useSearchParams();
  const [adminCheck, setAdminCheck] = useState(null);
  useEffect(() => {
    if (!adminIdentity) return undefined;
    let current = true;
    getAdminStatus().then(response => {
      if (current) setAdminCheck({ identity: adminIdentity, eligible: response.eligible === true });
    }).catch(() => {
      if (current) setAdminCheck({ identity: adminIdentity, eligible: false });
    });
    return () => { current = false; };
  }, [adminIdentity]);
  const adminAvailable = !!adminIdentity && adminCheck?.identity === adminIdentity && adminCheck.eligible;
  const requestedTab = params.get('tab');
  const androidAvailable = Boolean(nativeShellInfo()?.desktop_companion);
  const activeKey = ['logs', 'appearance', 'messages', 'plugins'].includes(requestedTab)
    || (requestedTab === 'admin' && adminAvailable)
    || (requestedTab === 'android' && androidAvailable) ? requestedTab : 'config';
  const mobileLocal = shellInfo?.kind === 'local';
  const tabs = [{
    key: 'config', label: <span><SettingOutlined /> 配置项</span>,
    children: <div className="system-settings-sections">
      <VersionUpdateCard key={adminIdentity} serverMode={serverMode} canManageServer={adminAvailable} />
      <NativeServerSettings />
      {androidAvailable && <Card title="此设备" className="system-settings-card">
        <Button onClick={() => setParams({ tab: 'android' })}>通知与后台</Button>
      </Card>}
      <CacheSettings />
      <BrowserTimetableCacheCard />
      {!mobileLocal && <>
        <Card title="系统邮件" className="system-settings-card"><SystemMailForm /></Card>
        <Card title="远程登录恢复" className="system-settings-card"><AuthRecoverySettings /></Card>
      </>}
    </div>,
  }, {
    key: 'appearance', label: '外观与主题', children: <AppearanceSettings active={activeKey === 'appearance'} />,
  }, {
    key: 'messages', label: '教务消息', children: activeKey === 'messages' ? <SystemMessagesPanel /> : null,
  }, {
    key: 'logs', label: <span><FileTextOutlined /> 系统日志</span>, children: <LogsPage embedded />,
  }, {
    key: 'plugins', label: '插件', children: activeKey === 'plugins' ? <PluginManager /> : null,
  }];
  if (androidAvailable) tabs.splice(1, 0, {
    key: 'android', label: '通知与后台',
    children: <div className="system-settings-sections"><AndroidCompanionSettings /></div>,
  });
  if (adminAvailable) tabs.push({
    key: 'admin', label: '站点管理', children: <SiteManagementPanel key={adminIdentity} onThemeSaved={onSiteThemeSaved} />,
  });
  return <main className="system-settings-page">
    <div className="system-settings-heading"><SettingOutlined /><div>
      <Title level={2}>系统设置</Title><Text type="secondary">统一管理外观、日志、缓存和系统通知配置</Text>
    </div></div>
    <Tabs activeKey={activeKey} onChange={key => setParams(key === 'config' ? {} : { tab: key })} items={tabs} />
  </main>;
}
