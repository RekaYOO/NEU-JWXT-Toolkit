const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require(require.resolve('playwright', { paths: [path.resolve(__dirname, '../frontend')] }));

(async () => {
  const build = path.resolve(process.env.QA_FRONTEND_BUILD || path.join(__dirname, '../frontend/build'));
  const screenshots = await fs.mkdtemp(path.join(os.tmpdir(), 'neu-research-qa-'));
  const server = http.createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, 'http://localhost').pathname;
      let file = path.resolve(build, `.${pathname}`);
      if (file !== build && !file.startsWith(build + path.sep)) return response.writeHead(403).end();
      if (!path.extname(pathname)) file = path.join(build, 'index.html');
      response.setHeader('Content-Type', { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }[path.extname(file)] || 'application/octet-stream');
      response.end(await fs.readFile(file));
    } catch { response.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    browser = await chromium.launch({ headless: true, channel: process.env.QA_BROWSER || 'msedge' });
    for (const width of [320, 375, 430, 768, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: width === 320 ? 568 : width === 375 ? 740 : 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
      let selected = false;
      let book = { revision: 0, today: '2026-12-17', defaults: { account: '20990001', name: '示例' } };
      let standalone;
      let unavailable = false;
      const weeks = Array.from({ length: 16 }, (_, index) => {
        const date = offset => new Date(Date.UTC(2026, 8, 6 + index * 7 + offset)).toISOString().slice(0, 10);
        return { number: index + 1, start_date: date(0), end_date: date(6) };
      });
      const journalWrites = [];
      const journals = [];
      let batch = false;
      let pauseAt = 11;
      let holdAt = 9;
      let releaseWeek;
      let changedTopic = false;
      let catalogRefreshes = 0;
      const summaryWrites = [];
      let summaryState = 'ready';
      let attached = false;
      let journalReads = 0;
      let favorite = false;
      const favoriteChanges = [];
      const favoriteState = () => ({ favorite_topic_ids: favorite ? ['topic'] : [], favorite_topics: favorite ? [{ topic_id: 'topic', favorite_batch_id: 'batch', title: '材料综合研究课题' }] : [] });
      let verifications = 0;
      const writes = [];
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(() => history.replaceState(null, '', '/research-training'));
      await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (!url.pathname.startsWith('/api/')) return route.continue();
        const auth = { is_logged_in: true, current_user: '20990001' };
        let data = {};
        if (url.pathname === '/api/access/status') data = { required: false, authenticated: true };
        else if (url.pathname === '/api/client/bootstrap') data = { runtime: { profile: 'development' }, auth };
        else if (url.pathname === '/api/status') data = auth;
        else if (url.pathname === '/api/timetable/bootstrap') {
          data = { current: 'other', personal: width === 320 || unavailable ? [] : [{ term_code: 'term', weeks }] };
        } else if (url.pathname === '/api/timetable/context') {
          if (unavailable) return route.fulfill({ status: 503, json: {} });
          assert.equal(route.request().postDataJSON().term_code, 'term');
          data = { weeks };
        }
        else if (url.pathname === '/api/research-training/cache' && unavailable) return route.fulfill({ status: 503, json: {detail:'尚未开放'} });
        else if (url.pathname === '/api/research-training/cache') data = {
          revision: 'records-' + journals.length + (changedTopic ? '-changed' : ''),
          available: true, batch: { batch_id: 'batch', term_code: 'term', name: '科研训练测试批次', max_topics: 2, rank_limit_percent: 30, minimum_journal_count: 2 },
          eligibility: { available: true, gpa: '3.6', major_rank: '25.93' }, total: 1,
          topics: [{ topic_id: 'topic', title: '材料综合研究课题', advisor_name: '导师', registered_count: selected ? 1 : 0, capacity: 5, is_registered: selected, can_enroll: !selected, can_cancel: selected }],
          confirmed_topics: [{ batch_id: 'batch', record_id: 'confirmed', title: '连续场景中的信息提示与驾驶体验', advisor_name: changedTopic ? '新导师' : '示例导师', journal_count: journals.length, has_attachment: attached }], ...favoriteState(),
        };
        else if (url.pathname === '/api/research-training/books') {
          const current = unavailable ? standalone : book;
          data = { books: current?.data ? [{ ...current.data, advisor_name: current.data.mentor,
            week_count: current.data.weeks.length, completed: 0, drafts: 1, summary_length: current.data.summary?.content.length }] : [] };
        } else if (url.pathname.startsWith('/api/research-training/books/local/')) {
          if (route.request().method() === 'PUT') {
            const payload = route.request().postDataJSON();
            standalone = { today: book.today, revision: payload.revision + 1, data: { ...payload.data, batch_id: 'local', record_id: url.pathname.split('/').pop() } };
          }
          data = standalone || { revision: 0, today: book.today, defaults: book.defaults };
        } else if (url.pathname.endsWith('/summary/status')) {
          assert.equal(route.request().method(), 'GET');
          assert.equal(url.searchParams.get('revision'), String(book.revision));
          if (summaryState === 'missing') return route.fulfill({ status: 404, json: {} });
          if (summaryState === 'confirmed') {
            attached = true;
            book.summary_pending = false;
          }
          data = { state: summaryState, version: 'checked', has_attachment: attached, message: '附件已核验' };
        } else if (url.pathname.endsWith('/summary/export')) {
          assert.equal(route.request().method(), 'GET');
          assert.equal(url.searchParams.get('revision'), String(book.revision));
          return route.fulfill({ body: 'mock download', contentType: 'application/octet-stream' });
        } else if (url.pathname === '/api/research-training/books/batch/confirmed/summary/submit') {
          const payload = route.request().postDataJSON();
          assert.deepEqual(payload, { revision: book.revision, version: 'checked', replace: attached });
          summaryWrites.push(payload);
          book.summary_pending = true;
          data = { state: 'unknown', message: '学习总结上传结果待核验' };
        } else if (url.pathname === '/api/research-training/books/batch/confirmed/submit') {
          const { week, revision } = route.request().postDataJSON();
          assert.equal(revision, book.revision);
          assert.equal(url.searchParams.get('defer_refresh'), 'true');
          journalWrites.push(week);
          if (!batch) data = { state: 'closed', message: '上传尚未开放' };
          else if (week === pauseAt) data = { state: 'paused', message: '教务请求频率受限，请稍后核对。草稿已保留。' };
          else {
            if (week === holdAt) await new Promise(resolve => { releaseWeek = resolve; });
            const record = book.data.weeks[week - 1];
            journals.push({ ...record, record_id: 'week-' + week, attachment: 'file-' + week,
              content: record.separate ? record.training_content : record.content });
            data = { state: 'confirmed' };
          }
        } else if (url.pathname === '/api/research-training/books/batch/confirmed') {
          if (route.request().method() === 'PUT') {
            const payload = route.request().postDataJSON();
            assert.equal(payload.revision, book.revision);
            book = { ...book, data: { ...payload.data, batch_id: 'batch', record_id: 'confirmed' }, revision: book.revision + 1 };
          }
          data = book;
        } else if (url.pathname.endsWith('/journals')) {
          journalReads++;
          data = { journals };
        }
        else if (url.pathname === '/api/research-training/favorite') {
          const payload = route.request().postDataJSON();
          assert.deepEqual(payload, { batch_id: 'batch', topic_id: 'topic', favorite: !favorite });
          favorite = payload.favorite;
          favoriteChanges.push(favorite);
          data = favoriteState();
        }
        else if (url.pathname === '/api/research-training/enroll' || url.pathname === '/api/research-training/cancel') {
          const action = url.pathname.split('/').pop();
          writes.push(action);
          if (action === 'enroll') assert.deepEqual(route.request().postDataJSON(), { topic_id: 'topic', batch_id: 'batch', phone: '123456', email: 'test@example.invalid', reason: '希望参与研究' });
          data = { success: false, state: 'unknown', message: '学校结果尚未确认，请核验报名记录。' };
        } else if (url.pathname === '/api/research-training/verify') {
          verifications++;
          selected = !selected;
          data = { success: true, state: 'confirmed', message: '官方记录已确认' };
        } else if (url.pathname.startsWith('/api/cache/refresh/')) {
          if (url.pathname === '/api/cache/refresh/research-training') catalogRefreshes++;
          data = { status: 'fresh' };
        }
        else if (url.pathname.includes('avatar')) return route.fulfill({ status: 204, body: '' });
        return route.fulfill({ json: data });
      });
      await page.goto(origin);
      const addFavorite = page.getByRole('button', { name: '收藏课题', exact: true });
      const removeFavorite = page.getByRole('button', { name: '取消收藏课题', exact: true });
      await addFavorite.click();
      await removeFavorite.waitFor();
      await page.reload();
      await removeFavorite.click();
      await addFavorite.waitFor();
      await page.reload();
      await addFavorite.waitFor();
      assert.deepEqual(favoriteChanges, [true, false]);
      assert.deepEqual(writes, []);
      await page.getByRole('button', { name: /^报\s*名$/ }).click();
      const dialog = page.getByRole('dialog', { name: '科研训练课题报名' });
      await dialog.getByLabel('联系电话').fill('123456');
      await dialog.getByLabel('电子邮箱').fill('test@example.invalid');
      await dialog.getByLabel('申请理由').fill('希望参与研究');
      assert.deepEqual(writes, []);
      await dialog.getByRole('button', { name: '确认报名' }).click();
      const notice = page.locator('.research-operation-notice');
      await notice.waitFor();
      await dialog.waitFor({ state: 'hidden' });
      assert.deepEqual(writes, ['enroll']);
      assert.equal(await page.getByRole('button', { name: /^报\s*名$/ }).isDisabled(), true);
      const verify = notice.getByRole('button', { name: '核验报名结果' });
      await verify.scrollIntoViewIfNeeded();
      const bounds = await verify.boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width && bounds.height >= 44);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.screenshot({ path: path.join(screenshots, `research-${width}.png`), fullPage: true });
      await verify.click();
      await notice.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: '取消报名', exact: true }).click();
      const cancellation = page.getByRole('dialog', { name: '确认取消报名？' });
      assert.deepEqual(writes, ['enroll']);
      await cancellation.getByRole('button', { name: '取消报名', exact: true }).click();
      await notice.waitFor();
      await cancellation.waitFor({ state: 'hidden' });
      await verify.click();
      await notice.waitFor({ state: 'hidden' });
      assert.deepEqual(writes, ['enroll', 'cancel']);
      assert.equal(verifications, 2);
      await page.getByText('已确认课题', { exact: true }).click();
      const openBook = page.getByRole('button', { name: /填写科研记录表/ });
      const openSummary = page.locator('.research-topic-card').getByRole('button', { name: /上传学习总结/ });
      await openSummary.waitFor();
      const editor = page.locator('.research-summary');
      const summary = page.getByLabel('学习总结正文');
      const summaryUpload = editor.getByRole('button', { name: '上传学习总结' });
      await openSummary.click();
      await summary.waitFor();
      assert.equal(journalReads, 0, 'summary must work independently of journals');
      assert.equal(await summaryUpload.isDisabled(), true);
      await page.locator('.journal-drawer .ant-drawer-close').click();
      await editor.waitFor({ state: 'hidden' });
      await openBook.click();
      const count = page.getByLabel('记录周数');
      const cutoff = page.getByLabel('截止日期');
      assert.equal(await cutoff.inputValue(), '2026-12-12');
      await count.fill('1');
      assert.equal(await cutoff.inputValue(), '2026-09-12');
      await cutoff.fill('2026-09-06');
      await page.getByText(/2026-09-06 至 2026-09-12/).waitFor();
      await count.fill('14');
      await page.getByRole('button', { name: '从教务第 1 周开始' }).click();
      await page.getByRole('button', { name: '开始填写' }).click();
      await page.getByText(/教务第 1 周 · 周日至周六/).waitFor();
      const times = await page.locator('.journal-summary b').evaluateAll(nodes => nodes.map(node => node.offsetLeft));
      assert.equal(times[0], times[1], 'training and guidance times should align');
      await page.getByRole('button', { name: '调整时间' }).click();
      const time = page.getByLabel('科研训练开始时间');
      assert.equal(await time.getAttribute('min'), '2026-09-06T00:00');
      assert.equal(await time.getAttribute('max'), '2026-09-12T23:59');
      await page.getByRole('dialog', { name: '第 1 周时间' }).getByRole('button', { name: /取\s*消/ }).click();
      const content = page.locator('#journal-content');
      await content.fill('第一周草稿');
      const sync = page.getByRole('switch', { name: '与文件同步' });
      const training = page.locator('#training-content');
      assert.equal(await sync.isChecked(), true);
      await sync.click();
      assert.equal(await page.getByRole('button', { name: '标记完成' }).isDisabled(), true);
      await training.fill('第一周教务训练内容');
      await sync.click();
      assert.equal(await training.count(), 0);
      await sync.click();
      assert.equal(await training.inputValue(), '第一周教务训练内容');
      await page.getByRole('button', { name: '下一周' }).click();
      assert.equal(await sync.isChecked(), true);
      await content.fill('第二周内容');
      await page.getByRole('button', { name: '标记完成' }).click();
      await page.getByText('已自动保存').waitFor();
      assert.equal(book.data.weeks[0].content, '第一周草稿');
      assert.equal(book.data.weeks[1].content, '第二周内容');
      assert.equal(book.data.weeks[1].complete, true);
      assert.equal(book.data.weeks[0].start_at, '2026-09-08T14:00');
      assert.equal(book.data.anchor, '2026-12-12');
      assert.equal(await page.locator('.journal-drawer .ant-drawer-body').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
      await page.getByText('官方记录已确认').first().waitFor({ state: 'hidden' });
      await page.screenshot({path: path.join(screenshots, 'book-' + width + '.png')});
      await page.locator('.journal-drawer .ant-drawer-close').click();
      await openBook.click();
      await content.waitFor();
      assert.equal(await content.inputValue(), '第一周草稿');
      assert.equal(await training.inputValue(), '第一周教务训练内容');
      await page.screenshot({path: path.join(screenshots, 'separate-' + width + '.png')});
      await page.getByRole('button', { name: '标记完成' }).click();
      await page.getByRole('button', { name: '导出与提交' }).click();
      await page.getByText('已选 2 周').waitFor();
      assert.ok(await page.locator('.journal-modal .ant-modal-body').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      await page.screenshot({path: path.join(screenshots, 'actions-' + width + '.png')});
      await page.getByRole('button', { name: '提交到教务（2）' }).click();
      assert.deepEqual(journalWrites, []);
      await page.getByRole('button', { name: '确认提交' }).click();
      await page.getByText(/第 1 周暂停/).waitFor();
      assert.deepEqual(journalWrites, [1]);
      const progress = page.getByRole('dialog', { name: '科研记录提交进度' });
      await progress.getByRole('button', { name: '查看第 1 周' }).click();
      await page.locator('.journal-drawer .ant-drawer-close').click();
      await content.waitFor({ state: 'hidden' });
      batch = true;
      journalWrites.length = 0;
      book.data.weeks.forEach((week, index) => {
        week.content ||= '科研训练情况 ' + (index + 1);
        week.complete = true;
      });
      const refreshCount = catalogRefreshes;
      const topicUpdate = page.getByRole('dialog', { name: '发现科研训练课题更新' });
      const checkProgress = async (week, done, total) => {
        await progress.getByText('正在提交第 ' + week + ' 周').waitFor();
        const bar = progress.getByRole('progressbar');
        assert.equal(await bar.getAttribute('aria-valuenow'), String(done));
        assert.equal(await bar.getAttribute('aria-valuemax'), String(total));
        assert.equal(await progress.getByText('已核验', { exact: true }).count(), done);
        assert.equal(await progress.getByText('待提交', { exact: true }).count(), total - done - 1);
        assert.equal(await progress.getByText('提交中').count(), 1);
        assert.ok(await progress.locator('.journal-batch__weeks [aria-current]').evaluate(row => {
          const rect = row.getBoundingClientRect();
          const list = row.parentElement.getBoundingClientRect();
          return rect.top >= list.top - 1 && rect.bottom <= Math.min(innerHeight, list.bottom) + 1;
        }));
        assert.ok(await progress.locator('.ant-modal-body').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        await page.keyboard.press('Escape');
        const cached = page.waitForResponse(response => response.url().endsWith('/research-training/cache'));
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await cached;
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await topicUpdate.count(), 0);
        assert.ok(await progress.isVisible());
      };
      const submitBatch = async amount => {
        await page.getByRole('button', { name: '提交到教务（' + amount + '）' }).click();
        await page.getByRole('button', { name: '确认提交' }).click();
      };
      await openBook.click();
      await page.getByRole('button', { name: '导出与提交' }).click();
      await submitBatch(14);
      await checkProgress(9, 8, 14);
      await page.getByText('科研记录 8 次').waitFor();
      assert.equal(catalogRefreshes, refreshCount);
      await page.screenshot({ path: path.join(screenshots, 'upload-' + width + '.png') });
      releaseWeek();
      await progress.getByText('第 11 周暂停').waitFor();
      await page.getByText('科研记录 10 次').waitFor();
      assert.equal(catalogRefreshes, refreshCount + 1);
      assert.equal(await progress.getByText('未提交', { exact: true }).count(), 3);
      assert.deepEqual(journalWrites, Array.from({ length: 11 }, (_, i) => i + 1));
      await page.screenshot({ path: path.join(screenshots, 'paused-' + width + '.png') });
      await progress.getByRole('button', { name: '返回选择' }).click();
      pauseAt = 0;
      holdAt = 13;
      changedTopic = width === 375;
      await page.getByText('已选 4 周').waitFor();
      await submitBatch(4);
      await checkProgress(13, 2, 4);
      releaseWeek();
      await progress.getByText('全部核验通过').waitFor();
      assert.equal(await progress.getByRole('progressbar').getAttribute('aria-valuenow'), '4');
      assert.equal(catalogRefreshes, refreshCount + 2);
      assert.deepEqual(journalWrites.slice(11), [11, 12, 13, 14]);
      await page.screenshot({ path: path.join(screenshots, 'verified-' + width + '.png') });
      await progress.getByRole('button', { name: /完\s*成/ }).click();
      await page.locator('.journal-drawer .ant-drawer-close').click();
      await content.waitFor({ state: 'hidden' });
      if (changedTopic) await topicUpdate.getByRole('button', { name: '立即刷新' }).click();
      await page.getByText('科研记录 14 次').waitFor();
      assert.equal(await topicUpdate.count(), 0);
      await page.reload();
      await page.getByText('已确认课题', { exact: true }).click();
      await openSummary.waitFor();
      await openSummary.scrollIntoViewIfNeeded();
      await page.screenshot({path: path.join(screenshots, 'materials-' + width + '.png')});
      await openSummary.click();
      const title = page.getByLabel('学习总结标题');
      await title.fill('科研训练学习总结');
      const sample = [
        '在这次科研训练中，我从驾驶者的角度分析语音和视觉提示的配合方式。一次提醒发生时，驾驶者会先注意到什么？他需要哪些信息来判断下一步行动？',
        '我把一次驾驶提醒前后的任务整理成时间线，逐项标出车辆给出的信息和驾驶者需要做出的判断。以高速公路施工为例，车辆提示驾驶者准备接管时，还应让他了解施工区域的位置和预期的车道变化。',
        '沿着时间线继续分析，驶离施工区域后的状态确认同样值得关注。系统可以再次启用时，驾驶者能否分辨当前由谁控制车辆，关系到他对下一次提示的理解。',
        '在评价方案的整理过程中，我逐渐认识到单个指标能回答的问题有限。较短的反应时间可以表示驾驶者很快察觉到提醒，却很难单独说明他已经理解车辆接下来会如何行动。',
      ].join('\n').repeat(10);
      await summary.fill('字'.repeat(2499) + '\n　 ');
      assert.equal(await summaryUpload.isDisabled(), true);
      await summary.fill(sample);
      await page.getByText('已自动保存').waitFor();
      assert.equal(book.data.summary.content, sample);
      assert.equal(book.data.weeks[0].content, '第一周草稿');
      assert.ok(await editor.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      await summary.evaluate(el => { el.scrollTop = 0; el.blur(); });
      await page.screenshot({path: path.join(screenshots, 'summary-' + width + '.png')});
      const download = page.waitForEvent('download');
      await editor.getByRole('button', { name: '导出 Word' }).click();
      assert.equal((await download).suggestedFilename(), '科研训练学习总结.docx');
      assert.deepEqual(summaryWrites, []);
      await page.locator('.journal-drawer .ant-drawer-close').click();
      await page.getByRole('button', { name: '继续写总结' }).click();
      assert.equal(await summary.inputValue(), sample);
      summaryState = 'missing';
      await summaryUpload.click();
      await editor.getByText(/接口暂不可用/).waitFor();
      summaryState = 'ready';
      await summaryUpload.click();
      const confirmSummary = page.getByRole('button', { name: '确认上传' });
      await confirmSummary.waitFor();
      assert.deepEqual(summaryWrites, []);
      await confirmSummary.click();
      await editor.getByText('学习总结上传结果待核验').waitFor();
      assert.equal(summaryWrites.length, 1);
      await page.reload();
      await page.getByRole('button', { name: '继续写总结' }).click();
      await editor.getByText(/上次上传结果待核验/).waitFor();
      summaryState = 'confirmed';
      await editor.getByRole('button', { name: '核验上传结果' }).click();
      await editor.getByText('附件已核验').waitFor();
      summaryState = 'ready';
      await summary.fill(sample + '修改');
      await summaryUpload.click();
      await page.getByRole('button', { name: '确认替换' }).waitFor();
      await page.screenshot({path: path.join(screenshots, 'replace-' + width + '.png')});
      await page.getByRole('button', { name: '返回编辑' }).click();
      assert.equal(summaryWrites.length, 1);
      assert.equal(journalWrites.length, 15);
      unavailable = true;
      await page.reload();
      await page.getByRole('button', { name: '新建记录本' }).click();
      await page.getByLabel('课题名称').fill('多模态交互研究');
      assert.equal(await count.inputValue(), '14');
      assert.equal(await cutoff.inputValue(), '2026-12-19');
      await count.fill('9');
      assert.equal(await cutoff.getAttribute('max'), null);
      await cutoff.fill('2027-01-21');
      await cutoff.blur();
      assert.equal(await cutoff.inputValue(), '2027-01-23');
      assert.ok(await page.locator('.journal-modal .ant-modal-body').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      await page.screenshot({path: path.join(screenshots, 'settings-' + width + '.png')});
      await page.getByRole('button', { name: '开始填写' }).click();
      await content.fill('教务页面关闭时独立保存');
      await page.getByRole('button', { name: '记录本设置' }).click();
      await count.fill('16');
      await page.getByRole('button', { name: '应用设置' }).click();
      await page.getByText('已完成 0 / 16 周').waitFor();
      assert.equal(await content.inputValue(), '教务页面关闭时独立保存');
      await page.locator('.journal-drawer .ant-drawer-close').click();
      await page.getByRole('button', { name: '继续填写' }).waitFor();
      await page.reload();
      await page.getByRole('button', { name: '继续填写' }).waitFor();
      await page.getByText('学校课题暂不可用，记录本可独立使用').waitFor();
      assert.equal(await page.locator('.ant-spin-spinning').count(), 0);
      await page.screenshot({path: path.join(screenshots, 'draft-' + width + '.png')});
      await page.getByRole('button', { name: '写学习总结' }).click();
      await summary.fill('课题接口关闭时仍可保存总结');
      assert.equal(await summaryUpload.count(), 0);
      await page.locator('.journal-drawer .ant-drawer-close').click();
      await editor.waitFor({ state: 'hidden' });
      assert.equal(standalone.data.summary.content, '课题接口关闭时仍可保存总结');
      await page.getByRole('button', { name: '继续填写' }).click();
      await content.waitFor();
      assert.equal(await content.inputValue(), '教务页面关闭时独立保存');
      assert.equal(standalone.data.anchor, '2027-01-23');
      assert.equal(standalone.data.weeks[7].content, '教务页面关闭时独立保存');
      await page.getByRole('button', { name: '导出与提交' }).click();
      assert.equal(await page.getByRole('button', {name: /提交到教务/}).count(), 0);
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log(JSON.stringify({ passed: true, screenshots }));
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
