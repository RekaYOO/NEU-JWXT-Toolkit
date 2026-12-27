import React, { useEffect, useRef } from 'react';
import { Checkbox, Typography, message } from 'antd';
import { getJwxkTaskImpact } from '../services/api';

// 每次弹窗持有自己的决定。只有原确认按钮会把它们和选退请求一起提交。
export default function useManualTaskReview(term, batch, batches) {
  const pending = useRef(null);
  useEffect(() => () => { pending.current = null; }, [term, batch]);
  return async (courses, { owner = batch, bid = false, withdraw = false } = {}) => {
    if (pending.current) return;
    const request = getJwxkTaskImpact({
      term_code: term, batch_code: owner, bid,
      items: courses.map(course => ({
        course_code: course.course_code, class_id: course.class_id || course.teaching_class_id,
        withdraw_only: withdraw || !!course.withdraw_only,
      })),
    });
    pending.current = request;
    try {
      const effects = await request;
      if (pending.current !== request) return;
      const choices = {};
      const content = effects.length ? <section className="jwxk-task-review" aria-label="关联自动任务">
        <b>关联自动任务</b>
        {effects.map(({ task_id, name, effect, review_key: key, batch_code: code, batch_name }) => {
          const round = code !== batch && (batch_name || batches?.find(row => row.code === code)?.name);
          const title = <>{name}{round && <small>{round}</small>}</>;
          if (key) choices[key] = true;
          return <div key={task_id}>
            {key ? <Checkbox defaultChecked onChange={event => { choices[key] = event.target.checked; }}>
              暂停 {title}
            </Checkbox> : <strong>{title}</strong>}
            <Typography.Text type="secondary">{key && '若继续，'}{effect}</Typography.Text>
          </div>;
        })}
      </section> : null;
      return { content, payload: Object.keys(choices).length ? { pause_tasks: choices } : {} };
    } catch {
      if (pending.current === request) message.error('关联任务读取失败，请重试');
    } finally {
      if (pending.current === request) pending.current = null;
    }
  };
}
