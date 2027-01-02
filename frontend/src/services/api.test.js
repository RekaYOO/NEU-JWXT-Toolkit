const loadApiWithAxios = () => {
  let rejectResponse;
  let prepareRequest;
  let apiModule;
  const client = {
    get: jest.fn(),
    post: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
    request: jest.fn(),
    interceptors: {
      request: { use: jest.fn(prepare => { prepareRequest = prepare; }) },
      response: {
        use: jest.fn((resolve, reject) => {
          rejectResponse = reject;
        }),
      },
    },
  };

  jest.resetModules();
  jest.doMock('axios', () => ({
    __esModule: true,
    default: { create: jest.fn(() => client) },
  }));
  jest.isolateModules(() => {
    apiModule = require('./api');
  });
  return { client, rejectResponse, prepareRequest, apiModule };
};

test('cache polling stops for a superseded identity while active observers can finish', async () => {
  const { client, apiModule } = loadApiWithAxios();
  const completed = { status: 'completed' };
  client.get.mockResolvedValue({ data: completed });
  let current = true;
  const options = { intervalMs: 1, isCurrent: () => current, onUpdate: jest.fn() };
  const previous = apiModule.waitForCacheRefreshJob('previous', options);
  const shared = apiModule.waitForCacheRefreshJob('shared', options);
  const active = apiModule.waitForCacheRefreshJob('shared');
  current = false;
  await expect(previous).resolves.toBeNull();
  await expect(active).resolves.toEqual(completed);
  await shared;
  expect(client.get).toHaveBeenCalledTimes(1);
  expect(client.get).toHaveBeenCalledWith('/api/cache/jobs/shared', expect.any(Object));
  expect(options.onUpdate).not.toHaveBeenCalled();
});

test.each(['completed', 'failed', 'cancelled'])('personal timetable follows the pending job until %s', async status => {
  const { client, apiModule } = loadApiWithAxios();
  const timetable = { term_code: '2026-1', cache: { last_checked_at: '2026-09-11T12:00:00Z' }, courses: [] };
  client.get.mockResolvedValueOnce({ status: 202, data: { job_id: 'refresh' } })
    .mockResolvedValueOnce({ data: { status } })
    .mockResolvedValueOnce({ data: { personal: [{ term_code: '2026-2' }, timetable] } });
  const request = apiModule.getPersonalTimetable(timetable.term_code, true);
  if (status === 'completed') await expect(request).resolves.toEqual(timetable);
  else await expect(request).rejects.toThrow('课表核验未完成');
  expect(client.get.mock.calls.map(([url]) => url)).toEqual([
    '/api/timetable/personal', '/api/cache/jobs/refresh',
    ...(status === 'completed' ? ['/api/timetable/bootstrap'] : []),
  ]);
});

test('outline attachments hand the downloaded file token to the Android picker', async () => {
  const { client, apiModule } = loadApiWithAxios();
  const saveFile = jest.fn();
  window.NeuNative = { saveFile };
  try {
    const blob = new Blob([], { type: 'application/pdf' });
    blob.__neuNativeFileToken = 'fixture-file';
    client.post.mockResolvedValue({ data: blob });
    await apiModule.downloadCourseOutlineAttachment('fixture-id', 'outline.pdf');
    expect(client.post).toHaveBeenCalledWith('/api/course-outlines/attachments/download', { token: 'fixture-id', filename: 'outline.pdf' }, { responseType: 'blob', nativeDownload: true });
    expect(saveFile).toHaveBeenCalledWith('outline.pdf', 'application/pdf', '@native:fixture-file');
  } finally {
    delete window.NeuNative;
  }
});

test('only a batch defers the catalog refresh and neither journal write can replay', async () => {
  const { client, apiModule } = loadApiWithAxios();
  const topic = { batch_id: 'batch', record_id: 'record' };
  const path = '/api/research-training/books/batch/record/submit';
  client.post.mockResolvedValue({ data: { state: 'confirmed' } });
  await apiModule.submitJournal(topic, 7, 2);
  await apiModule.submitJournal(topic, 7, 4, { deferRefresh: true });
  expect(client.post).toHaveBeenNthCalledWith(1, path, { revision: 7, week: 2 },
    expect.objectContaining({ authRecoveryRetry: false, params: undefined }));
  expect(client.post).toHaveBeenNthCalledWith(2, path, { revision: 7, week: 4 },
    expect.objectContaining({ authRecoveryRetry: false, params: { defer_refresh: true } }));
});

test('summary checks and writes use a separate endpoint and never replay uploads', async () => {
  const { client, apiModule } = loadApiWithAxios();
  const topic = { batch_id: 'batch', record_id: 'confirmed', topic_id: 'other' };
  const base = '/api/research-training/books/batch/confirmed/summary';
  client.get.mockResolvedValue({ data: { state: 'ready' } });
  client.post.mockResolvedValue({ data: { state: 'unknown' } });
  await apiModule.getResearchSummaryStatus(topic, 8);
  expect(client.get).toHaveBeenCalledWith(base + '/status', { params: { revision: 8 } });
  expect(client.post).not.toHaveBeenCalled();
  await apiModule.submitResearchSummary(topic, 8, 'version', true);
  expect(client.post).toHaveBeenCalledWith(base + '/submit', { revision: 8, version: 'version', replace: true },
    expect.objectContaining({ authRecoveryRetry: false }));
});

test('primary password requests forward cancellation and skip automatic session recovery', async () => {
  const { client, apiModule } = loadApiWithAxios();
  const { signal } = new AbortController();
  client.post.mockResolvedValue({ data: { success: true } });
  await apiModule.login('fixture-student', 'fixture-password', true, 'direct', signal);
  await apiModule.startWebVPNPasswordLogin('fixture-student', 'fixture-password', true, 'primary', signal);

  expect(client.post).toHaveBeenNthCalledWith(1, '/api/login', expect.any(Object), { signal, skipAuthRedirect: true });
  expect(client.post).toHaveBeenNthCalledWith(2, '/api/webvpn/password/start', expect.any(Object), { signal, skipAuthRedirect: true });
});

describe('JWXK automation settings API', () => {
  test('experiment writes and verification never replay through auth recovery', async () => {
    const { client, apiModule } = loadApiWithAxios();
    client.post.mockResolvedValue({ data: { code: '0' } });
    client.get.mockResolvedValue({ data: {} });
    const input = { term: '2026-2027-1', task_id: 'task', project_code: 'project', round_id: 'round' };
    await apiModule.selectExperimentRound(input);
    await apiModule.deselectExperimentRound(input);
    await apiModule.verifyExperimentOperation(input);
    for (const [, , options] of client.post.mock.calls) expect(options.authRecoveryRetry).toBe(false);
    await apiModule.getExperimentRounds('task/id', 'course', 'project', input.term);
    expect(client.get).toHaveBeenCalledWith('/api/experiment-courses/task%2Fid/rounds', expect.any(Object));
  });
  test('token recovery endpoints stay outside school session recovery', async () => {
    const { client, apiModule, rejectResponse } = loadApiWithAxios();
    client.get.mockResolvedValue({ data: {} });
    client.post.mockResolvedValue({ data: {} });
    await apiModule.getAuthRecoveryStatus('synthetic-token');
    await apiModule.startAuthRecovery('synthetic-token');
    await apiModule.pollAuthRecovery('synthetic-token');
    await apiModule.refreshAuthRecoveryCaptcha('synthetic-token');
    await apiModule.sendAuthRecoverySMS('synthetic-token', 'captcha');
    await apiModule.verifyAuthRecoverySMS('synthetic-token', 'code');
    await apiModule.cancelAuthRecovery('synthetic-token');
    for (const [, options] of client.get.mock.calls) expect(options.skipAuthRedirect).toBe(true);
    for (const [, , options] of client.post.mock.calls) expect(options.skipAuthRedirect).toBe(true);
    const failure = { response: { status: 401, data: {} }, config: { url: '/api/auth-recovery/synthetic-token/status', skipAuthRedirect: true } };
    const before = client.get.mock.calls.length;
    await expect(rejectResponse(failure)).rejects.toBe(failure);
    expect(client.get.mock.calls.length).toBe(before);
  });
  test('administrator endpoints never start school authentication recovery', async () => {
    const { client, apiModule, rejectResponse } = loadApiWithAxios();
    client.get.mockResolvedValue({ data: {} });
    client.post.mockResolvedValue({ data: {} });
    await apiModule.getAdminStatus();
    await apiModule.getAdminAccounts();
    await apiModule.addAdminAccount('20990001');
    await apiModule.changeAdminAccount('20990001', 'stop');
    for (const [, options] of client.get.mock.calls) expect(options.skipAuthRedirect).toBe(true);
    for (const [, , options] of client.post.mock.calls) expect(options.skipAuthRedirect).toBe(true);
    const failure = { response: { status: 401, data: { error_code: 'ADMIN_REQUIRED' } }, config: { url: '/api/admin/accounts', skipAuthRedirect: true } };
    const before = client.get.mock.calls.length;
    await expect(rejectResponse(failure)).rejects.toBe(failure);
    expect(client.get.mock.calls.length).toBe(before);
  });
  test('GPA file writes preserve revisions and escape filenames', async () => {
    const { client, apiModule } = loadApiWithAxios();
    client.post.mockResolvedValue({ data: { revision: 3 } });
    client.get.mockResolvedValue({ data: { courses: [], _document_revision: 3 } });
    client.delete.mockResolvedValue({ data: { success: true } });
    await apiModule.exportGPASimulation('方案#.json', { courses: [] }, 2);
    expect(client.post).toHaveBeenCalledWith('/api/gpa-simulation/export', {
      filename: '方案#.json', data: { courses: [] }, revision: 2,
    });
    await apiModule.getGPASimulationFile('方案#.json');
    expect(client.get).toHaveBeenCalledWith(`/api/gpa-simulation/file/${encodeURIComponent('方案#.json')}`);
    await apiModule.deleteGPASimulationFile('方案#.json', 3);
    expect(client.delete).toHaveBeenCalledWith(`/api/gpa-simulation/file/${encodeURIComponent('方案#.json')}`, { headers: { 'If-Match': '3' } });
    await apiModule.renameGPASimulationFile('方案#.json', '新方案.json', 3);
    expect(client.post).toHaveBeenLastCalledWith('/api/gpa-simulation/rename', {
      filename: '方案#.json', new_filename: '新方案.json', revision: 3,
    });
  });
  test('does not send an invalid timetable term during page bootstrap', async () => {
    const { client, apiModule } = loadApiWithAxios();
    await expect(apiModule.getPersonalTimetable('undefined')).rejects.toMatchObject({
      code: 'ERR_INVALID_TIMETABLE_TERM',
    });
    expect(client.get).not.toHaveBeenCalled();
  });

  test('agenda saves exclude response-only lifecycle state', async () => {
    const { client, apiModule } = loadApiWithAxios();
    client.put.mockResolvedValue({ data: { revision: 4, events: [], moves: [], semester_ended: false } });
    await apiModule.saveTimetableAgenda('2026-2027-1', { revision: 3, events: [], moves: [], semester_ended: false });
    expect(client.put).toHaveBeenCalledWith('/api/timetable/agenda', { revision: 3, events: [], moves: [] }, { params: { term_code: '2026-2027-1' } });
  });
  test('does not submit response-only batch and SMTP fields', async () => {
    const { client, apiModule } = loadApiWithAxios();
    client.put.mockResolvedValue({ data: { strategy_schedule_mode: 'final_windows' } });

    await apiModule.updateJwxkAutomationSettings('batch-1', {
      batch_code: 'batch-1', batch_name: '轮次', smtp_configured: true,
      smtp_status: '邮件通道可用', strategy_schedule_mode: 'final_windows',
      rebalance_seconds: 600, final_check_minutes: 4,
      final_notice_minutes: 20, final_notice_latest_enabled: false, final_notice_latest_time: '21:30',
      mail_enabled: true, notify_round_start: true, notify_round_end: true,
      notify_grab_attention: false, notify_grab_overdue: true, notify_vacancy: true,
      unknown_readonly_field: 'ignored',
    });

    expect(client.put).toHaveBeenCalledWith(
      '/api/course-selection/jwxk/batches/batch-1/automation-settings',
      {
        strategy_schedule_mode: 'final_windows',
        rebalance_seconds: 600,
        final_check_minutes: 4,
        final_notice_minutes: 20,
        final_notice_latest_enabled: false,
        final_notice_latest_time: '21:30',
        mail_enabled: true,
        notify_round_start: true,
        notify_round_end: true,
        notify_grab_attention: false, notify_grab_overdue: true, notify_vacancy: true,
      },
    );
  });

  test('targets JWXK for in-page WebVPN password and QR recovery', async () => {
    const { client, apiModule } = loadApiWithAxios();
    client.post.mockResolvedValue({ data: { success: true, status: 'pending' } });

    await apiModule.startWebVPNQRLogin('20250001', 'jwxk');
    await apiModule.startWebVPNPasswordLogin('20250001', 'secret', true, 'jwxk');

    expect(client.post).toHaveBeenNthCalledWith(1, '/api/webvpn/qr/start', {
      username: '20250001', target_service: 'jwxk',
    });
    expect(client.post).toHaveBeenNthCalledWith(2, '/api/webvpn/password/start', {
      username: '20250001', password: 'secret', remember: true, target_service: 'jwxk',
    }, { signal: undefined, skipAuthRedirect: false });
  });

  test('saves the JWXK route locally before starting a separate probe', async () => {
    const { client, apiModule } = loadApiWithAxios();
    client.put.mockResolvedValue({ data: { service_auth_state: 'checking' } });

    await apiModule.updateJwxkSettings('follow');

    expect(client.put).toHaveBeenCalledWith(
      '/api/course-selection/jwxk/settings',
      { network_mode: 'follow' },
      { params: { probe: false }, timeout: 5000 },
    );
  });

  test('separates the remote JWXK probe budget from local metadata requests', async () => {
    const { client, apiModule } = loadApiWithAxios();
    client.get.mockResolvedValue({ data: {} });
    await apiModule.getJwxkStatus();
    await apiModule.getJwxkStatus({ params: { probe: false }, timeout: 5000 });
    expect(client.get).toHaveBeenNthCalledWith(1, '/api/course-selection/jwxk/status',
      expect.objectContaining({ timeout: 60000 }));
    expect(client.get).toHaveBeenNthCalledWith(2, '/api/course-selection/jwxk/status',
      expect.objectContaining({ params: { probe: false }, timeout: 5000 }));
  });

  test('treats an unavailable avatar as an empty optional resource', async () => {
    const { client, apiModule } = loadApiWithAxios();
    client.get.mockResolvedValue({
      status: 204,
      headers: { 'x-avatar-unavailable': 'true' },
      data: new Blob([]),
    });

    await expect(apiModule.getUserAvatar(true)).resolves.toBeNull();
    expect(client.get).toHaveBeenCalledWith('/api/user/avatar', {
      params: { refresh: true }, responseType: 'blob', timeout: 12000,
    });
  });
});

describe('API validation error text', () => {
  test('exposes API validation details instead of Axios default text', async () => {
    const { rejectResponse } = loadApiWithAxios();
    const error = new Error('Request failed with status code 422');
    error.response = {
      status: 422,
      data: { detail: [{ loc: ['body', 'term_code'], msg: 'String should match pattern' }] },
    };
    await expect(rejectResponse(error)).rejects.toBe(error);
    expect(error.message).toContain('body.term_code');
    expect(error.message).toContain('String should match pattern');
  });
});

describe('WebVPN error compatibility helpers', () => {
  test('prefer stable error codes and recognize expired flows', () => {
    const { apiModule } = loadApiWithAxios();
    expect(apiModule.getWebVPNErrorCode({
      error_code: 'WEBVPN_FLOW_EXPIRED',
      message: '旧版提示',
    })).toBe('WEBVPN_FLOW_EXPIRED');
    expect(apiModule.isWebVPNFlowInvalid({
      error_code: 'WEBVPN_FLOW_EXPIRED',
    })).toBe(true);
    expect(apiModule.getWebVPNErrorMessage({
      response: { data: { message: '服务端提示' } },
    })).toBe('服务端提示');
    expect(apiModule.isWebVPNCampusNetworkBlocked({
      error_code: 'WEBVPN_CAMPUS_NETWORK_BLOCKED',
    })).toBe(true);
    expect(apiModule.isWebVPNCampusNetworkBlocked({
      error_code: 'WEBVPN_UNKNOWN_ERROR',
    })).toBe(false);
  });
});

describe('client bootstrap and request coalescing', () => {
  test('reuses timetable data already returned by the aggregate bootstrap', async () => {
    const { client, apiModule } = loadApiWithAxios();
    client.get.mockResolvedValue({
      data: {
        auth: { is_logged_in: true },
        timetable: { current: '2026-2027-1', terms: [], personal: [] },
      },
    });

    await apiModule.getClientBootstrap();
    const timetable = await apiModule.getTimetableBootstrap();

    expect(timetable.current).toBe('2026-2027-1');
    expect(client.get).toHaveBeenCalledTimes(1);
  });

  test('coalesces simultaneous automation status polls for the same batch', async () => {
    const { client, apiModule } = loadApiWithAxios();
    let resolve;
    client.get.mockReturnValue(new Promise(done => { resolve = done; }));

    const first = apiModule.listJwxkAutomationTasks('batch-1');
    const second = apiModule.listJwxkAutomationTasks('batch-1');
    resolve({ data: { tasks: [] } });

    await expect(first).resolves.toEqual({ tasks: [] });
    await expect(second).resolves.toEqual({ tasks: [] });
    expect(client.get).toHaveBeenCalledTimes(1);
  });

  test('a completed avatar refresh and new account cannot join a stale in-flight read', async () => {
    const { client, apiModule } = loadApiWithAxios();
    let release;
    client.get.mockReturnValueOnce(new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce({ data: new Blob(['updated']), headers: { etag: 'r2', 'x-cache-fresh-for-ms': '123' } })
      .mockResolvedValueOnce({ data: new Blob(['other']), headers: { etag: 'other' } });
    const first = apiModule.getUserAvatarCache('first');
    await expect(apiModule.getUserAvatarCache('first', 'r2')).resolves.toMatchObject({ revision: 'r2', fresh_for_ms: 123 });
    apiModule.markAuthSessionAuthenticated();
    await expect(apiModule.getUserAvatarCache('second')).resolves.toMatchObject({ revision: 'other' });
    release({ data: new Blob(['old']), headers: { etag: 'r1' } });
    await expect(first).resolves.toMatchObject({ revision: 'r1' });
  });

  test('an unconsumed avatar from the previous login is discarded', async () => {
    const { client, apiModule } = loadApiWithAxios();
    client.get.mockResolvedValueOnce({ data: {
      auth: { current_user: 'first' }, avatar: { image_base64: 'b2xk', revision: 'old' },
    } }).mockResolvedValueOnce({ status: 204 });
    await apiModule.getClientBootstrap();
    apiModule.markAuthSessionAuthenticated();
    await expect(apiModule.getUserAvatarCache('first')).resolves.toBeNull();
  });

  test('coalesces simultaneous reads of the server avatar cache', async () => {
    const { client, apiModule } = loadApiWithAxios();
    let resolve;
    client.get.mockReturnValue(new Promise(done => { resolve = done; }));

    const first = apiModule.getUserAvatarCache();
    const second = apiModule.getUserAvatarCache();
    resolve({
      status: 200,
      data: new Blob(['avatar'], { type: 'image/png' }),
      headers: { etag: '"avatar-revision"' },
    });

    await expect(first).resolves.toMatchObject({ revision: 'avatar-revision' });
    await expect(second).resolves.toMatchObject({ revision: 'avatar-revision' });
    expect(client.get).toHaveBeenCalledTimes(1);
  });
});

describe('Evaluation API term discovery', () => {
  test('omits xnxq so the backend can discover the current evaluation cycle', async () => {
    const { client, apiModule } = loadApiWithAxios();
    client.get.mockResolvedValue({ data: { tasks: [] } });

    await apiModule.getEvaluationTasks();
    await apiModule.getEvaluationCourses('task-id');

    expect(client.get).toHaveBeenNthCalledWith(1, '/api/evaluation/tasks');
    expect(client.get).toHaveBeenNthCalledWith(
      2,
      '/api/evaluation/tasks/task-id/courses'
    );
  });

  test('still forwards an explicitly selected evaluation cycle', async () => {
    const { client, apiModule } = loadApiWithAxios();
    client.get.mockResolvedValue({ data: { tasks: [] } });

    await apiModule.getEvaluationTasks('2026-2027-1');
    await apiModule.getEvaluationCourses('task-id', '2026-2027-1');

    expect(client.get).toHaveBeenNthCalledWith(1, '/api/evaluation/tasks', {
      params: { xnxq: '2026-2027-1' },
    });
    expect(client.get).toHaveBeenNthCalledWith(
      2,
      '/api/evaluation/tasks/task-id/courses',
      { params: { xnxq: '2026-2027-1' } }
    );
  });
});

describe('Shared service verification', () => {
  test.each([
    ['evaluation', '/api/evaluation/submit', 503],
    ['cas', '/api/plugins/library/business/rooms', 403],
  ])('%s uses the existing verification dialog without replay', async (target, url, status) => {
    sessionStorage.clear();
    const { client, rejectResponse } = loadApiWithAxios();
    const pending = { required: true, target_service: target, flow_id: 'fixture' };
    const observed = jest.fn();
    window.addEventListener('neu-auth-pending', observed);
    try {
      const error = { config: { url }, response: { status, data: { pending_auth: pending } } };
      await expect(rejectResponse(error)).rejects.toBe(error);
      expect(observed).toHaveBeenCalledWith(expect.objectContaining({ detail: pending }));
      expect(client.request).not.toHaveBeenCalled();
      error.config.signal = { aborted: true };
      await expect(rejectResponse(error)).rejects.toBe(error);
      expect(observed).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('neu-auth-pending', observed);
    }
  });
});

describe('Evaluation API safety mode', () => {
  test('preview is the default and real submission requires explicit false', async () => {
    const { client, apiModule } = loadApiWithAxios();
    client.post.mockResolvedValue({ data: { success: true, dry_run: true } });

    await apiModule.submitEvaluation('task', 'course');
    await apiModule.submitEvaluation(
      'task', 'course', 'highest', null, null, false,
    );

    expect(client.post).toHaveBeenNthCalledWith(1, '/api/evaluation/submit', {
      task_id: 'task',
      xspjid: 'course',
      strategy: 'highest',
      dry_run: true,
    }, { authRecoveryRetry: false });
    expect(client.post).toHaveBeenNthCalledWith(2, '/api/evaluation/submit', {
      task_id: 'task',
      xspjid: 'course',
      strategy: 'highest',
      dry_run: false,
    }, { authRecoveryRetry: false });
  });

  test('batch preview also defaults to non-writing mode', async () => {
    const { client, apiModule } = loadApiWithAxios();
    client.post.mockResolvedValue({ data: { success_count: 1, dry_run: true } });

    await apiModule.batchEvaluation('task', 'lowest', null, ['course']);

    expect(client.post).toHaveBeenCalledWith('/api/evaluation/batch', {
      task_id: 'task',
      strategy: 'lowest',
      xspjids: ['course'],
      dry_run: true,
    }, { authRecoveryRetry: false });
  });
});

describe('API silent authentication recovery', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  test('401 时静默恢复并自动重试原请求一次', async () => {
    const { client, rejectResponse } = loadApiWithAxios();
    const dispatch = jest.spyOn(window, 'dispatchEvent');
    client.get.mockResolvedValue({ data: { is_logged_in: true } });
    client.request.mockResolvedValue({ data: { ok: true } });

    const result = await rejectResponse({
      response: { status: 401, data: {} },
      config: { url: '/api/academic-report/cache', method: 'get' },
    });

    expect(client.get).toHaveBeenCalledWith('/api/status', {
      skipAuthRedirect: true,
    });
    expect(client.request).toHaveBeenCalledWith(expect.objectContaining({
      url: '/api/academic-report/cache',
      _silentAuthRecoveryRetried: true,
    }));
    expect(dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'neu-auth-required' })
    );
    expect(result).toEqual({ data: { ok: true } });
    dispatch.mockRestore();
  });

  test('恢复失败后才通知应用进入登录失效流程', async () => {
    const { client, rejectResponse } = loadApiWithAxios();
    const events = [];
    const listener = event => events.push(event.type);
    window.addEventListener('neu-auth-required', listener);
    client.get.mockResolvedValue({ data: { is_logged_in: false } });
    const error = {
      response: { status: 401, data: {} },
      config: { url: '/api/academic-report/cache', method: 'get' },
    };

    await expect(rejectResponse(error)).rejects.toBe(error);

    expect(client.request).not.toHaveBeenCalled();
    expect(events).toEqual(['neu-auth-required']);
    window.removeEventListener('neu-auth-required', listener);
  });

  test('已重试请求再次 401 时不循环自动登录', async () => {
    const { client, rejectResponse } = loadApiWithAxios();
    client.get.mockResolvedValue({ data: { is_logged_in: true } });
    const required = jest.fn();
    window.addEventListener('neu-auth-required', required, { once: true });
    const error = {
      response: { status: 401, data: {} },
      config: {
        url: '/api/academic-report/cache',
        method: 'get',
        _silentAuthRecoveryRetried: true,
      },
    };

    await expect(rejectResponse(error)).rejects.toBe(error);

    expect(client.get).toHaveBeenCalledTimes(1);
    expect(client.request).not.toHaveBeenCalled();
    expect(required).not.toHaveBeenCalled();
    window.removeEventListener('neu-auth-required', required);
  });

  test('主动退出标记存在时不再自动恢复', async () => {
    sessionStorage.setItem('neu_manual_logout', '1');
    const { client, rejectResponse } = loadApiWithAxios();
    const events = [];
    const listener = event => events.push(event.type);
    window.addEventListener('neu-auth-required', listener);
    const error = {
      response: { status: 401, data: {} },
      config: { url: '/api/academic-report/cache', method: 'get' },
    };

    await expect(rejectResponse(error)).rejects.toBe(error);

    expect(client.get).not.toHaveBeenCalled();
    expect(client.request).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    window.removeEventListener('neu-auth-required', listener);
  });

  test('恢复进行期间发生主动退出时不重试迟到请求', async () => {
    let finishRecovery;
    const { client, rejectResponse } = loadApiWithAxios();
    client.get.mockReturnValue(new Promise(resolve => {
      finishRecovery = resolve;
    }));
    const error = {
      response: { status: 401, data: {} },
      config: { url: '/api/academic-report/cache', method: 'get' },
    };

    const pending = rejectResponse(error);
    sessionStorage.setItem('neu_manual_logout', '1');
    finishRecovery({ data: { is_logged_in: true } });

    await expect(pending).rejects.toBe(error);
    expect(client.request).not.toHaveBeenCalled();
  });

  test('恢复进行期间手动登录成功时废弃旧失败和旧请求', async () => {
    let finishRecovery;
    const { client, rejectResponse, apiModule } = loadApiWithAxios();
    client.get.mockReturnValue(new Promise(resolve => {
      finishRecovery = resolve;
    }));
    client.request.mockResolvedValue({ data: { ok: true } });
    const events = [];
    const listener = event => events.push(event.type);
    window.addEventListener('neu-auth-required', listener);
    const error = {
      response: { status: 401, data: {} },
      config: { url: '/api/scores/cache', method: 'get' },
    };

    const pending = rejectResponse(error);
    apiModule.markAuthSessionAuthenticated();
    finishRecovery({ data: { is_logged_in: false, recovery: { status: 'manual_required' } } });

    await expect(pending).rejects.toBe(error);
    expect(client.request).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    window.removeEventListener('neu-auth-required', listener);
  });

  test('换号前发出的请求迟到时不探测或重放', async () => {
    const { client, rejectResponse, prepareRequest, apiModule } = loadApiWithAxios();
    const config = prepareRequest({ url: '/api/scores', method: 'get' });
    apiModule.markAuthSessionAuthenticated();
    const error = { config, response: { status: 401 } };
    await expect(rejectResponse(error)).rejects.toBe(error);
    expect(client.get).not.toHaveBeenCalled();
    expect(client.request).not.toHaveBeenCalled();
  });

  test('评教写入收到迟到 401 时同步已恢复状态且不重放', async () => {
    const { client, rejectResponse } = loadApiWithAxios();
    const status = { is_logged_in: true, current_user: '20990001', connection_revision: 'new' };
    client.get.mockResolvedValue({ data: status });
    const observed = jest.fn();
    window.addEventListener('neu-auth-confirmed', observed, { once: true });
    const error = { config: { url: '/api/evaluation/submit', method: 'post' }, response: { status: 401 } };
    await expect(rejectResponse(error)).rejects.toBe(error);
    expect(observed).toHaveBeenCalledWith(expect.objectContaining({ detail: status }));
    expect(client.request).not.toHaveBeenCalled();
  });

  test('并发 401 共享同一条静默恢复链', async () => {
    let finishRecovery;
    const { client, rejectResponse } = loadApiWithAxios();
    client.get.mockReturnValue(new Promise(resolve => {
      finishRecovery = resolve;
    }));
    client.request.mockResolvedValue({ data: { ok: true } });
    const firstError = {
      response: { status: 401, data: {} },
      config: { url: '/api/scores/cache', method: 'get' },
    };
    const secondError = {
      response: { status: 401, data: {} },
      config: { url: '/api/academic-report/cache', method: 'get' },
    };

    const first = rejectResponse(firstError);
    const second = rejectResponse(secondError);
    finishRecovery({ data: { is_logged_in: true } });

    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(client.get).toHaveBeenCalledTimes(1);
    expect(client.request).toHaveBeenCalledTimes(2);
  });

  test('短暂失败进入退避后继续轮询并恢复原请求', async () => {
    const { client, rejectResponse } = loadApiWithAxios();
    client.get
      .mockResolvedValueOnce({ data: {
        is_logged_in: false,
        recovery: { status: 'retry_wait', retry_after_seconds: 0 },
      } })
      .mockResolvedValueOnce({ data: {
        is_logged_in: true,
        recovery: { status: 'authenticated' },
      } });
    client.request.mockResolvedValue({ data: { ok: true } });

    await expect(rejectResponse({
      response: { status: 401, data: {} },
      config: { url: '/api/scores/cache', method: 'get' },
    })).resolves.toEqual({ data: { ok: true } });

    expect(client.get).toHaveBeenCalledTimes(2);
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  test('需要 WebVPN 人工验证时接管现有挑战且不误报全局登出', async () => {
    const { client, rejectResponse } = loadApiWithAxios();
    const events = [];
    const pending = event => events.push([event.type, event.detail]);
    const required = event => events.push([event.type, event.detail]);
    window.addEventListener('neu-auth-pending', pending);
    window.addEventListener('neu-auth-required', required);
    client.get.mockResolvedValue({ data: {
      is_logged_in: false,
      recovery: { status: 'interaction_required' },
      pending_auth: { required: true, flow_id: 'flow-1' },
    } });
    const error = {
      response: { status: 401, data: {} },
      config: { url: '/api/scores/cache', method: 'get' },
    };

    await expect(rejectResponse(error)).rejects.toBe(error);

    expect(events).toEqual([[
      'neu-auth-pending', { required: true, flow_id: 'flow-1' },
    ]]);
    window.removeEventListener('neu-auth-pending', pending);
    window.removeEventListener('neu-auth-required', required);
  });

  test('JWXK 401 使用选课子会话状态恢复而不是主教务状态', async () => {
    const { client, rejectResponse } = loadApiWithAxios();
    const dispatch = jest.spyOn(window, 'dispatchEvent');
    client.get.mockResolvedValue({ data: { service_authenticated: true } });
    client.request.mockResolvedValue({ data: { selected: [] } });

    await rejectResponse({
      response: { status: 401, data: {} },
      config: {
        url: '/api/course-selection/jwxk/selected',
        method: 'post',
        authRecoveryScope: 'jwxk',
      },
    });

    expect(client.get).toHaveBeenCalledWith(
      '/api/course-selection/jwxk/status',
      { skipAuthRedirect: true },
    );
    expect(client.request).toHaveBeenCalledWith(expect.objectContaining({
      authRecoveryScope: 'jwxk',
      _silentAuthRecoveryRetried: true,
    }));
    expect(dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'neu-auth-required' }),
    );
    dispatch.mockRestore();
  });

  test('选课目录的 503 会话错误只复查账号一次，普通 503、写操作和已重试请求均不触发', async () => {
    const { client, rejectResponse } = loadApiWithAxios();
    const config = { method: 'post', url: '/api/course-selection/jwxk/catalog/search', authRecoveryScope: 'jwxk' };
    const response = { status: 503, data: { error_code: 'SERVICE_AUTH_REQUIRED' } };
    client.get.mockResolvedValue({ data: { service_authenticated: true } });
    client.request.mockResolvedValue({ data: { groups: [] } });
    await rejectResponse({ config, response });
    expect(client.get).toHaveBeenCalledWith('/api/course-selection/jwxk/status', { skipAuthRedirect: true });
    expect(client.request).toHaveBeenCalledWith({ ...config, _silentAuthRecoveryRetried: true });
    for (const error of [
      { config, response: { status: 503, data: { error_code: 'UPSTREAM_UNAVAILABLE' } } },
      { config: { ...config, url: '/api/course-selection/jwxk/courses/select' }, response },
      { config: { ...config, _silentAuthRecoveryRetried: true }, response },
      { config: { ...config, skipAuthRedirect: true }, response },
    ]) await expect(rejectResponse(error)).rejects.toBe(error);
    expect(client.get).toHaveBeenCalledTimes(1);
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['getJwxkWeightBudget', 'weights/budget'],
    ['getJwxkSchedule', 'schedule'],
  ])('选课只读接口 %s 复用选课会话探测，恢复后仅重查一次', async (method, path) => {
    const { client, apiModule, rejectResponse } = loadApiWithAxios();
    client.post.mockResolvedValue({ data: {} });
    await apiModule[method]('batch');
    const [url, data, options] = client.post.mock.calls[0];
    expect(url).toBe(`/api/course-selection/jwxk/${path}`);
    expect(options.authRecoveryScope).toBe('jwxk');
    const config = { method: 'post', url, data, ...options };
    const response = { status: 503, data: { error_code: 'SERVICE_AUTH_REQUIRED' } };
    client.get.mockResolvedValue({ data: { service_authenticated: true } });
    client.request.mockResolvedValue({ data: {} });
    await rejectResponse({ config, response });
    expect(client.get).toHaveBeenCalledWith('/api/course-selection/jwxk/status', { skipAuthRedirect: true });
    expect(client.request).toHaveBeenCalledWith({ ...config, _silentAuthRecoveryRetried: true });
    const repeated = { config: client.request.mock.calls[0][0], response };
    await expect(rejectResponse(repeated)).rejects.toBe(repeated);
    expect(client.get).toHaveBeenCalledTimes(1);
  });

  test('JWXK 子会话恢复失败不会误报整个教务会话失效', async () => {
    const { client, rejectResponse } = loadApiWithAxios();
    const events = [];
    const listener = event => events.push(event.type);
    window.addEventListener('neu-auth-required', listener);
    client.get.mockResolvedValue({ data: {
      primary_authenticated: true,
      service_authenticated: false,
    } });
    const error = {
      response: { status: 401, data: {} },
      config: {
        url: '/api/course-selection/jwxk/selected',
        method: 'post',
        authRecoveryScope: 'jwxk',
      },
    };

    await expect(rejectResponse(error)).rejects.toBe(error);

    expect(client.request).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    window.removeEventListener('neu-auth-required', listener);
  });
});

describe('JWXK mutation authentication boundary', () => {
  test('write requests opt out of frontend replay because backend recovers before mutation', async () => {
    const { client, apiModule } = loadApiWithAxios();
    client.post.mockResolvedValue({ data: { success: true } });

    await apiModule.confirmJwxkBatch('BATCH-1');
    await apiModule.selectJwxkCourse({ batch_code: 'BATCH-1' });
    await apiModule.deselectJwxkCourse({ batch_code: 'BATCH-1' });
    await apiModule.applyJwxkWeights({ batch_code: 'BATCH-1', items: [] });

    expect(client.post).toHaveBeenNthCalledWith(
      1,
      '/api/course-selection/jwxk/batches/confirm',
      { batch_code: 'BATCH-1', acknowledged: true },
      { skipAuthRedirect: true },
    );
    expect(client.post).toHaveBeenNthCalledWith(
      2,
      '/api/course-selection/jwxk/courses/select',
      { batch_code: 'BATCH-1' },
      { skipAuthRedirect: true },
    );
    expect(client.post).toHaveBeenNthCalledWith(
      3,
      '/api/course-selection/jwxk/courses/deselect',
      { batch_code: 'BATCH-1' },
      { skipAuthRedirect: true },
    );
    expect(client.post).toHaveBeenNthCalledWith(
      4,
      '/api/course-selection/jwxk/weights/apply',
      { batch_code: 'BATCH-1', items: [] },
      { skipAuthRedirect: true },
    );
  });
});

describe('CXCY service authentication scope', () => {
  beforeEach(() => sessionStorage.clear());
  test('concurrent 401 reads share one CXCY probe and never use primary status', async () => {
    const { client, rejectResponse } = loadApiWithAxios();
    const dispatch = jest.spyOn(window, 'dispatchEvent');
    client.get.mockResolvedValue({ data: { service_authenticated: true } });
    client.request.mockResolvedValue({ data: { activities: [] } });
    const error = () => ({
      response: { status: 401, data: {} },
      config: { url: '/api/export/festival-activities', method: 'get', authRecoveryScope: 'cxcy' },
    });
    await Promise.all([rejectResponse(error()), rejectResponse(error())]);
    expect(client.get).toHaveBeenCalledTimes(1);
    expect(client.get).toHaveBeenCalledWith('/api/export/festival-activities/status', { skipAuthRedirect: true });
    expect(client.request).toHaveBeenCalledTimes(2);
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'neu-auth-required' }));
    dispatch.mockRestore();
  });
  test('failed recovery and archive failures never replay a download or log out JWXT', async () => {
    const { client, rejectResponse } = loadApiWithAxios();
    const dispatch = jest.spyOn(window, 'dispatchEvent');
    client.get.mockResolvedValue({ data: { service_authenticated: false } });
    const error = {
      response: { status: 401, data: { detail: { message: '创院系统登录失效' } } },
      config: { url: '/api/export/festival-activities/certificates/archive',
        authRecoveryScope: 'cxcy', authRecoveryRetry: false },
    };
    await expect(rejectResponse(error)).rejects.toBe(error);
    expect(error.message).toBe('创院系统登录失效');
    expect(client.get).toHaveBeenCalledWith('/api/export/festival-activities/status', { skipAuthRedirect: true });
    expect(client.request).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'neu-auth-required' }));
    dispatch.mockRestore();
  });
});
test('research mutations and verification disable authentication replay', async () => {
  const { client, apiModule } = loadApiWithAxios();
  client.post.mockResolvedValue({ data: { success: true } });
  client.get.mockResolvedValue({ data: {} });
  await apiModule.enrollResearchTopic({ topic_id: 'topic' });
  await apiModule.cancelResearchEnrollment('topic');
  await apiModule.verifyResearchOperation('topic');
  expect(client.post.mock.calls.every(call => call[2]?.authRecoveryRetry === false)).toBe(true);
  await apiModule.getResearchTopic('topic/id');
  expect(client.get).toHaveBeenCalledWith('/api/research-training/topics/topic%2Fid');
});
test('document generation never replays during authentication recovery', async () => {
  const { client, apiModule } = loadApiWithAxios();
  client.post.mockResolvedValue({ data: new Blob(['%PDF-test'], { type: 'application/pdf' }), headers: { 'x-academic-document-format': 'pdf' } });
  await apiModule.generateAcademicDocument('document');
  expect(client.post).toHaveBeenCalledWith('/api/export/academic-documents/generate', { document_id: 'document' }, expect.objectContaining({ authRecoveryRetry: false, responseType: 'blob' }));
});
