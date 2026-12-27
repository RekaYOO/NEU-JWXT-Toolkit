import React from 'react';
import { CloseOutlined } from '@ant-design/icons';
import { Button, Tooltip } from 'antd';

export default function SchedulePreviewControls({ courses, focused, courseKey, onCancel }) {
  if (!focused && !courses.length) return null;
  const current = focused || (courses.length === 1 ? courses[0] : null);
  const others = current ? courses.filter(course => courseKey(course) !== courseKey(current)) : courses;
  const focusOnly = current && others.length === courses.length;

  return (
    <div className="jwxk-schedule-preview-controls" role="region" aria-label="课表预览操作">
      <div className="jwxk-schedule-preview-controls__summary">
        <span className="jwxk-schedule-preview-controls__indicator" aria-hidden="true" />
        <strong>{focusOnly ? '正在聚焦' : current ? '正在预览' : `正在预览 ${courses.length} 门`}</strong>
        {current && <span title={current.course_name}>{current.course_name}</span>}
      </div>
      {current && <Button
        size="small"
        icon={<CloseOutlined />}
        aria-label={focusOnly ? '取消聚焦' : `取消“${current.course_name}”的课表预览`}
        onClick={() => onCancel(current)}
      >{focusOnly ? '取消聚焦' : '取消预览'}</Button>}
      {others.length > 0 && <div className="jwxk-schedule-preview-controls__actions">
        {others.map(course => (
          <Tooltip key={courseKey(course)} title={`取消“${course.course_name}”的课表预览`}>
            <Button
              size="small"
              icon={<CloseOutlined />}
              aria-label={`取消“${course.course_name}”的课表预览`}
              onClick={() => onCancel(course)}
            >
              <span className="jwxk-schedule-preview-controls__course">{course.course_name}</span>
            </Button>
          </Tooltip>
        ))}
      </div>}
    </div>
  );
}
