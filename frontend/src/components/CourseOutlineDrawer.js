import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Button, Drawer, Empty, Skeleton, Spin, Tag, Typography, message } from 'antd';
import { DownloadOutlined, ReloadOutlined } from '@ant-design/icons';
import { getCourseOutlineOverview, getCourseOutlineSections, downloadCourseOutlineAttachment } from '../services/api';
import { downloadCourseOutlineHtml } from '../utils/courseOutlineExport';
import './CourseOutlineDrawer.css';

const { Paragraph, Text, Title } = Typography;
const GROUPS = [
  { key: 'teaching', label: '教学内容', short: '教学' },
  { key: 'assessment', label: '考核与评价', short: '考核' },
  { key: 'governance', label: '编制与附件', short: '编制附件' },
];
const chapters = [{ key: 'overview', label: '课程概览', short: '概览' }, ...GROUPS];

function OutlineNavigation({ children }) {
  const nav = React.useRef(null);
  const jumpedTo = React.useRef(null);
  const [active, setActive] = useState(0);
  useEffect(() => {
    const bar = nav.current;
    const container = bar.closest('.ant-tabs-tabpane, .ant-drawer-body');
    const sections = Array.from(bar.nextElementSibling.children);
    const track = () => {
      // 末尾的短章节可能共用同一个滚动终点，滚动离开前保留实际点选项。
      if (container.scrollTop === jumpedTo.current) return;
      jumpedTo.current = null;
      const top = bar.getBoundingClientRect().bottom + 12;
      const last = container.scrollTop > 0 && container.scrollTop + container.clientHeight >= container.scrollHeight - 1;
      const next = sections.findIndex(section => section.getBoundingClientRect().top > top);
      setActive(last || next < 0 ? sections.length - 1 : Math.max(0, next - 1));
    };
    container.scrollTop = 0;
    container.addEventListener('scroll', track, { passive: true });
    return () => container.removeEventListener('scroll', track);
  }, []);
  const jump = index => {
    const bar = nav.current;
    const container = bar.closest('.ant-tabs-tabpane, .ant-drawer-body');
    const target = bar.nextElementSibling.children[index];
    container.scrollTop += target.getBoundingClientRect().top - bar.getBoundingClientRect().bottom - 10;
    jumpedTo.current = container.scrollTop;
    setActive(index);
  };
  return <nav ref={nav} className="outline-toc" aria-label="大纲目录">
    {chapters.map(({ key, label, short }, index) => <button type="button" key={key} aria-label={label}
      aria-current={index === active ? 'location' : undefined} onClick={() => jump(index)}>
      <span>{label}</span><span>{short}</span>
    </button>)}
    {children}
  </nav>;
}

const TextValue = ({ value }) => <Paragraph className="outline-paragraph">{value || <Text type="secondary">暂无内容</Text>}</Paragraph>;

const PresentedSection = ({ section, onAttachmentDownload }) => {
  if (!section) return null;
  if (section.kind === 'table') return (
    <article className="outline-section-card">
      <Title level={4}>{section.title}</Title>
      <div className="outline-table-wrap"><table className="outline-data-table"><thead><tr>{section.columns.map(column => <th key={column}>{column}</th>)}</tr></thead>
        <tbody>{section.rows.map((row, index) => <tr key={index}>{section.columns.map(column => <td key={column} data-label={column}>{row[column] ?? '—'}</td>)}</tr>)}</tbody>
      </table></div>
    </article>
  );
  if (section.kind === 'attachments') return (
    <article className="outline-section-card"><Title level={4}>{section.title}</Title>
      {section.items.length ? <div className="outline-attachment-list">{section.items.map((item, index) => item.token ? <Button key={index} type="link" icon={<DownloadOutlined />} onClick={() => onAttachmentDownload(item)}>{item.name}</Button> : <div key={index}>{item.name}</div>)}</div> : <Text type="secondary">暂无历史附件</Text>}
    </article>
  );
  return (
    <article className="outline-section-card">
      <Title level={4}>{section.title}</Title>
      <div className={section.kind === 'cards' ? 'outline-record-list' : 'outline-info-grid'}>
        {(section.items || []).map((item, index) => <div className="outline-record" key={index}>
          {item.map(field => <div className="outline-field" key={field.label}><div className="outline-field-label">{field.label}</div><TextValue value={field.value} /></div>)}
        </div>)}
      </div>
    </article>
  );
};

const parseTextbook = value => {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(item => typeof item === 'string' ? item : Object.values(item).filter(Boolean).join(' · '));
  return String(value).split(/\r?\n|\|\|/).map(item => item.trim()).filter(Boolean);
};

export default function CourseOutlineDrawer({ open, course, onClose, embedded = false, children }) {
  const code = course?.course_code || course?.code || '';
  const [overview, setOverview] = useState(null);
  const [overviewError, setOverviewError] = useState('');
  const [groups, setGroups] = useState({});
  const [states, setStates] = useState({});
  const [downloading, setDownloading] = useState(false);
  const [overviewRetry, setOverviewRetry] = useState(0);

  const loadGroup = useCallback(async (group, signal) => {
    setStates(previous => ({ ...previous, [group]: 'loading' }));
    try {
      const data = await getCourseOutlineSections(code, group, signal ? { signal } : {});
      if (signal?.aborted) return null;
      setGroups(previous => ({ ...previous, [group]: data }));
      setStates(previous => ({ ...previous, [group]: 'done' }));
      return data;
    } catch (error) {
      if (signal?.aborted || error.code === 'ERR_CANCELED') return null;
      setStates(previous => ({ ...previous, [group]: 'error' }));
      return null;
    }
  }, [code]);

  useEffect(() => {
    if (!open) return undefined;
    const controller = new AbortController();
    setOverview(null); setOverviewError(''); setGroups({}); setStates({});
    if (!code) return undefined;
    getCourseOutlineOverview(code, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return;
        setOverview(data);
        return GROUPS.reduce((chain, group) => chain.then(() => controller.signal.aborted ? null : loadGroup(group.key, controller.signal)), Promise.resolve());
      })
      .catch(error => { if (!controller.signal.aborted && error.code !== 'ERR_CANCELED') setOverviewError(error.response?.data?.detail || '大纲概览加载失败'); });
    return () => controller.abort();
  }, [open, code, loadGroup, overviewRetry]);

  const title = useMemo(() => overview?.course_name || course?.course_name || course?.name || '课程大纲', [overview, course]);
  const textbooks = useMemo(() => parseTextbook(overview?.textbooks), [overview]);
  const download = async () => {
    if (!overview) return;
    setDownloading(true);
    try {
      const complete = { ...groups };
      for (const group of GROUPS) if (!complete[group.key]) complete[group.key] = await loadGroup(group.key);
      if (GROUPS.some(group => !complete[group.key])) throw new Error('incomplete');
      downloadCourseOutlineHtml({ overview, groups: complete });
    } catch (_error) { message.error('部分大纲内容尚未加载成功，请重试后下载'); }
    finally { setDownloading(false); }
  };
  const downloadAttachment = async item => {
    try { await downloadCourseOutlineAttachment(item.token, item.name); } catch (_error) { message.error('附件下载失败，请重试'); }
  };

  const downloadButton = <Button className="outline-download" aria-label="下载大纲" title="下载大纲"
    icon={<DownloadOutlined />} loading={downloading} disabled={!overview || !code} onClick={download}>下载大纲</Button>;
  const content = (
    <>
      {(!overview || overviewError || !code) && children}
      {!code ? <Text type="secondary">缺少课程号，无法读取大纲</Text> : overviewError ? <Alert type="error" showIcon message={overviewError} action={<Button size="small" onClick={() => setOverviewRetry(value => value + 1)}>重试</Button>} /> : !overview ? <Skeleton active paragraph={{ rows: 8 }} /> : (
        <div className="outline-layout">
          <OutlineNavigation>{embedded && downloadButton}</OutlineNavigation>
          <div className="outline-content">
            <section id="outline-overview">
              {children}
              <div className="outline-section-heading"><Title level={3}>课程概览</Title>
                <div className="outline-core-tags"><Tag color="blue">{overview.assessment_method || '考核方式待定'}</Tag><Tag color="geekblue">{overview.grading_scale || '成绩分制待定'}</Tag>{overview.course_nature && <Tag>{overview.course_nature}</Tag>}</div>
              </div>
              <div className="outline-fact-grid">
                <div><span>开课单位</span><strong>{overview.department || '待定'}</strong></div>
                <div><span>学分</span><strong>{overview.credits ?? '—'}</strong></div>
                <div><span>学时</span><strong>{overview.hours ?? '—'}</strong></div>
                <div><span>适用专业</span><strong>{overview.applicable_majors || '未注明'}</strong></div>
              </div>
              <article className="outline-prose-card"><Title level={4}>课程简介</Title><TextValue value={overview.introduction} /></article>
              <article className="outline-prose-card"><Title level={4}>教材</Title>{textbooks.length ? <div className="outline-textbook-list">{textbooks.map((item, index) => <div key={index}>{item}</div>)}</div> : <Text type="secondary">暂无教材信息</Text>}</article>
            </section>
            {GROUPS.map(group => <section id={`outline-${group.key}`} key={group.key}>
              <Title level={3}>{group.label}</Title>
              {states[group.key] === 'loading' && <div className="outline-loading"><Spin /><span>正在读取{group.label}…</span></div>}
              {states[group.key] === 'error' && <Alert type="warning" showIcon message={`${group.label}加载失败`} action={<Button icon={<ReloadOutlined />} size="small" onClick={() => loadGroup(group.key)}>重试</Button>} />}
              {states[group.key] === 'done' && ((groups[group.key]?.sections || []).length ? <div className="outline-section-list">{groups[group.key].sections.map((section, index) => <PresentedSection key={`${section.title}-${index}`} section={section} onAttachmentDownload={downloadAttachment} />)}</div> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无内容" />)}
            </section>)}
          </div>
        </div>
      )}
    </>
  );

  if (embedded) return <div className="course-outline-embedded">{content}</div>;

  return (
    <Drawer className="course-outline-drawer" width="min(980px, 100vw)" placement="right" open={open} onClose={onClose} destroyOnHidden
      title={<div className="outline-drawer-title"><Title level={4}>{title}</Title><Text type="secondary">{code}</Text></div>}
      extra={downloadButton}>
      {content}
    </Drawer>
  );
}
