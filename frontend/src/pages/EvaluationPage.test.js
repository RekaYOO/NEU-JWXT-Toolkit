import {
  evaluationConfirmationText,
  evaluationStrategyLabel,
} from '../features/evaluationConfirmation';

test.each([
  ['highest', '最高分策略'],
  ['lowest', '最低分策略'],
  ['custom', '自定义策略'],
])('生成可读的评教策略名称: %s', (strategy, expected) => {
  expect(evaluationStrategyLabel(strategy)).toBe(expected);
});

test('提交确认明确显示策略、课程数量和提交后果', () => {
  expect(evaluationConfirmationText('highest', 3)).toBe(
    '即将使用最高分策略对3门课提交评教。提交到学校后通常无法修改。'
  );
  expect(evaluationConfirmationText('custom', 1)).toBe(
    '即将使用自定义策略对1门课提交评教。提交到学校后通常无法修改。'
  );
});
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { EvaluationProgressHistory } from './EvaluationPage';


test('评教进度在顶部跟随最新结果，翻阅旧记录时补偿新增行高', () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = count => flushSync(() => root.render(<EvaluationProgressHistory
    results={Array.from({ length: count }, (_, index) => ({ sequence: count - index }))}
    renderItem={item => <li>{item.sequence}</li>} />));
  render(10);
  const viewport = container.querySelector('.evaluation-progress-history');
  Object.defineProperty(viewport, 'scrollHeight', { get: () => container.querySelectorAll('li').length * 60 });
  render(11);
  expect(container.querySelector('li').textContent).toBe('11');
  expect(viewport.scrollTop).toBe(0);
  viewport.scrollTop = 90;
  render(13);
  expect(viewport.scrollTop).toBe(210);
  render(0);
  expect(viewport.scrollTop).toBe(0);
  root.unmount();
});
