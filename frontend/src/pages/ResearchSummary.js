import React, { useEffect, useState } from 'react';
import { Alert, Button, Input, Select, message } from 'antd';
import { AdaptiveModal } from '../components/mobile/MobileUX';
import { ActionGroup } from '../components/controls/ControlLayout';
import { exportResearchSummary, getResearchSummaryStatus, getUserInfo, submitResearchSummary } from '../services/api';
import { defaultSummaryTitle, minSummaryLength, summaryLength } from '../utils/researchBook';

export default function ResearchSummary({ topic, offline, draft, running, topics, onLink, onUploaded }) {
  const { book, setBook, edit, flush, error, save } = draft;
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState(() => !offline && save.current.summaryPending
    ? { state: 'unknown', message: '上次上传结果待核验，请先核对教务附件。' } : null);
  const [proposal, setProposal] = useState(null);
  const [missingName] = useState(!book.name);
  const local = topic.batch_id === 'local';
  const summary = book.summary || { title: defaultSummaryTitle, content: '' };
  const length = summaryLength(summary.content);
  const remaining = Math.max(0, minSummaryLength - length);
  const pending = notice?.state === 'unknown';
  const verified = notice?.state === 'confirmed';
  const readOnly = offline || Boolean(busy || proposal);

  useEffect(() => {
    if (offline || !missingName || save.current.revision) return;
    let active = true;
    getUserInfo().then(user => {
      if (active && user?.user_id === book.account && user.user_name && !save.current.dirty && !save.current.revision) {
        setBook(current => ({ ...current, name: user.user_name }));
      }
    }).catch(() => {});
    return () => { active = false; };
  }, [offline, missingName, book.account, save, setBook]);

  const change = patch => {
    if (!pending) setNotice(null);
    edit({ ...book, ...patch });
  };
  const changeSummary = patch => change({ summary: { ...summary, ...patch } });

  const run = async action => {
    if (running.current || (offline && action !== 'export')) return;
    running.current = true;
    setBusy(action);
    try {
      if (!await flush()) return;
      const revision = save.current.revision;
      if (action === 'export') {
        await exportResearchSummary(topic, offline, revision);
        return;
      }
      const result = action === 'submit'
        ? await submitResearchSummary(topic, proposal.revision, proposal.version, proposal.has_attachment)
        : await getResearchSummaryStatus(topic, revision);
      if (result.state === 'ready' && result.version) {
        setNotice(null);
        if (action === 'check') setProposal({ ...result, revision });
        else setNotice({ state: 'info', message: result.has_attachment ? '教务已有学习总结，请核对后再决定是否替换。' : '教务暂未查到学习总结，可重新确认上传。' });
      } else {
        setNotice(result);
        if (result.state === 'confirmed') onUploaded();
      }
    } catch (e) {
      const status = e.response?.status;
      if (action === 'export') {
        message.error(status === 409 ? '草稿已更新，请重新打开核对。' : '学习总结导出失败，请稍后重试。');
      } else if (status === 409) {
        setNotice({ state: 'conflict', message: '草稿已在其他窗口更新，请重新打开核对。' });
      } else if (status === 404 || status === 405) {
        setNotice({ state: pending ? 'unknown' : 'unavailable', message: '学习总结接口暂不可用，草稿已保留，可先导出 Word。' });
      } else if (action === 'submit' || pending) {
        setNotice({ state: 'unknown', message: '暂时无法确认上传结果，请稍后核验教务附件。' });
      } else {
        setNotice({ state: 'unavailable', message: e.response?.data?.detail || '暂时无法核对教务附件，草稿已保留。' });
      }
    } finally {
      if (action === 'submit') setProposal(null);
      running.current = false;
      setBusy('');
    }
  };

  return <section className="research-summary" aria-label="学习总结编辑区">
    <div className="research-summary__sheet">
      <Input aria-label="学习总结标题" className="research-summary__title" variant="borderless" readOnly={readOnly}
        placeholder={defaultSummaryTitle} maxLength={120} value={summary.title} onChange={event => changeSummary({ title: event.target.value })} />
      <div className="research-summary__byline">
        {local && !offline ? <Input aria-label="课题名称" placeholder="课题名称" readOnly={readOnly} maxLength={300}
          value={book.title} onChange={event => change({ title: event.target.value })} /> : book.title && <span>{book.title}</span>}
        <span className="research-summary__author">
          {missingName && !offline ? <Input aria-label="姓名" placeholder="姓名" readOnly={readOnly} maxLength={100}
            value={book.name || ''} onChange={event => change({ name: event.target.value })} /> : book.name}
          <span>{book.account}</span>
        </span>
      </div>
      <Input.TextArea aria-label="学习总结正文" aria-describedby="summary-count" variant="borderless" value={summary.content}
        readOnly={readOnly} placeholder="在这里写下研究过程、主要收获和反思。换行分段，导出时自动排版。"
        onChange={event => changeSummary({ content: event.target.value })} />
    </div>
    <footer className="research-summary__footer">
      {error && <Alert type="error" message={error} action={<Button onClick={flush}>重试保存</Button>} />}
      {notice && <Alert showIcon type={verified ? 'success' : notice.state === 'info' ? 'info' : 'warning'} message={notice.message} />}
      {local && !offline && (topics.length ? <Select aria-label="关联已确认课题" placeholder="关联已确认课题" value={null}
        disabled={Boolean(busy) || !length} onChange={onLink} options={topics.map((item, index) => ({ value: index, label: item.title }))} /> :
        <small>课题确认后可关联并上传，当前可保存和导出。</small>)}
      <div className="research-summary__actions">
        <div id="summary-count">
          <strong>{length} 字</strong>
          <small>{remaining && length ? '还差 ' + remaining + ' 字' : '至少 ' + minSummaryLength + ' 字'}（不计空白）</small>
        </div>
        <ActionGroup equal>
          <Button loading={busy === 'export'} disabled={!length || Boolean(busy)} onClick={() => run('export')}>导出 Word</Button>
          {!offline && !local && <Button type="primary" loading={['check', 'verify'].includes(busy)}
            disabled={Boolean(busy) || verified || (!pending && remaining > 0)} onClick={() => run(pending ? 'verify' : 'check')}>
            {pending ? '核验上传结果' : verified ? '已上传' : '上传学习总结'}
          </Button>}
        </ActionGroup>
      </div>
    </footer>
    {proposal && <AdaptiveModal open centered viewportAligned className="journal-modal" title={proposal.has_attachment ? '替换学习总结？' : '上传学习总结到教务？'}
      okText={proposal.has_attachment ? '确认替换' : '确认上传'} cancelText="返回编辑" confirmLoading={busy === 'submit'}
      maskClosable={false} closable={!busy} cancelButtonProps={{ disabled: Boolean(busy) }}
      onCancel={() => { if (!busy) setProposal(null); }} onOk={() => run('submit')}>
      <div className="journal-settings journal-text">
        <strong>{summary.title.trim() || defaultSummaryTitle}</strong>
        <div>{book.title}　{book.name}　{book.account}</div>
        <div>将把已保存的 {length} 字正文生成一份 Word 文档，作为该课题的学习总结上传。</div>
        {proposal.has_attachment && <Alert type="warning" showIcon message="教务已有学习总结，本次将替换原有总结附件。" />}
      </div>
    </AdaptiveModal>}
  </section>;
}
