import { useEffect, useRef, useState } from 'react';
import { message } from 'antd';
import { getUserAvatarCache, requestCacheRefresh, waitForCacheRefreshJob } from '../services/api';
import {
  readBrowserAvatarCache,
  subscribeBrowserAvatarCache,
  writeBrowserAvatarCache,
} from '../resources/BrowserTimetableStore';

const DAY = 86400000;

// A server snapshot is usable immediately. Only a completed school check can
// confirm a manual refresh, including when the file changed under the same token.
const useUserAvatar = identity => {
  const [photo, setPhoto] = useState(null);
  const refresh = useRef(null);

  useEffect(() => {
    if (!identity) return undefined;
    let active = true;
    let current;
    let url;
    let reading = 0;
    let checking;
    let manual = false;
    let timer;
    let due = Infinity;

    const display = next => {
      if (!active || !next?.blob?.size) return false;
      if (Date.parse(next.last_checked_at) < Date.parse(current?.last_checked_at)) return false;
      if (!next.revision || next.revision !== current?.revision) {
        if (url) URL.revokeObjectURL(url);
        url = URL.createObjectURL(next.blob);
        setPhoto({ identity, url });
      }
      current = next;
      return true;
    };

    const resume = () => {
      if (document.hidden) return;
      const remaining = due - Date.now();
      if (remaining <= 0) check();
      else if (timer) {
        clearTimeout(timer);
        timer = setTimeout(resume, Math.min(remaining, 2147483647));
      }
    };
    const schedule = delay => {
      clearTimeout(timer);
      // A disabled cache is checked on access, never in a zero-delay loop.
      const interval = Number.isFinite(delay) ? delay : DAY;
      due = Date.now() + (interval || 60000);
      timer = interval > 0 ? setTimeout(resume, Math.min(interval, 2147483647)) : null;
    };
    const readServer = async revision => {
      const id = ++reading;
      const cached = await getUserAvatarCache(identity, revision);
      if (id !== reading || !display(cached)) return null;
      schedule(cached.fresh_for_ms);
      writeBrowserAvatarCache(identity, cached).catch(() => {});
      return cached;
    };

    const verify = async force => {
      let result = await requestCacheRefresh('avatar', force
        ? { force: true, reason: 'manual' } : { reason: 'page_swr' });
      if (!active) return null;
      if (result?.job_id) {
        result = await waitForCacheRefreshJob(result.job_id, {
          isCurrent: () => active, intervalMs: 750, timeoutMs: 30000,
        });
      }
      if (!active || !['completed', 'fresh'].includes(result?.status)) return null;
      const cached = await readServer(result.revision || 'checked');
      return cached && (!result.revision || cached.revision === result.revision) ? cached : null;
    };
    const check = () => {
      if (!checking) {
        checking = verify(manual).catch(() => null).then(result => {
          checking = null;
          if (active && !result) schedule(0);
          return result;
        });
      }
      return checking;
    };
    refresh.current = async () => {
      if (manual) return;
      manual = true;
      const previous = current?.revision;
      const result = await check();
      manual = false;
      if (!active) return;
      if (!result) message.warning('暂时无法核验头像，已保留当前显示');
      else if (previous && result.revision === previous) message.info('头像已是最新');
      else message.success('头像已更新');
    };

    const readBrowser = async () => {
      const before = current;
      const cached = await readBrowserAvatarCache(identity).catch(() => null);
      if (before === current) display(cached);
    };
    const load = async () => {
      const cached = await readServer().catch(() => null);
      if (active && (cached?.stale || (!cached && reading === 1))) check();
    };
    const onCache = ({ detail }) => {
      if (detail?.resource !== 'avatar' || !detail.changed || checking) return;
      if (detail.revision && detail.revision === current?.revision) return;
      readServer(detail.revision || 'event').catch(() => {});
    };
    const onRecovery = ({ detail }) => {
      if (detail?.current_user === identity) check();
    };

    readBrowser();
    load();
    const unsubscribe = subscribeBrowserAvatarCache(identity, readBrowser);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('neu-cache-event', onCache);
    window.addEventListener('neu-auth-recovered', onRecovery);
    window.addEventListener('neu-avatar-policy', check);
    return () => {
      active = false;
      clearTimeout(timer);
      refresh.current = null;
      if (url) URL.revokeObjectURL(url);
      unsubscribe();
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('neu-cache-event', onCache);
      window.removeEventListener('neu-auth-recovered', onRecovery);
      window.removeEventListener('neu-avatar-policy', check);
    };
  }, [identity]);

  return [identity && photo?.identity === identity ? photo.url : undefined, () => refresh.current?.()];
};

export default useUserAvatar;
