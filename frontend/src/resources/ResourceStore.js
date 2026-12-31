import React, {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
} from 'react';
import {
  getCachedAcademicReport,
  getCachedScores,
  getOfflineAcademicReport,
  getOfflineFestivalActivities,
  getOfflineResearchTraining,
  getOfflineExperimentCourses,
  getCachedSystemMessages,
  getOfflineSystemMessages,
  getOfflineScores,
  getResearchTrainingCache,
  getExperimentCoursesCache,
  getFestivalActivitiesCache,
  requestCacheRefresh,
  waitForCacheRefreshJob,
} from '../services/api';
import { subscribeClientUpdates } from '../services/ClientUpdateScheduler';

const ResourceContext = createContext(null);
const ACTIVE_SYNC_STATES = new Set(['starting', 'queued', 'running']);
const IDENTITY_RETRY_ERRORS = new Set(['identity_changed']);
const IDENTITY_RETRY_DELAY_MS = 250;
const jobErrorMessage = job => {
  if (job.error_kind === 'AcademicReportResponseError') {
    return '培养计划接口未返回有效报告，已保留上次数据，请稍后重试';
  }
  if (job.error_kind === 'AcademicReportIdentityError') {
    return '学校返回的培养计划账号不匹配，已保留上次数据，请重新登录后重试';
  }
  if (job.auth_scope === 'cxcy') return ({
    CXCY_LOGIN_REQUIRED: '创院系统登录已失效，请在创院系统线路中恢复登录',
    CXCY_NETWORK_UNREACHABLE: '创院系统当前线路不可达，请重新检测或切换线路',
    WEBVPN_CAMPUS_NETWORK_BLOCKED: '校园网环境无法使用 WebVPN，请切换创院系统线路',
    CXCY_SERVICE_UNAVAILABLE: '创院系统暂时不可用，已保存的活动仍可查看',
  })[job.error_kind] || job.error || job.error_kind;
  return ({
    UPSTREAM_HTTP_ERROR: '学校接口暂时不可用',
    UPSTREAM_TIMEOUT: '学校查询超时',
    UPSTREAM_UNAVAILABLE: '暂时无法连接学校',
    UPSTREAM_RESPONSE_INVALID: '学校返回的数据不完整',
    ACADEMIC_RESPONSE_REJECTED: '学校暂未提供可用数据',
    SERVICE_RATE_LIMIT: '学校限制了查询频率',
    AUTH_REQUIRED: '教务连接需要恢复，请查看登录状态',
    AUTH_EXPIRED: '教务登录已过期，请查看登录状态',
  })[job.error_kind] || job.error || job.error_kind;
};

export const deriveCachedResourceLoading = ({
  enabled = true, displayedData = null, state = {},
}) => Boolean(
  enabled
  && !displayedData
  && (state.loading !== false || ACTIVE_SYNC_STATES.has(state.syncState)),
);

const definitions = {
  scores: {
    online: getCachedScores,
    offline: getOfflineScores,
    offlineReadable: true,
  },
  'academic-report': {
    online: getCachedAcademicReport,
    offline: getOfflineAcademicReport,
    offlineReadable: true,
  },
  'research-training': {
    online: getResearchTrainingCache,
    offline: getOfflineResearchTraining,
    offlineReadable: true,
  },
  'experiment-courses': {
    online: getExperimentCoursesCache,
    offline: getOfflineExperimentCourses,
    offlineReadable: true,
  },
  'system-messages': {
    online: getCachedSystemMessages,
    offline: getOfflineSystemMessages,
    offlineReadable: true,
  },
  'festival-activities': {
    online: getFestivalActivitiesCache,
    offline: getOfflineFestivalActivities,
    offlineReadable: true,
  },
};

const metadataOf = (payload) => {
  const cache = payload?.cache || {};
  return {
    revision: cache.revision || payload?.revision || '',
    savedAt: cache.saved_at || payload?.saved_at || payload?.last_update || null,
    lastCheckedAt: cache.last_checked_at || payload?.last_checked_at || null,
    lastAttemptAt: cache.last_attempt_at || payload?.last_attempt_at || null,
    isStale: cache.is_stale ?? payload?.is_stale ?? payload?.is_fresh === false,
    dependencyRevisions: cache.dependency_revisions || {},
  };
};

const normalizeEventList = (response) => (
  Array.isArray(response) ? response : response?.events || []
);

const wait = (milliseconds) => new Promise(resolve => setTimeout(resolve, milliseconds));

export const ResourceProvider = ({
  children, offlineMode = false, identity = '', recoveryMode = false,
}) => {
  const [states, setStates] = useState({});
  const statesRef = useRef(states);
  const generationRef = useRef(0);
  const refreshPromisesRef = useRef(new Map());
  const identityRef = useRef({ identity, offlineMode, recoveryMode });

  useEffect(() => {
    const pending = refreshPromisesRef.current;
    return () => {
      generationRef.current += 1;
      pending.clear();
    };
  }, []);

  useEffect(() => {
    statesRef.current = states;
  }, [states]);

  useEffect(() => {
    const previous = identityRef.current;
    if (
      previous.identity === identity
      && previous.offlineMode === offlineMode
      && previous.recoveryMode === recoveryMode
    ) {
      return;
    }
    identityRef.current = { identity, offlineMode, recoveryMode };
    generationRef.current += 1;
    refreshPromisesRef.current.clear();
    setStates({});
  }, [identity, offlineMode, recoveryMode]);

  const mergeState = useCallback((resource, patch) => {
    setStates(previous => ({
      ...previous,
      [resource]: { ...(previous[resource] || {}), ...patch },
    }));
  }, []);

  const publish = useCallback((resource, payload) => {
    const meta = metadataOf(payload);
    mergeState(resource, {
      availableData: payload,
      availableRevision: meta.revision,
      metadata: meta,
      loading: false,
      error: null,
    });
  }, [mergeState]);

  const clear = useCallback((resource) => {
    setStates(previous => {
      const next = { ...previous };
      delete next[resource];
      return next;
    });
  }, []);

  const load = useCallback(async (resource, { quiet = false } = {}) => {
    const definition = definitions[resource];
    if (!definition) throw new Error(`未注册的缓存资源: ${resource}`);
    if (offlineMode && !definition.offlineReadable) {
      throw new Error(`离线模式不支持资源: ${resource}`);
    }

    const generation = generationRef.current;
    const loader = offlineMode ? definition.offline : definition.online;
    if (!loader) throw new Error(`资源没有可用的读取器: ${resource}`);
    if (!quiet) mergeState(resource, { loading: true, error: null });

    try {
      const payload = await loader();
      if (generation !== generationRef.current) return null;
      if (payload?.available === false) {
        setStates(previous => ({
          ...previous,
          [resource]: {
            loading: false,
            error: null,
            cacheMissing: true,
          },
        }));
        return null;
      }
      const meta = metadataOf(payload);
      // A late completion can arrive through the event stream or a focus read,
      // including when the school returned exactly the same data revision.
      const previous = statesRef.current[resource];
      const checked = meta.lastCheckedAt && !meta.isStale && !payload.cache?.last_error_kind
        && Date.parse(meta.lastCheckedAt) > (Date.parse(previous?.metadata?.lastCheckedAt) || 0);
      mergeState(resource, {
        ...(checked && previous?.syncError ? { syncError: null, syncState: 'completed', job: null, retryAt: 0 } : {}),
        availableData: payload,
        availableRevision: meta.revision,
        metadata: meta,
        loading: false,
        error: null,
      });
      return payload;
    } catch (error) {
      if (generation !== generationRef.current) return null;
      const missing = error.response?.status === 404;
      mergeState(resource, {
        loading: false,
        error: missing ? null : error,
        cacheMissing: missing,
      });
      if (!missing && !quiet) throw error;
      return null;
    }
  }, [mergeState, offlineMode]);

  const pollJob = useCallback(async (resource, jobId, generation) => {
    const job = await waitForCacheRefreshJob(jobId, {
      resource,
      // Two three-minute reads plus up to 90s for shared identity recovery.
      timeoutMs: 480000,
      isCurrent: () => generation === generationRef.current,
      onUpdate: update => {
        if (generation === generationRef.current) {
          mergeState(resource, { syncState: update.status, job: update });
        }
      },
    });
    if (generation !== generationRef.current) return null;
    if (!job || ACTIVE_SYNC_STATES.has(job.status)) {
      mergeState(resource, {
        syncState: 'failed',
        syncError: '等待后台同步超时，可稍后重试；后台任务完成后仍会更新缓存',
        loading: false,
      });
      throw new Error('等待后台同步超时，可稍后重试；后台任务完成后仍会更新缓存');
    }

    if (job.status === 'completed') {
      mergeState(resource, { syncState: 'completed', syncError: null, loading: false });
      await load(resource, { quiet: true });
      return job;
    }
    const detail = jobErrorMessage(job) || (
      job.status === 'cancelled' ? '后台同步已取消' : '后台同步失败'
    );
    if (IDENTITY_RETRY_ERRORS.has(detail)) {
      const superseded = new Error(detail);
      superseded.identitySuperseded = true;
      throw superseded;
    }
    mergeState(resource, {
      syncState: job.status,
      job,
      retryAt: job.retry_after_seconds ? Date.now() + job.retry_after_seconds * 1000 : 0,
      syncError: detail,
      loading: false,
    });
    throw new Error(detail);
  }, [load, mergeState]);

  const refresh = useCallback(async (
    resource, { force = false, reason = 'page_swr' } = {},
  ) => {
    if (offlineMode) return { status: 'offline' };
    const existing = refreshPromisesRef.current.get(resource);
    if (existing) return existing;

    const generation = generationRef.current;
    const promise = (async () => {
      mergeState(resource, { syncState: 'starting', syncError: null, job: null, retryAt: 0 });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const result = await requestCacheRefresh(resource, { force, reason });
          if (generation !== generationRef.current) return result;

          mergeState(resource, { syncState: result.status, job: result });
          if (result.status === 'fresh') {
            mergeState(resource, { syncState: 'completed', syncError: null, loading: false });
            await load(resource, { quiet: true });
            return result;
          }
          const jobId = result.job_id || result.id;
          if (!jobId) {
            // Transitional compatibility: a refresh endpoint may return the payload.
            if (result.cache || result.scores || result.categories || result.topics || result.activities) {
              const meta = metadataOf(result);
              mergeState(resource, {
                availableData: result,
                availableRevision: meta.revision,
                metadata: meta,
                syncState: 'completed',
              });
              return result;
            }
            const detail = jobErrorMessage(result) || (
              result.status === 'throttled'
                ? '上次同步未完成，请稍后重试'
                : '后台同步未能启动'
            );
            mergeState(resource, {
              syncState: result.status || 'failed',
              retryAt: result.retry_after_seconds ? Date.now() + result.retry_after_seconds * 1000 : 0,
              syncError: detail,
              loading: false,
            });
            throw new Error(detail);
          }
          return await pollJob(resource, jobId, generation);
        } catch (error) {
          if (
            !error.identitySuperseded
            || attempt > 0
            || generation !== generationRef.current
          ) throw error;
          // A successful same-account re-login intentionally fences the old
          // job.  Retry once against the newly committed identity instead of
          // surfacing the internal fencing reason to the user.
          mergeState(resource, { syncState: 'starting', syncError: null });
          await wait(IDENTITY_RETRY_DELAY_MS);
          if (generation !== generationRef.current) return null;
        }
      }
      return null;
    })()
      .catch(error => {
        if (generation === generationRef.current) {
          mergeState(resource, {
            syncState: 'failed',
            syncError: error.response?.data?.detail || error.message,
            loading: false,
          });
        }
        throw error;
      })
      .finally(() => {
        if (refreshPromisesRef.current.get(resource) === promise) {
          refreshPromisesRef.current.delete(resource);
        }
      });

    refreshPromisesRef.current.set(resource, promise);
    return promise;
  }, [load, mergeState, offlineMode, pollJob]);

  useEffect(() => {
    if (offlineMode || !identity || recoveryMode) return undefined;
    const recovered = event => {
      if (event.detail?.current_user !== identity) return;
      for (const [resource, state] of Object.entries(statesRef.current)) {
        if (!state.syncError || resource === 'festival-activities') continue;
        if (['AUTH_EXPIRED', 'AUTH_REQUIRED', 'UPSTREAM_HTTP_ERROR'].includes(state.job?.error_kind)) {
          refresh(resource, { force: true }).catch(() => {});
        }
      }
    };
    window.addEventListener('neu-auth-recovered', recovered);
    return () => window.removeEventListener('neu-auth-recovered', recovered);
  }, [identity, offlineMode, recoveryMode, refresh]);

  useEffect(() => {
    if (offlineMode || !identity) return undefined;
    let active = true;
    const unsubscribe = subscribeClientUpdates(identity, response => {
      if (!active) return;
      if (response?.auth?.is_logged_in === true) {
        window.dispatchEvent(new CustomEvent('neu-auth-confirmed', { detail: response.auth }));
      }
      const challenge = response?.pending_auth;
      if (challenge) {
        window.dispatchEvent(new CustomEvent('neu-auth-pending', { detail: challenge }));
      }
      const cache = response?.cache || {};
      const events = normalizeEventList(cache);
      const resources = new Set(events
        .map(event => event.resource || event.key?.resource)
        .filter(Boolean));
      if (statesRef.current.scores && events.some(event => event.changed
        && ['score-teachers', 'personal-timetable'].includes(event.resource || event.key?.resource))) {
        resources.add('scores');
      }
      events.forEach(event => {
        window.dispatchEvent(new CustomEvent('neu-cache-event', { detail: event }));
      });
      Promise.all([...resources]
        .filter(resource => definitions[resource])
        .map(resource => load(resource, { quiet: true })))
        .catch(() => {});
    });
    return () => {
      active = false;
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [identity, load, offlineMode]);

  const value = useMemo(() => ({
    states, load, publish, refresh, clear, offlineMode, identity, recoveryMode,
  }), [states, load, publish, refresh, clear, offlineMode, identity, recoveryMode]);

  return (
    <ResourceContext.Provider value={value}>
      {children}
    </ResourceContext.Provider>
  );
};

export const useCachedResource = (resource, { autoRefresh = true, enabled = true } = {}) => {
  const store = useContext(ResourceContext);
  if (!store) throw new Error('useCachedResource 必须在 ResourceProvider 内使用');
  const state = store.states[resource] || {};
  const [displayedData, setDisplayedData] = useState(
    () => enabled ? state.availableData || null : null,
  );
  const [displayedRevision, setDisplayedRevision] = useState(
    () => enabled ? state.availableRevision || '' : '',
  );
  const mountedRef = useRef(false);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  useEffect(() => {
    if (!enabled) return undefined;
    mountedRef.current = true;
    const cachedInMemory = store.states[resource]?.availableData || null;
    if (cachedInMemory) {
      const meta = metadataOf(cachedInMemory);
      setDisplayedData(cachedInMemory);
      setDisplayedRevision(meta.revision);
      if (autoRefresh && !store.offlineMode && meta.isStale) {
        store.refresh(resource).catch(() => {});
      }
    }
    store.load(resource, { quiet: Boolean(cachedInMemory) }).then(payload => {
      if (!mountedRef.current) return;
      if (!payload) {
        if (autoRefresh && !store.offlineMode) {
          store.refresh(resource).catch(() => {});
        }
        return;
      }
      const meta = metadataOf(payload);
      if (!cachedInMemory) {
        setDisplayedData(payload);
        setDisplayedRevision(meta.revision);
      }
      if (autoRefresh && !store.offlineMode && (meta.isStale || !meta.revision)) {
        store.refresh(resource).catch(() => {});
      }
    }).catch(() => {});
    return () => {
      mountedRef.current = false;
    };
  }, [autoRefresh, enabled, resource, store.load, store.offlineMode, store.refresh]);

  useEffect(() => {
    if (!enabled || !state.availableData || displayedData) return;
    setDisplayedData(state.availableData);
    setDisplayedRevision(state.availableRevision || '');
  }, [displayedData, enabled, state.availableData, state.availableRevision]);

  useEffect(() => {
    if (!enabled) return undefined;
    const onFocus = () => {
      store.load(resource, { quiet: true }).then(payload => {
        const meta = metadataOf(payload);
        if (
          autoRefresh
          && !store.offlineMode
          && (!payload || meta.isStale)
        ) {
          store.refresh(resource).catch(() => {});
        }
      }).catch(() => {});
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') onFocus();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [autoRefresh, enabled, resource, store.load, store.offlineMode, store.refresh]);

  const applyData = useCallback((payload) => {
    if (!payload || !enabledRef.current) return;
    const meta = metadataOf(payload);
    setDisplayedData(payload);
    setDisplayedRevision(meta.revision);
  }, []);

  const applyAvailable = useCallback(() => {
    applyData(state.availableData);
  }, [applyData, state.availableData]);

  const refresh = useCallback((options = {}) => (
    store.refresh(resource, { force: true, reason: 'manual', ...options })
  ), [resource, store.refresh]);

  const reloadAndApply = useCallback(async () => {
    const payload = await store.load(resource, { quiet: true });
    if (payload && enabledRef.current) {
      const meta = metadataOf(payload);
      setDisplayedData(payload);
      setDisplayedRevision(meta.revision);
    }
    return payload;
  }, [resource, store.load]);

  const updateData = useCallback((nextOrUpdater) => {
    // Sibling hooks can publish a newer shared snapshot while this hook still
    // holds an older displayed copy. Always derive functional updates from
    // the shared resource first so acknowledgements are not dropped.
    const currentData = store.states[resource]?.availableData || displayedData;
    const next = typeof nextOrUpdater === 'function'
      ? nextOrUpdater(currentData)
      : nextOrUpdater;
    if (!next) return;
    const meta = metadataOf(next);
    setDisplayedData(next);
    setDisplayedRevision(meta.revision);
    store.publish(resource, next);
  }, [displayedData, resource, store.publish, store.states]);

  const clear = useCallback(() => {
    setDisplayedData(null);
    setDisplayedRevision('');
    store.clear(resource);
  }, [resource, store.clear]);

  return {
    data: displayedData,
    displayedRevision,
    availableData: state.availableData || null,
    availableRevision: state.availableRevision || '',
    updateAvailable: Boolean(
      displayedData
      && state.availableRevision
      && displayedRevision
      && state.availableRevision !== displayedRevision
    ),
    metadata: state.metadata || {},
    loading: deriveCachedResourceLoading({ enabled, displayedData, state }),
    error: state.error || null,
    syncState: state.syncState || 'idle',
    syncJob: state.job,
    retryAt: state.retryAt || 0,
    syncError: state.syncError || null,
    refresh,
    applyAvailable,
    applyData,
    reloadAndApply,
    updateData,
    clear,
    reloadCache: () => store.load(resource, { quiet: true }),
  };
};

export const useResourceMemory = (resource) => {
  const store = useContext(ResourceContext);
  if (!store) throw new Error('useResourceMemory 必须在 ResourceProvider 内使用');
  const state = store.states[resource] || {};
  return {
    data: state.availableData || null,
    publish: useCallback(payload => store.publish(resource, payload), [resource, store.publish]),
    clear: useCallback(() => store.clear(resource), [resource, store.clear]),
  };
};

export const useResourceIdentity = () => {
  const store = useContext(ResourceContext);
  if (!store) throw new Error('useResourceIdentity 必须在 ResourceProvider 内使用');
  return store.identity || '';
};

export const useResourceOfflineMode = () => {
  const store = useContext(ResourceContext);
  if (!store) throw new Error('useResourceOfflineMode 必须在 ResourceProvider 内使用');
  return Boolean(store.offlineMode);
};

export const useResourceRecoveryMode = () => {
  const store = useContext(ResourceContext);
  if (!store) throw new Error('useResourceRecoveryMode 必须在 ResourceProvider 内使用');
  return Boolean(store.recoveryMode);
};
