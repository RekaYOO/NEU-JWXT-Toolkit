const assert = require('node:assert/strict');
const path = require('node:path');

const failures = [];
const routeRoots = {
  '/scores': '.scores-page', '/grade-tracking': '.tracking-page', '/academic-report': '.academic-report-page',
  '/course-outlines': '.course-outline-page', '/timetable': '.timetable-page', '/experiment-courses': '.experiment-course-page',
  '/course-selection': '.course-selection-page', '/research-training': '.research-training-page', '/evaluation': '.evaluation-page',
  '/exams': '.exam-page', '/export': '.export-page', '/system-settings': '.system-settings-page',
};

const extraRoutes = {
  '/system-settings?tab=appearance': '.appearance-settings', '/system-settings?tab=logs': '.logs-page',
  '/system-settings?tab=messages': '.system-settings-sections[aria-label="教务消息"]', '/export/festival-activities': '.festival-page',
  '/system-settings?tab=cache': '.system-settings-cache-card', '/system-settings?tab=mail': '.system-settings-form',
  '/export/academic-documents': '.academic-documents-page', '/course-selection/demo': '.jwxk-workspace',
};

const capture = (page, name) => page.screenshot({
  path: path.join(process.env.NEU_LAYOUT_SCREENSHOTS, `${name}.png`),
  animations: 'disabled',
  style: '.ant-message { visibility: hidden }',
});

async function inspect(page, screen) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const issues = await page.evaluate(() => {
    const issues = new Set();
    const width = document.documentElement.clientWidth;
    const controlSelector = '.ant-btn, .ant-select, .ant-picker, .ant-input-number, .ant-input-affix-wrapper, .ant-input, .ant-segmented, button, select';
    const label = node => (node.getAttribute('aria-label') || node.textContent.trim() || node.getAttribute('placeholder') || node.className).toString().slice(0, 48);
    const controls = [];
    for (const node of document.querySelectorAll(controlSelector)) {
      if (node.parentElement.closest(controlSelector) || !node.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width < 5 || rect.height < 5) continue;
      let scrollsHorizontally = false;
      for (let ancestor = node.parentElement; ancestor && ancestor !== document.body; ancestor = ancestor.parentElement) {
        const overflow = getComputedStyle(ancestor).overflowX;
        if (ancestor.scrollWidth > ancestor.clientWidth + 2 && /^(auto|scroll)$/.test(overflow)
          && ancestor.closest('.ant-table, .ant-tabs-nav, [data-horizontal-scroll]')) {
          scrollsHorizontally = true;
          break;
        }
      }
      if (!scrollsHorizontally && (rect.left < -2 || rect.right > width + 2)) {
        issues.add(`控件越界 ${label(node)} [${Math.round(rect.left)}, ${Math.round(rect.right)}]`);
      }
      if (!node.closest('.ant-space-compact, .ant-input-group, .ant-segmented, .ant-table, .ant-pagination, .timetable-cluster-stack-card')) {
        controls.push({ node, rect });
      }
    }
    if (document.documentElement.scrollWidth > width + 2) {
      const widest = [...document.querySelectorAll('#root *')].find(node => {
        const rect = node.getBoundingClientRect();
        return rect.left >= 0 && rect.left < width && rect.right >= document.documentElement.scrollWidth - 2;
      });
      issues.add(`页面横向溢出 ${width} → ${document.documentElement.scrollWidth} ${widest?.className || ''}`);
    }
    const siblings = new Map();
    for (const control of controls) {
      const parent = control.node.parentElement;
      if (!siblings.has(parent)) siblings.set(parent, []);
      siblings.get(parent).push(control);
    }
    for (const group of siblings.values()) {
      for (const [index, first] of group.entries()) for (const second of group.slice(index + 1)) {
        const verticalOverlap = Math.min(first.rect.bottom, second.rect.bottom) - Math.max(first.rect.top, second.rect.top);
        const horizontalGap = Math.max(first.rect.left, second.rect.left) - Math.min(first.rect.right, second.rect.right);
        if (verticalOverlap > 8 && horizontalGap < 4) {
          issues.add(`同组控件黏连 ${label(first.node)} / ${label(second.node)} (${Math.round(horizontalGap)}px)`);
        }
      }
    }
    for (const popup of document.querySelectorAll('.ant-picker-dropdown:not(.ant-picker-dropdown-hidden), .ant-select-dropdown:not(.ant-select-dropdown-hidden)')) {
      const rect = popup.getBoundingClientRect();
      if (rect.width && (rect.left < -2 || rect.right > width + 2)) issues.add(`选项面板越界 ${popup.className}`);
    }
    for (const group of document.querySelectorAll('.control-actions[data-equal]')) {
      if (getComputedStyle(group).display !== 'grid' || !group.checkVisibility()) continue;
      const buttons = [...group.querySelectorAll('.ant-btn')].filter(button => button.checkVisibility());
      const rectangles = buttons.map(button => button.getBoundingClientRect());
      const first = rectangles[0];
      const uniformWidth = !group.matches('.mobile-sheet__footer');
      if (first && rectangles.some(rect => (uniformWidth && Math.abs(rect.width - first.width) > 2)
        || Math.abs(rect.height - first.height) > 2 || Math.abs(rect.top - first.top) > 2)) {
        issues.add(`等宽操作未对齐 ${buttons.map((button, index) => {
          const { width, height, top } = rectangles[index];
          return `${label(button)} ${Math.round(width)}×${Math.round(height)} @ ${Math.round(top)}`;
        }).join(' / ')}`);
      }
    }
    return [...issues];
  });
  failures.push(...issues.map(issue => `${page.viewportSize().width}px ${screen} ${issue}`));
}

async function checkRoutes(page, width) {
  const nav = page.getByRole('menu', { name: '主要导航' });
  const toggle = page.getByRole('button', { name: width < 768 ? '打开导航' : '展开导航', exact: true });
  if (width < 768) await toggle.click();
  else await toggle.press('Enter');
  const paths = await nav.locator('[data-route-path]').evaluateAll(nodes => nodes.map(node => node.dataset.routePath));
  assert.ok(paths.length > 0);
  if (width < 768) {
    await page.keyboard.press('Escape');
    await nav.waitFor({ state: 'hidden' });
  } else {
    await page.getByRole('button', { name: '收起导航', exact: true }).press('Enter');
    await toggle.waitFor();
  }
  const visit = async route => {
    const root = routeRoots[route] || extraRoutes[route];
    assert.ok(root, `为 ${route} 登记页面就绪条件`);
    await page.evaluate(route => { window.location.hash = route; }, route);
    await page.waitForFunction(route => window.location.hash === `#${route}`, route);
    await page.locator(`.workspace-content ${root}`).first().waitFor();
    await page.evaluate(() => window.scrollTo(0, 0));
    await inspect(page, route);
  };
  for (const route of new Set([...paths, ...Object.keys(extraRoutes)])) {
    await visit(route);
  }

  if (width < 992) {
    await visit('/academic-report');
    await page.getByRole('button', { name: /选择课程类别/ }).click();
    const categories = page.locator('.plan-category-sheet.ant-drawer-open');
    await categories.locator('.plan-node__select').first().waitFor();
    await inspect(page, '培养计划 · 类别树');
    await categories.getByText(/^有缺口/).click();
    await inspect(page, '培养计划 · 缺口');
    await categories.getByRole('button', { name: /全部课程/ }).click();
    await categories.waitFor({ state: 'hidden' });
    if (width < 768) {
      await page.getByRole('button', { name: /全部缺口/ }).click();
      await categories.locator('.ant-segmented-item-selected').filter({ hasText: '有缺口' }).waitFor();
      await page.keyboard.press('Escape');
      await categories.waitFor({ state: 'hidden' });
    }
  }

  await visit('/timetable');
  await page.getByRole('tab', { name: '教室课表' }).click();
  await page.getByRole('button', { name: '查空教室' }).click();
  const room = page.getByRole('dialog', { name: '查空教室' });
  await room.getByRole('combobox', { name: '校区', exact: true }).press('ArrowDown');
  await page.locator('.ant-select-dropdown:visible').getByText('南湖校区', { exact: true }).click();
  await inspect(page, '空教室 · 单次');
  const startSection = room.getByRole('combobox', { name: '开始时间', exact: true });
  await startSection.press('ArrowDown');
  const periods = page.locator('.ant-select-dropdown:visible');
  await periods.getByText('上午', { exact: true }).waitFor();
  assert.match(await periods.textContent(), /\d\d:\d\d/);
  await inspect(page, '空教室 · 时间选项');
  if (process.env.NEU_LAYOUT_SCREENSHOTS && width === 375) {
    await capture(page, 'room-time-375');
  }
  await startSection.press('Escape');
  await periods.waitFor({ state: 'hidden' });
  await room.getByText('每周', { exact: true }).click();
  await room.getByRole('button', { name: '选择结束日期' }).click();
  await page.locator('.ant-picker-dropdown:visible').waitFor();
  await inspect(page, '空教室 · 每周及日历');
  if (process.env.NEU_LAYOUT_SCREENSHOTS && [375, 1440].includes(width)) {
    await capture(page, `room-calendar-${width}`);
  }
  await page.keyboard.press('Escape');
  await page.locator('.ant-picker-dropdown:visible').waitFor({ state: 'hidden' });
  const submit = room.getByRole('button', { name: /^查\s*询$/ });
  assert.equal(await submit.getByText(/^查\s*询$/).evaluate(label => {
    const range = document.createRange();
    range.selectNodeContents(label);
    return range.getClientRects().length;
  }), 1, '查询按钮文字应保持单行');
  assert.ok(await submit.evaluate(button => button.getBoundingClientRect().bottom <= window.innerHeight));
  if (process.env.NEU_LAYOUT_SCREENSHOTS && [375, 1440].includes(width)) {
    await capture(page, `room-form-${width}`);
  }
  await room.locator('.ant-modal-close').click();

  await visit('/export/festival-activities');
  const festivalEntry = page.getByRole('dialog', { name: '选择四节活动时间与读取方式' });
  await festivalEntry.getByLabel('起始日期', { exact: true }).click();
  await page.locator('.ant-picker-dropdown:visible').waitFor();
  await inspect(page, '四节活动 · 入页日历');
  await page.keyboard.press('Escape');
  await festivalEntry.getByRole('button', { name: /确认并读取活动/ }).click();
  await page.getByText('校园数据可视化大赛', { exact: true }).first().waitFor();
  await inspect(page, '四节活动 · 活动列表');

  if (width < 768) {
    await visit('/scores');
    await page.locator('.mobile-score-tools').getByRole('button', { name: /筛选与排序/ }).click();
    await page.getByRole('dialog', { name: '成绩筛选与排序' }).waitFor();
    await inspect(page, '成绩筛选抽屉');
    if (process.env.NEU_LAYOUT_SCREENSHOTS && width === 375) {
      await capture(page, 'score-filters-375');
    }
  }
}

function finish() {
  assert.equal(failures.length, 0, `控件布局检查失败\n${failures.join('\n')}`);
}

module.exports = { checkRoutes, inspect, finish };
