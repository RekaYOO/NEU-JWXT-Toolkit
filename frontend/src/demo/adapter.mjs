import { getDemoResponse } from './fixtures.mjs';

export async function demoAdapter(config) {
  const { url, method, data, params } = config;
  const result = getDemoResponse(method, url, data ? JSON.parse(data) : null, params);
  if (!result || result.status >= 400) {
    const requestPath = String(url).split(/[?#]/, 1)[0];
    if (!result) console.warn(`[demo:missing-fixture] ${String(method).toUpperCase()} ${requestPath}`);
    const detail = result?.data?.detail || '在线演示暂不支持此操作，可以在安装版中使用。';
    const error = new Error(detail);
    error.config = config;
    error.response = { status: result?.status || 501, data: { detail }, headers: {}, config };
    throw error;
  }
  return { status: result.status, statusText: '', data: result.data, headers: {}, config };
}
