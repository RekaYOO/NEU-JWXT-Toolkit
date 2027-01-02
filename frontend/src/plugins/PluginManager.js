import React, { useEffect, useState } from 'react';
import { Alert, Button, Card, Modal, Space, Tag, Typography } from 'antd';
import { changePlugin, getPluginCatalog } from '../services/api';
import { compatiblePluginReleases, isNewerPluginVersion, setPluginRegistry, usePlugins } from './registry';
import { ShortcutActions } from './Shortcuts';

const { Text, Paragraph } = Typography;
const labels = { install: '安装', update: '更新', enable: '启用', disable: '停用', uninstall: '卸载' };

export default function PluginManager() {
  const registry = usePlugins();
  const [catalog, setCatalog] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmation, setConfirmation] = useState(null);
  const loadCatalog = async () => {
    setLoading(true);
    setError('');
    try {
      const result = await getPluginCatalog();
      setCatalog(result.releases || []);
    } catch (failure) {
      setError(failure.response?.data?.detail || '暂时无法访问官方插件目录');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    if (registry.can_manage) loadCatalog();
  }, [registry.can_manage]);

  const run = async (id, action, version) => {
    setConfirmation(null);
    setError('');
    setNotice('');
    setBusy(`${id}:${action}`);
    try {
      setPluginRegistry(await changePlugin(id, action, version));
      setNotice(`已${labels[action]}插件`);
    } catch (failure) {
      setError(failure.response?.data?.detail || '插件操作失败，请重试');
    } finally {
      setBusy('');
    }
  };
  const releases = compatiblePluginReleases(catalog, registry.host_api);
  const installed = new Map(registry.plugins.map(plugin => [plugin.id, plugin]));
  const identifiers = Array.from(new Set([...installed.keys(), ...releases.keys()]));

  return <section className="system-settings-sections" aria-label="插件管理">
    <Card title="官方插件" extra={registry.can_manage && <Button loading={loading} onClick={loadCatalog}>刷新目录</Button>}>
      {!registry.host_api && <Text type="secondary">当前服务未提供插件管理。</Text>}
      {registry.host_api && !registry.can_manage && <Text type="secondary">插件由站点管理员管理。</Text>}
      {error && <Alert showIcon type="error" message={error} />}
      {notice && <Alert showIcon type="success" message={notice} />}
      {!identifiers.length && !error && registry.can_manage && <Paragraph>{loading ? '正在读取官方目录…' : '暂无可用插件'}</Paragraph>}
      {identifiers.map(id => {
        const plugin = installed.get(id);
        const release = releases.get(id);
        const { title, description } = plugin?.export_tool || release?.export_tool || {};
        const action = plugin ? (plugin.enabled ? 'disable' : 'enable') : 'install';
        const button = (operation, version, primary = false) => <Button
          type={primary ? 'primary' : 'default'}
          aria-label={labels[operation]}
          danger={operation === 'uninstall'}
          disabled={Boolean(busy)}
          loading={busy === `${id}:${operation}`}
          onClick={() => operation === 'uninstall' ? setConfirmation({ id, title }) : run(id, operation, version)}
        >{labels[operation]}</Button>;
        return <Card size="small" key={id} title={title} extra={<Tag>{plugin ? (plugin.enabled ? '已启用' : '已停用') : '未安装'}</Tag>} style={{ marginTop: 16 }}>
          <Paragraph>{description}</Paragraph>
          <Paragraph type="secondary">{plugin ? `已安装 ${plugin.version}` : `版本 ${release.version}`}</Paragraph>
          {plugin?.shortcut && <div><ShortcutActions id={id} /></div>}
          {registry.can_manage && <Space wrap>
            {button(action, release?.version, !plugin || !plugin.enabled)}
            {plugin && release && isNewerPluginVersion(release.version, plugin.version) && button('update', release.version)}
            {plugin && button('uninstall')}
          </Space>}
        </Card>;
      })}
    </Card>
    <Modal title={`卸载${confirmation?.title || '插件'}`} open={Boolean(confirmation)} onCancel={() => setConfirmation(null)}
      onOk={() => confirmation && run(confirmation.id, 'uninstall')} okText="卸载" cancelText="取消" okButtonProps={{ danger: true }}>
      卸载后将移除插件入口，保留已有的缓存和账号设置。
    </Modal>
  </section>;
}
