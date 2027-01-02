import React, { createContext, lazy, Suspense, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Modal, Segmented, Space, Spin } from 'antd';
import { AppstoreOutlined, SettingOutlined } from '@ant-design/icons';
import { useLocation, useNavigate } from 'react-router-dom';
import { loadSetting, saveSetting } from '../utils/settings';
import { usePlugins, usePortableSessionRevision } from './registry';

const Page = lazy(() => import('./PluginRoute').then(module => ({ default: module.ActivePlugin })));
export const ShortcutContext = createContext(null);
const sidebar = '侧边栏';
const avatar = '双击头像';
const motion = '摇一摇';
const levels = ['轻摇', '适中', '用力'];

export const hasOpenDialog = () => Array.from(document.querySelectorAll('[aria-modal="true"]'))
  .some(element => element.getClientRects().length);

function EntrySettings({ id }) {
  const { entry, update, shake, level } = useContext(ShortcutContext);
  return <section className="shortcut-settings">
    打开方式
    <Segmented block value={entry(id)} options={shake || entry(id) === motion ? [sidebar, avatar, motion] : [sidebar, avatar]}
      onChange={value => update(id, value)} />
    {entry(id) === motion && !shake && <span>当前设备无法检测摇动，可从插件设置打开。</span>}
    {entry(id) === motion && shake && <>
      摇动力度
      <Segmented block options={levels} value={levels[level - 1]}
        onChange={value => update(id, motion, levels.indexOf(value) + 1)} />
    </>}
  </section>;
}

export function ShortcutActions({ id }) {
  const shortcuts = useContext(ShortcutContext);
  if (!shortcuts?.available.some(plugin => plugin.id === id)) return null;
  return <Space wrap style={{ marginBottom: 12 }}>
    <Button type="primary" onClick={() => shortcuts.open(id)}>打开</Button>
    <Button icon={<SettingOutlined />} onClick={() => shortcuts.open(id, true)}>{shortcuts.entry(id)}</Button>
  </Space>;
}

function ShortcutPage({ plugin, close, session }) {
  const start = useRef();
  const view = useRef();
  React.useLayoutEffect(() => {
    const root = document.getElementById('root');
    const previous = document.activeElement;
    view.current.focus();
    if (root) root.inert = true;
    return () => {
      if (root) root.inert = false;
      previous?.focus?.({ preventScroll: true });
    };
  }, []);
  const onTouchEnd = event => {
    const from = start.current;
    start.current = null;
    const to = event.changedTouches[0];
    if (from && to && to.clientX - from.clientX > Math.max(64, Math.abs(to.clientY - from.clientY) * 2)) close();
  };
  return createPortal(<section className="shortcut-page" aria-label={plugin.export_tool.title}
    tabIndex={-1} ref={view}
    onKeyDown={event => { if (event.key === 'Escape') close(); }}
    onTouchStart={event => {
      const touch = event.touches[0];
      start.current = event.touches.length === 1 && touch.clientX < 36 ? touch : null;
    }} onTouchCancel={() => { start.current = null; }} onTouchEnd={onTouchEnd}>
    <Suspense fallback={<button onClick={close}>返回</button>}>
      <Page plugin={plugin} offlineMode={false} page={{ close, session, settings: <EntrySettings id={plugin.id} /> }} />
    </Suspense>
  </section>, document.body);
}

export function ShortcutModal() {
  const { current, editing, setEditing, close, session, sessionKey } = useContext(ShortcutContext);
  if (!current) return null;
  if (current.shortcut_page && !editing) {
    return <ShortcutPage key={sessionKey} plugin={current} close={close} session={session} />;
  }
  return <Modal open centered width={392} footer={null} onCancel={close} className="plugin-shortcut"
    title={<div className="shortcut-title">{current.export_tool.title}
      <Button type="text" icon={!editing && <SettingOutlined />} aria-label={editing ? '完成' : '入口设置'}
        onClick={() => setEditing(!editing)}>{editing && '完成'}</Button>
    </div>}>
    {editing ? <EntrySettings id={current.id} /> : <Suspense fallback={<Spin />}>
      <Page key={sessionKey} plugin={current} offlineMode={false} />
    </Suspense>}
  </Modal>;
}

export function useShortcuts(identity, refreshAvatar) {
  const registry = usePlugins(Boolean(identity));
  const location = useLocation();
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [menu, setMenu] = useState(false);
  const firstTap = useRef();
  const key = 'plugin-entries/' + identity;
  const [saved, setSaved] = useState(null);
  const prefs = React.useMemo(() => saved?.key === key ? saved.value : loadSetting(key, {}) || {}, [key, saved]);
  const available = identity ? registry.plugins.filter(item => item.enabled && item.shortcut) : [];
  const versions = available.map(item => item.id + '@' + item.version).sort().join(',');
  const revision = usePortableSessionRevision();
  const session = React.useMemo(() => ({}), [identity, versions, revision]);
  const current = available.find(item => item.id === location.state?.shortcut);
  const sessionKey = JSON.stringify([identity, versions, revision, current?.id]);
  const shake = React.useMemo(() => Boolean(available.length && window.NeuNative?.hasShakeSensor?.()), [available.length]);
  const level = levels[prefs.level - 1] ? prefs.level : 2;
  const entry = id => prefs[avatar] === id ? avatar : prefs[motion] === id ? motion : sidebar;
  const update = (id, value, strength = level) => {
    const next = { ...prefs, level: strength };
    for (const gesture of [avatar, motion]) {
      if (next[gesture] === id) delete next[gesture];
      if (value === gesture) next[gesture] = id;
    }
    setSaved({ key, value: next });
    saveSetting(key, next);
  };
  const open = (id, settings = false) => {
    if (document.hidden || current) return;
    setMenu(false);
    setEditing(settings);
    navigate(location, { state: { ...location.state, shortcut: id }, preventScrollReset: true });
  };
  const doubleTap = available.find(item => entry(item.id) === avatar);
  const shakeId = shake && available.find(item => entry(item.id) === motion)?.id;
  useEffect(() => {
    firstTap.current = undefined;
    return () => clearTimeout(firstTap.current);
  }, [identity, doubleTap?.id, location.key]);
  useEffect(() => {
    if (!shakeId || current) return undefined;
    const onShake = () => {
      if (!hasOpenDialog()) open(shakeId);
    };
    window.addEventListener('neu-shake', onShake);
    window.NeuNative.setShakeLevel(level);
    return () => {
      window.removeEventListener('neu-shake', onShake);
      window.NeuNative.setShakeLevel(0);
    };
  }, [shakeId, current, level, location.key]);
  const tap = event => {
    event.stopPropagation();
    if (firstTap.current) {
      clearTimeout(firstTap.current);
      firstTap.current = undefined;
      open(doubleTap.id);
    } else {
      firstTap.current = setTimeout(() => {
        firstTap.current = undefined;
        refreshAvatar();
        setMenu(value => !value);
      }, 300);
    }
  };
  const items = available.filter(item => entry(item.id) === sidebar).map(item => ({
    key: 'shortcut/' + item.id, label: item.export_tool.title, icon: <AppstoreOutlined />,
  }));
  return { available, entry, update, open, current, editing, setEditing, session, sessionKey, close: () => navigate(-1),
    items, shake, level, tap: doubleTap && tap, dropdown: doubleTap ? { open: menu, onOpenChange: setMenu } : {} };
}
