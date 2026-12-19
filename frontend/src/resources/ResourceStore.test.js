jest.mock('../services/api', () => ({
  getCachedAcademicReport: jest.fn(),
  getCachedScores: jest.fn(),
  getFestivalActivitiesCache: jest.fn(),
  getOfflineAcademicReport: jest.fn(),
  getOfflineFestivalActivities: jest.fn(),
  getOfflineResearchTraining: jest.fn(),
  getOfflineScores: jest.fn(),
  getResearchTrainingCache: jest.fn(),
  requestCacheRefresh: jest.fn(),
  waitForCacheRefreshJob: jest.fn(),
}));

jest.mock('../services/ClientUpdateScheduler', () => ({
  subscribeClientUpdates: jest.fn(() => () => {}),
}));

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ResourceProvider, deriveCachedResourceLoading, useCachedResource,
} from './ResourceStore';
import {
  getCachedAcademicReport, getFestivalActivitiesCache, requestCacheRefresh, waitForCacheRefreshJob,
} from '../services/api';
import { subscribeClientUpdates } from '../services/ClientUpdateScheduler';

const FestivalResourceProbe = () => {
  const resource = useCachedResource('festival-activities');
  return (
    <div data-testid="festival-resource-state">
      {resource.loading ? 'loading' : 'idle'}|{resource.data ? 'data' : 'no-data'}
      {resource.syncError && `|${resource.syncError}`}
    </div>
  );
};

const ReportResourceProbe = () => {
  const resource = useCachedResource('academic-report');
  return <div>{resource.data?.credit_summary?.total_required}|{resource.syncError}</div>;
};

describe('cached resource loading state', () => {
  beforeAll(() => {
    global.IS_REACT_ACT_ENVIRONMENT = true;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    subscribeClientUpdates.mockReturnValue(() => {});
  });

  test('preserves the cached plan when the report API response is invalid', async () => {
    getCachedAcademicReport.mockResolvedValue({
      categories: [{ name: '专业课' }], credit_summary: { total_required: 160 },
      cache: { revision: 'complete-plan', is_stale: true },
    });
    requestCacheRefresh.mockResolvedValue({ status: 'queued', job_id: 'report-job' });
    waitForCacheRefreshJob.mockResolvedValue({ status: 'failed', error_kind: 'AcademicReportResponseError' });
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(<ResourceProvider><ReportResourceProbe /></ResourceProvider>);
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(container.textContent).toBe('160|培养计划接口未返回有效报告，已保留上次数据，请稍后重试');
    await act(async () => root.unmount());
  });

  test('recovers the same account after a failed read and clears the warning for an unchanged revision', async () => {
    getCachedAcademicReport.mockResolvedValue({
      credit_summary: { total_required: 160 }, cache: { revision: 'same', is_stale: true },
    });
    requestCacheRefresh.mockResolvedValue({ status: 'queued', job_id: 'report' });
    waitForCacheRefreshJob.mockResolvedValueOnce({ status: 'failed', error_kind: 'UPSTREAM_HTTP_ERROR' })
      .mockResolvedValue({ status: 'completed', changed: false });
    const container = document.createElement('div');
    const root = createRoot(container);
    const recovered = current_user => window.dispatchEvent(new CustomEvent('neu-auth-recovered', { detail: { current_user } }));
    await act(async () => root.render(<ResourceProvider identity="test"><ReportResourceProbe /></ResourceProvider>));
    expect(container.textContent).toBe('160|学校接口暂时不可用');
    expect(waitForCacheRefreshJob.mock.calls[0][1].timeoutMs).toBeGreaterThanOrEqual(450000);
    await act(async () => { recovered('other'); });
    expect(requestCacheRefresh).toHaveBeenCalledTimes(1);
    await act(async () => { recovered('test'); recovered('test'); });
    expect(requestCacheRefresh).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe('160|');
    await act(async () => root.unmount());
  });

  test('keeps a cache miss loading while its automatic refresh is active', () => {
    expect(deriveCachedResourceLoading({
      enabled: true,
      displayedData: null,
      state: { loading: false, syncState: 'running' },
    })).toBe(true);
  });

  test('does not cover available cache data with a loading state', () => {
    expect(deriveCachedResourceLoading({
      enabled: true,
      displayedData: { activities: [] },
      state: { loading: false, syncState: 'running' },
    })).toBe(false);
  });

  test('does not report loading before the user confirms cached mode', () => {
    expect(deriveCachedResourceLoading({
      enabled: false,
      displayedData: null,
      state: {},
    })).toBe(false);
  });

  test('treats an HTTP 200 available:false payload as a miss and starts refresh', async () => {
    getFestivalActivitiesCache.mockResolvedValue({
      available: false,
      activities: [],
      warnings: [],
    });
    requestCacheRefresh.mockReturnValue(new Promise(() => {}));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <ResourceProvider>
          <FestivalResourceProbe />
        </ResourceProvider>,
      );
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(getFestivalActivitiesCache).toHaveBeenCalledTimes(1);
    expect(requestCacheRefresh).toHaveBeenCalledWith(
      'festival-activities',
      expect.objectContaining({ reason: 'page_swr' }),
    );
    expect(container.textContent).toBe('loading|no-data');

    await act(async () => root.unmount());
    container.remove();
  });

  test('does not discard the first cache read when the provider mounts with an identity', async () => {
    let resolveCache;
    getFestivalActivitiesCache.mockReturnValue(new Promise(resolve => {
      resolveCache = resolve;
    }));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <ResourceProvider identity="test-account">
          <FestivalResourceProbe />
        </ResourceProvider>,
      );
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(container.textContent).toBe('loading|no-data');

    await act(async () => {
      resolveCache({
        activities: [{ id: 'cached' }],
        cache: { revision: 'r1', is_stale: false },
      });
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(container.textContent).toBe('idle|data');
    expect(getFestivalActivitiesCache).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    container.remove();
  });

  test.each([null, { status: 'queued' }, { status: 'running' }])(
    'exits loading when the job watcher times out with %p',
    async job => {
      getFestivalActivitiesCache.mockResolvedValue({ available: false });
      requestCacheRefresh.mockResolvedValue({ status: 'queued', job_id: 'job-1' });
      waitForCacheRefreshJob.mockResolvedValue(job);
      const container = document.createElement('div');
      const root = createRoot(container);
      await act(async () => {
        root.render(<ResourceProvider><FestivalResourceProbe /></ResourceProvider>);
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      expect(container.textContent).toContain('idle|no-data|等待后台同步超时');
      await act(async () => root.unmount());
    },
  );
});
