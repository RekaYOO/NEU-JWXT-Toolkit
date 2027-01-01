// Only visual preferences survive the current login. Preview data is scoped to
// the host session and is never presented as live before a fresh response.
const previews = new WeakMap();
const styleKey = 'neu_toolbox:ecode/style';
const guideKey = 'neu_toolbox:ecode/toolbar-seen';
const previewLifetime = 120000;
const identities = {
  1: '本科生', 2: '研究生', 3: '教工', 4: '留学生', 5: '聘用人员', 6: '博士后',
  7: '校友', 8: '劳务派遣', 9: '离退休', 10: '退休返聘', 11: '校外人员',
  12: '部门返聘', 13: '外聘教工', 99: '其他', 412: '成人专科生', 413: '网络专科生',
  422: '成人本科生', 423: '成人本科生', 999: '未知',
};

function selectedStyle() {
  try { return localStorage.getItem(styleKey) === 'official'; } catch { return false; }
}

function clock(date) {
  const two = value => String(value).padStart(2, '0');
  const day = [date.getFullYear(), two(date.getMonth() + 1), two(date.getDate())];
  return day.join('-') + ' ' + [date.getHours(), date.getMinutes(), date.getSeconds()].map(two).join(':');
}

// The campus page shows a reminder within 180 days of its effective cutoff.
function reminder(text) {
  if (!/^\d{4}-\d\d-\d\d$/.test(text)) return '';
  const end = new Date(text + 'T00:00:00');
  end.setDate(end.getDate() - 15);
  return end.getTime() < Date.now() + 180 * 86400000 ? clock(end).slice(0, 10) : '';
}

function previewFor(session) {
  const last = previews.get(session);
  return last && last.keepUntil > performance.now() ? last : null;
}

function forgetPreview(session) {
  clearTimeout(previews.get(session)?.timer);
  previews.delete(session);
}

export function create({ react: React, antd, icons }, api) {
  const { createElement: h, useEffect, useLayoutEffect, useRef, useState } = React;
  const { QRCode, Spin } = antd;
  const glyph = text => h('span', { className: 'ec-glyph', 'aria-hidden': true }, text);

  function Avatar({ enabled }) {
    const [image, setImage] = useState('');
    const [notice, setNotice] = useState('');
    const pending = useRef();
    useLayoutEffect(() => () => pending.current?.abort(), []);
    async function toggle() {
      setNotice('');
      if (image || pending.current) {
        pending.current?.abort();
        pending.current = null;
        setImage('');
        return;
      }
      const controller = new AbortController();
      pending.current = controller;
      setNotice('加载中');
      try {
        const { fields } = await api.request('photo', {}, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!/^data:image\/(?:png|jpe?g|webp);base64,[a-z0-9+/=\s]+$/i.test(fields.image)) throw new Error();
        setImage(fields.image);
        setNotice('');
      } catch {
        if (!controller.signal.aborted) setNotice('重试');
      } finally {
        if (pending.current === controller) pending.current = null;
      }
    }
    return h('button', { type: 'button', className: 'ec-avatar', onClick: toggle, disabled: !enabled,
      'aria-label': image ? '隐藏本人照片' : '显示本人照片', 'aria-pressed': Boolean(image) },
    image ? h('img', { src: image, alt: '本人照片', onError: () => { setImage(''); setNotice('重试'); } }) : glyph(''),
    notice && h('span', { className: 'ec-photo-note' }, notice));
  }

  function Header({ profile, enabled }) {
    const type = String(profile.type);
    const student = ['1', '2', '4', '6', '7', '412', '413', '422', '423'].includes(type);
    return h('header', { className: 'ec-school' },
      h('div', { className: 'ec-brand' }, glyph(''), h('strong', null, '电子校园卡')),
      h('div', { className: 'ec-id' },
        h('div', { className: 'ec-person' }, h(Avatar, { key: String(enabled), enabled }), h('strong', null, identities[type] || '')),
        profile.type != null && h('div', { className: 'ec-profile' },
          h('div', null, '姓名：', profile.name || '—'),
          type !== '7' && h('div', null, student ? '学号：' : '工号：', profile.number || '—'),
          h('div', null, student ? '学院：' : '部门：', profile.unit || '—'))));
  }

  function Code({ page }) {
    const root = useRef();
    const content = useRef();
    // First-generation shortcut hosts remount MainLayout on account change.
    const [session] = useState(() => page?.session || document.querySelector('.main-layout') || {});
    const [official, setOfficial] = useState(selectedStyle);
    const [active, setActive] = useState(!document.hidden);
    const [toolbar, setToolbar] = useState(null);
    const [settings, setSettings] = useState(false);
    const [request, setRequest] = useState(0);
    const [live, setLive] = useState(null);
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(false);
    const [authorized, setAuthorized] = useState(false);
    const [now, setNow] = useState(Date.now);
    const [profile, setProfile] = useState({});
    const [priority, setPriority] = useState('');
    const [cutoff, setCutoff] = useState('');
    const visible = active && !settings;
    const close = page?.close || (() => history.back());

    function clearCard() {
      setLive(null);
      setProfile({});
      setPriority('');
      setCutoff('');
      setAuthorized(false);
      setNotice('');
    }

    useLayoutEffect(() => {
      if (content.current) content.current.scrollTop = 0;
      if (!visible || !official) {
        setToolbar(null);
        return;
      }
      try {
        if (!localStorage.getItem(guideKey)) {
          setToolbar('guide');
          localStorage.setItem(guideKey, '1');
        }
      } catch { setToolbar('guide'); }
    }, [official, visible]);

    useEffect(() => {
      if (toolbar !== 'guide' && toolbar !== 'open') return;
      const timer = setTimeout(() => setToolbar(null), 4000);
      return () => clearTimeout(timer);
    }, [toolbar]);

    // Both hosts handle an edge swipe. Suppress the browser's second history
    // navigation only for that gesture. Older hosts need the close action here.
    useLayoutEffect(() => {
      const view = root.current;
      const frame = page ? null : view.closest('.plugin-shortcut');
      frame?.setAttribute('data-ec-page', '');
      let start;
      const down = event => {
        const point = event.touches[0];
        start = event.touches.length === 1 && point.clientX < 36 ? point : null;
      };
      const swiping = (point, distance) => start && point &&
        point.clientX - start.clientX > Math.max(distance, Math.abs(point.clientY - start.clientY) * 2);
      const move = event => {
        if (event.cancelable && swiping(event.touches[0], 6)) event.preventDefault();
      };
      const up = event => {
        if (frame && swiping(event.changedTouches[0], 64)) close();
        start = null;
      };
      view.addEventListener('touchstart', down, { passive: true });
      view.addEventListener('touchmove', move, { passive: false });
      view.addEventListener('touchend', up);
      return () => {
        frame?.removeAttribute('data-ec-page');
        view.removeEventListener('touchstart', down);
        view.removeEventListener('touchmove', move);
        view.removeEventListener('touchend', up);
      };
    }, []);

    useEffect(() => {
      let paused = false;
      const suspend = () => {
        setActive(false);
        clearCard();
      };
      const resume = () => { if (!document.hidden && !paused) setActive(true); };
      const listeners = {
        pagehide: suspend, pageshow: resume,
        'neu-native-pause': () => { paused = true; suspend(); },
        'neu-native-companion-change': () => { paused = false; resume(); },
        visibilitychange: () => document.hidden ? suspend() : resume(),
      };
      for (const [type, action] of Object.entries(listeners)) window.addEventListener(type, action);
      return () => {
        for (const [type, action] of Object.entries(listeners)) window.removeEventListener(type, action);
      };
    }, []);

    useLayoutEffect(() => {
      if (!visible) return;
      const controller = new AbortController();
      const { signal } = controller;
      let timer;
      let delay = 5000;
      const read = async () => {
        setNotice('');
        setBusy(true);
        const start = performance.now();
        try {
          const { fields, read_at } = await api.request('current', {}, { signal });
          if (signal.aborted || document.hidden) return;
          const raw = Number(fields.expires);
          const expires = raw <= 10000000000 ? raw * 1000 : raw;
          const lifetime = expires > 0 ? expires - read_at : 10000;
          const until = start + Math.min(lifetime, 120000);
          const value = fields.value;
          if (typeof value !== 'string' || !value.trim() || new TextEncoder().encode(value).length > 2200
              || !Number.isFinite(until) || until <= performance.now()) throw new Error('Invalid response');
          delay = 5000;
          const item = { value, until, keepUntil: until + previewLifetime };
          forgetPreview(session);
          item.timer = setTimeout(() => previews.delete(session), item.keepUntil - performance.now());
          previews.set(session, item);
          setLive(item);
          setAuthorized(true);
          setNow(Date.now());
          timer = setTimeout(() => {
            setLive(null);
            timer = setTimeout(read, expires > 0 ? 500 : 0);
          }, until - performance.now());
        } catch (error) {
          if (signal.aborted) return;
          const status = error.response?.status;
          const reason = error.response?.data?.error_code;
          if ([401, 403, 404].includes(status)) {
            forgetPreview(session);
            clearCard();
            if (reason === 'ACCESS_REQUIRED') setNotice('请重新验证服务器访问密码');
            else if (reason === 'PLUGIN_AUTH_REQUIRED' || status === 401) setNotice('请重新登录学校统一认证后再试');
            else if (status === 403) setNotice('当前账号无权使用校园码，请联系管理员');
            else setNotice('插件已停用或服务版本过低');
          } else {
            setLive(null);
            setNotice('暂时无法获取校园码，稍后自动重试');
            timer = setTimeout(read, delay);
            delay = Math.min(delay * 2, 30000);
          }
        } finally {
          if (!signal.aborted) setBusy(false);
        }
      };
      read();
      return () => { controller.abort(); clearTimeout(timer); };
    }, [visible, request, session]);

    useEffect(() => {
      if (!visible) return;
      const id = setInterval(() => setNow(Date.now()), 1000);
      return () => clearInterval(id);
    }, [visible]);

    useLayoutEffect(() => {
      if (!visible || !official || !authorized) return;
      const controller = new AbortController();
      const { signal } = controller;
      const load = async (operation, use) => {
        try {
          const { fields } = await api.request(operation, {}, { signal });
          if (!signal.aborted) use(fields);
        } catch { /* Optional metadata never blocks the live code. */ }
      };
      load('profile', setProfile);
      load('priority', fields => setPriority(/^#[0-9a-f]{6}$/i.test(fields.color) ? fields.color : ''));
      load('validity', fields => setCutoff(reminder(fields.date)));
      return () => controller.abort();
    }, [visible, official, authorized]);

    const changeMode = value => {
      setToolbar(null);
      setOfficial(value === 'official');
      try { localStorage.setItem(styleKey, value); } catch { /* The style still applies to this page. */ }
    };
    const toggleToolbar = event => {
      if (official && !event.target.closest('button')) setToolbar(current => current ? null : 'open');
    };
    const refresh = () => {
      if (busy) return;
      setLive(null);
      setNotice('');
      setRequest(index => index + 1);
    };
    const configure = () => {
      clearCard();
      if (page) {
        setSettings(!settings);
        return;
      }
      root.current.closest('.plugin-shortcut')?.querySelector('.shortcut-title button')?.click();
    };
    const seconds = live ? Math.max(0, Math.ceil((live.until - performance.now()) / 1000)) : 0;
    const current = visible && seconds > 0;
    const preview = visible && !current && previewFor(session);
    const color = official ? priority || '#949494' : '#102445';
    const expired = preview && performance.now() >= preview.until;
    const label = (expired ? '已过期，' : '') + (notice || '正在更新');
    const code = h('button', { type: 'button', className: 'ec-code' + (preview ? ' ec-preview' : ''),
      'aria-label': '点击刷新校园码', onClick: refresh, disabled: busy },
      (current || preview) && h(QRCode, { type: 'svg', value: (current ? live : preview).value,
        style: preview ? { filter: 'blur(4px) grayscale(1)', opacity: 0.14 } : undefined,
        size: 272, color, bgColor: '#fff', bordered: false, errorLevel: official ? 'H' : 'M' }),
      current && official && h('span', { className: 'ec-badge', style: { backgroundColor: color } }, glyph('')),
      !current && h('span', { className: 'ec-status', role: 'status' },
        notice ? h(icons.ReloadOutlined) : h(Spin), label));

    const simple = h('main', { className: 'ec-simple' },
      h('div', { className: 'ec-ticket' },
        h('div', { className: 'ec-logo', 'aria-label': '东北大学校园码' }, glyph(''), h('strong', null, '校园码')),
        code,
        h('button', { type: 'button', className: 'ec-count', onClick: refresh, disabled: !current,
          'aria-label': '刷新校园码' }, current && h(React.Fragment, null, h(icons.ReloadOutlined),
          h('span', { role: 'timer' }, h('b', null, seconds), ' 秒后刷新')))));
    const school = h('div', { className: 'ec-official' },
      h(Header, { profile: authorized ? profile : {}, enabled: authorized }),
      h('main', { className: 'ec-card' },
        h('div', { className: 'ec-caption' }, glyph(''), '码通'),
        h('div', { className: 'ec-official-code' }, code,
          h('time', { style: { color } }, current && clock(new Date(now)))),
        cutoff && h('div', { className: 'ec-expiry' }, '虚拟卡有效期至：', h('span', { style: { color } }, cutoff)),
        h('div', { className: 'ec-banner', role: 'img', 'aria-label': 'e码通助力校园智慧生活' })));
    const controls = h('nav', {
      className: 'ec-tools' + (official && !toolbar ? ' ec-retracted' : ''), 'aria-label': '校园码操作',
      onFocus: event => { if (official && event.target.matches(':focus-visible')) setToolbar('keyboard'); },
      onBlur: event => {
        if (toolbar === 'keyboard' && !event.currentTarget.contains(event.relatedTarget)) setToolbar(null);
      },
    },
      toolbar === 'guide' && h('span', { className: 'ec-guide', role: 'status' }, '轻点空白处，显示或收起工具栏'),
      h('button', { type: 'button', className: 'ec-action ec-back', onClick: close, 'aria-label': '返回' }),
      h('div', { className: 'ec-switch', role: 'group', 'aria-label': '显示方式' },
        h('button', { type: 'button', 'aria-pressed': !official, onClick: () => changeMode('simple') }, '简洁'),
        h('button', { type: 'button', 'aria-pressed': official, onClick: () => changeMode('official') }, '官方')),
      h('button', { type: 'button', className: 'ec-action ec-gear', onClick: configure, 'aria-label': '入口设置' }, '⚙︎'));
    return h('div', { ref: root, className: 'ecode' + (official && !settings ? ' ec-school-mode' : '') },
      settings ? h('section', { className: 'ec-settings' }, h('div', { className: 'ec-simple-title' },
        h('button', { type: 'button', className: 'ec-action ec-back', 'aria-label': '返回校园码', onClick: configure }), '入口设置'), page.settings)
        : h(React.Fragment, null,
          h('div', { className: 'ec-content', ref: content, onClick: toggleToolbar }, active && (official ? school : simple)),
          controls));
  }
  return Code;
}
