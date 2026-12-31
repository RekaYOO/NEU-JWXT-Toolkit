import { useEffect, useMemo, useRef, useState } from 'react';
import { getJwxkStatus, getJwxkWeightBudget, searchJwxkCourses } from '../services/api';

export function selectionStatusFailure(error) {
  const timedOut = ['ECONNABORTED', 'ETIMEDOUT'].includes(error?.code);
  const transient = timedOut || error?.code === 'ERR_NETWORK' || error?.response?.status >= 500;
  return {
    service_authenticated: false, authenticated: false, service_auth_state: 'service_unavailable',
    retry_after_seconds: transient ? 3 : 0,
    error_code: timedOut ? 'JWXK_STATUS_TIMEOUT' : 'JWXK_STATUS_FAILED',
    message: timedOut ? '选课系统状态核验超时，请稍后重试或切换线路。' : '选课连接中断，请重新检查。',
  };
}

function selectionRetryDelay(status) {
  if (status?.service_authenticated || !['login_required', 'service_unavailable', 'network_unreachable'].includes(status?.service_auth_state)) return 0;
  // 旧服务端未给出复查时间，只对可恢复的会话错误补做只读检测。
  if (status.retry_after_seconds == null && status.can_relogin && ['SERVICE_AUTH_REQUIRED', 'SERVICE_NOT_SENT'].includes(status.error_code)) return 2;
  return Number(status.retry_after_seconds) || 0;
}

// 仅在当前页面复查账号和轮次。密码、限流与短信验证由后端统一判断。
export function useSelectionRecovery(status, busy, setStatus, serviceLogin) {
  const delay = selectionRetryDelay(status);
  useEffect(() => {
    if (delay <= 0 || busy) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    let timer;
    let attempts = 0;
    const schedule = seconds => {
      timer = setTimeout(check, Math.max(seconds, 2 ** (attempts + 1)) * 1000);
    };
    const check = async () => {
      if (signal.aborted) return;
      if (document.hidden) {
        document.addEventListener('visibilitychange', check, { once: true });
        return;
      }
      attempts += 1;
      let next;
      try {
        next = await getJwxkStatus({ signal, skipAuthRedirect: true });
      } catch (error) {
        if (signal.aborted) return;
        next = { ...status, ...selectionStatusFailure(error) };
      }
      if (signal.aborted) return;
      const nextDelay = selectionRetryDelay(next);
      if (nextDelay > 0 && attempts < 3) {
        schedule(nextDelay);
        return;
      }
      setStatus(previous => previous === status ? {
        ...next, retry_after_seconds: 0,
        batches: next.service_authenticated ? next.batches : previous.batches || [],
      } : previous);
      if (next.service_auth_state === 'interaction_required') serviceLogin.current?.continuePending?.();
    };
    schedule(delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
      document.removeEventListener('visibilitychange', check);
    };
  }, [status, delay, busy, setStatus, serviceLogin]);
  return delay > 0 ? { ...status, service_auth_state: 'checking', message: status.error_code === 'SERVICE_RATE_LIMIT'
    ? '学校限制了请求频率，稍后自动复查' : '正在恢复选课连接…' } : status;
}

// 只观察此视图实际展示的内容。稳定的行标识避免任务进度更新反复重建观察器。
export function useSelectionVisibility(ref, scope, rows = '', rootMargin = '48px 0px') {
  const [visible, setVisible] = useState(null);
  useEffect(() => {
    const root = ref.current;
    if (!root || !scope) {
      setVisible(null);
      return undefined;
    }
    const targets = rows ? root.querySelectorAll('[data-market-class]') : [root];
    const active = new Set();
    const publish = () => {
      if (document.hidden || !active.size) setVisible(null);
      else setVisible({ scope, active: new Set(active) });
    };
    let disposed = false;
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      if (disposed) return;
      for (const { target, isIntersecting } of entries) {
        const id = target.dataset.marketClass;
        if (isIntersecting) active.add(id);
        else active.delete(id);
      }
      publish();
    }, { rootMargin });
    for (const target of targets) {
      if (observer) observer.observe(target);
      else active.add(target.dataset.marketClass);
    }
    if (!observer) publish();
    document.addEventListener('visibilitychange', publish);
    return () => {
      disposed = true;
      observer?.disconnect();
      document.removeEventListener('visibilitychange', publish);
    };
  }, [ref, scope, rows, rootMargin]);
  return scope && visible?.scope === scope ? visible.active : null;
}

export function selectionTime(value) {
  const timestamp = String(value).replace(' ', 'T');
  return new Date(/(Z|[+-]\d{2}:\d{2})$/i.test(timestamp) ? timestamp : timestamp + '+08:00');
}

export const retryDelay = error => Math.max(60000, Number(error?.response?.data?.retry_after_seconds) * 1000 || 0);

// 校时只决定何时重新读取轮次。是否已经开放始终取学校返回的状态。
export function useRoundTransition(batch, status, visible, setStatus) {
  // 同学期的原投权轮次可能先截止。所有相关轮次共用一个定时器。
  const officialTime = Number(status?.official_time);
  const checkAt = useMemo(() => {
    if (!batch || !(officialTime > 0)) return null;
    let next = Infinity;
    for (const row of status.batches) {
      if (row.term_code !== batch.term_code) continue;
      const boundary = row.state === 'not_started' ? row.begin_time : row.state === 'active' && row.end_time;
      if (!boundary) continue;
      const time = selectionTime(boundary).getTime();
      if (time < next) next = time;
    }
    return Number.isFinite(next) && Date.now() + Math.max(0, next - officialTime) + 1000;
  }, [batch, status, officialTime]);
  useEffect(() => {
    if (!visible || !checkAt) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    let timer;
    const check = async () => {
      if (document.hidden || signal.aborted) return;
      try {
        const next = await getJwxkStatus({ signal, skipAuthRedirect: true });
        if (signal.aborted) return;
        if (next.batches?.some(row => row.code === batch.code) && next.official_time > officialTime) {
          setStatus(next);
        } else {
          timer = setTimeout(check, 60000);
        }
      } catch (error) {
        if (!signal.aborted) timer = setTimeout(check, retryDelay(error));
      }
    };
    timer = setTimeout(check, Math.min(2147483647, Math.max(0, checkAt - Date.now())));
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [visible, batch, checkAt, officialTime, setStatus]);
}

// 前台人数与预算只用于展示，不写入方案或改变后台任务的调度。
export function useSelectionLive(batch, refresh, candidates) {
  const [snapshot, setSnapshot] = useState(null);
  const cooldown = useRef(0);
  const batchCode = batch?.state === 'active' ? batch.code : '';
  const query = candidates && JSON.stringify([...new Set(candidates.filter(row => row.course_code && row.teaching_class_type)
    .map(row => row.teaching_class_type + ':' + row.course_code))]);
  useEffect(() => {
    if (!batchCode || query === '[]') {
      setSnapshot(null);
      return undefined;
    }
    const keys = query && JSON.parse(query);
    const controller = new AbortController();
    const { signal } = controller;
    const config = { signal, skipAuthRedirect: true };
    let timer, offset = 0;
    const update = async () => {
      if (document.hidden || signal.aborted) return;
      let delay = 15000;
      try {
        if (keys) {
          // 同课号的多个班一次读取，大组分批轮换。
          const rows = [];
          const requested = new Set();
          for (let i = 0; i < Math.min(5, keys.length); i++) {
            if (document.hidden || signal.aborted) return;
            const key = keys[offset++ % keys.length];
            const split = key.indexOf(':');
            const keyword = key.slice(split + 1);
            requested.add(keyword);
            const result = await searchJwxkCourses({ batch_code: batchCode, teaching_class_type: key.slice(0, split),
              keyword, page_size: 50, page_number: 1 }, config);
            for (const row of result.courses) {
              if (row.course_code === keyword) rows.push([row.class_id, { ...row, checked: Date.now() }]);
            }
          }
          const data = Object.fromEntries(rows);
          if (!signal.aborted) setSnapshot(previous => {
            // 查不到的教学班不能把上一次人数继续标成当前值。
            const other = previous?.batchCode === batchCode ? Object.entries(previous.data)
              .filter(([, row]) => !requested.has(row.course_code)) : [];
            return { batchCode, data: { ...Object.fromEntries(other), ...data } };
          });
          delay = 5000;
        } else {
          const data = await getJwxkWeightBudget(batchCode, config);
          if (!signal.aborted) setSnapshot({ batchCode, data, refresh });
        }
      } catch (error) {
        if (signal.aborted) return;
        setSnapshot(null);
        delay = retryDelay(error);
        cooldown.current = Date.now() + delay;
      } finally {
        if (!signal.aborted) timer = setTimeout(update, delay);
      }
    };
    timer = setTimeout(update, Math.max(180, cooldown.current - Date.now()));
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [batchCode, query, refresh]);
  if (!batchCode || snapshot?.batchCode !== batchCode || query === '[]' || !query && snapshot.refresh !== refresh) return null;
  return snapshot.data;
}
