import React, { useEffect, useState } from 'react';
import { Alert, Button, Space, Spin, Typography } from 'antd';
import { ExclamationCircleFilled } from '@ant-design/icons';
import { Link, Navigate, useParams } from 'react-router-dom';
import { isNativeShell } from '../services/nativeBridge';
import { isExportToolAvailable } from '../export/exportTools';
import { compatiblePluginReleases, setPluginRegistry, usePlugins, usePortableSessionRevision } from './registry';
import { demoMode } from '../demo/mode';
import { callPluginBackend, changePlugin, getPluginCatalog } from '../services/api';

const pending = new Map();
const components = new Map();

const assetRoot = plugin => {
  const identity = encodeURIComponent(plugin.id);
  if (demoMode) return new URL(`plugins/${identity}`, window.location.href).href;
  const prefix = isNativeShell() ? '/plugin-assets' : '/api/plugins';
  return `${prefix}/${identity}/assets/${encodeURIComponent(plugin.version)}`;
};

async function loadPlugin(plugin) {
  const key = `${plugin.id}@${plugin.version}`;
  if (components.has(key)) return components.get(key);
  if (pending.has(key)) return pending.get(key);
  const load = (async () => {
    const { sdk } = await import('./sdk');
    globalThis.__NEU_PLUGIN_SDK_V1__ = sdk;
    const festival = plugin.id === 'festival-activities' ? (await import('./festivalBindings')).festivalBindings : undefined;
    const frontend = await import(/* @vite-ignore */ `${assetRoot(plugin)}/index.js`);
    if (typeof frontend.create !== 'function') throw new Error('插件页面入口无效');
    const page = frontend.create(sdk, Object.freeze({
      request: (operation, input, options) => callPluginBackend(plugin.id, operation, input, options),
      ...(festival && { festival }),
    }));
    components.set(key, page);
    return page;
  })().finally(() => pending.delete(key));
  pending.set(key, load);
  return load;
}

export function ActivePlugin({ plugin, offlineMode, page }) {
  const [component, setComponent] = useState(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    const stylesheet = plugin.stylesheet ? document.createElement('link') : null;
    const styled = stylesheet && page ? new Promise((resolve, reject) => {
      stylesheet.onload = resolve;
      stylesheet.onerror = reject;
    }) : null;
    if (stylesheet) {
      stylesheet.rel = 'stylesheet';
      stylesheet.href = `${assetRoot(plugin)}/index.css`;
      document.head.append(stylesheet);
    }
    Promise.all([loadPlugin(plugin), styled]).then(([component]) => {
      if (active) setComponent(() => component);
    }, () => { if (active) setError(true); });
    return () => { active = false; stylesheet?.remove(); };
  }, [plugin.id, plugin.version, plugin.stylesheet, attempt]);
  if (component) return React.createElement(component, { offlineMode, page });
  return <>
    {page && <Button onClick={page.close}>返回</Button>}
    {error ? <Alert showIcon type="error" message="插件页面无法加载" action={<Button onClick={() => { setError(false); setAttempt(value => value + 1); }}>重试</Button>} />
      : <Spin aria-label="正在加载插件" />}
  </>;
}

function UnavailablePlugin({ plugin, pluginId, registry, offlineMode }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const title = plugin?.export_tool?.title || (pluginId === 'festival-activities' ? '四节活动' : '插件不可用');
  const canAct = registry.can_manage && !offlineMode && (plugin || pluginId === 'festival-activities');
  const activate = async () => {
    setBusy(true);
    setError('');
    try {
      if (plugin) {
        setPluginRegistry(await changePlugin(pluginId, 'enable'));
      } else {
        const catalog = await getPluginCatalog();
        const release = compatiblePluginReleases(catalog.releases || [], registry.host_api).get(pluginId);
        if (!release) throw new Error('官方目录暂时没有兼容版本');
        setPluginRegistry(await changePlugin(pluginId, 'install', release.version));
      }
    } catch (failure) {
      setError(failure.response?.data?.detail || failure.message || '操作失败，请重试');
    } finally {
      setBusy(false);
    }
  };
  const action = plugin ? '启用' : '安装';
  return <section style={{ padding: '48px 24px', textAlign: 'center' }}>
    <ExclamationCircleFilled style={{ fontSize: 72, color: 'var(--color-brand)' }} />
    <Typography.Title level={3} style={{ marginTop: 24 }}>{title}</Typography.Title>
    <Typography.Text type={error ? 'danger' : 'secondary'}>
      {error || (canAct ? `安装并启用后可在「导出下载」使用${title}。` : '请联系站点管理员安装或启用此插件。')}
    </Typography.Text>
    {registry.can_manage && !offlineMode && <div style={{ marginTop: 24 }}>
      <Space wrap>
        {canAct && <Button type="primary" loading={busy} onClick={activate}>{action}{title}</Button>}
        <Link to="/system-settings?tab=plugins">打开插件管理</Link>
      </Space>
    </div>}
  </section>;
}

export default function PluginRoute({ offlineMode = false, offlineCapabilities = {}, legacyFestival }) {
  const { pluginId } = useParams();
  const registry = usePlugins();
  const revision = usePortableSessionRevision();
  if (!registry.resolved) return <Spin aria-label="正在读取插件状态" />;
  if ((!registry.host_api || registry.portable_only) && pluginId === 'festival-activities') {
    return isExportToolAvailable(pluginId, { offlineMode, offlineCapabilities }) ? legacyFestival : <Navigate to="/export" replace />;
  }
  const plugin = registry.plugins.find(item => item.id === pluginId);
  if (plugin?.shortcut) return <Navigate to="/system-settings?tab=plugins" replace />;
  if (!plugin?.enabled) {
    return <UnavailablePlugin key={pluginId} plugin={plugin} pluginId={pluginId} registry={registry} offlineMode={offlineMode} />;
  }
  const resource = plugin.export_tool?.offline_resource;
  const tool = { resource, offlineReadable: Boolean(resource) };
  if (offlineMode && !getAvailability(tool, offlineCapabilities)) return <Navigate to="/export" replace />;
  if (pluginId === 'festival-activities' && !plugin.scoped_frontend && !demoMode) return legacyFestival;
  const key = `${plugin.id}@${plugin.version}:${plugin.host_api === 2 ? revision : 0}`;
  return <ActivePlugin key={key} plugin={plugin} offlineMode={offlineMode} />;
}

function getAvailability(tool, offlineCapabilities) {
  return tool.offlineReadable && (offlineCapabilities.resources || []).some(item => (typeof item === 'string' ? item : item?.resource) === tool.resource);
}
