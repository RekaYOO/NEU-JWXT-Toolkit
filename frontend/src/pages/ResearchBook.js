import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Drawer, Empty, Grid, Input, Modal, Select, Spin, Switch, Typography, message } from 'antd';
import { teachingCalendar } from '../utils/timetableAgenda';
import { AdaptiveModal } from '../components/mobile/MobileUX';
import {
  exportResearchBook, getResearchBook, getResearchJournals, getTimetableBootstrap, getTimetableContext,
  getTimetableTerms, getUserInfo, saveResearchBook, submitJournal,
} from '../services/api';
import {
  endOfWeek, hasText, journalMatches, journalsInWeek, maxWeeks, newBook, resizeBook, scheduleBook,
  teachingEnd, timeFields, trainingContent, weekRange,
} from '../utils/researchBook';
import './ResearchBook.css';
import ResearchSummary from './ResearchSummary';

const fields = { name: '姓名', college: '学院（部）', major: '专业', mentor: '指导教师' };
const weekdays = Array.from('日一二三四五六', (day, value) => ({ label: '周' + day, value }));
const slots = { training: '科研训练', guidance: '教师指导' };
const scrollToWeek = el => el?.scrollIntoView?.({ block: 'nearest' });
const centerSubmissionWeek = row => {
  if (!row) return;
  const list = row.parentElement;
  list.scrollTop = row.offsetTop - (list.clientHeight - row.offsetHeight) / 2;
};
const weekLabel = i => '第 ' + (i + 1) + ' 周';
const interval = (from, to) => from.replace('T', ' ') + ' 至 '
  + (from.slice(0, 10) === to.slice(0, 10) ? to.slice(11) : to.replace('T', ' '));

async function loadTeachingWeeks(termCode, signal) {
  const snapshot = await getTimetableBootstrap(signal).catch(() => null);
  const options = { signal, skipAuthRedirect: true };
  const term = termCode || snapshot?.current || (await getTimetableTerms(options)).current;
  if (!term) return [];
  const cached = snapshot?.personal?.find(item => item.term_code === term);
  const weeks = teachingCalendar(cached?.weeks);
  if (weeks.length) return weeks;
  const context = await getTimetableContext({ mode: 'personal', term_code: term }, signal, options);
  return teachingCalendar(context.weeks);
}

function Settings({ book, calendar, onApply, onClose, creating, locked, local }) {
  const [values, setValues] = useState(book);
  const [count, setCount] = useState(book.weeks.length);
  const valid = Number.isInteger(count) && count >= 1 && count <= maxWeeks;
  const [followTerm, setFollowTerm] = useState(() =>
    calendar[0]?.start_date === weekRange(book.anchor, 0, book.weeks.length)[0]);
  const anchor = followTerm && valid && calendar.length ? teachingEnd(calendar, count) : values.anchor;
  const first = valid && anchor ? weekRange(anchor, 0, count)[0] : '';
  const firstWeek = calendar.find(row => row.start_date === first);
  const [error, setError] = useState('');
  const change = patch => setValues(old => ({ ...old, ...patch }));
  useEffect(() => {
    if (!creating || book.name) return;
    let active = true;
    getUserInfo().then(user => {
      if (active && user?.user_id === book.account) setValues(old => old.name ? old : { ...old, name: user.user_name });
    }).catch(() => {});
    return () => { active = false; };
  }, [book, creating]);
  const apply = () => {
    if (!anchor || anchor.length !== 10 || anchor < '2000-01-01') return setError('请填写有效截止日期');
    if (Object.keys(slots).some(key => !values[key].start || values[key].start >= values[key].end)) {
      return setError('请填写有效的起止时间');
    }
    const result = resizeBook(book, { ...values, anchor }, count, creating ? [] : locked);
    if (result.error) return setError(result.error);
    const { next, changed, offset } = result;
    const commit = () => onApply(next, creating ? 0 : offset);
    if (!creating && changed.length) {
      Modal.confirm({ title: '更新每周时间', content: '将调整原第 ' + changed.join('、') + ' 周的时间，保留正文并改为草稿。',
        onOk: commit, okText: '应用排期', cancelText: '取消' });
    } else commit();
  };
  return <Modal open centered className="journal-modal" title={creating ? '新建记录本' : '记录本设置'} onCancel={onClose}
    onOk={apply} okButtonProps={{ disabled: !valid }} okText={creating ? '开始填写' : '应用设置'} cancelText="取消" maskClosable={false}>
    <div className="journal-settings">
      {local ? <label>课题名称<Input maxLength={300} placeholder="可稍后填写" value={values.title} onChange={e => change({ title: e.target.value })} /></label> : <strong>{book.title}</strong>}
      <div className="journal-fields journal-count">
        <label>记录周数<Input type="number" min={1} max={maxWeeks} value={count} onChange={e => setCount(e.target.value ? Number(e.target.value) : '')} /></label>
        <label>截止日期（周六）
          <Input type="date" min="2000-01-01" value={anchor}
            onChange={e => {
              setFollowTerm(false);
              change({ anchor: e.target.value });
            }}
            onBlur={() => { if (anchor && !followTerm) change({ anchor: endOfWeek(anchor) }); }} />
        </label>
      </div>
      <small>{first ? first + ' 至 ' + endOfWeek(anchor) + ' · 周日至周六' : '请输入 1 至 ' + maxWeeks + ' 周及截止日'}</small>
      {first && <div className="journal-calendar">
        <small>{firstWeek ? '从教务第 ' + firstWeek.number + ' 周开始' : '按自然周排期'}</small>
        {calendar.length > 0 && first !== calendar[0].start_date &&
          <Button type="link" size="small" onClick={() => setFollowTerm(true)}>从教务第 1 周开始</Button>}
      </div>}
      {Object.entries(slots).map(([key, label]) => {
        const slot = values[key];
        const edit = patch => change({ [key]: { ...slot, ...patch } });
        return <div key={key}>{label}
          <div className="journal-slot">
            <Select aria-label={label + '星期'} options={weekdays} value={slot.day} onChange={day => edit({ day })} />
            <Input aria-label={label + '开始'} type="time" value={slot.start} onChange={e => edit({ start: e.target.value })} />
            <Input aria-label={label + '结束'} type="time" value={slot.end} onChange={e => edit({ end: e.target.value })} />
          </div>
        </div>;
      })}
      <strong>封面信息 · {book.account}</strong>
      <div className="journal-fields">
        {Object.entries(fields).map(([key, title]) => <label key={key}>{title}
          <Input value={values[key] || ''} maxLength={100} onChange={e => change({ [key]: e.target.value })} />
        </label>)}
      </div>
      {error && <Alert type="error" message={error} />}
    </div>
  </Modal>;
}

// Keep at most one save in flight. Edits made while waiting are committed with
// the server's next revision, including a last edit just before closing.
function useBookDraft(topic) {
  const [book, setBook] = useState(null);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const save = useRef({ revision: 0 });
  const flush = useCallback(async () => {
    const state = save.current;
    clearTimeout(state.timer);
    if (state.pending) return state.pending;
    if (!state.dirty) return true;
    setStatus('保存中…');
    state.pending = (async () => {
      try {
        while (state.dirty) {
          const draft = state.dirty;
          const result = await saveResearchBook(topic, state.revision, draft);
          state.revision = result.revision;
          if (state.dirty === draft) state.dirty = null;
        }
        setStatus('已自动保存');
        setError('');
        return true;
      } catch (e) {
        setError(e.response?.data?.detail || '草稿保存失败，当前内容已保留');
        setStatus('未保存');
        return false;
      } finally { state.pending = null; }
    })();
    return state.pending;
  }, [topic]);
  const edit = next => {
    setBook(next);
    const state = save.current;
    state.dirty = next;
    setStatus('待保存');
    clearTimeout(state.timer);
    state.timer = setTimeout(flush, 950);
  };
  useEffect(() => {
    const beforeLeave = e => {
      if (save.current.dirty) {
        flush();
        e.preventDefault();
        e.returnValue = '';
      }
    };
    const onHide = () => { if (document.hidden) flush(); };
    window.addEventListener('beforeunload', beforeLeave);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      window.removeEventListener('beforeunload', beforeLeave);
      document.removeEventListener('visibilitychange', onHide);
      flush();
    };
  }, [flush]);
  return { book, setBook, status, error, edit, flush, save };
}

function JournalSubmission({ submission, book, options, onConfirm, onBack, onClose, syncError }) {
  const { weeks, done, phase, reason } = submission;
  const total = weeks.length;
  const current = weeks[done];
  if (phase === 'confirm') {
    return <AdaptiveModal open centered viewportAligned className="journal-modal" title={'提交 ' + total + ' 条科研记录到教务'}
      okText="确认提交" cancelText="取消" onOk={onConfirm} onCancel={onBack}>
      <div className="journal-text">
        <strong>{book.title} · {book.mentor}</strong>
        <p>第 {weeks.join('、')} 周将逐条上传各自的 Word 附件并保存。遇到未开放或结果不明时暂停。</p>
      </div>
    </AdaptiveModal>;
  }
  const finished = phase === 'finished';
  const status = {
    saving: '正在保存草稿',
    submitting: '正在提交第 ' + current + ' 周',
    checking: '正在核对教务记录',
    finished: reason ? '第 ' + current + ' 周暂停' : '全部核验通过',
  }[phase];
  const footer = finished && <>
    {reason && <Button onClick={onBack}>返回选择</Button>}
    <Button type="primary" onClick={onClose}>{reason ? '查看第 ' + current + ' 周' : '完成'}</Button>
  </>;
  return <AdaptiveModal open centered viewportAligned className="journal-modal journal-batch" title="科研记录提交进度"
    maskClosable={false} keyboard={finished} closable={finished} onCancel={onClose} footer={footer || null}>
    <div className="journal-batch__summary" role="status" aria-atomic="true">
      <strong>{!finished && <Spin size="small" />}{status}</strong>
      <span>已核验 {done} / {total} 周</span>
    </div>
    <div className="research-progress" role="progressbar" aria-label="已核验周数"
      aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
      <span style={{ width: done / total * 100 + '%' }} />
    </div>
    {reason && <Alert type="warning" message={reason} />}
    {finished && syncError && <Alert type="warning" message={syncError} />}
    <ul className="journal-batch__weeks" aria-label="本次提交周次">
      {weeks.map((number, i) => {
        const active = i === done && (phase === 'submitting' || Boolean(reason));
        let label = reason ? '未提交' : '待提交';
        if (i < done) label = '已核验';
        if (active) label = reason ? '已暂停' : '提交中';
        return <li key={number} ref={active ? centerSubmissionWeek : null}
          aria-current={active ? 'step' : undefined} data-verified={i < done} data-paused={Boolean(active && reason)}>
          <b>{weekLabel(number - 1)}</b><span>{options[number - 1].range}</span><strong>{label}</strong>
        </li>;
      })}
    </ul>
  </AdaptiveModal>;
}

export default function ResearchBook({ topic, offline, minimum, onClose, topics, onLink, onSummaryUploaded, onJournalsUploaded }) {
  const local = topic.batch_id === 'local';
  const summaryMode = topic.openSummary;
  const [submission, setSubmission] = useState(null);
  const busy = Boolean(submission);
  const running = useRef(false);
  const draft = useBookDraft(topic);
  const { book, setBook, status, error, edit, flush, save } = draft;
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(true);
  const [settings, setSettings] = useState(false);
  const [calendar, setCalendar] = useState([]);
  const [selected, setSelected] = useState([]);
  const [index, setIndex] = useState(0);
  const [journals, setJournals] = useState([]);
  const [checking, setChecking] = useState(false);
  const [syncError, setSyncError] = useState('');
  const [actions, setActions] = useState(false);
  const [preview, setPreview] = useState(false);
  const [times, setTimes] = useState(null);
  const [downloading, setDownloading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const phone = !Grid.useBreakpoint().md;
  const sequence = useRef(0);
  const checkRecords = useCallback(async () => {
    const id = ++sequence.current;
    setChecking(true);
    try {
      const result = await getResearchJournals(topic.record_id);
      if (id === sequence.current) {
        setJournals(result.journals || []);
        setSyncError('');
      }
    } catch {
      if (id === sequence.current) setSyncError('暂时无法对照教务记录，可继续填写草稿');
    } finally {
      if (id === sequence.current) setChecking(false);
    }
    return id === sequence.current;
  }, [topic]);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError('');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const timetable = offline ? Promise.resolve([]) : loadTeachingWeeks(topic.term_code, controller.signal).catch(() => []);
    timetable.then(weeks => {
      clearTimeout(timeout);
      if (active) setCalendar(weeks);
    });
    const load = async () => {
      const result = await getResearchBook(topic, offline);
      if (!active) return;
      if (offline && !result.data) return;
      const data = result.data || newBook(result, topic, await timetable);
      if (!active) return;
      save.current.revision = result.revision;
      save.current.summaryPending = result.summary_pending;
      setBook(data);
      if (summaryMode) return;
      const draft = data.weeks.findIndex(w => hasText(w) && !w.complete);
      setIndex(draft >= 0 ? draft : Math.max(0, data.weeks.findIndex(w => !w.complete)));
      setSettings(!result.data);
    };
    load().catch(e => { if (active) setLoadError(e.response?.data?.detail || '记录本读取失败'); })
      .finally(() => { if (active) setLoading(false); });
    if (!offline && !local && !summaryMode) checkRecords();
    return () => {
      active = false;
      sequence.current++;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [topic, offline, local, summaryMode, attempt, setBook, checkRecords, save]);

  const close = async () => {
    if (running.current) return;
    if (await flush()) onClose();
    else Modal.confirm({ title: '仍有未保存的内容', content: '关闭会丢失本次未保存的修改。', okText: '放弃修改', cancelText: '继续编辑', onOk: onClose });
  };
  const download = async weeks => {
    setDownloading(true);
    try {
      if (await flush()) await exportResearchBook(topic, offline, save.current.revision, weeks);
    } catch (e) {
      message.error(e.response?.status === 409 ? '记录本版本已更新，请重新打开核对' : '导出失败，请稍后重试');
    } finally { setDownloading(false); }
  };
  const drawer = (children, extra) => <Drawer open width={phone ? '100%' : summaryMode ? 840 : 1060} onClose={close}
    title={summaryMode ? '学习总结' : book?.title || '科研训练记录本'} extra={extra} className="journal-drawer" maskClosable={false}>{children}</Drawer>;
  if (loading) return drawer(<Spin />);
  if (loadError) return drawer(<Alert message={loadError} type="error" action={<Button onClick={() => setAttempt(attempt + 1)}>重试</Button>} />);
  if (!book) return drawer(<Empty description="这项课题还没有已保存的记录本" />);
  const linkBook = i => {
    const target = topics[i];
    Modal.confirm({ title: '关联已确认课题', content: '将保留周记录和学习总结，并使用“' + target.title + '”的课题与导师信息。',
      okText: '关联课题', cancelText: '取消', onOk: async () => {
        if (!await flush()) return;
        try {
          const { batch_id, record_id } = target;
          await saveResearchBook(topic, save.current.revision, book, { batch_id, record_id });
          onLink(target);
        } catch { message.error('关联失败，请核对课题是否已有记录本。原草稿已保留。'); }
      } });
  };
  if (summaryMode) return drawer(
    <ResearchSummary topic={topic} offline={offline} draft={draft} running={running}
      topics={topics} onLink={linkBook} onUploaded={onSummaryUploaded} />,
    <span role="status" className="summary-save-state">{offline ? '离线只读' : status}</span>,
  );
  const count = book.weeks.length;
  const matches = book.weeks.map((week, i) => journalsInWeek(journals, book.anchor, i, count));
  const week = book.weeks[index];
  const official = trainingContent(week);
  const [start, end] = weekRange(book.anchor, index, count);
  const teachingWeek = calendar.find(row => row.start_date === start);
  const changeWeek = patch => {
    const weeks = [...book.weeks];
    weeks[index] = { ...week, complete: false, ...patch };
    edit({ ...book, weeks });
  };
  const go = i => { flush(); setIndex(i); };
  const stateLabel = i => {
    if (matches[i].length) return matches[i].length === 1 && matches[i][0].attachment && journalMatches(matches[i][0], book.weeks[i]) ? '已提交' : '待核对';
    if (book.weeks[i].complete) return '已完成';
    return hasText(book.weeks[i]) ? '草稿' : '待填写';
  };
  const applyTimes = () => {
    if (Object.keys(timeFields).some(key => !times[key] || times[key].slice(0, 10) < start || times[key].slice(0, 10) > end)
      || times.start_at >= times.end_at || times.mentor_start_at >= times.mentor_end_at) {
      return message.warning('请检查时间范围和起止顺序');
    }
    changeWeek({ ...times, custom: true, complete: false });
    setTimes(null);
  };
  const completed = book.weeks.filter((item, i) => item.complete || stateLabel(i) === '已提交').length;
  const options = book.weeks.map((item, i) => {
    const range = weekRange(book.anchor, i, count).map(d => d.slice(5).replace('-', '/')).join(' – ');
    return { value: i, range, label: weekLabel(i) + ' · ' + range + ' · ' + stateLabel(i) };
  });
  const candidates = selected.filter(n => book.weeks[n - 1].complete && !matches[n - 1].length).sort((a, b) => a - b);
  const submitWeeks = async () => {
    if (running.current || submission.phase !== 'confirm' || offline || local) return;
    running.current = true;
    const { weeks } = submission;
    const id = ++sequence.current;
    const deferRefresh = weeks.length > 1;
    let done = 0;
    let reason = '';
    try {
      setSubmission({ weeks, done, phase: 'saving' });
      if (!await flush()) {
        setSubmission(null);
        return;
      }
      const revision = save.current.revision;
      for (const number of weeks) {
        if (id !== sequence.current) return;
        setSubmission({ weeks, done, phase: 'submitting' });
        const result = await submitJournal(topic, revision, number, { deferRefresh });
        if (result.state !== 'confirmed') {
          reason = result.message || '请先核对教务记录。草稿已保留。';
          break;
        }
        done++;
        setSelected(previous => previous.filter(n => n !== number));
      }
    } catch (e) {
      reason = e.response?.data?.detail || '连接中断，请先核对教务记录。草稿已保留。';
    } finally {
      if (id === sequence.current && (done || reason)) {
        if (reason) setIndex(weeks[done] - 1);
        setSubmission({ weeks, done, reason, phase: 'checking' });
        if (await checkRecords()) {
          if (done && deferRefresh) onJournalsUploaded();
          setSubmission({ weeks, done, reason, phase: 'finished' });
        }
      }
      running.current = false;
    }
  };
  const closeSubmission = (backToSelection = false) => {
    if (running.current) return;
    setSubmission(null);
    setActions(backToSelection);
  };
  const actionsTitle = offline ? '导出记录' : '导出与提交';
  const completedWeeks = options.filter(({ value }) => book.weeks[value].complete).map(({ value }) => value + 1);
  const heading = <div className="journal-tools">
    {!offline && <Button type="text" disabled={busy} onClick={() => setSettings(true)}>记录本设置</Button>}
    <Button disabled={busy} onClick={() => { setSelected(completedWeeks); setActions(true); }}>{actionsTitle}</Button>
  </div>;
  return drawer(<div className="journal-book">
    <div className="journal-top">
      <div className="journal-progress">
        <strong>已完成 {completed} / {count} 周</strong>
        <div className="research-progress"><span style={{ width: completed / count * 100 + '%' }} /></div>
        {phone && <small>{stateLabel(index)}</small>}
      </div>
      <div className="journal-meta">
        <span>{weekRange(book.anchor, 0, count)[0]} 至 {book.anchor}</span>
        {book.mentor && <span>指导教师　{book.mentor}</span>}
      </div>
    </div>
    <div className="journal-layout">
      {!phone && <nav className="journal-list" aria-label="记录周次">
        {options.map(({ value, range }) => <button key={value} type="button"
          ref={value === index ? scrollToWeek : null}
          aria-current={value === index ? 'step' : undefined} onClick={() => go(value)}>
          <b>{weekLabel(value)}</b><span>{range}</span><small>{stateLabel(value)}</small>
        </button>)}
      </nav>}
      <section className="journal-editor">
        {syncError && <Alert type="warning" message={syncError} action={<Button loading={checking} onClick={checkRecords}>重试</Button>} />}
        {error && <Alert type="error" message={error} action={<Button onClick={flush}>重试保存</Button>} />}
        <div className="journal-switch">
          <Button aria-label="上一周" disabled={!index} onClick={() => go(index - 1)}>‹</Button>
          {phone ? <Select aria-label="切换周次" options={options} popupMatchSelectWidth={260} labelRender={() => weekLabel(index) + ' · ' + options[index].range} value={index} onChange={go} /> :
            <h3>{weekLabel(index)} <small>{options[index].range}</small></h3>}
          <Button aria-label="下一周" disabled={index === count - 1} onClick={() => go(index + 1)}>›</Button>
        </div>
        <div className="journal-summary">
          {teachingWeek && <small className="journal-term-week">教务第 {teachingWeek.number} 周 · 周日至周六</small>}
          <span>科研训练</span><b>{interval(week.start_at, week.end_at)}</b>
          <span>教师指导</span><b>{interval(week.mentor_start_at, week.mentor_end_at)}</b>
          {!offline && <Button type="link" disabled={busy} onClick={() => setTimes(week)}>调整时间</Button>}
        </div>
        <div className="journal-heading"><label htmlFor="journal-content">科研训练情况</label><small role="status">{status}</small></div>
        <Input.TextArea id="journal-content" value={week.content} readOnly={offline || busy} maxLength={1000}
          placeholder="记录本周的任务、进展和教师指导情况" onChange={e => changeWeek({ content: e.target.value })} />
        <div className="journal-heading journal-sync">
          <strong>训练内容（教务）</strong>
          <label>与文件同步<Switch aria-label="与文件同步" checked={!week.separate} disabled={offline || busy}
            onChange={checked => changeWeek({ separate: !checked })} /></label>
        </div>
        {week.separate && <Input.TextArea id="training-content" aria-label="训练内容（教务）" readOnly={offline || busy} maxLength={1000}
          value={official} showCount placeholder="单独填写教务系统的训练内容"
          onChange={e => changeWeek({ training_content: e.target.value })} />}
        <div className="journal-footer">
          <small>{week.content.length} / 1000</small>
          <Button onClick={() => setPreview(true)}>预览本周</Button>
          {!offline && <Button type={week.complete ? 'default' : 'primary'} disabled={busy || !week.content.trim() || !official.trim()} onClick={() => {
            changeWeek({ complete: !week.complete }); flush();
          }}>{week.complete ? '改为草稿' : '标记完成'}</Button>}
        </div>
        {matches[index].map((row, i) => <Alert key={row.record_id || i} type={stateLabel(index) === '已提交' ? 'success' : 'warning'}
          message={stateLabel(index) === '已提交' ? '教务时间、内容与本周一致' : '同周已有教务记录，请核对'}
          description={<div className="journal-text">{row.start_at} 至 {row.end_at}<br />指导 {row.mentor_start_at} 至 {row.mentor_end_at}<br />{row.content}</div>} />)}
      </section>
    </div>
    {actions && <Modal open centered className="journal-modal" title={actionsTitle} onCancel={() => setActions(false)} footer={null}>
      <div className="journal-settings">
        <div className="journal-fields">
          <Button disabled={downloading} onClick={() => download([index + 1])}>导出本周 Word</Button>
          <Button disabled={downloading} onClick={() => download([])}>导出整本 Word</Button>
        </div>
        {!offline && (local ? topics.length ? <Select placeholder="关联已确认课题" value={null} onChange={linkBook}
          options={topics.map((item, i) => ({ value: i, label: item.title }))} /> : <small>课题确认后可在此关联并提交。</small> :
          <div className="journal-heading"><span>{minimum > 0 && '教务最低 ' + minimum + ' 次'}</span><Button loading={checking} onClick={checkRecords}>核对教务记录</Button></div>)}
        {syncError && <small>{syncError}</small>}
        <div className="journal-heading"><strong>已选 {selected.length} 周</strong>
          <Button type="link" onClick={() => setSelected(selected.length ? [] : completedWeeks)}>{selected.length ? '清空选择' : '选择已完成周'}</Button>
        </div>
        <Checkbox.Group className="journal-selection" aria-label="选择周次" value={selected} onChange={setSelected}
          options={options.map(({ value, label }) => ({ label, value: value + 1 }))} />
        <div className="journal-fields">
          <Button disabled={!selected.length || downloading} onClick={() => download(selected)}>分周导出</Button>
          {!offline && !local && <Button type="primary" disabled={busy || checking || !candidates.length || Boolean(syncError)} onClick={() => {
            setActions(false);
            setSubmission({ weeks: candidates, done: 0, phase: 'confirm' });
          }}>提交到教务（{candidates.length}）</Button>}
        </div>
      </div>
    </Modal>}
    {submission && <JournalSubmission submission={submission} book={book} options={options} syncError={syncError}
      onConfirm={submitWeeks} onClose={() => closeSubmission()} onBack={() => closeSubmission(true)} />}
    {settings && <Settings local={local} book={book} calendar={calendar} creating={!save.current.revision} locked={matches.map(rows => rows.length)}
      onClose={() => save.current.revision || save.current.dirty ? setSettings(false) : onClose()}
      onApply={(data, offset) => {
        setSettings(false);
        setSelected([]);
        setIndex(Math.max(0, Math.min(data.weeks.length - 1, index - offset)));
        edit(data);
        flush();
      }} />}
    {times && <Modal open centered className="journal-modal" title={weekLabel(index) + '时间'} onCancel={() => setTimes(null)} onOk={applyTimes}
      okText="应用" cancelText="取消">
      <div className="journal-settings">
        {Object.entries(timeFields).map(([key, title]) => <label key={key}>{title}
          <Input type="datetime-local" min={start + 'T00:00'} max={end + 'T23:59'} value={times[key]}
            onChange={e => setTimes({ ...times, [key]: e.target.value })} />
        </label>)}
        <Button onClick={() => {
          const generated = scheduleBook(book).weeks[index];
          changeWeek({ ...generated, content: week.content, custom: false }); setTimes(null);
        }}>恢复统一时段</Button>
      </div>
    </Modal>}
    {preview && <Modal open title="科研训练记录表" onCancel={() => setPreview(false)} onOk={() => download([index + 1])}
      okText="下载 Word" cancelText="返回" confirmLoading={downloading}>
      <p>{[book.college, book.major, book.account, book.name].filter(Boolean).join('　')}</p>
      <p>指导教师　{book.mentor}</p>
      {Object.entries(timeFields).map(([key, title]) => {
        const value = week[key].replace('T', ' ');
        return <div key={key}>{title}　<Typography.Text copyable>{value}</Typography.Text></div>;
      })}
      {Object.entries({ 科研训练情况: week.content, '训练内容（教务）': official }).map(([label, text]) => <div key={label}>
        <strong>{label}</strong>
        <p className="journal-text"><Typography.Text copyable={Boolean(text)}>{text}</Typography.Text></p>
      </div>)}
    </Modal>}
  </div>, heading);
}
