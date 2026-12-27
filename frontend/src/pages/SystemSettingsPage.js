import React, { useEffect, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Button, Card, Checkbox, Form, Input, InputNumber, Modal, Select, Spin, Switch, Typography, message } from 'antd';
import { AppstoreOutlined, BellOutlined, CalendarOutlined, CloudDownloadOutlined, DatabaseOutlined, FileTextOutlined,
  LeftOutlined, MailOutlined, NotificationOutlined, RightOutlined, SafetyCertificateOutlined, SaveOutlined, SettingOutlined, SkinOutlined } from '@ant-design/icons';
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
import { nativeShellInfo, openNativeServerSettings, saveWidgetExamCache } from '../services/nativeBridge';
import VersionUpdateCard from '../components/VersionUpdateCard';
import AndroidCompanionSettings from '../components/AndroidCompanionSettings';
import SystemMessagesPanel from '../components/SystemMessagesPanel';
import AppearanceSettings from '../theme/AppearanceSettings';
import { AutomationDefaults } from './SelectionAutomationSettings';
import SiteManagementPanel from './SiteManagementPanel';
import './SystemSettingsPage.css';
import PluginManager from '../plugins/PluginManager';

const { Text } = Typography;

const CACHE_RESOURCE_META = {
  'widget-exams': { name: '考试安排', summary: '本机桌面小组件默认复用 6 小时。手动刷新不受限制。' },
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
  const load = React.useCallback(cache => {
    const rows = Object.entries(cache).map(([resource, value]) => ({ resource, ...value }));
    const exams = nativeShellInfo()?.widget_exam_cache;
    if (exams) rows.push({ resource: 'widget-exams', ...exams });
    setResources(rows);
    form.setFieldsValue({ resources: rows });
  }, [form]);
  useEffect(() => {
    getSystemCacheSettings().then(data => load(data.cache || {})).catch(() => {
      load({});
      message.error('缓存配置加载失败');
    }).finally(() => setLoading(false));
  }, [load]);
  const save = async () => {
    try {
      const values = await form.validateFields();
      setSaving(true);
      const cache = {};
      let examPolicy;
      let serverChanged = false;
      let avatarChanged = false;
      values.resources.forEach(({ resource, enabled, interval_minutes }, index) => {
        const initial = resources[index];
        const changed = enabled !== initial.enabled || interval_minutes !== initial.interval_minutes;
        if (resource === 'widget-exams') {
          if (changed) examPolicy = { enabled, interval_minutes, epoch: initial.epoch };
        } else {
          cache[resource] = { enabled, interval_minutes };
          serverChanged ||= changed;
          if (resource === 'avatar') avatarChanged = changed;
        }
      });
      const saveServer = Object.keys(cache).length > 0 && (serverChanged || !examPolicy);
      const result = saveServer ? await updateSystemCacheSettings({ resources: cache }) : { cache };
      if (avatarChanged) window.dispatchEvent(new Event('neu-avatar-policy'));
      if (examPolicy && !saveWidgetExamCache(examPolicy.epoch, examPolicy)) {
        load(result.cache || {});
        message.error(saveServer ? '其他设置已保存，考试设置未保存，请重试' : '考试设置未保存，请重试');
        return;
      }
      load(result.cache || {});
      message.success('缓存配置已保存');
    } catch (error) {
      if (!error.errorFields) message.error(error.response?.data?.detail || '缓存配置保存失败');
    } finally { setSaving(false); }
  };
  if (loading) return <Form form={form}><Spin /></Form>;
  return <Form form={form} layout="vertical">
    <Card className="system-settings-card system-settings-cache-card" title="复用缓存">
      <Text type="secondary">开启复用后，间隔内优先使用已有数据。关闭后每次在线访问都检查更新，快照仍保留用于离线查看。仅影响当前账号。</Text>
      <div className="system-cache-list">{resources.map((item, index) => {
        const meta = CACHE_RESOURCE_META[item.resource] || { name: item.resource };
        return <div className="system-cache-item" key={item.resource}>
          <div className="system-cache-item__meta"><strong>{meta.name}</strong><Text type="secondary">{meta.summary}</Text></div>
          <Form.Item className="cache-toggle" name={['resources', index, 'enabled']} valuePropName="checked">
            <Switch aria-label={`${meta.name}复用缓存`} />
          </Form.Item>
          <Form.Item className="cache-interval" name={['resources', index, 'interval_minutes']} label="检查间隔（分钟）"
            rules={[{ required: true, type: 'integer', min: 1, max: 52560000, message: '请输入 1 到 52560000 的整数' }]}>
            <InputNumber min={1} max={52560000} precision={0} aria-label={`${meta.name}检查间隔（分钟）`} />
          </Form.Item>
          <Form.Item name={['resources', index, 'resource']} hidden><Input /></Form.Item>
        </div>;
      })}</div>
      <Button type="primary" icon={<SaveOutlined />} disabled={!resources.length} loading={saving} onClick={save}>保存缓存配置</Button>
    </Card>
  </Form>;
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
  return <Card title="本机浏览器缓存" className="system-settings-card">
    <Text type="secondary">仅清除当前账号在本机保存的副本，保留服务器数据和登录凭据。</Text>
    <div className="system-settings-card-actions">
      <Button danger loading={clearing === 'timetable'} onClick={() => clear('timetable')}>清除课表缓存</Button>
      <Button danger loading={clearing === 'avatar'} onClick={() => clear('avatar')}>清除头像缓存</Button>
    </div>
  </Card>;
};

const SystemMailForm = () => {
  const [form] = Form.useForm(); const [loading, setLoading] = useState(true); const [saving, setSaving] = useState(false); const [testing, setTesting] = useState(false); const [passwordConfigured, setPasswordConfigured] = useState(false);
  useEffect(() => { getSystemMailSettings().then(config => { const { smtp_password_configured, ...fields } = config; setPasswordConfigured(Boolean(smtp_password_configured)); form.setFieldsValue(fields); }).catch(() => message.error('邮件配置加载失败')).finally(() => setLoading(false)); }, [form]);
  const save = async () => { const values = await form.validateFields(); setSaving(true); try { const result = await updateSystemMailSettings(values); setPasswordConfigured(Boolean(result.config.smtp_password_configured)); form.setFieldsValue({ smtp_password: undefined, clear_smtp_password: false }); message.success('邮件配置已保存'); } catch (error) { message.error(error.response?.data?.detail || '邮件配置保存失败'); } finally { setSaving(false); } };
  if (loading) return <Form form={form} initialValues={{ smtp_port: 465, smtp_security: 'ssl', clear_smtp_password: false }}><Spin /></Form>;
  const test = async () => { setTesting(true); try { await testSystemMail(); message.success('测试邮件已发送'); } catch (error) { message.error(error.response?.data?.detail || '测试邮件发送失败'); } finally { setTesting(false); } };
  return <Form form={form} layout="vertical" className="system-settings-form" onFinish={save} initialValues={{ smtp_port: 465, smtp_security: 'ssl', clear_smtp_password: false }}>
    <div className="settings-fields">
      <Form.Item name="smtp_host" label="SMTP 服务器"><Input placeholder="例如 smtp.qq.com" autoComplete="off" /></Form.Item>
      <div className="settings-endpoint">
        <Form.Item name="smtp_port" label="端口"><InputNumber min={1} max={65535} /></Form.Item>
        <Form.Item name="smtp_security" label="连接安全"><Select options={[{ value: 'ssl', label: 'SSL/TLS' }, { value: 'starttls', label: 'STARTTLS' }, { value: 'none', label: '无加密（不推荐）' }]} /></Form.Item>
      </div>
      <Form.Item name="smtp_username" label="SMTP 用户名"><Input autoComplete="username" placeholder="通常为完整邮箱地址" /></Form.Item>
      <Form.Item name="smtp_password" label={passwordConfigured ? 'SMTP 密码（留空则保持不变）' : 'SMTP 密码或授权码'}><Input.Password autoComplete="new-password" placeholder="推荐使用邮箱授权码" /></Form.Item>
    </div>
    {passwordConfigured && <Form.Item name="clear_smtp_password" valuePropName="checked"><Checkbox>清除已保存的 SMTP 密码</Checkbox></Form.Item>}
    <div className="settings-fields settings-addresses">
      <Form.Item name="from_email" label="发件地址"><Input type="email" placeholder="sender@example.com" /></Form.Item>
      <Form.Item name="to_email" label="接收地址"><Input type="email" placeholder="me@example.com" /></Form.Item>
    </div>
    <div className="system-settings-form-actions">
      <Button type="primary" htmlType="submit" icon={<SaveOutlined />} loading={saving}>保存邮件配置</Button>
      <Button icon={<MailOutlined />} loading={testing} onClick={test}>发送测试邮件</Button>
    </div>
  </Form>;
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
  if (loading) return <Form form={form} initialValues={{ link_ttl_hours: 3 }}><Spin /></Form>;
  return <Form form={form} layout="vertical" className="system-settings-form" onFinish={save} initialValues={{ link_ttl_hours: 3 }}>
    <Form.Item name="public_base_url" label="重新登录地址（可选）" extra="成绩追踪或自动选课登录失效时，邮件会附一次性恢复链接。留空时仅发送通知。">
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
    <div className="system-settings-form-actions"><Button type="primary" htmlType="submit" icon={<SaveOutlined />} loading={saving}>保存恢复配置</Button></div>
  </Form>;
};

const NativeServerSettings = ({ shellInfo }) => shellInfo?.kind === 'client' ? (
  <Card title="配套服务端" className="system-settings-card" extra={(
    <Button icon={<SettingOutlined />} onClick={openNativeServerSettings}>更换服务端</Button>
  )}>
    <Text>{shellInfo.server_url || '尚未配置'}</Text>
  </Card>
) : null;

export default function SystemSettingsPage({ adminIdentity = '', serverMode = false, onSiteThemeSaved } = {}) {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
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
  const shell = nativeShellInfo();
  const groups = [
    { title: '日常使用', items: [
      shell?.desktop_companion && typeof shell.widget_room_focus === 'boolean' && { key: 'widget', label: '桌面课表', icon: CalendarOutlined, content: <AndroidCompanionSettings widget /> },
      { key: 'appearance', label: '外观与主题', icon: SkinOutlined, content: <AppearanceSettings /> },
      { key: 'selection', label: '选课自动化', icon: SettingOutlined, content: <AutomationDefaults key={adminIdentity} /> },
      { key: 'plugins', label: '插件', icon: AppstoreOutlined, content: <PluginManager /> },
    ] },
    { title: '消息与提醒', items: [
      { key: 'messages', label: '教务消息', icon: NotificationOutlined, content: <SystemMessagesPanel /> },
      shell?.desktop_companion && { key: 'android', label: '通知与后台', icon: BellOutlined, content: <AndroidCompanionSettings /> },
      shell?.kind !== 'local' && { key: 'mail', label: '邮件与登录恢复', icon: MailOutlined, content: <>
        <Card title="系统邮件" className="system-settings-card"><SystemMailForm /></Card>
        <Card title="远程登录恢复" className="system-settings-card"><AuthRecoverySettings /></Card>
      </> },
    ] },
    { title: '系统维护', items: [
      (!serverMode || adminAvailable || shell?.kind) && { key: 'config', label: '版本与更新', icon: CloudDownloadOutlined, content: <>
        <VersionUpdateCard key={adminIdentity} serverMode={serverMode} canManageServer={adminAvailable} />
        <NativeServerSettings shellInfo={shell} />
      </> },
      { key: 'cache', label: '数据与缓存', icon: DatabaseOutlined, content: <><CacheSettings /><BrowserTimetableCacheCard /></> },
      { key: 'logs', label: '系统日志', icon: FileTextOutlined, content: <LogsPage embedded /> },
      adminAvailable && { key: 'admin', label: '站点管理', icon: SafetyCertificateOutlined, content: <SiteManagementPanel key={adminIdentity} onThemeSaved={onSiteThemeSaved} /> },
    ] },
  ];
  const items = groups.flatMap(group => group.items.filter(Boolean));
  const selected = items.find(item => item.key === requestedTab);
  const [compact, setCompact] = useState(() => window.matchMedia('(max-width: 899px)').matches);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 899px)');
    const resize = () => setCompact(media.matches);
    media.addListener(resize);
    return () => media.removeListener(resize);
  }, []);
  const active = selected || (!compact && items[0]);
  const activeKey = active?.key;
  const [visited, setVisited] = useState([]);
  useEffect(() => {
    if (['config', 'cache', 'mail', 'selection'].includes(activeKey)) {
      setVisited(keys => keys.includes(activeKey) ? keys : [...keys, activeKey]);
    }
  }, [activeKey]);
  return <main className="system-settings-page">
    {compact && selected && <div className="system-settings-heading">
      <Button type="text" icon={<LeftOutlined />} onClick={() => location.state?.fromSettings ? navigate(-1) : setParams({}, { replace: true })} aria-label="全部设置">设置</Button>
      <h2>{selected.label}</h2>
    </div>}
    <div className="settings-workspace">
      {(!compact || !selected) && <nav aria-label="设置目录" className="settings-directory">
        {groups.map(group => <section key={group.title}>
          <h3>{group.title}</h3>
          <div>{group.items.filter(Boolean).map(({ key, label, icon: Icon }) => <button key={key} type="button"
            aria-current={activeKey === key ? 'page' : undefined} onClick={() => setParams({ tab: key }, { state: { fromSettings: compact } })}>
            <Icon aria-hidden />{label}<RightOutlined aria-hidden />
          </button>)}</div>
        </section>)}
      </nav>}
      {items.filter(item => item === active || visited.includes(item.key)).map(item =>
        <section key={item.key} aria-label={item.label} data-page={item.key} className="system-settings-sections" hidden={item !== active}>{item.content}</section>)}
    </div>
  </main>;
}
