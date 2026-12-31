/* E 码通接口参考 https://github.com/acdc-awa/NEU-Ecode
MIT License

Copyright (c) 2026 Haoxuan Zhou

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

const messages = {
  login: '请重新使用直连方式登录工具箱，再打开 E 码通。',
  limited: '学校限制了请求频率，请稍后刷新。',
  unsupported: '请在支持 E 码通的本地单用户版中打开。',
  unavailable: '暂时无法获取校园码，请稍后刷新。',
  expired: '校园码已过期，请刷新。',
  offline: '网络已断开，恢复连接后自动刷新。',
};

export function create(sdk, api) {
  const { createElement: h, useEffect, useState } = sdk.react;
  const { Button, QRCode, Spin } = sdk.antd;
  const { EyeOutlined, ReloadOutlined } = sdk.icons;

  function Code() {
    const [display, setDisplay] = useState({ status: 'loading' });
    const [hidden, setHidden] = useState(false);
    const [revision, setRevision] = useState(0);

    useEffect(() => {
      let controller;
      let timer;
      function stop() {
        clearTimeout(timer);
        controller?.abort();
      }
      function suspend() {
        stop();
        setDisplay({ status: navigator.onLine ? 'loading' : 'offline' });
      }
      async function refresh(retryExpired) {
        suspend();
        if (document.hidden || !navigator.onLine || hidden) return;
        controller = new AbortController();
        const { signal } = controller;
        const started = Date.now();
        try {
          const result = await api.request('current', {}, { signal });
          if (signal.aborted || document.hidden) return;
          // 扣掉请求耗时。页面休眠后使用实际经过时间重新计算，避免倒计时漂移。
          const deadline = started + result.refresh_ms;
          if (result.status === 'expired' || (result.status === 'ready' && deadline <= Date.now())) {
            if (retryExpired) timer = setTimeout(() => refresh(false), 1000);
            else setDisplay({ status: 'expired' });
            return;
          }
          if (result.status !== 'ready' || !result.value || !Number.isFinite(deadline)) {
            setDisplay({ status: messages[result.status] ? result.status : 'unavailable' });
            return;
          }
          function tick() {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
              suspend();
              timer = setTimeout(() => refresh(true), 500);
              return;
            }
            setDisplay({ status: 'ready', value: result.value, seconds: Math.ceil(remaining / 1000) });
            timer = setTimeout(tick, Math.min(remaining, 1000));
          }
          tick();
        } catch {
          if (!signal.aborted) setDisplay({ status: 'unavailable' });
        }
      }
      if (hidden) return;
      const resume = () => refresh(true);
      document.addEventListener('visibilitychange', resume);
      window.addEventListener('pagehide', suspend);
      window.addEventListener('pageshow', resume);
      window.addEventListener('offline', suspend);
      window.addEventListener('online', resume);
      resume();
      return () => {
        stop();
        document.removeEventListener('visibilitychange', resume);
        window.removeEventListener('pagehide', suspend);
        window.removeEventListener('pageshow', resume);
        window.removeEventListener('offline', suspend);
        window.removeEventListener('online', resume);
      };
    }, [hidden, revision]);

    const ready = !hidden && display.status === 'ready';
    const loading = display.status === 'loading';
    let content;
    if (hidden) {
      content = h('button', { type: 'button', className: 'ecode-toggle', onClick: () => setHidden(false) },
        h(EyeOutlined), '点击出示校园码');
    } else if (ready) {
      content = h('button', {
        type: 'button', className: 'ecode-toggle', 'aria-label': '隐藏校园码',
        onClick: () => { setDisplay({ status: 'loading' }); setHidden(true); },
      }, h(QRCode, {
        type: 'svg', value: display.value, color: '#000', bgColor: '#fff', bordered: false,
        style: { width: '100%', height: '100%', padding: '14%' },
      }));
    } else {
      content = h('div', { role: 'status', className: 'ecode-notice' },
        loading ? h(Spin, { 'aria-label': '正在获取校园码' }) : messages[display.status]);
    }
    return h('section', { className: 'ecode-card', 'aria-label': 'E 码通' },
      h('header', null, h('h2', null, 'E 码通'),
        !hidden && h(Button, { type: 'link', icon: h(ReloadOutlined), disabled: loading || display.status === 'offline',
          onClick: () => setRevision(n => n + 1) }, '刷新')),
      h('div', { className: 'ecode-panel' }, content),
      h('footer', null, ready && h('span', null, '轻触隐藏 · ', display.seconds, ' 秒后刷新'),
        hidden && '校园码已隐藏'));
  }
  return Code;
}
