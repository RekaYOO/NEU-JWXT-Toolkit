const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');

const frontend = path.resolve(__dirname, '../frontend');
const { chromium } = require(require.resolve('playwright', { paths: [frontend] }));
const { preview } = require(require.resolve('vite', { paths: [frontend] }));
const output = path.resolve(__dirname, '../assets/demo');
const captures = new Set(process.argv.slice(2));
const layout = captures.delete('--layout') ? require('./check_control_layout.cjs') : null;
const smoke = captures.delete('--smoke') || Boolean(layout);
const base = '/NEU-JWXT-Toolkit/';

async function capture() {
  if (smoke) {
    const { getDemoResponse } = await import('../frontend/src/demo/fixtures.mjs');
    assert.equal(getDemoResponse('GET', '/api/scores/cache').status, 200);
    assert.equal(getDemoResponse('POST', '/api/scores/cache'), null);
    assert.equal(getDemoResponse('POST', '/api/login').data.success, false);
    assert.equal(getDemoResponse('POST', '/api/login', { username: 'demo', password: 'demo2026' }).data.success, true);
    assert.equal(getDemoResponse('POST', '/api/webvpn/password/start').data.success, false);
    assert.equal(getDemoResponse('POST', '/api/webvpn/qr/start').status, 403);
    assert.equal(getDemoResponse('POST', '/api/course-selection/jwxk/courses/select').status, 403);
    const meeting = { weekday: 1, start_section: 1, end_section: 2, weeks: [11] };
    const preview = getDemoResponse('POST', '/api/course-selection/jwxk/plan/preview', {
      batch_code: 'demo', term_code: '2026-2027-1', meetings: [
        { ...meeting, candidate_id: 'busy:0' }, { ...meeting, weekday: 7, candidate_id: 'free:0' }, { candidate_id: 'unknown:0' },
      ],
    });
    assert.deepEqual(preview?.data.results.map(item => item.status), ['conflict', 'clear', 'unknown']);
    assert.equal(getDemoResponse('POST', '/api/export/festival-activities/certificates/archive').status, 403);
  }
  const server = await preview({ configFile: false, root: frontend, base, appType: 'mpa',
    build: { outDir: 'demo-build' }, preview: { host: '127.0.0.1' } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  let browser;
  let failure;
  const missingFixtures = new Map();
  try {
    browser = await chromium.launch({ channel: process.env.NEU_QA_BROWSER || (smoke ? undefined : 'chrome') });
    if (!smoke) await fs.mkdir(output, { recursive: true });
    const unexpected = [];
    const render = async (route, filename, prepare, viewport) => {
      if (captures.size && !captures.has(filename)) return;
      const context = await browser.newContext({ viewport: viewport || { width: 1440, height: 940 }, reducedMotion: 'reduce',
        hasTouch: Boolean(viewport && viewport.width < 768),
        serviceWorkers: 'block', locale: 'zh-CN', timezoneId: 'Asia/Shanghai' });
      await context.route('**/*', async route => {
        const request = route.request();
        const { origin: target, pathname } = new URL(request.url());
        if (target === origin && pathname.startsWith(base) && request.method() === 'GET'
          && !['fetch', 'xhr'].includes(request.resourceType()) && !pathname.includes('/api/')) {
          return route.continue();
        }
        unexpected.push(`${request.method()} ${request.url()}`);
        return route.abort();
      });
      await context.addInitScript(() => {
        window.demoPolicyViolations = [];
        document.addEventListener('securitypolicyviolation', event => {
          window.demoPolicyViolations.push(`${event.violatedDirective} ${event.blockedURI}`);
        });
      });
      const page = await context.newPage();
      const errors = [];
      if (smoke) {
        page.on('console', message => {
          const prefix = '[demo:missing-fixture] ';
          if (!message.text().startsWith(prefix)) return;
          const request = message.text().slice(prefix.length);
          if (!missingFixtures.has(request)) missingFixtures.set(request, filename);
        });
      }
      page.on('pageerror', error => errors.push(error.message));
      page.setDefaultTimeout(18000);
      if (filename !== 'demo-login') await page.clock.setFixedTime(new Date('2026-11-11T11:30:00+08:00'));
      await page.goto(`${origin}${base}${route ? `#${route}` : ''}`);
      await page.waitForURL('**/#/login');
      if (layout) await layout.inspect(page, '登录');
      assert.equal(await page.getByText('演示数据', { exact: true }).count(), 0);
      await page.getByLabel('演示账号', { exact: true }).fill('demo');
      const password = page.getByLabel('密码', { exact: true });
      const submit = page.getByRole('button', { name: /^登\s*录$/ });
      if (filename === 'demo-login') {
        await password.fill('incorrect');
        await submit.click();
        await page.getByText('演示账号或密码不正确', { exact: true }).waitFor();
        assert.ok(page.url().endsWith('#/login'));
      }
      await password.fill('demo2026');
      await submit.click();
      await page.waitForURL(`${origin}${base}#${route && route !== '/login' ? route : '/scores'}`);
      await page.getByText('演示数据', { exact: true }).waitFor();
      if (layout && process.env.NEU_LAYOUT_SCREENSHOTS) await page.locator('.ant-message-notice').first().waitFor({ state: 'hidden' });
      await prepare(page);
      await page.evaluate(() => document.fonts.ready);
      assert.deepEqual(errors, []);
      assert.deepEqual(await page.evaluate(() => window.demoPolicyViolations), []);
      if (!smoke) {
        await page.locator('.ant-message-notice').first().waitFor({ state: 'hidden' });
        await page.screenshot({ path: path.join(output, `${filename}.png`), animations: 'disabled' });
      }
      await context.close();
      console.log(`${smoke ? 'Verified' : 'Captured'} ${filename}`);
    };
    if (layout) {
      for (const [width, height] of [[320, 800], [375, 812], [430, 932], [768, 900], [1440, 940]]) {
        await render('/scores', 'control-layout', page => layout.checkRoutes(page, width), { width, height });
      }
      assert.deepEqual(unexpected, []);
      assert.deepEqual([...missingFixtures], [], '布局验收缺少模拟响应');
      layout.finish();
      return;
    }
    await render(smoke ? '' : '/scores', 'scores', async page => {
      const course = page.getByText('数据结构与算法', { exact: true }).first();
      await course.waitFor();
      if (!smoke) return;
      await page.getByRole('button', { name: '查看数据结构与算法的分项成绩', exact: true }).click();
      await page.getByText('实践作业', { exact: true }).waitFor();
      await page.reload();
      await course.waitFor();
      const nav = page.getByRole('menu', { name: '主要导航' });
      await page.getByRole('button', { name: '展开导航', exact: true }).click();
      await nav.getByText('培养计划', { exact: true }).click();
      await page.waitForURL('**/#/academic-report');
      await page.getByText('学分统计', { exact: true }).first().waitFor();
    });
    if (smoke) {
      await render('/scores', 'product-navigation', async page => {
        const nav = page.getByRole('menu', { name: '主要导航' });
        await page.getByRole('button', { name: '展开导航', exact: true }).click();
        const entries = nav.locator('[data-route-path]');
        const paths = await entries.evaluateAll(nodes => nodes.map(node => node.dataset.routePath));
        assert.ok(paths.length > 0);
        for (const [index, path] of paths.entries()) {
          await entries.nth(index).click();
          await page.waitForURL(`${origin}${base}#${path}`);
          await page.waitForFunction(() => {
            const content = document.querySelector('.workspace-content');
            return content?.firstElementChild && !content.querySelector('.route-load-state');
          });
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        }
        console.log(`Visited ${paths.length} entries from the product navigation`);
      });
      await render('/login', 'demo-login', async page => {
        await page.getByText('数据结构与算法', { exact: true }).first().waitFor();
        await page.getByRole('button', { name: '打开用户菜单' }).click();
        await page.getByRole('menuitem', { name: '退出登录' }).click();
        await page.waitForURL('**/#/login');
        await page.reload();
        await page.getByLabel('演示账号', { exact: true }).waitFor();
      });
      await render('/grade-tracking', 'grade-tracking', async page => {
        await page.getByText('可手动检查模拟成绩', { exact: true }).waitFor();
        await page.getByRole('button', { name: '立即检查' }).click();
        await page.getByText('模拟检查完成，暂无新成绩', { exact: true }).waitFor();
      });
      await render('/experiment-courses', 'experiment-courses', async page => {
        await page.getByText('校园网分段与路由配置', { exact: false }).first().waitFor();
      });
      await render('/research-training', 'research-training', async page => {
        await page.getByText('校园步行路线推荐', { exact: true }).waitFor();
        await page.getByRole('button', { name: '查看详情' }).first().click();
        await page.getByText('具备基础编程能力，每周参加一次小组讨论。', { exact: true }).waitFor();
      });
      await render('/evaluation', 'evaluation', async page => {
        await page.getByRole('button', { name: '查看课程' }).click();
        await page.getByText('计算机网络', { exact: true }).first().waitFor();
      });
      await render('/exams', 'exams', async page => {
        await page.getByText('操作系统', { exact: true }).waitFor();
        const downloadPromise = page.waitForEvent('download');
        await page.getByRole('button', { name: /导出 ICS/ }).click();
        const download = await downloadPromise;
        const contents = await fs.readFile(await download.path(), 'utf8');
        assert.match(contents, /BEGIN:VEVENT[\s\S]+演示考试 操作系统/);
      });
      await render('/system-settings', 'system-settings', async page => {
        await page.getByRole('button', { name: '外观与主题' }).click();
        await page.getByText('晴蓝', { exact: true }).first().waitFor();
        if (await page.locator('.system-settings-heading button').isVisible()) await page.locator('.system-settings-heading button').click();
        await page.getByRole('button', { name: '系统日志' }).click();
        await page.getByText('日志查看器', { exact: true }).waitFor();
      });
      await render('/export/academic-documents', 'academic-documents', async page => {
        await page.getByText('中文成绩单', { exact: true }).waitFor();
        await page.locator('.academic-document-card').filter({ hasText: '中文成绩单' })
          .getByRole('button', { name: '生成证明' }).click();
        const previewPromise = page.waitForEvent('popup');
        await page.getByRole('button', { name: '确认生成' }).click();
        const preview = await previewPromise;
        await preview.frameLocator('iframe').getByRole('heading', { name: '中文成绩单 · 演示样本' }).waitFor();
        await preview.close();
      });
      await render('/timetable', 'room-finder', async page => {
        await page.getByRole('tab', { name: '教室课表' }).click();
        await page.getByRole('button', { name: '查空教室' }).click();
        const dialog = page.locator('.room-finder');
        await dialog.getByRole('combobox', { name: '校区', exact: true }).press('ArrowDown');
        await page.locator('.ant-select-dropdown:visible').getByText('南湖校区', { exact: true }).click();
        await page.locator('.ant-select-dropdown:visible').waitFor({ state: 'hidden' });
        await dialog.locator('.ant-select-selector').filter({ has: page.getByRole('combobox', { name: '楼层', exact: true }) }).click();
        await page.locator('.ant-select-dropdown:visible .ant-select-item-option').filter({ hasText: '3层' }).click();
        await dialog.locator('button[type="submit"]').click();
        await dialog.locator('.room-finder-list li').first().waitFor();
        assert.ok((await dialog.locator('.room-finder-list li').allTextContents()).every(text => text.includes('3层')));
        await dialog.getByText('每天', { exact: true }).click();
        await dialog.locator('button[type="submit"]').click();
        await dialog.locator('.room-finder-list li').first().waitFor();
        assert.ok((await dialog.locator('.room-finder-list li').allTextContents()).every(text => text.includes('3层')));
        await dialog.getByRole('button', { name: /^查看.+课表$/ }).first().click();
        await page.getByRole('region', { name: '周课表' }).waitFor();
      });
      await render('/timetable?term=2026-2027-1&week=12', 'timetable-neighboring-week', async page => {
        const timetable = page.getByRole('region', { name: '周课表' });
        await timetable.getByRole('button', { name: /^操作系统/ }).first().waitFor();
        await page.locator('.ant-select-selection-item').filter({ hasText: /^第12周/ }).waitFor();
        await timetable.getByRole('button', { name: /操作系统.*系统实验室 307/ }).waitFor();
        await timetable.getByRole('group', { name: /星期三第3至4节，共3项安排/ }).waitFor({ state: 'hidden' });
      });
    }
    await render('/academic-report', 'academic-plan', async page => {
      await page.getByText('数据结构与算法', { exact: true }).first().waitFor();
      await page.getByText('学分统计', { exact: true }).first().click();
    });
    await render('/scores', 'gpa-simulator', async page => {
      await page.getByRole('button', { name: /GPA模拟$/ }).click();
      await page.locator('.gpa-stats-row').waitFor();
      await page.locator('.gpa-table .ant-table-row').filter({ hasText: '数据结构与算法' }).first().waitFor();
      await page.getByRole('button', { name: /从计划导入$/ }).click();
      const drawer = page.locator('.gpa-import-drawer');
      for (const name of ['操作系统', '计算机网络', '软件工程实践', '人机交互设计']) {
        await drawer.getByRole('row').filter({ hasText: name }).getByRole('checkbox').check();
      }
      await drawer.getByRole('button', { name: /导\s*入$/ }).click();
      await drawer.locator('[role="dialog"]').waitFor({ state: 'hidden' });
      await page.getByText(/^模拟\s*4$/).click();
      const simulated = page.locator('.gpa-table .ant-table-row');
      for (const [index, gpa] of ['4.2', '3.9', '4.5', '4.1'].entries()) {
        const input = simulated.nth(index).locator('input').first();
        await input.fill(gpa);
        await input.blur();
      }
      await page.locator('.ant-message-notice').last().waitFor({ state: 'hidden' });
    });
    await render('/timetable?term=2026-2027-1&week=11', 'timetable', async page => {
      const stack = page.getByRole('group', { name: /星期三第3至4节，共3项安排/ });
      const first = stack.getByRole('button', { name: /^数字制造入门/ });
      const alternate = stack.getByRole('button', { name: /^人机交互设计/ });
      await first.waitFor();
      const { backgroundColor, color } = await first.evaluate(element => {
        const style = getComputedStyle(element);
        return { backgroundColor: style.backgroundColor, color: style.color };
      });
      const channels = backgroundColor.startsWith('color(srgb')
        ? backgroundColor.slice('color(srgb '.length).match(/[\d.]+/g).slice(0, 3).map(Number)
        : backgroundColor.match(/\d+/g).slice(0, 3).map(value => Number(value) / 255);
      assert.ok(channels.every(value => value >= 0.9), `Expected a pale course background, got ${backgroundColor}`);
      assert.notEqual(backgroundColor, color);
      assert.equal(await stack.getByRole('button').count(), 3);
      assert.equal(await alternate.getAttribute('aria-expanded'), 'false');
      await alternate.focus();
      assert.equal(await alternate.getAttribute('aria-expanded'), 'true');
      await first.focus();
      await first.blur();
      assert.equal(await first.getByText('第3–4节', { exact: true }).count(), 1);
      const title = await first.locator('strong').boundingBox();
      const badge = await first.getByText('冲突', { exact: true }).boundingBox();
      assert.ok(title && badge && title.y + title.height <= badge.y);
      await page.getByRole('button', { name: /学习小组 · 算法复盘/ }).waitFor();
    }, { width: 1440, height: 1040 });
    await render('/timetable?term=2026-2027-1&week=11', 'timetable-agenda-mobile', async page => {
      const wednesday = page.locator('.timetable-mobile-day-selector .ant-segmented-item').filter({ hasText: '周三' });
      await wednesday.waitFor();
      if (!await wednesday.locator('input').isChecked()) await wednesday.click();
      await wednesday.click();
      const agendaDialog = page.locator('.timetable-day-agenda-modal .ant-modal-content');
      await agendaDialog.getByText('学习小组 · 算法复盘', { exact: true }).waitFor();
      await agendaDialog.getByText('软件工程实践', { exact: true }).waitFor();
      await page.waitForFunction(() => {
        const panel = document.querySelector('.timetable-day-agenda-modal .ant-modal-content');
        const bounds = panel?.getBoundingClientRect();
        return bounds && bounds.top < innerHeight / 2 && bounds.bottom <= innerHeight + 4;
      });
    }, { width: 430, height: 1000 });
    await render('/course-outlines', 'course-outline', async page => {
      if (smoke) {
        const search = page.getByPlaceholder('输入课程名称或课程代码');
        await search.fill('DEMO101');
        await page.getByText('共 1 门', { exact: true }).waitFor();
      }
      await page.getByText('数据结构与算法', { exact: true }).click();
      await page.getByText('考核组成', { exact: true }).waitFor();
    });
    await render(smoke ? '/export' : '/export/festival-activities', 'festival-certificates', async page => {
      if (smoke) await page.getByRole('button', { name: /四节活动/ }).click();
      await page.getByText('每次使用按需读取', { exact: true }).first().click();
      await page.getByRole('button', { name: /确认并读取活动/ }).click();
      await page.getByText('校园数据可视化大赛', { exact: true }).first().waitFor();
      await page.getByRole('button', { name: /打包.*证书/ }).waitFor();
      await page.locator('.ant-message-notice').last().waitFor({ state: 'hidden' });
    });
    await render(smoke ? '/course-selection' : '/course-selection/demo', 'course-selection', async page => {
      if (smoke) {
        await page.getByRole('button', { name: '查看结果' }).click();
        await page.waitForURL('**/#/course-selection/demo/catalog');
      }
      await page.locator('.jwxk-course-group').first().waitFor();
      await page.locator('.jwxk-catalog-layout').evaluate(element => {
        window.scrollBy(0, element.getBoundingClientRect().top - 90);
      });
    });
    assert.deepEqual(unexpected, []);
  } catch (error) {
    failure = error;
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.httpServer.close(resolve));
  }
  if (missingFixtures.size) {
    const requests = [...missingFixtures].map(([request, flow]) => `- ${request} (${flow})`);
    throw new Error(`Missing demo fixtures. Add responses in frontend/src/demo/.\n${requests.join('\n')}`, { cause: failure });
  }
  if (failure) throw failure;
}

capture().catch(error => { console.error(error); process.exitCode = 1; });
