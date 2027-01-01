// ES module loaded from the installed package. The QR payload exists only while visible.
export function create({ react: React, antd, icons }, api) {
  const { createElement: h, useEffect, useState } = React;
  const { Button, QRCode, Spin } = antd;

  function Code() {
    const [active, setActive] = useState(!document.hidden);
    const [hidden, setHidden] = useState(false);
    const [request, setRequest] = useState(0);
    const [code, setCode] = useState(null);
    const [notice, setNotice] = useState('');
    const [seconds, setSeconds] = useState(0);

    useEffect(() => {
      let paused = false;
      const suspend = () => {
        setActive(false);
        setCode(null);
      };
      const resume = () => { if (!document.hidden && !paused) setActive(true); };
      const listeners = {
        pagehide: suspend,
        pageshow: resume,
        'neu-native-pause': () => { paused = true; suspend(); },
        'neu-native-companion-change': () => { paused = false; resume(); },
        visibilitychange: () => document.hidden ? suspend() : resume(),
      };
      for (const [type, action] of Object.entries(listeners)) window.addEventListener(type, action);
      return () => {
        for (const [type, action] of Object.entries(listeners)) window.removeEventListener(type, action);
      };
    }, []);

    useEffect(() => {
      if (!active || hidden) return;
      const controller = new AbortController();
      const { signal } = controller;
      let timer;
      let delay = 5000;
      const read = async () => {
        setNotice('');
        const start = performance.now();
        try {
          const { fields, read_at } = await api.request('current', {}, { signal });
          if (signal.aborted || document.hidden) return;
          const raw = Number(fields.expires);
          const expires = raw <= 10000000000 ? raw * 1000 : raw;
          // Use the host clock for absolute timestamps. Deduct the full trip as a safety margin.
          const lifetime = expires > 0 ? expires - read_at : 10000;
          const until = start + Math.min(lifetime, 120000);
          const value = fields.value;
          if (typeof value !== 'string' || !value.trim() || new TextEncoder().encode(value).length > 2200
              || !Number.isFinite(until) || until <= performance.now()) throw new Error('Invalid response');
          delay = 5000;
          setCode(value);
          const tick = () => {
            const remaining = until - performance.now();
            if (remaining <= 0) {
              setCode(null);
              timer = setTimeout(read, expires > 0 ? 500 : 0);
              return;
            }
            setSeconds(Math.ceil(remaining / 1000));
            timer = setTimeout(tick, Math.min(remaining, 1000));
          };
          tick();
        } catch (error) {
          if (signal.aborted) return;
          setCode(null);
          if (error.response?.data?.error_code === 'ACCESS_REQUIRED') {
            setNotice('请重新验证服务器访问密码');
          } else if (error.response?.data?.error_code === 'PLUGIN_AUTH_REQUIRED' || error.response?.status === 401) {
            setNotice('请重新登录学校统一认证后再试');
          } else if (error.response?.status === 403) {
            setNotice('当前账号无权使用校园码，请联系管理员');
          } else if (error.response?.status === 404) {
            setNotice('插件已停用或服务版本过低');
          } else {
            setNotice('暂时无法获取校园码，稍后自动重试');
            timer = setTimeout(read, delay);
            delay = Math.min(delay * 2, 30000);
          }
        }
      };
      read();
      return () => {
        controller.abort();
        clearTimeout(timer);
      };
    }, [active, hidden, request]);

    const toggle = () => {
      setCode(null);
      setNotice('');
      setHidden(!hidden);
    };
    const refresh = () => {
      setCode(null);
      setRequest(index => index + 1);
    };
    const visible = active && !hidden;
    const loading = visible && !code && !notice;
    const status = hidden ? '校园码已隐藏' : notice || (loading ? '正在获取校园码' : '');
    return h('section', { className: 'ecode' },
      h('div', { className: 'ecode-surface' },
        visible && code ? h(QRCode, { type: 'svg', value: code, size: 272, color: '#101828',
          bgColor: '#fff', bordered: false, errorLevel: 'M' }) :
          h('div', { className: 'ecode-status', role: 'status' },
            loading ? h(Spin) : h(icons.EyeOutlined), status)),
      h('div', { className: 'ecode-controls' },
        visible && code && h('div', { className: 'ecode-time', role: 'timer' },
          h('strong', null, seconds), ' 秒后更新'),
        h('div', { className: 'ecode-actions' },
          h(Button, { icon: h(icons.EyeOutlined, { 'aria-hidden': true }), onClick: toggle,
            type: hidden ? 'primary' : 'default' }, hidden ? '显示校园码' : '隐藏'),
          !hidden && h(Button, { icon: h(icons.ReloadOutlined, { 'aria-hidden': true }),
            onClick: refresh, disabled: loading }, '刷新'))));
  }
  return Code;
}
