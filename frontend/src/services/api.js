import axios from 'axios';
import { isManualLogoutActive } from '../utils/authSessionPolicy';
import { isNativeShell, nativeAxiosAdapter, saveNativeFile } from './nativeBridge';

const API_BASE_URL = process.env.REACT_APP_API_URL || '';  // 默认使用相对路径，支持同源部署
const OFFLINE_SESSION_KEY = 'neu_offline_mode';

const api = axios.create({
  baseURL: API_BASE_URL,
  ...(process.env.REACT_APP_DEMO === 'true'
    ? { adapter: config => import('../demo/adapter.mjs').then(({ demoAdapter }) => demoAdapter(config)) }
    : isNativeShell() ? { adapter: nativeAxiosAdapter } : {}),
  timeout: 30000,  // 30秒超时，避免快速切换页面时请求超时
  headers: {
    'Content-Type': 'application/json',
  },
});

export const downloadLog = async (category, date) => {
  const response = await api.get(`/api/logs/download/${encodeURIComponent(category)}/${encodeURIComponent(date)}`, {
    responseType: 'blob',
    nativeDownload: true,
  });
  return response.data;
};

export const getPlugins = async () => (await api.get('/api/plugins', { params: { host_api: 2 }, skipAuthRedirect: true })).data;
export const getPluginCatalog = async () => (await api.get('/api/plugins/catalog', { skipAuthRedirect: true, timeout: 50000 })).data;
export const changePlugin = async (id, action, version) => (await api.post(
  `/api/plugins/${encodeURIComponent(id)}/${encodeURIComponent(action)}`,
  { version: version || '' }, { params: { host_api: 2 }, skipAuthRedirect: true, timeout: 110000 },
)).data;
export const callPluginBackend = async (id, operation, input, { offline = false, signal } = {}) => (await api.post(
  `/api/${offline ? 'offline/' : ''}plugins/${encodeURIComponent(id)}/business/${encodeURIComponent(operation)}`, input || {},
  { signal },
)).data;

const authRecoveryPromises = new Map();
const serviceRecoveryUrls = {
  jwxk: '/api/course-selection/jwxk/status',
  cxcy: '/api/export/festival-activities/status',
};
const singleFlightRequests = new Map();
const cacheJobWatchers = new Map();
let clientBootstrapSnapshot = null;
// Incremented whenever a foreground login commits a new session. A request
// that started recovery against an older session must not emit stale auth UI.
let authSessionGeneration = 0;

api.interceptors.request.use(config => {
  config._authSessionGeneration = authSessionGeneration;
  return config;
});

export const markAuthSessionAuthenticated = () => {
  authSessionGeneration += 1;
  clientBootstrapSnapshot = null;
  authRecoveryPromises.clear();
  return authSessionGeneration;
};

const isPrimaryLoginRequired = status => status?.is_logged_in === false
  && (!status.recovery?.status || ['idle', 'manual_required', 'credentials_invalid'].includes(status.recovery.status));

const readOnlyPostRoutes = new Set([
  '/api/course-outlines/search', '/api/course-outlines/detail/overview', '/api/course-outlines/detail/sections',
  '/api/course-outlines/attachments/download', '/api/course-outlines/metadata/read', '/api/scores/details/query',
  '/api/timetable/context', '/api/timetable/targets/search', '/api/timetable/targets/filter-options',
  '/api/timetable/schedule', '/api/timetable/rooms/official-availability', '/api/timetable/rooms/availability',
  '/api/schedule/conflicts/check', '/api/course-selection/jwxk/courses/search', '/api/course-selection/jwxk/selected',
  '/api/course-selection/jwxk/weights/budget', '/api/course-selection/jwxk/schedule',
  '/api/course-selection/jwxk/catalog/search', '/api/course-selection/jwxk/catalog/detail',
  '/api/course-selection/jwxk/catalog/filter-options', '/api/course-selection/jwxk/catalog/eligibility',
]);

const replayableAuthRequest = config => config?.authRecoveryRetry !== false
  && (['get', 'head'].includes(config?.method?.toLowerCase()) || readOnlyPostRoutes.has(config?.url));

const singleFlight = (key, factory) => {
  if (!singleFlightRequests.has(key)) {
    singleFlightRequests.set(
      key,
      Promise.resolve().then(factory).finally(() => singleFlightRequests.delete(key)),
    );
  }
  return singleFlightRequests.get(key);
};

const takeBootstrapResource = (key) => {
  const value = clientBootstrapSnapshot?.[key] || null;
  if (clientBootstrapSnapshot && value !== null) {
    clientBootstrapSnapshot = { ...clientBootstrapSnapshot, [key]: null };
  }
  return value;
};

const trySilentAuthRecovery = async (scope = 'primary', wait = true) => {
  if (!wait) {
    const { data } = await api.get(serviceRecoveryUrls[scope] || '/api/status', { skipAuthRedirect: true });
    return { status: data || {} };
  }
  if (!authRecoveryPromises.has(scope)) {
    const statusUrl = serviceRecoveryUrls[scope] || '/api/status';
    const recovery = (async () => {
      const deadline = Date.now() + 65000;
      let latest = {};
      while (Date.now() < deadline) {
        const response = await api.get(statusUrl, {
          skipAuthRedirect: true,
        });
        latest = response.data || {};
        const recovered = Boolean(
          serviceRecoveryUrls[scope]
            ? latest?.service_authenticated
            : latest?.is_logged_in
        );
        if (recovered) return { recovered: true, status: latest };
        const recoveryState = latest?.recovery?.status;
        if (!recoveryState || !['recovering', 'retry_wait'].includes(recoveryState)) {
          return { recovered: false, status: latest };
        }
        const retryAfter = Number(latest?.recovery?.retry_after_seconds || 0);
        await new Promise(resolve => setTimeout(resolve, Math.min(1500, Math.max(300, retryAfter * 1000))));
      }
      return { recovered: false, status: latest };
    })()
      .catch(() => ({ recovered: false, status: {} }))
      .finally(() => {
        if (authRecoveryPromises.get(scope) === recovery) authRecoveryPromises.delete(scope);
      });
    authRecoveryPromises.set(scope, recovery);
  }
  return authRecoveryPromises.get(scope);
};

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const pending = error.response?.data?.pending_auth;
    if (pending?.required && ['evaluation', 'cas'].includes(pending.target_service) && !isManualLogoutActive()
      && !error.config?.signal?.aborted
      && (error.config?._authSessionGeneration ?? authSessionGeneration) === authSessionGeneration) {
      window.dispatchEvent(new CustomEvent('neu-auth-pending', { detail: pending }));
    }
    // Go 用 503 表达子服务故障。仅对选课只读请求的会话错误复查账号，普通上游错误直接交给页面。
    const selectionReadNeedsAuth = error.response?.status === 503
      && error.config?.authRecoveryScope === 'jwxk' && readOnlyPostRoutes.has(error.config.url)
      && !error.config._silentAuthRecoveryRetried && replayableAuthRequest(error.config)
      && ['SERVICE_AUTH_REQUIRED', 'SERVICE_NOT_SENT', 'SERVICE_RECOVERY_PENDING', 'SERVICE_INTERACTION_REQUIRED'].includes(error.response.data?.error_code);
    if (error.response?.status === 401 || selectionReadNeedsAuth) {
      if ((error.response?.data?.error_code || error.response?.data?.code) === 'ACCESS_REQUIRED') {
        window.dispatchEvent(new CustomEvent('neu-access-required'));
      } else if (
        sessionStorage.getItem(OFFLINE_SESSION_KEY) !== '1'
        && error.config?.url !== '/api/status'
        && error.config?.url !== '/api/logout'
        && !isManualLogoutActive()
        && !error.config?.skipAuthRedirect
        && (error.config?._authSessionGeneration ?? authSessionGeneration) === authSessionGeneration
        && !error.config?.signal?.aborted
        && !error.config?.url?.startsWith('/api/access/')
        && !error.config?.url?.startsWith('/api/offline/')
      ) {
        const requestGeneration = authSessionGeneration;
        const recoveryScope = error.response?.data?.auth_scope || error.config?.authRecoveryScope || 'primary';
        const serviceScoped = Boolean(serviceRecoveryUrls[recoveryScope]);
        const mayReplay = !error.config?._silentAuthRecoveryRetried && replayableAuthRequest(error.config);
        const recovery = await trySilentAuthRecovery(recoveryScope, mayReplay).catch(() => ({ status: {} }));
        if (requestGeneration === authSessionGeneration && !isManualLogoutActive() && !error.config?.signal?.aborted) {
          if (!serviceScoped && recovery.status.is_logged_in === true) {
            window.dispatchEvent(new CustomEvent('neu-auth-confirmed', { detail: recovery.status }));
          }
          if (recoveryScope === 'jwxk' && recovery.status?.service_auth_state) {
            window.dispatchEvent(new CustomEvent('neu-jwxk-connection-status', { detail: recovery.status }));
          }
          if (recoveryScope === 'cxcy' && recovery.status?.service_auth_state) {
            window.dispatchEvent(new CustomEvent('neu-cxcy-connection-status', { detail: recovery.status }));
          }
          if (mayReplay && recovery.recovered) {
            return api.request({
              ...error.config,
              _silentAuthRecoveryRetried: true,
            });
          }
          if (!serviceScoped && isWebVPNCampusNetworkBlocked(recovery.status)) {
            window.dispatchEvent(new CustomEvent('neu-webvpn-campus-blocked', {
              detail: recovery.status,
            }));
          } else if (recovery.status?.recovery?.status === 'interaction_required') {
            window.dispatchEvent(new CustomEvent('neu-auth-pending', {
              detail: recovery.status.pending_auth || {},
            }));
          } else if (!serviceScoped && isPrimaryLoginRequired(recovery.status)) {
            window.dispatchEvent(new CustomEvent('neu-auth-required', { detail: recovery.status }));
          }
        }
      }
    }
    const detail = error.response?.data?.detail;
    if (typeof detail === 'string' && detail.trim()) error.message = detail;
    else if (detail?.message) error.message = detail.message;
    else if (Array.isArray(detail) && detail.length) {
      const messages = detail.map(item => {
        if (typeof item === 'string') return item;
        const location = Array.isArray(item?.loc) ? item.loc.filter(Boolean).join('.') : '';
        const message = String(item?.msg || item?.message || '').trim();
        return location && message ? `${location}: ${message}` : message;
      }).filter(Boolean);
      if (messages.length) error.message = messages.join('；');
    }
    return Promise.reject(error);
  }
);

export const getHealth = async () => {
  const response = await api.get('/api/health');
  return response.data;
};

export const getAccessStatus = async () => {
  const response = await api.get('/api/access/status');
  return response.data;
};

export const loginAccessGateway = async (password) => {
  const response = await api.post('/api/access/login', { password });
  return response.data;
};

export const logoutAccessGateway = async () => {
  const response = await api.post('/api/access/logout');
  return response.data;
};

export const getAdminStatus = async () => (await api.get('/api/admin/status', { skipAuthRedirect: true })).data;
export const getAdminAccounts = async () => (await api.get('/api/admin/accounts', { skipAuthRedirect: true })).data;
export const addAdminAccount = async account => (await api.post('/api/admin/accounts', { account }, { skipAuthRedirect: true })).data;
export const changeAdminAccount = async (account, action) => (await api.post(`/api/admin/accounts/${encodeURIComponent(account)}/${encodeURIComponent(action)}`, null, { skipAuthRedirect: true })).data;

export const shutdownRuntime = async () => {
  const health = await getHealth();
  if (!health.shutdown_token) {
    throw new Error('桌面程序未提供安全关闭令牌');
  }
  const response = await api.post('/api/runtime/shutdown', null, {
    headers: { 'X-NEU-Shutdown-Token': health.shutdown_token },
  });
  return response.data;
};

export const getClientBootstrap = async () => {
  const generation = authSessionGeneration;
  return singleFlight(`client-bootstrap:${generation}`, async () => {
    const response = await api.get('/api/client/bootstrap', { skipAuthRedirect: true });
    if (generation === authSessionGeneration) clientBootstrapSnapshot = response.data || null;
    return response.data;
  });
};

export const getClientUpdates = async (cursor = '', channels = 'cache,auth') => {
  try {
    const response = await api.get('/api/client/updates', {
      params: {
        ...(cursor !== '' && cursor !== null && cursor !== undefined ? { cursor } : {}),
        channels,
      },
      skipAuthRedirect: true,
    });
    return response.data;
  } catch (error) {
    if (error?.response?.status !== 404) throw error;
    const [cache, pendingAuth] = await Promise.all([
      getCacheEvents(cursor),
      getPendingAuthChallenge(),
    ]);
    return { schema_version: 0, cache, pending_auth: pendingAuth };
  }
};

// 存储正在进行的请求控制器，用于取消请求
const pendingRequests = new Map();

/**
 * 创建带取消功能的请求配置
 * @param {string} requestId - 请求唯一标识
 * @returns {object} axios 配置
 */
export const createCancellableConfig = (requestId) => {
  // 取消之前的同名请求
  if (pendingRequests.has(requestId)) {
    pendingRequests.get(requestId).abort();
    pendingRequests.delete(requestId);
  }
  
  const controller = new AbortController();
  pendingRequests.set(requestId, controller);
  
  return {
    signal: controller.signal,
    // 请求完成后自动移除
    onDownloadProgress: () => {
      // 这里可以添加进度处理
    }
  };
};

/**
 * 取消指定请求
 * @param {string} requestId - 请求唯一标识
 */
export const cancelRequest = (requestId) => {
  if (pendingRequests.has(requestId)) {
    pendingRequests.get(requestId).abort();
    pendingRequests.delete(requestId);
    return true;
  }
  return false;
};

const runCancellable = async (requestId, request) => {
  const config = createCancellableConfig(requestId);
  const controller = pendingRequests.get(requestId);
  try {
    return await request(config);
  } finally {
    if (pendingRequests.get(requestId) === controller) {
      pendingRequests.delete(requestId);
    }
  }
};

/**
 * 取消所有请求
 */
export const cancelAllRequests = () => {
  pendingRequests.forEach((controller) => {
    controller.abort();
  });
  pendingRequests.clear();
};

// 状态检查
export const checkStatus = async () => {
  const result = await trySilentAuthRecovery('primary');
  return result.status;
};

export const getPendingAuthChallenge = async () => {
  const response = await api.get('/api/auth/pending', { skipAuthRedirect: true });
  return response.data;
};

// 登录
export const login = async (username, password, remember = false, networkMode = 'direct', signal) => {
  const response = await api.post('/api/login', {
    username,
    password,
    remember,
    network_mode: networkMode,
  }, { signal, skipAuthRedirect: true });
  return response.data;
};

export const startWebVPNQRLogin = async (username = '', targetService = 'primary', provider, networkMode) => {
  const response = await api.post('/api/webvpn/qr/start', {
    username: username || null,
    target_service: targetService,
    ...(provider ? { qr_provider: provider } : {}),
    ...(networkMode ? { network_mode: networkMode } : {}),
  });
  return response.data;
};

export const getWebVPNQRStatus = async (flowId, signal) => {
  const response = await api.post('/api/webvpn/qr/status', { flow_id: flowId }, { signal, skipAuthRedirect: true });
  return response.data;
};

export const cancelWebVPNQRLogin = async (flowId) => {
  const response = await api.post('/api/webvpn/qr/cancel', { flow_id: flowId });
  return response.data;
};

export const startWebVPNPasswordLogin = async (username, password, remember = false, targetService = 'primary', signal) => {
  const response = await api.post('/api/webvpn/password/start', {
    username, password, remember, target_service: targetService,
  }, { signal, skipAuthRedirect: targetService === 'primary' });
  return response.data;
};

export const refreshWebVPNCaptcha = async (flowId) => {
  const response = await api.post('/api/webvpn/sms/captcha/refresh', { flow_id: flowId });
  return response.data;
};

export const sendWebVPNSMSCode = async (flowId, captchaCode) => {
  const response = await api.post('/api/webvpn/sms/send', { flow_id: flowId, captcha_code: captchaCode });
  return response.data;
};

export const verifyWebVPNSMSCode = async (flowId, code, trustDevice = false) => {
  const response = await api.post('/api/webvpn/sms/verify', {
    flow_id: flowId,
    code,
    trust_device: trustDevice,
  });
  return response.data;
};

export const cancelWebVPNSMSLogin = async (flowId) => {
  const response = await api.post('/api/webvpn/sms/cancel', { flow_id: flowId });
  return response.data;
};

// WebVPN endpoints keep the historical ``message``/``status`` fields, but
// also expose stable error codes.  UI entry points use these helpers so a
// server-side wording change cannot accidentally leave a stale modal or QR
// poll running.
export const getWebVPNErrorCode = (value) => (
  value?.error_code
  || value?.auth_error_code
  || value?.response?.data?.error_code
  || value?.response?.data?.auth_error_code
  || ''
);

export const getWebVPNErrorMessage = (value, fallback = 'WebVPN 操作失败') => {
  const candidate = value?.message
    || value?.auth_error_message
    || value?.response?.data?.message
    || value?.response?.data?.auth_error_message
    || value?.response?.data?.detail;
  return typeof candidate === 'string' && candidate.trim() ? candidate : fallback;
};

export const isWebVPNFlowInvalid = (value) => (
  ['WEBVPN_FLOW_MISSING', 'WEBVPN_FLOW_REPLACED', 'WEBVPN_FLOW_EXPIRED'].includes(
    getWebVPNErrorCode(value),
  )
  || ['missing', 'expired'].includes(String(value?.status || '').toLowerCase())
);

export const isWebVPNCampusNetworkBlocked = (value) => (
  getWebVPNErrorCode(value) === 'WEBVPN_CAMPUS_NETWORK_BLOCKED'
);

// 登出
export const logout = async () => {
  const response = await api.post('/api/logout');
  return response.data;
};

/**
 * 获取成绩 - 智能合并本地和远程
 * @param {boolean} refresh - 是否强制刷新
 */
export const getScores = async (refresh = false, options = {}) => {
  const response = await runCancellable('scores', (cancelConfig) => api.get(
    '/api/scores',
    { ...options, params: { refresh }, ...cancelConfig }
  ));
  return response.data;
};

// Course outlines are intentionally no-store. Only the two normalized metadata
// fields are read through the dedicated metadata endpoints below.
export const getCourseOutlineSearchSchema = async () => {
  const response = await api.get('/api/course-outlines/search-schema');
  return response.data;
};

export const searchCourseOutlines = async (payload, config = {}) => {
  const response = await api.post('/api/course-outlines/search', payload, config);
  return response.data;
};

export const getCourseOutlineOverview = async (courseCode, config = {}) => {
  const response = await api.post('/api/course-outlines/detail/overview', { course_code: courseCode }, config);
  return response.data;
};

export const getCourseOutlineSections = async (courseCode, group, config = {}) => {
  const response = await api.post('/api/course-outlines/detail/sections', {
    course_code: courseCode,
    group,
  }, config);
  return response.data;
};

function downloadFile(filename, data) {
  if (saveNativeFile(filename, data.type, data)) return;
  const link = document.createElement('a');
  link.href = URL.createObjectURL(data);
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export const downloadCourseOutlineAttachment = async (token, filename) => {
  const response = await api.post('/api/course-outlines/attachments/download', { token, filename }, { responseType: 'blob', nativeDownload: true });
  downloadFile(filename, response.data);
};

export const getCourseOutlinePlanMetadata = async () => {
  const response = await api.get('/api/course-outlines/metadata/plan');
  return response.data;
};

export const getCourseOutlineMetadata = async (courseCodes) => {
  const response = await api.post('/api/course-outlines/metadata/read', {
    course_codes: courseCodes,
  });
  return response.data;
};

export const startCourseOutlineMetadataSync = async (courses, force = false) => {
  const response = await api.post('/api/course-outlines/metadata/sync', { courses, force });
  return response.data;
};

export const getCourseOutlineMetadataSyncStatus = async () => {
  const response = await api.get('/api/course-outlines/metadata/sync/status');
  return response.data;
};

export const cancelCourseOutlineMetadataSync = async () => {
  const response = await api.post('/api/course-outlines/metadata/sync/cancel');
  return response.data;
};

// 只读取当前登录账号的本地缓存，不检查教务系统会话
export const getCachedScores = async () => {
  const response = await api.get('/api/scores/cache', { skipAuthRedirect: true });
  return response.data;
};

// 按学期获取成绩
export const getScoresByTerm = async () => {
  const response = await api.get('/api/scores/by-term');
  return response.data;
};

// 刷新成绩
export const refreshScores = async (options = {}) => {
  const response = await api.post('/api/scores/refresh', null, options);
  return response.data;
};

export const getOfflineStatus = async () => {
  const response = await api.get('/api/offline/status');
  return response.data;
};

export const getOfflineScores = async () => {
  const response = await api.get('/api/offline/scores');
  return response.data;
};

export const getScoreDetailCache = async (courseCode, term) => {
  const response = await api.get('/api/scores/details/cache', {
    params: { course_code: courseCode, term },
    skipAuthRedirect: true,
  });
  return response.data;
};

export const queryScoreDetail = async (courseCode, term) => {
  const response = await api.post('/api/scores/details/query', {
    course_code: courseCode,
    term,
  });
  return response.data;
};

export const getOfflineScoreDetail = async (courseCode, term) => {
  const response = await api.get('/api/offline/scores/details', {
    params: { course_code: courseCode, term },
    skipAuthRedirect: true,
  });
  return response.data;
};

export const getOfflineAcademicReport = async () => {
  const response = await api.get('/api/offline/academic-report');
  return response.data;
};

export const getOfflineResearchTraining = async () => {
  const response = await api.get('/api/offline/research-training');
  return response.data;
};

export const getOfflineExperimentCourses = async () => {
  const response = await api.get('/api/offline/experiment-courses');
  return response.data;
};

export const getOfflineFestivalActivities = async () => {
  const response = await api.get('/api/offline/festival-activities', {
    skipAuthRedirect: true,
  });
  return response.data;
};

// ── 导出中心 API ─────────────────────────────────────────────────────────────

export const getFestivalActivities = async () => {
  const response = await api.get('/api/export/festival-activities', {
    timeout: 180000,
    authRecoveryScope: 'cxcy',
  });
  return response.data;
};

export const getFestivalServiceStatus = async () => (
  await api.get('/api/export/festival-activities/status', {
    skipAuthRedirect: true, timeout: 60000,
  })
).data;

export const updateFestivalSettings = async networkMode => (
  await api.put('/api/export/festival-activities/settings', { network_mode: networkMode }, {
    params: { probe: false }, skipAuthRedirect: true,
  })
).data;

export const getFestivalActivitiesCache = async () => {
  const response = await api.get('/api/export/festival-activities/cache', {
    skipAuthRedirect: true,
  });
  return response.data;
};

export const deleteFestivalActivitiesCache = async () => {
  const response = await api.delete('/api/export/festival-activities/cache');
  return response.data;
};

const decodeBlobError = async (error) => {
  const blob = error.response?.data;
  if (!(blob instanceof Blob)) return error;
  try {
    const payload = JSON.parse(await blob.text());
    const detail = payload.detail?.message || payload.detail || payload.message || '证书打包失败';
    const decoded = new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
    decoded.response = { ...error.response, data: payload };
    return decoded;
  } catch (parseError) {
    return error;
  }
};

const filenameFromDisposition = (value = '', fallback = '四节活动证书.zip') => {
  const encoded = value.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (encoded) {
    try { return decodeURIComponent(encoded); } catch (error) { return encoded; }
  }
  return value.match(/filename="?([^";]+)"?/i)?.[1] || fallback;
};

export const downloadFestivalCertificate = async ({ section, id }) => {
  try {
    const response = await api.post('/api/export/festival-activities/certificates/single', { section, id }, {
      responseType: 'blob', nativeDownload: true, timeout: 180000,
      authRecoveryScope: 'cxcy', authRecoveryRetry: false,
    });
    return {
      blob: response.data,
      filename: filenameFromDisposition(response.headers['content-disposition'], '四节活动证书.png'),
    };
  } catch (error) {
    throw await decodeBlobError(error);
  }
};

export const downloadFestivalCertificates = async ({ startDate, endDate }) => {
  try {
    const response = await api.post(
      '/api/export/festival-activities/certificates/archive',
      { start_date: startDate, end_date: endDate },
      {
        responseType: 'blob', nativeDownload: true, timeout: 180000,
        authRecoveryScope: 'cxcy', authRecoveryRetry: false,
      },
    );
    return {
      blob: response.data,
      filename: filenameFromDisposition(response.headers['content-disposition']),
      succeeded: Number(response.headers['x-certificate-succeeded'] || 0),
      failed: Number(response.headers['x-certificate-failed'] || 0),
    };
  } catch (error) {
    throw await decodeBlobError(error);
  }
};

export const getAcademicDocuments = async () => {
  const response = await api.get('/api/export/academic-documents', {
    timeout: 60000,
  });
  return response.data;
};

export const generateAcademicDocument = async (documentId) => {
  try {
    const response = await api.post(
      '/api/export/academic-documents/generate',
      { document_id: documentId },
      { responseType: 'blob', nativeDownload: true, timeout: 180000, authRecoveryRetry: false },
    );
    const format = response.headers['x-academic-document-format']
      || (response.data?.type?.includes('pdf') ? 'pdf' : 'html');
    return {
      blob: response.data,
      format,
      filename: filenameFromDisposition(
        response.headers['content-disposition'],
        `教务证明.${format}`,
      ),
    };
  } catch (error) {
    throw await decodeBlobError(error);
  }
};

// ── 成绩追踪 API ─────────────────────────────────────────────────────────────

export const getGradeTrackingConfig = async () => {
  const response = await api.get('/api/grade-tracking/config');
  return response.data;
};

export const updateGradeTrackingConfig = async (config) => {
  const response = await api.put('/api/grade-tracking/config', config);
  return response.data;
};

export const setGradeTrackingEnabled = async (enabled) => {
  const response = await api.patch('/api/grade-tracking/enabled', { enabled });
  return response.data;
};

export const getGradeTrackingStatus = async () => {
  const response = await api.get('/api/grade-tracking/status');
  return response.data;
};

export const checkGradesNow = async () => {
  const response = await api.post('/api/grade-tracking/check');
  return response.data;
};

export const getSystemCacheSettings = async () => (await api.get('/api/system-settings/cache')).data;
export const getAppearance = async () => (await api.get('/api/appearance')).data;
export const saveAppearance = async payload => (await api.put('/api/appearance', payload)).data;
export const getSiteAppearance = async () => (await api.get('/api/admin/appearance')).data;
export const saveSiteAppearance = async payload => (await api.put('/api/admin/appearance', payload)).data;
export const updateSystemCacheSettings = async (payload) => (await api.put('/api/system-settings/cache', payload)).data;
export const getSystemMailSettings = async () => (await api.get('/api/system-settings/mail')).data;
export const updateSystemMailSettings = async (payload) => (await api.put('/api/system-settings/mail', payload)).data;
export const testSystemMail = async () => (await api.post('/api/system-settings/mail/test')).data;
export const getAuthRecoverySettings = async () => (await api.get('/api/system-settings/auth-recovery')).data;
export const updateAuthRecoverySettings = async (payload) => (await api.put('/api/system-settings/auth-recovery', payload)).data;
export const getRuntimeUpdate = async (force = false) => (await api.get('/api/runtime/update', {
  params: force === 'cached' ? { cached: true } : force ? { force: true } : undefined, skipAuthRedirect: true,
})).data;
export const startRuntimeUpdateDownload = async version => (await api.post('/api/runtime/update/download', null, {
  params: version ? { version } : undefined, skipAuthRedirect: true,
})).data;
export const applyServerUpdate = async version => (await api.post('/api/runtime/update/apply', { version }, { skipAuthRedirect: true })).data;
export const installDesktopUpdate = async jobId => {
  const health = await getHealth();
  if (!health.shutdown_token) throw new Error('当前服务不支持本机安装');
  return (await api.post(`/api/runtime/update/${encodeURIComponent(jobId)}/install`, null, {
    headers: { 'X-NEU-Shutdown-Token': health.shutdown_token }, timeout: 120000,
  })).data;
};
export const getRuntimeUpdateJob = async jobId => (await api.get(`/api/runtime/update/${encodeURIComponent(jobId)}`, { skipAuthRedirect: true })).data;

export const getAuthRecoveryStatus = async (token) => {
  const response = await api.get(
    `/api/auth-recovery/${encodeURIComponent(token)}/status`, { skipAuthRedirect: true }
  );
  return response.data;
};

export const startAuthRecovery = async (token, provider) => {
  const response = await api.post(
    `/api/auth-recovery/${encodeURIComponent(token)}/start`, provider ? { qr_provider: provider } : null, { skipAuthRedirect: true }
  );
  return response.data;
};

export const pollAuthRecovery = async (token) => {
  const response = await api.get(
    `/api/auth-recovery/${encodeURIComponent(token)}/poll`, { skipAuthRedirect: true }
  );
  return response.data;
};

export const refreshAuthRecoveryCaptcha = async (token) => {
  const response = await api.post(
    `/api/auth-recovery/${encodeURIComponent(token)}/captcha/refresh`, null, { skipAuthRedirect: true }
  );
  return response.data;
};

export const sendAuthRecoverySMS = async (token, captchaCode) => {
  const response = await api.post(
    `/api/auth-recovery/${encodeURIComponent(token)}/sms/send`,
    { captcha_code: captchaCode }, { skipAuthRedirect: true }
  );
  return response.data;
};

export const verifyAuthRecoverySMS = async (
  token,
  code,
  trustDevice = false
) => {
  const response = await api.post(
    `/api/auth-recovery/${encodeURIComponent(token)}/sms/verify`,
    { code, trust_device: trustDevice }, { skipAuthRedirect: true }
  );
  return response.data;
};

export const cancelAuthRecovery = async (token) => {
  const response = await api.post(
    `/api/auth-recovery/${encodeURIComponent(token)}/cancel`, null, { skipAuthRedirect: true }
  );
  return response.data;
};

// ── 日志管理 API ─────────────────────────────────────────────────────────────

/**
 * 获取日志统计摘要
 * @param {number} days - 统计天数
 */
export const getLogSummary = async (days = 7) => {
  const response = await api.get('/api/logs/summary', { params: { days } });
  return response.data;
};

/**
 * 获取日志文件列表
 * @param {string} category - 日志分类
 * @param {number} days - 天数
 */
export const getLogFiles = async (category = null, days = 7) => {
  const params = { days };
  if (category) params.category = category;
  const response = await api.get('/api/logs/files', { params });
  return response.data;
};

/**
 * 获取日志内容
 * @param {string} category - 日志分类
 * @param {string} date - 日期 (YYYY-MM-DD)
 * @param {string} level - 日志级别过滤
 * @param {string} search - 搜索关键词
 * @param {number} limit - 最大条数
 */
export const getLogContent = async (category, date, level = null, search = null, limit = 100) => {
  const params = { category, date, limit };
  if (level) params.level = level;
  if (search) params.search = search;
  const response = await api.get('/api/logs/content', { params });
  return response.data;
};

/**
 * 获取日志末尾 N 行
 * @param {string} category - 日志分类
 * @param {string} date - 日期
 * @param {number} lines - 行数
 */
export const tailLog = async (category, date, lines = 100) => {
  const response = await api.get('/api/logs/tail', {
    params: { category, date, lines }
  });
  return response.data;
};

/**
 * 搜索日志
 * @param {string} keyword - 关键词
 * @param {string} category - 分类过滤
 * @param {number} days - 天数
 * @param {number} limit - 最大结果数
 */
export const searchLogs = async (keyword, category = null, days = 7, limit = 100) => {
  const params = { keyword, days, limit };
  if (category) params.category = category;
  const response = await api.get('/api/logs/search', { params });
  return response.data;
};

/**
 * 清理旧日志
 * @param {number} keepDays - 保留天数
 */
export const cleanupLogs = async (keepDays = 30) => {
  const response = await api.delete('/api/logs/cleanup', {
    params: { keep_days: keepDays }
  });
  return response.data;
};

// ── 培养计划 API ─────────────────────────────────────────────────────────────

/**
 * 获取学业监测报告（培养计划）- 智能合并本地和远程
 * @param {boolean} refresh - 是否强制刷新
 */
export const getAcademicReport = async (refresh = false, options = {}) => {
  const response = await runCancellable(
    'academicReport',
    (cancelConfig) => api.get(
      '/api/academic-report',
      { ...options, params: { refresh }, ...cancelConfig }
    )
  );
  return response.data;
};

// 只读取当前登录账号的本地缓存，不检查教务系统会话
export const getCachedAcademicReport = async () => {
  const response = await api.get(
    '/api/academic-report/cache',
    { skipAuthRedirect: true },
  );
  return response.data;
};

/**
 * 获取培养计划摘要
 * @param {boolean} refresh - 是否强制刷新
 */
export const getAcademicReportSummary = async (refresh = false) => {
  const response = await api.get('/api/academic-report/summary', {
    params: { refresh }
  });
  return response.data;
};

/**
 * 刷新培养计划数据
 */
export const refreshAcademicReport = async (options = {}) => {
  const response = await api.post('/api/academic-report/refresh', null, options);
  return response.data;
};

// ── 统一缓存协调 API ──────────────────────────────────────────────

export const requestCacheRefresh = async (
  resource,
  { force = false, reason = 'page_swr', variant = 'default' } = {},
) => {
  const config = { params: { force, reason, variant }, skipAuthRedirect: reason === 'page_swr' };
  if (resource === 'festival-activities') {
    try {
      return (await api.post('/api/export/festival-activities/cache/refresh', null, config)).data;
    } catch (error) {
      if (error.response?.status !== 404 || error.response?.data?.detail !== 'Not Found') throw error;
    }
  }
  return (await api.post(`/api/cache/refresh/${encodeURIComponent(resource)}`, null, config)).data;
};

export const getCacheRefreshJob = async (jobId, { resource, ...options } = {}) => {
  const id = encodeURIComponent(jobId);
  const config = { ...options, skipAuthRedirect: true };
  if (resource === 'festival-activities') {
    try {
      return (await api.get(`/api/export/festival-activities/cache/jobs/${id}`, config)).data;
    } catch (error) {
      if (error.response?.status !== 404 || error.response?.data?.detail !== 'Not Found') throw error;
    }
  }
  return (await api.get(`/api/cache/jobs/${id}`, config)).data;
};

export const waitForCacheRefreshJob = (
  jobId,
  { intervalMs = 900, timeoutMs = 60000, onUpdate = null, isCurrent = () => true, resource } = {},
) => {
  const key = String(jobId || '');
  if (!key) return Promise.resolve(null);
  let watcher = cacheJobWatchers.get(key);
  if (!watcher) {
    const listeners = new Set();
    const promise = (async () => {
      const started = Date.now();
      const deadline = started + timeoutMs;
      let job = null;
      while (Date.now() < deadline) {
        const delay = Date.now() - started > 30000 ? Math.max(intervalMs, 3000) : intervalMs;
        await new Promise(resolve => window.setTimeout(resolve, delay));
        if (![...listeners].some(listener => listener.isCurrent())) return null;
        job = await getCacheRefreshJob(key, { resource, skipAuthRedirect: true });
        listeners.forEach(listener => {
          try {
            if (listener.isCurrent()) listener.onUpdate?.(job);
          } catch (_error) { /* isolate observers */ }
        });
        if (['completed', 'failed', 'cancelled'].includes(String(job?.status || ''))) {
          return job;
        }
      }
      return job;
    })().finally(() => cacheJobWatchers.delete(key));
    watcher = { listeners, promise };
    cacheJobWatchers.set(key, watcher);
  }
  const listener = { isCurrent, onUpdate };
  watcher.listeners.add(listener);
  return watcher.promise.finally(() => watcher.listeners.delete(listener));
};

export const getCacheEvents = async (after = '', options = {}) => {
  const response = await api.get('/api/cache/events', {
    ...options,
    params: after ? { after } : {},
    skipAuthRedirect: true,
  });
  return response.data;
};

/**
 * 导出培养计划为 CSV
 */
export const exportAcademicReport = async () => {
  const response = await api.get('/api/academic-report/export', { responseType: 'blob', nativeDownload: true, timeout: 180000 });
  return response.data;
};

// ── 实验选课 API ─────────────────────────────────────────────────────────────

/**
 * 获取实验选课课程列表
 * @param {string} term - 学年学期代码，不传则自动获取当前学期
 */
export const getExperimentCourses = async (term = null) => {
  const params = {};
  if (term) params.term = term;
  const response = await api.get('/api/experiment-courses', { params });
  return response.data;
};

/**
 * 获取实验班列表
 * @param {string} taskId - 任务ID
 * @param {string} courseNo - 课程号
 * @param {string} projectCode - 实验项目代码
 * @param {string} term - 学年学期代码
 */
export const getExperimentRounds = async (taskId, courseNo, projectCode, term) => {
  const response = await api.get(`/api/experiment-courses/${encodeURIComponent(taskId)}/rounds`, {
    params: { course_no: courseNo, project_code: projectCode, term }
  });
  return response.data;
};

/**
 * 选择实验班
 * @param {Object} data - { term, task_id, project_code, round_id }
 */
export const selectExperimentRound = async (data) => {
  const response = await api.post('/api/experiment-courses/select', data, { authRecoveryRetry: false });
  return response.data;
};

/**
 * 退选实验班
 * @param {Object} data - { term, task_id, project_code, round_id }
 */
export const deselectExperimentRound = async (data) => {
  const response = await api.post('/api/experiment-courses/deselect', data, { authRecoveryRetry: false });
  return response.data;
};

export const verifyExperimentOperation = async data => (
  await api.post('/api/experiment-courses/verify', data, { authRecoveryRetry: false })
).data;

// ── 科研训练 API ─────────────────────────────────────────────────────────────

export const getResearchTraining = async (params = {}) => {
  const response = await api.get('/api/research-training', { params });
  return response.data;
};

export const getResearchTrainingCache = async () => {
  const response = await api.get('/api/research-training/cache');
  return response.data;
};

let researchRefreshPromise = null;

export const refreshResearchTraining = () => {
  if (!researchRefreshPromise) {
    researchRefreshPromise = api.post(
      '/api/research-training/refresh',
      null,
      { skipAuthRedirect: true },
    )
      .then((response) => response.data)
      .finally(() => {
        researchRefreshPromise = null;
      });
  }
  return researchRefreshPromise;
};

export const setResearchTopicFavorite = async (data) => {
  const response = await api.post('/api/research-training/favorite', data);
  return response.data;
};

export const getResearchTopic = async (topicId) => {
  const response = await api.get(`/api/research-training/topics/${encodeURIComponent(topicId)}`);
  return response.data;
};

export const getConfirmedResearchTopics = async () => {
  const response = await api.get('/api/research-training/confirmed');
  return response.data;
};

export const listResearchBooks = async offline => (
  await api.get((offline ? '/api/offline' : '/api') + '/research-training/books')
).data.books;

const researchBookPath = ({ batch_id, record_id }, offline) => (
  `/api${offline ? '/offline' : ''}/research-training/books/${encodeURIComponent(batch_id)}/${encodeURIComponent(record_id)}`
);

export const getResearchBook = async (topic, offline) => (
  await api.get(researchBookPath(topic, offline))
).data;

export const saveResearchBook = async (topic, revision, data, link) => (
  await api.put(researchBookPath(topic, false), { revision, data, link }, { authRecoveryRetry: false })
).data;

export const submitJournal = async (topic, revision, week, { deferRefresh = false } = {}) => (
  await api.post(researchBookPath(topic, false) + '/submit', { revision, week }, {
    params: deferRefresh ? { defer_refresh: true } : undefined,
    authRecoveryRetry: false, timeout: 120000,
  })
).data;

export const getResearchSummaryStatus = async (topic, revision) => (
  await api.get(researchBookPath(topic, false) + '/summary/status', { params: { revision } })
).data;

export const submitResearchSummary = async (topic, revision, version, replace) => (
  await api.post(researchBookPath(topic, false) + '/summary/submit', { revision, version, replace },
    { authRecoveryRetry: false, timeout: 120000 })
).data;

export const exportResearchSummary = async (topic, offline, revision) => {
  const { data } = await api.get(researchBookPath(topic, offline) + '/summary/export', {
    params: { revision }, responseType: 'blob', nativeDownload: true,
  });
  downloadFile('科研训练学习总结.docx', data);
};

export const exportResearchBook = async (topic, offline, revision, weeks) => {
  const { data } = await api.get(researchBookPath(topic, offline) + '/export', {
    params: { revision, weeks: weeks.join(',') }, responseType: 'blob', nativeDownload: true,
  });
  let filename = '科研训练记录本.docx';
  if (weeks.length > 1) filename = '分周科研训练记录表.zip';
  if (weeks.length === 1) filename = '科研训练记录表-第' + String(weeks[0]).padStart(2, '0') + '周.docx';
  downloadFile(filename, data);
};

export const getResearchJournals = async (recordId) => {
  const response = await api.get(
    `/api/research-training/confirmed/${encodeURIComponent(recordId)}/journals`,
  );
  return response.data;
};

export const enrollResearchTopic = async (data) => {
  const response = await api.post('/api/research-training/enroll', data, { authRecoveryRetry: false });
  return response.data;
};

export const cancelResearchEnrollment = async (topicId) => {
  const response = await api.post('/api/research-training/cancel', {
    topic_id: topicId,
  }, { authRecoveryRetry: false });
  return response.data;
};

export const verifyResearchOperation = async (topicId) => (
  await api.post('/api/research-training/verify', { topic_id: topicId }, { authRecoveryRetry: false })
).data;

// ── 用户头像 API ─────────────────────────────────────────────────────────────

/**
 * 获取用户信息（包含头像URL）
 */
export const getUserInfo = async () => {
  const response = await api.get('/api/user/info');
  return response.data;
};

/**
 * 获取用户头像图片
 * @param {boolean} refresh - 是否强制刷新
 * @returns {Promise<Blob|null>} 头像图片数据；学校暂无头像时返回 null
 */
export const getUserAvatar = async (refresh = false) => {
  const response = await api.get('/api/user/avatar', {
    params: { refresh },
    responseType: 'blob',
    timeout: refresh ? 12000 : 8000,
  });
  if (response.status === 204 || response.headers?.['x-avatar-unavailable'] === 'true') return null;
  return response.data;
};

// ── GPA模拟文件管理 API ───────────────────────────────────────────────────────

/**
 * 导出GPA模拟数据到服务器
 * @param {string} filename - 文件名
 * @param {Object} data - 模拟数据
 */
export const exportGPASimulation = async (filename, data, revision = 0) => {
  const response = await api.post('/api/gpa-simulation/export', {
    filename,
    data,
    revision,
  });
  return response.data;
};

/**
 * 获取GPA模拟文件列表
 */
export const listGPASimulationFiles = async () => {
  const response = await api.get('/api/gpa-simulation/files');
  return response.data;
};

/**
 * 获取指定GPA模拟文件内容
 * @param {string} filename - 文件名
 */
export const getGPASimulationFile = async (filename) => {
  const response = await api.get(`/api/gpa-simulation/file/${encodeURIComponent(filename)}`);
  return response.data;
};

/**
 * 删除GPA模拟文件
 * @param {string} filename - 文件名
 */
export const deleteGPASimulationFile = async (filename, revision) => {
  const response = await api.delete(`/api/gpa-simulation/file/${encodeURIComponent(filename)}`, {
    headers: Number.isInteger(revision) ? { 'If-Match': String(revision) } : {},
  });
  return response.data;
};

export const renameGPASimulationFile = async (filename, newFilename, revision) => (
  await api.post('/api/gpa-simulation/rename', { filename, new_filename: newFilename, revision })
).data;

// ── 考试安排 API ─────────────────────────────────────────────────────────────

/**
 * 获取考试学期列表
 */
export const getExamTerms = async () => {
  const response = await api.get('/api/exams/terms');
  return response.data;
};

/**
 * 获取考试安排列表
 * @param {string} termCode - 学期代码
 */
export const getExams = async (termCode = '') => {
  const response = await api.get('/api/exams', {
    params: { term_code: termCode }
  });
  return response.data;
};

/**
 * 导出考试安排为 ICS 日历文件
 * @param {string} termCode - 学期代码
 * @returns {Blob} ICS 文件数据
 */
export const exportExamsICS = async (termCode = '') => {
  const response = await api.get('/api/exams/export-ics', {
    params: { term_code: termCode },
    responseType: 'blob',
    nativeDownload: true,
  });
  return response.data;
};

// ── 课表查询 API ─────────────────────────────────────────────────────────────

const TIMETABLE_TERM_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const assertTimetableTermCode = value => {
  const termCode = String(value ?? '').trim();
  if (!termCode || ['undefined', 'null', 'unknown'].includes(termCode.toLowerCase())
    || !TIMETABLE_TERM_PATTERN.test(termCode)) {
    const error = new Error('课表学期尚未准备好，请稍后重试');
    error.code = 'ERR_INVALID_TIMETABLE_TERM';
    throw error;
  }
  return termCode;
};

export const getCachedSystemMessages = async () => {
  const response = await api.get('/api/system-messages/cache', { skipAuthRedirect: true });
  return response.data;
};

export const markSystemMessagesRead = async (messages) => {
  const response = await api.post('/api/system-messages/read', {
    messages: (messages || []).map(item => ({
      message_id: item.id || item.message_id,
      kind: item.kind || 'reminder',
    })),
  });
  return response.data;
};

export const getOfflineSystemMessages = async () => {
  const response = await api.get('/api/offline/system-messages', { skipAuthRedirect: true });
  return response.data;
};

export const getTimetableTerms = async ({ signal, skipAuthRedirect } = {}) => {
  const response = await api.get('/api/timetable/terms', { signal, skipAuthRedirect });
  return response.data;
};

/** Read the server avatar cache only; never waits for an official refresh. */
export const getUserAvatarCache = (identity = '', revision = '') => {
  const key = JSON.stringify(['avatar', authSessionGeneration, identity, revision]);
  return singleFlight(key, () => readAvatarCache(identity, revision));
};

const readAvatarCache = async (identity, revision) => {
  const bootstrap = !revision && (!identity || clientBootstrapSnapshot?.auth?.current_user === identity)
    ? takeBootstrapResource('avatar') : null;
  if (bootstrap?.image_base64) {
    const binary = window.atob(bootstrap.image_base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return {
      blob: new Blob([bytes], { type: bootstrap.media_type || 'image/png' }),
      token: bootstrap.token || '',
      revision: bootstrap.revision || '',
      stale: Boolean(bootstrap.stale),
      fresh_for_ms: bootstrap.fresh_for_ms,
      saved_at: bootstrap.saved_at || '',
      last_checked_at: bootstrap.last_checked_at || '',
    };
  }
  let response;
  try {
    response = await api.get('/api/user/avatar/cache', {
      responseType: 'blob',
      skipAuthRedirect: true,
    });
  } catch (error) {
    // A cache-only endpoint legitimately returns 404 before the first
    // successful avatar sync.  Treat that as a cache miss so local-first
    // callers can continue with their background refresh path.  Other
    // failures (network/auth/server errors) must remain observable.
    if (error?.response?.status === 404) return null;
    throw error;
  }
  if (response.status === 204 || response.headers?.['x-cache-miss'] === 'true') {
    return null;
  }
  const header = name => response.headers?.[name] || response.headers?.[name.toLowerCase()] || '';
  return {
    blob: response.data,
    token: header('x-avatar-token'),
    revision: String(header('etag')).replace(/^"|"$/g, ''),
    stale: header('x-cache-stale') === 'true',
    fresh_for_ms: Number(header('x-cache-fresh-for-ms') || NaN),
    saved_at: header('x-cache-saved-at'),
    last_checked_at: header('x-cache-last-checked-at'),
  };
};

export const getTimetableContext = async (data, signal, { skipAuthRedirect } = {}) => {
  const response = await api.post('/api/timetable/context', {
    ...data,
    term_code: assertTimetableTermCode(data?.term_code),
  }, { signal, skipAuthRedirect });
  return response.data;
};

export const getExperimentCoursesCache = async () => {
  const response = await api.get('/api/experiment-courses/cache');
  return response.data;
};

export const searchTimetableTargets = async (data) => {
  const response = await api.post('/api/timetable/targets/search', data);
  return response.data;
};

export const getTimetableTargetFilterOptions = async (data) => {
  const response = await api.post('/api/timetable/targets/filter-options', {
    ...data,
    term_code: assertTimetableTermCode(data?.term_code),
  });
  return response.data;
};

export const getTimetableSchedule = async (data) => {
  const response = await api.post('/api/timetable/schedule', {
    ...data,
    term_code: assertTimetableTermCode(data?.term_code),
  });
  return response.data;
};

export const getTimetableAgenda = async (termCode) => (
  await api.get('/api/timetable/agenda', { params: { term_code: assertTimetableTermCode(termCode) }, skipAuthRedirect: true })
).data;

export const saveTimetableAgenda = async (termCode, document) => (
  await api.put('/api/timetable/agenda', {
    revision: document.revision, events: document.events, moves: document.moves,
  }, { params: { term_code: assertTimetableTermCode(termCode) } })
).data;

export const getOfficialRoomAvailability = async (data, signal) => (
  await api.post('/api/timetable/rooms/official-availability', {
    ...data,
    term_code: assertTimetableTermCode(data?.term_code),
  }, { timeout: 15000, signal })
).data;

export const getRoomAvailability = async (data, signal) => {
  // A scan request checks only one room; allow a slow official schedule
  // response without making the UI wait for a whole catalog.
  const response = await api.post('/api/timetable/rooms/availability', {
    ...data,
    term_code: assertTimetableTermCode(data?.term_code),
  }, { timeout: 90000, signal });
  return response.data;
};

export const getPersonalTimetable = async (termCode, refresh = false) => {
  const safeTermCode = assertTimetableTermCode(termCode);
  const generation = authSessionGeneration;
  const response = await api.get('/api/timetable/personal', {
    params: { term_code: safeTermCode, refresh },
  });
  if (response.status !== 202) return response.data;

  // Longer reads can outlive the HTTP wait, especially during login recovery.
  // Follow the same job, then read the committed snapshot without scheduling another refresh.
  const isCurrent = () => generation === authSessionGeneration;
  const job = await waitForCacheRefreshJob(response.data.job_id, {
    resource: 'personal-timetable', timeoutMs: 480000, isCurrent,
  });
  if (!isCurrent() || job?.status !== 'completed') throw new Error('课表核验未完成');
  const { data } = await api.get('/api/timetable/bootstrap', { skipAuthRedirect: true });
  const payload = data.personal?.find(item => item.term_code === safeTermCode);
  if (!isCurrent() || !payload || payload.cache?.last_error_kind) throw new Error('无法读取核验后的课表');
  return payload;
};

export const getTimetableBootstrap = async (signal) => {
  // Bootstrap is deliberately cache-only.  A stale session must not trigger
  // a full-page auth redirect while a usable local snapshot is already shown.
  const bootstrap = takeBootstrapResource('timetable');
  if (bootstrap) return bootstrap;
  const response = await api.get('/api/timetable/bootstrap', { signal, skipAuthRedirect: true });
  return response.data;
};

export const syncTimetable = async (data = {}) => {
  const payload = { ...data };
  if (payload.term_code !== undefined && payload.term_code !== null && payload.term_code !== '') {
    payload.term_code = assertTimetableTermCode(payload.term_code);
  } else {
    delete payload.term_code;
  }
  const response = await api.post('/api/timetable/sync', payload, {
    skipAuthRedirect: true,
  });
  return response.data;
};

export const checkScheduleConflicts = async (data) => {
  const response = await api.post('/api/schedule/conflicts/check', {
    ...data,
    term_code: assertTimetableTermCode(data?.term_code),
  });
  return response.data;
};

// ── 新版选课系统（jwxk）──────────────────────────────────────────────────────

export const getJwxkStatus = async (config = {}) => {
  const response = await api.get('/api/course-selection/jwxk/status', {
    authRecoveryScope: 'jwxk',
    timeout: 60000,
    ...config,
  });
  return response.data;
};

export const reloginJwxk = async () => {
  const response = await api.post('/api/course-selection/jwxk/relogin', null, {
    authRecoveryScope: 'jwxk',
    authRecoveryRetry: false,
    timeout: 60000,
  });
  return response.data;
};

export const updateJwxkSettings = async (networkMode) => {
  const response = await api.put('/api/course-selection/jwxk/settings', {
    network_mode: networkMode,
  }, {
    params: { probe: false },
    timeout: 5000,
  });
  return response.data;
};

export const searchJwxkCourses = async (payload, config = {}) => {
  const response = await api.post('/api/course-selection/jwxk/courses/search', payload, {
    authRecoveryScope: 'jwxk',
    ...config,
  });
  return response.data;
};

export const getJwxkSelected = async (batchCode, config = {}) => {
  const { includeMarket, observe, previewTask, ...requestConfig } = config;
  const response = await api.post('/api/course-selection/jwxk/selected', {
    batch_code: batchCode, preview_task: previewTask || undefined,
  }, {
    params: includeMarket === false ? { include_market: false, ...(observe && { observe: true }) } : undefined,
    authRecoveryScope: 'jwxk',
    ...requestConfig,
  });
  return response.data;
};

export const confirmJwxkBatch = async (batchCode) => {
  const response = await api.post('/api/course-selection/jwxk/batches/confirm', {
    batch_code: batchCode,
    acknowledged: true,
  }, { skipAuthRedirect: true });
  return response.data;
};

const submitSelection = async (path, payload) => {
  const response = await api.post('/api/course-selection/' + path, payload, {
    skipAuthRedirect: true,
  });
  return response.data;
};

export const selectJwxkCourse = payload => submitSelection('jwxk/courses/select', payload);
export const deselectJwxkCourse = payload => submitSelection('jwxk/courses/deselect', payload);

// Official JWXT withdrawal management is independent from the JWXK round
// workspace.  The server validates the current official row before any write.
export const getOfficialWithdrawalCourses = async (termCode = '', config = {}) => {
  const response = await api.get('/api/course-selection/official-withdrawal', {
    params: termCode ? { term_code: termCode } : undefined,
    ...config,
  });
  return response.data;
};

export const deselectOfficialCourse = payload => submitSelection('official-withdrawal/deselect', { ...payload, confirmed: true });

export const searchJwxkCatalog = async (payload, config = {}) => {
  const response = await api.post('/api/course-selection/jwxk/catalog/search', payload, {
    authRecoveryScope: 'jwxk',
    ...config,
  });
  return response.data;
};

export const getJwxkCatalogDetail = async (payload, config = {}) => {
  const response = await api.post('/api/course-selection/jwxk/catalog/detail', payload, {
    authRecoveryScope: 'jwxk',
    ...config,
  });
  return response.data;
};

export const getJwxkCatalogFilterOptions = async (batchCode, config = {}) => {
  const response = await api.post('/api/course-selection/jwxk/catalog/filter-options', {
    batch_code: batchCode,
  }, {
    authRecoveryScope: 'jwxk',
    ...config,
  });
  return response.data;
};

export const checkJwxkCatalogEligibility = async (batchCode, classIds, config = {}) => {
  const response = await api.post('/api/course-selection/jwxk/catalog/eligibility', {
    batch_code: batchCode,
    class_ids: classIds,
  }, {
    authRecoveryScope: 'jwxk',
    ...config,
  });
  return response.data;
};

export const getJwxkCatalogArchives = async () => {
  const response = await api.get('/api/course-selection/jwxk/catalog/archives');
  return response.data;
};

export const getJwxkCatalogArchive = async (archiveId) => {
  const response = await api.get(`/api/course-selection/jwxk/catalog/archives/${encodeURIComponent(archiveId)}`);
  return response.data;
};

export const deleteJwxkCatalogArchive = async (archiveId) => {
  const response = await api.delete(`/api/course-selection/jwxk/catalog/archives/${encodeURIComponent(archiveId)}`);
  return response.data;
};

export const getJwxkSchedule = async (batchCode, config = {}) => {
  const response = await api.post('/api/course-selection/jwxk/schedule', { batch_code: batchCode }, {
    authRecoveryScope: 'jwxk',
    ...config,
  });
  return response.data;
};

export const previewJwxkPlan = async (payload) => {
  const response = await api.post('/api/course-selection/jwxk/plan/preview', payload);
  return response.data;
};

export const readJwxkPlan = async (batchCode) => {
  const response = await api.post('/api/course-selection/jwxk/plan/read', { batch_code: batchCode });
  return response.data;
};

export const saveJwxkPlan = async (payload) => {
  const response = await api.post('/api/course-selection/jwxk/plan/save', payload);
  return response.data;
};

export const planJwxkWeights = async (payload) => {
  const response = await api.post('/api/course-selection/jwxk/weights/plan', payload);
  return response.data;
};

export const getJwxkWeightConfig = async (termCode, batchCode) => {
  const response = await api.get('/api/course-selection/jwxk/weights/config', {
    timeout: 10000,
    params: { term_code: termCode, ...(batchCode ? { batch_code: batchCode } : {}) },
  });
  return response.data;
};

export const getJwxkWeightBudget = async (batchCode, config = {}) => {
  const response = await api.post('/api/course-selection/jwxk/weights/budget', { batch_code: batchCode }, {
    authRecoveryScope: 'jwxk',
    ...config,
  });
  return response.data;
};

export const applyJwxkWeights = payload => submitSelection('jwxk/weights/apply', payload);

export const cancelJwxkWeightApplication = async (batchCode) => {
  const response = await api.post('/api/course-selection/jwxk/weights/application/cancel', { batch_code: batchCode });
  return response.data;
};

export const getJwxkTaskImpact = async payload => {
  const response = await api.post('/api/course-selection/jwxk/automation/impact', payload);
  return response.data;
};

export const listJwxkAutomationTasks = async (batchCode = '') => {
  const key = `jwxk-automation-tasks:${batchCode || 'all'}`;
  return singleFlight(key, async () => {
    const response = await api.get('/api/course-selection/jwxk/automation/tasks', {
      params: batchCode ? { batch_code: batchCode } : undefined,
    });
    return response.data;
  });
};

export const createJwxkAutomationTask = async (payload) => {
  const response = await api.post('/api/course-selection/jwxk/automation/tasks', payload);
  return response.data;
};

export const actionJwxkAutomationTask = async (taskId, action, options = {}) => {
  const response = await api.post(`/api/course-selection/jwxk/automation/tasks/${action}`, {
    task_id: taskId, ...options,
  });
  return response.data;
};

export const syncJwxkAutomationTaskTimes = async (payload) => {
  const response = await api.post('/api/course-selection/jwxk/automation/tasks/sync-batch-times', payload);
  return response.data;
};

export const getJwxkAutomationSettings = async (batchCode) => {
  const response = await api.get(`/api/course-selection/jwxk/batches/${encodeURIComponent(batchCode)}/automation-settings`);
  return response.data;
};

const automationPreferences = payload => {
  const writableKeys = [
    'fallback_seconds', 'vacancy_seconds', 'strategy_schedule_mode', 'rebalance_seconds', 'force_final_rebalance',
    'final_check_minutes', 'final_notice_minutes', 'final_notice_latest_enabled', 'final_notice_latest_time',
    'mail_enabled', 'notify_round_start', 'notify_round_end', 'notify_round_report', 'notify_final_rebalance',
    'notify_weight_attention', 'notify_pinned_weight', 'notify_capacity_transition', 'notify_over_capacity',
    'notify_underfilled_warning', 'notify_grab_result', 'notify_grab_attention',
    'notify_grab_overdue', 'notify_vacancy', 'over_capacity_ratio',
  ];
  return Object.fromEntries(
    writableKeys.filter(key => Object.prototype.hasOwnProperty.call(payload || {}, key))
      .map(key => [key, payload[key]]),
  );
};

export const getAutomationDefaults = async profile => {
  const response = await api.get(`/api/course-selection/jwxk/automation-defaults/${profile}`);
  return response.data;
};

export const resetAutomationDefaults = async profile => (
  await api.delete(`/api/course-selection/jwxk/automation-defaults/${profile}`)
).data;

export const saveAutomationDefaults = async (profile, settings) => {
  const response = await api.put(`/api/course-selection/jwxk/automation-defaults/${profile}`, automationPreferences(settings));
  return response.data;
};

export const resetJwxkAutomationSettings = batchCode => api.delete(
  `/api/course-selection/jwxk/batches/${encodeURIComponent(batchCode)}/automation-settings`,
);

export const updateJwxkAutomationSettings = async (batchCode, payload) => {
  const writablePayload = automationPreferences(payload);
  const response = await api.put(`/api/course-selection/jwxk/batches/${encodeURIComponent(batchCode)}/automation-settings`, writablePayload);
  return response.data;
};

// ── 教学质量评价 API ─────────────────────────────────────────────────────────

/**
 * 获取评教任务列表（一级页面）
 * @param {string} xnxq - 可选学年学期；省略时由后端探测当前默认学期
 */
export const getEvaluationTasks = async (xnxq) => {
  const response = xnxq
    ? await api.get('/api/evaluation/tasks', { params: { xnxq } })
    : await api.get('/api/evaluation/tasks');
  return response.data;
};

/**
 * 获取评教任务下的课程列表（二级页面）
 * @param {string} taskId - 任务ID
 * @param {string} xnxq - 可选学年学期；省略时由后端探测当前默认学期
 */
export const getEvaluationCourses = async (taskId, xnxq) => {
  const response = xnxq
    ? await api.get(`/api/evaluation/tasks/${taskId}/courses`, { params: { xnxq } })
    : await api.get(`/api/evaluation/tasks/${taskId}/courses`);
  return response.data;
};

/**
 * 获取课程的评教指标体系
 * @param {string} xspjid - 学生评教ID
 * @param {string} taskId - 任务ID
 */
export const getEvaluationIndicators = async (xspjid, taskId) => {
  const response = await api.get(`/api/evaluation/courses/${xspjid}/indicators`, {
    params: { task_id: taskId }
  });
  return response.data;
};

/**
 * 提交评教结果（单门课程）
 * @param {string} taskId - 任务ID
 * @param {string} xspjid - 学生评教ID（课程标识）
 * @param {string} strategy - 评分策略: highest/lowest/custom
 * @param {Object} customScores - 自定义分数映射
 * @param {Object} textResults - 文本型指标内容 {zbid: text}
 * @param {boolean} dryRun - true 仅预览；必须显式 false 才真实提交
 */
export const submitEvaluation = async (
  taskId,
  xspjid,
  strategy = 'highest',
  customScores = null,
  textResults = null,
  dryRun = true,
  reason = '',
) => {
  const data = { task_id: taskId, xspjid, strategy, dry_run: dryRun };
  if (reason) data.reason = reason;
  if (customScores) data.custom_scores = customScores;
  if (textResults) data.text_results = textResults;
  const response = await api.post('/api/evaluation/submit', data, { authRecoveryRetry: false });
  // 附加 task_id 和 xspjid 供前端使用
  const result = response.data;
  result._taskId = taskId;
  result._xspjid = xspjid;
  return result;
};

/**
 * 批量评教（指定任务下选中的未评课程）
 * @param {string} taskId - 评教任务ID
 * @param {string} strategy - 评分策略
 * @param {Object} customScores - 自定义分数映射
 * @param {string[]} xspjids - 选中的学生评教ID列表
 * @param {boolean} dryRun - true 仅预览；必须显式 false 才真实提交
 */
export const batchEvaluation = async (
  taskId,
  strategy = 'highest',
  customScores = null,
  xspjids = null,
  dryRun = true,
) => {
  const data = { task_id: taskId, strategy, dry_run: dryRun };
  if (customScores) data.custom_scores = customScores;
  if (xspjids) data.xspjids = xspjids;
  const response = await api.post('/api/evaluation/batch', data, { authRecoveryRetry: false });
  return response.data;
};
export const getGpaPolicy = async (offline = false) => (
  await api.get(offline ? '/api/offline/gpa-policy' : '/api/gpa-policy')
).data;

export const saveGpaPolicy = async mode => (
  await api.put('/api/gpa-policy', { mode })
).data;
