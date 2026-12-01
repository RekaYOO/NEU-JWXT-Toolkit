const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');

const frontend = path.resolve(__dirname, '../frontend');
const { chromium } = require(require.resolve('playwright', { paths: [frontend] }));
const { preview } = require(require.resolve('vite', { paths: [frontend] }));
const output = path.resolve(__dirname, '../assets/demo');
const captures = new Set(process.argv.slice(2));
const smoke = captures.delete('--smoke');
const base = '/NEU-JWXT-Toolkit/';

async function capture() {
  if (smoke) {
    const { getDemoResponse } = await import('../frontend/src/demo/fixtures.mjs');
    assert.equal(getDemoResponse('GET', '/api/scores/cache').status, 200);
    assert.equal(getDemoResponse('POST', '/api/scores/cache'), null);
    assert.equal(getDemoResponse('POST', '/api/login'), null);
    assert.equal(getDemoResponse('POST', '/api/course-selection/jwxk/courses/select'), null);
    assert.equal(getDemoResponse('POST', '/api/export/festival-activities/certificates/archive'), null);
  }
  const server = await preview({ configFile: false, root: frontend, base, appType: 'mpa',
    build: { outDir: 'demo-build' }, preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  let browser;
  let failure;
  const missingFixtures = new Map();
  try {
    browser = await chromium.launch({ channel: process.env.NEU_QA_BROWSER || (smoke ? undefined : 'chrome') });
    if (!smoke) await fs.mkdir(output, { recursive: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 940 }, reducedMotion: 'reduce',
      serviceWorkers: 'block', locale: 'zh-CN', timezoneId: 'Asia/Shanghai' });
    const unexpected = [];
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

    const render = async (route, filename, prepare, viewport) => {
      if (captures.size && !captures.has(filename)) return;
      const page = await context.newPage();
      if (viewport) await page.setViewportSize(viewport);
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
      await page.clock.setFixedTime(new Date('2026-11-11T11:30:00+08:00'));
      await page.goto(`${origin}${base}${route ? `#${route}` : ''}`);
      await page.getByText('演示数据', { exact: true }).waitFor();
      await prepare(page);
      await page.evaluate(() => document.fonts.ready);
      assert.deepEqual(errors, []);
      assert.deepEqual(await page.evaluate(() => window.demoPolicyViolations), []);
      if (!smoke) await page.screenshot({ path: path.join(output, `${filename}.png`), animations: 'disabled' });
      await page.close();
      console.log(`${smoke ? 'Verified' : 'Captured'} ${filename}`);
    };
    await render(smoke ? '' : '/scores', 'scores', async page => {
      const course = page.getByText('数据结构与算法', { exact: true }).first();
      await course.waitFor();
      if (!smoke) return;
      await page.reload();
      await course.waitFor();
      const nav = page.getByRole('menu', { name: '主要导航' });
      await page.getByRole('button', { name: '展开导航', exact: true }).click();
      await nav.getByText('培养计划', { exact: true }).click();
      await page.waitForURL('**/#/academic-report');
      await page.getByText('学分统计', { exact: true }).first().waitFor();
    });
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
    await render('/timetable?week=11', 'timetable', async page => {
      const stack = page.getByRole('group', { name: /星期三第3至4节，共3项安排/ });
      const first = stack.getByRole('button', { name: /^数字制造入门/ });
      const alternate = stack.getByRole('button', { name: /^人机交互设计/ });
      await first.waitFor();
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
    });
    await render('/timetable?week=11', 'timetable-agenda-mobile', async page => {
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
    throw new Error(`Missing demo fixtures. Add responses in frontend/src/demo/fixtures.mjs.\n${requests.join('\n')}`, { cause: failure });
  }
  if (failure) throw failure;
}

capture().catch(error => { console.error(error); process.exitCode = 1; });
