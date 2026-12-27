import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import SchedulePreviewControls from './SchedulePreviewControls';

describe('schedule preview controls', () => {
  let container;
  let root;

  beforeEach(() => {
    global.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  test('shows a concise cancellation action for one course', async () => {
    const onCancel = jest.fn();
    const course = { id: 'one', course_name: '设计基础' };
    await act(async () => root.render(
      <SchedulePreviewControls courses={[course]} courseKey={item => item.id} onCancel={onCancel} />,
    ));
    const button = container.querySelector('button');
    expect(container.querySelector('[role="region"]').getAttribute('aria-label')).toBe('课表预览操作');
    expect(button.textContent).toBe('取消预览');
    expect(button.getAttribute('aria-label')).toContain('设计基础');
    await act(async () => button.click());
    expect(onCancel).toHaveBeenCalledWith(course);
  });

  test.each([false, true])('keeps the active class first and cancels just that class (temporary: %s)', async temporary => {
    const onCancel = jest.fn();
    const focused = { id: 'target', course_name: '正在看的课' };
    const other = { id: 'other', course_name: '另一门课' };
    const courses = temporary ? [other, focused] : [other];
    await act(async () => root.render(
      <SchedulePreviewControls focused={focused} courses={courses} courseKey={item => item.id} onCancel={onCancel} />,
    ));
    const buttons = container.querySelectorAll('button');
    expect(buttons).toHaveLength(2);
    expect(buttons[0].textContent).toBe(temporary ? '取消预览' : '取消聚焦');
    expect(buttons[1].textContent).toBe(other.course_name);
    await act(async () => buttons[0].click());
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledWith(focused);
  });

  test('allows leaving an existing class with no temporary preview', async () => {
    const onCancel = jest.fn();
    const focused = { id: 'target', course_name: '方案课' };
    await act(async () => root.render(
      <SchedulePreviewControls focused={focused} courses={[]} courseKey={item => item.id} onCancel={onCancel} />,
    ));
    const button = container.querySelector('button');
    expect(button.textContent).toBe('取消聚焦');
    await act(async () => button.click());
    expect(onCancel).toHaveBeenCalledWith(focused);
  });

  test('keeps separate cancellation actions for multiple courses', async () => {
    const onCancel = jest.fn();
    const courses = [
      { id: 'one', course_name: '设计基础' },
      { id: 'two', course_name: '信息检索' },
    ];
    await act(async () => root.render(
      <SchedulePreviewControls courses={courses} courseKey={item => item.id} onCancel={onCancel} />,
    ));
    expect(container.textContent).toContain('正在预览 2 门');
    const buttons = container.querySelectorAll('button');
    expect(buttons).toHaveLength(2);
    await act(async () => buttons[1].click());
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledWith(courses[1]);
  });
});
