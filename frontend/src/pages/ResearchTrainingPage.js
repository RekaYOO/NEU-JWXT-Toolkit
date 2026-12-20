import React, {
  useCallback, useEffect, useMemo, useRef, useState
} from 'react';
import {
  Alert, Button, Card, Col, Descriptions, Drawer, Empty, Form, Grid, Input,
  Modal, Pagination, Row, Space, Spin, Tabs, Tag, Tooltip,
  Typography, message
} from 'antd';
import {
  EyeOutlined, HeartFilled,
  HeartOutlined, MailOutlined, PhoneOutlined, ReadOutlined, ReloadOutlined,
  SearchOutlined, TeamOutlined, UserOutlined, DatabaseOutlined, FileTextOutlined
} from '@ant-design/icons';
import {
  cancelResearchEnrollment,
  enrollResearchTopic,
  getResearchJournals,
  getResearchTopic,
  listResearchBooks,
  setResearchTopicFavorite,
  verifyResearchOperation,
} from '../services/api';
import { useCachedResource } from '../resources/ResourceStore';
import ResourceUpdateSummary from '../components/ResourceUpdateSummary';
import { summarizeResearchTrainingUpdate } from '../utils/resourceUpdateSummary';
import {
  AdaptiveModal,
  MobileFilterButton,
  MobileFilterChips,
  MobileFilterDrawer,
} from '../components/mobile/MobileUX';
import './ResearchTrainingPage.css';
import { defaultWeeks } from '../utils/researchBook';
import ResearchBook from './ResearchBook';
import { ActionGroup } from '../components/controls/ControlLayout';

const { Text, Title, Paragraph } = Typography;
const EMPTY_FILTERS = { keyword: '', project_name: '', advisor_name: '' };
const PAGE_SIZE = 20;

const ResearchTrainingPage = ({ offlineMode = false }) => {
  const screens = Grid.useBreakpoint();
  const isMobile = !screens.md;
  const [form] = Form.useForm();
  const [data, setData] = useState(null);
  const [manualRefresh, setManualRefresh] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [pendingOperation, setPendingOperation] = useState(null);
  const operationLockRef = useRef(false);
  const detailRequest = useRef(0);
  const [favoriteLoading, setFavoriteLoading] = useState('');
  const favoriteLock = useRef(false);
  const [activeTab, setActiveTab] = useState('topics');
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [draftFilters, setDraftFilters] = useState(EMPTY_FILTERS);
  const [detail, setDetail] = useState(null);
  const [journalTopic, setJournalTopic] = useState(null);
  const [bookTopic, setBookTopic] = useState(null);
  const [books, setBooks] = useState(null);
  useEffect(() => {
    if (bookTopic) return;
    let active = true;
    listResearchBooks(offlineMode).then(rows => {
      if (active) setBooks(rows);
    }).catch(e => {
      if (active && e.response?.status !== 404) message.error('记录本读取失败，请重新打开页面');
    });
    return () => { active = false; };
  }, [offlineMode, bookTopic]);
  const [journals, setJournals] = useState([]);
  const [journalsLoading, setJournalsLoading] = useState(false);
  const [journalsError, setJournalsError] = useState('');
  const [enrollTopic, setEnrollTopic] = useState(null);
  const [retrySeconds, setRetrySeconds] = useState(0);
  const retried = useRef(false);
  const [mobileFilterOpen, setMobileFilterOpen] = useState(false);
  const dismissedRevision = useRef('');
  const updateModalRef = useRef(null);
  const resource = useCachedResource('research-training');
  const loading = !data?.available && resource.loading;
  const unavailable = !data?.available && !loading;
  const refreshing = manualRefresh || ['starting', 'started', 'queued', 'running'].includes(resource.syncState);
  const syncWarning = resource.syncError || (resource.error && '暂时无法读取课题缓存');
  const job = resource.syncJob;
  const retryable = ['UPSTREAM_HTTP_ERROR', 'UPSTREAM_UNAVAILABLE', 'UPSTREAM_TIMEOUT', 'SERVICE_RATE_LIMIT'].includes(job?.error_kind);
  const progress = job?.phase === 'recovering' ? '正在恢复教务连接，完成后继续检查课题'
    : resource.syncState === 'queued' ? '正在等待其他同步任务完成' : '正在检查最新课题';

  const applySnapshot = useCallback((snapshot) => {
    setData(snapshot);
  }, []);

  const promptForUpdate = useCallback((
    result, displayedData, displayedRevision, availableRevision,
  ) => {
    const revision = availableRevision || result.revision;
    if (
      !revision
      || revision === displayedRevision
      || dismissedRevision.current === revision
    ) return;
    updateModalRef.current?.destroy();
    updateModalRef.current = Modal.confirm({
      title: '发现科研训练课题更新',
      content: (
        <div>
          <ResourceUpdateSummary
            items={summarizeResearchTrainingUpdate(displayedData, result)}
          />
          <Text type="secondary">是否刷新当前页面？</Text>
        </div>
      ),
      okText: '立即刷新',
      cancelText: '稍后',
      onOk: () => {
        resource.applyAvailable();
        setPage(1);
        applySnapshot(resource.availableData || result);
        updateModalRef.current = null;
      },
      onCancel: () => {
        dismissedRevision.current = revision;
        updateModalRef.current = null;
      },
    });
  }, [applySnapshot, resource.applyAvailable, resource.availableData]);

  useEffect(() => () => {
    updateModalRef.current?.destroy();
    updateModalRef.current = null;
  }, []);

  useEffect(() => {
    if (resource.data?.available) applySnapshot(resource.data);
  }, [applySnapshot, resource.data]);

  useEffect(() => {
    if (resource.syncState === 'completed') retried.current = false;
    if (!resource.retryAt || offlineMode || !resource.syncError) {
      setRetrySeconds(0);
      return;
    }
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((resource.retryAt - Date.now()) / 1000));
      setRetrySeconds(remaining);
      if (remaining) return;
      clearInterval(timer);
      if (retryable && !retried.current && !document.hidden) {
        retried.current = true;
        resource.refresh({ reason: 'page_swr' }).catch(() => {});
      }
    };
    const timer = setInterval(tick, 1000);
    tick();
    return () => clearInterval(timer);
  }, [resource.retryAt, resource.syncError, resource.syncState, resource.refresh, retryable, offlineMode]);

  useEffect(() => {
    if (!resource.updateAvailable || !resource.availableData) return;
    promptForUpdate(
      resource.availableData,
      resource.data,
      resource.displayedRevision,
      resource.availableRevision,
    );
  }, [
    promptForUpdate,
    resource.availableData,
    resource.availableRevision,
    resource.data,
    resource.displayedRevision,
    resource.updateAvailable,
  ]);

  useEffect(() => {
    if (
      !data?.available
      && resource.availableData?.available
      && resource.syncState === 'completed'
    ) {
      resource.applyAvailable();
      applySnapshot(resource.availableData);
    }
  }, [
    applySnapshot,
    data?.available,
    resource.applyAvailable,
    resource.availableData,
    resource.syncState,
  ]);

  const refreshNow = async ({ silentSuccess = false } = {}) => {
    if (offlineMode) {
      message.info('离线模式不会连接教务系统');
      return null;
    }
    retried.current = false;
    setManualRefresh(true);
    try {
      await resource.refresh();
      const result = await resource.reloadAndApply();
      if (!result) return null;
      if (result.revision !== data?.revision) setPage(1);
      applySnapshot(result);
      dismissedRevision.current = '';
      if (!silentSuccess) message.success('科研训练课题已刷新');
      return result;
    } catch {
      // The resource status keeps the specific failure visible next to the list.
      return null;
    } finally {
      setManualRefresh(false);
    }
  };

  const applyFilters = () => {
    setFilters(draftFilters);
    setPage(1);
  };

  const resetFilters = () => {
    setDraftFilters(EMPTY_FILTERS);
    setFilters(EMPTY_FILTERS);
    setPage(1);
  };
  const activeFilterCount = Object.values(filters).filter(
    value => String(value || '').trim(),
  ).length;
  const activeFilterChips = [
    filters.keyword && { key: 'keyword', label: `题目：${filters.keyword}` },
    filters.project_name && { key: 'project_name', label: `项目：${filters.project_name}` },
    filters.advisor_name && { key: 'advisor_name', label: `导师：${filters.advisor_name}` },
  ].filter(Boolean);

  const clearFilter = (key) => {
    const next = { ...filters, [key]: '' };
    setFilters(next);
    setDraftFilters(next);
    setPage(1);
  };

  const allTopics = data?.topics || [];
  const filteredTopics = useMemo(() => {
    const keyword = filters.keyword.trim().toLocaleLowerCase();
    const projectName = filters.project_name.trim().toLocaleLowerCase();
    const advisorName = filters.advisor_name.trim().toLocaleLowerCase();
    return allTopics.filter((topic) => (
      (!keyword || String(topic.title || '').toLocaleLowerCase().includes(keyword))
      && (!projectName || String(topic.project_name || '').toLocaleLowerCase().includes(projectName))
      && (!advisorName || String(topic.advisor_name || '').toLocaleLowerCase().includes(advisorName))
    ));
  }, [allTopics, filters]);
  const visibleTopics = filteredTopics.slice(
    (page - 1) * PAGE_SIZE,
    page * PAGE_SIZE,
  );
  const favoriteIds = useMemo(
    () => new Set(data?.favorite_topic_ids || []),
    [data?.favorite_topic_ids],
  );

  const showDetail = async (topic) => {
    if (topic.expired || offlineMode) return;
    const request = ++detailRequest.current;
    setJournalTopic(null);
    setJournals([]);
    setJournalsError('');
    setDetailLoading(true);
    setDetail({ title: topic.title });
    try {
      const next = await getResearchTopic(topic.topic_id);
      if (request === detailRequest.current) setDetail(next);
    } catch (requestError) {
      if (request !== detailRequest.current) return;
      message.error(requestError.response?.data?.detail || '获取课题详情失败');
      setDetail(null);
    } finally {
      if (request === detailRequest.current) setDetailLoading(false);
    }
  };

  const showConfirmedTopic = async (topic) => {
    if (offlineMode) return;
    const request = ++detailRequest.current;
    setJournalTopic(topic);
    setJournals([]);
    setJournalsError('');
    setJournalsLoading(true);
    // The confirmed-topic table is already an official, read-only detail
    // source.  Do not send its KTWID through the ordinary topic-detail
    // endpoint: confirmed topics can be archived there and legitimately
    // return "Not Found" even while their record remains available.
    setDetail({
      ...topic,
      contact: topic.contact || topic.advisor_contact || '',
    });
    setDetailLoading(false);
    if (!topic.record_id) {
      setJournalsLoading(false);
      return;
    }
    try {
      const journalResult = await getResearchJournals(topic.record_id);
      if (request === detailRequest.current) setJournals(journalResult?.journals || []);
    } catch (requestError) {
      if (request !== detailRequest.current) return;
      setJournalsError(requestError.response?.data?.detail || '科研记录读取失败');
    } finally {
      if (request === detailRequest.current) setJournalsLoading(false);
    }
  };

  const toggleFavorite = async (topic, currentlyFavorite) => {
    if (offlineMode || favoriteLock.current) return;
    favoriteLock.current = true;
    const batchId = topic.favorite_batch_id || data?.batch?.batch_id;
    const requestKey = `${batchId}:${topic.topic_id}`;
    setFavoriteLoading(requestKey);
    try {
      const result = await setResearchTopicFavorite({
        batch_id: batchId,
        topic_id: topic.topic_id,
        favorite: !currentlyFavorite,
      });
      setData(current => ({
        ...current,
        favorite_topic_ids: result.favorite_topic_ids,
        favorite_topics: result.favorite_topics,
      }));
      resource.updateData((current) => ({
        ...current,
        favorite_topic_ids: result.favorite_topic_ids,
        favorite_topics: result.favorite_topics,
      }));
      message.success(currentlyFavorite ? '已取消收藏' : '已收藏课题');
    } catch (requestError) {
      message.error(requestError.response?.data?.detail || '更新收藏失败');
    } finally {
      favoriteLock.current = false;
      setFavoriteLoading('');
    }
  };

  const openEnroll = (topic) => {
    if (offlineMode || pendingOperation || operationLockRef.current) return;
    if (!data?.eligibility?.available) {
      message.warning(data?.eligibility?.reason || '当前资格信息不完整，暂时无法报名');
      return;
    }
    setEnrollTopic(topic);
    form.resetFields();
  };

  const submitEnrollment = async () => {
    if (offlineMode || pendingOperation || operationLockRef.current) return;
    let ownsLock = false;
    try {
      const values = await form.validateFields();
      if (operationLockRef.current) return;
      operationLockRef.current = true;
      ownsLock = true;
      setSubmitting(true);
      const result = await enrollResearchTopic({
        topic_id: enrollTopic.topic_id,
        batch_id: data.batch.batch_id,
        phone: values.phone,
        email: values.email,
        reason: values.reason || '',
      });
      if (result.state === 'unknown') {
        setPendingOperation({ topicId: enrollTopic.topic_id, message: result.message });
        setEnrollTopic(null);
        return;
      }
      if (result.success === false) {
        message.error(result.message || '学校未接受报名，请刷新后核对');
        return;
      }
      message.success(result.message || '报名成功');
      setEnrollTopic(null);
      await refreshNow({ silentSuccess: true });
    } catch (requestError) {
      if (requestError?.errorFields) return;
      if (ownsLock && (!requestError.response || requestError.response.status >= 500)) {
        setPendingOperation({ topicId: enrollTopic.topic_id, message: '连接异常，报名结果尚未确认，请核验官方记录。' });
        setEnrollTopic(null);
      }
      message.error(requestError.response?.data?.detail || '报名失败');
    } finally {
      if (ownsLock) { operationLockRef.current = false; setSubmitting(false); }
    }
  };

  const cancelEnrollment = (topic) => {
    if (offlineMode || pendingOperation || operationLockRef.current) return;
    Modal.confirm({
      title: '确认取消报名？',
      content: `将取消“${topic.title}”的报名记录。`,
      okText: '取消报名',
      okButtonProps: { danger: true },
      cancelText: '返回',
      onOk: async () => {
        if (operationLockRef.current) return;
        operationLockRef.current = true;
        setSubmitting(true);
        try {
          const result = await cancelResearchEnrollment(topic.topic_id);
          if (result.state === 'unknown') {
            setPendingOperation({ topicId: topic.topic_id, message: result.message });
            return;
          }
          if (result.success === false) { message.error(result.message || '学校未接受取消请求'); return; }
          message.success(result.message || '已取消报名');
          await refreshNow({ silentSuccess: true });
        } catch (requestError) {
          if (!requestError.response || requestError.response.status >= 500) setPendingOperation({ topicId: topic.topic_id, message: '连接异常，取消结果尚未确认，请核验官方记录。' });
          message.error(requestError.response?.data?.detail || '取消报名失败');
        } finally {
          operationLockRef.current = false;
          setSubmitting(false);
        }
      },
    });
  };

  const verifyPendingOperation = async () => {
    if (offlineMode || !pendingOperation || operationLockRef.current) return;
    operationLockRef.current = true;
    setSubmitting(true);
    try {
      const result = await verifyResearchOperation(pendingOperation.topicId);
      if (result.state === 'confirmed' || result.state === 'not_sent') {
        setPendingOperation(null);
        message.info(result.message);
        await refreshNow({ silentSuccess: true });
      } else {
        setPendingOperation(current => ({ ...current, message: result.message }));
      }
    } catch (requestError) {
      message.error(requestError.response?.data?.detail || '暂时无法核验，请稍后重试');
    } finally {
      operationLockRef.current = false;
      setSubmitting(false);
    }
  };

  const renderTopic = (topic, { favoriteView = false } = {}) => {
    const batchId = topic.favorite_batch_id || data?.batch?.batch_id || '';
    const requestKey = `${batchId}:${topic.topic_id}`;
    const isFavorite = favoriteView || favoriteIds.has(topic.topic_id);
    return (
      <Card className={`research-topic-card${topic.expired ? ' research-topic-card--expired' : ''}`}
        key={requestKey}>
        <div className="research-topic-card__header">
          <div>
            <Title level={5}>{topic.title || '未命名课题'}</Title>
            {topic.project_name && <Text type="secondary">{topic.project_name}</Text>}
          </div>
          <div className="research-topic-card__state">
            <span
              className="research-topic-state"
              data-state={topic.expired
                ? 'muted'
                : topic.is_registered
                  ? 'active'
                  : topic.is_full
                    ? 'muted'
                    : 'available'}
            >
              {topic.expired
                ? '已过期'
                : topic.is_registered
                  ? topic.registration_status || '已报名'
                  : topic.is_full
                    ? '名额已满'
                    : '可报名'}
            </span>
            <Tooltip title={offlineMode
              ? '离线模式为只读，重新登录后可调整收藏'
              : (isFavorite ? '取消收藏' : '收藏课题')}>
              <Button
                className={`research-favorite-button${isFavorite ? ' is-active' : ''}`}
                type="text"
                aria-label={isFavorite ? '取消收藏课题' : '收藏课题'}
                icon={isFavorite ? <HeartFilled /> : <HeartOutlined />}
                loading={favoriteLoading === requestKey}
                disabled={offlineMode || Boolean(favoriteLoading && favoriteLoading !== requestKey)}
                onClick={() => toggleFavorite(topic, isFavorite)}
              />
            </Tooltip>
          </div>
        </div>
        <div className="research-topic-card__meta">
          <span><UserOutlined /> {topic.advisor_name || '导师待定'}</span>
          <span><ReadOutlined /> {topic.major || '专业不限'}</span>
          <span>
            <TeamOutlined /> {topic.registered_count} 人已报名
            {topic.capacity > 0 ? ` / 限 ${topic.capacity} 人` : ' / 名额未公布'}
          </span>
        </div>
        {(topic.college || topic.advisor_college) && <Text className="research-topic-card__college" type="secondary">
          {topic.college || topic.advisor_college}
        </Text>}
        {topic.expired && topic.favorite_batch_name && (
          <Text className="research-topic-card__archive" type="secondary">
            收藏自：{topic.favorite_batch_name}
          </Text>
        )}
        <ActionGroup className="research-topic-card__actions" equal>
          <Button icon={<EyeOutlined />} disabled={topic.expired || offlineMode}
            onClick={() => showDetail(topic)}>
            {topic.expired
              ? '课题已下架'
              : offlineMode ? '详情需在线查看' : '查看详情'}
          </Button>
          {!topic.expired && (topic.is_registered ? (
            <Button danger disabled={offlineMode || submitting || Boolean(pendingOperation) || !topic.can_cancel}
              onClick={() => cancelEnrollment(topic)}>
              取消报名
            </Button>
          ) : (
            <Button type="primary"
              disabled={
                offlineMode
                || submitting || Boolean(pendingOperation)
                || !topic.can_enroll
                || !data?.eligibility?.available
              }
              onClick={() => openEnroll(topic)}>
              报名
            </Button>
          ))}
        </ActionGroup>
      </Card>
    );
  };

  const batch = data?.batch;
  const bookTopicFor = topic => {
    const batchId = topic.batch_id || batch?.batch_id;
    const term = topic.term_code || (batch && batchId === batch.batch_id ? batch.term_code : undefined);
    return { ...topic, batch_id: batchId, term_code: term };
  };
  const openSummary = topic => setBookTopic({ ...bookTopicFor(topic), openSummary: true });
  const newDraft = () => ({
    batch_id: 'local', record_id: Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'),
  });
  const summaryUploaded = () => {
    setData(current => current?.confirmed_topics ? {
      ...current,
      confirmed_topics: current.confirmed_topics.map(row => row.record_id === bookTopic.record_id
        && (row.batch_id || current.batch?.batch_id) === bookTopic.batch_id
        ? { ...row, has_attachment: true, summary_unavailable: false } : row),
    } : current);
    refreshNow({ silentSuccess: true });
  };
  const eligibility = data?.eligibility;
  const checkedAt = resource.metadata?.lastCheckedAt;
  const savedAt = checkedAt || data?.saved_at;
  const cooldown = retrySeconds > 0 && (job?.error_kind === 'SERVICE_RATE_LIMIT' || job?.reason === 'manual' || !job?.reason);

  return (
    <div className="research-training-page">
      {books && <section className="research-books" aria-label="我的记录本">
        <div className="research-books__head">
          <div>
            <strong><ReadOutlined /> 我的记录本</strong>
            {!books.length && !offlineMode && <div>每周独立保存，课题开放后可关联</div>}
          </div>
          {!offlineMode && <ActionGroup>
            {!books.length && !data?.confirmed_topics?.length && <Button onClick={() => openSummary(newDraft())}>写学习总结</Button>}
            <Button type={books.length ? 'default' : 'primary'} onClick={() => setBookTopic(newDraft())}>新建记录本</Button>
          </ActionGroup>}
        </div>
        {books.map(item => <div key={item.batch_id + ':' + item.record_id} className="research-book-row">
          <div>
            <strong>{item.title || '科研训练记录本'}</strong>
            <div>{[item.batch_id === 'local' ? '待关联课题' : item.advisor_name, '截至 ' + item.anchor].filter(Boolean).join(' · ')}</div>
          </div>
          <div>完成 {item.completed} / {item.week_count || defaultWeeks} 周　草稿 {item.drafts} 周
            <div className="research-progress"><span style={{ width: item.completed / (item.week_count || defaultWeeks) * 100 + '%' }} /></div>
          </div>
          <ActionGroup equal className="research-book-row__actions">
            <Button type="primary" onClick={() => setBookTopic(bookTopicFor(item))}>
              {offlineMode ? '查看记录本' : item.completed || item.drafts ? '继续填写' : '填写周记录'}
            </Button>
            {(!offlineMode || item.summary_length > 0) && <Button onClick={() => openSummary(item)}>
              {offlineMode ? '查看学习总结' : item.summary_length ? '继续写总结' : '写学习总结'}
            </Button>}
          </ActionGroup>
        </div>)}
      </section>}
      {(!offlineMode || batch) && <div className="research-page-header">
        <div>
          <Title level={4}>{batch?.name || '学校课题'}</Title>
          {eligibility?.major_rank && <span className="research-personal-rank">我的专业排名 <strong>前 {eligibility.major_rank}%</strong></span>}
          {refreshing ? <span className="research-cache-time" role="status">{progress}</span> : savedAt &&
            <span className="research-cache-time">{checkedAt ? '检查于' : '更新于'} {new Date(savedAt).toLocaleString()}</span>}
        </div>
        <Button icon={offlineMode ? <DatabaseOutlined /> : <ReloadOutlined />} onClick={() => refreshNow()}
          loading={refreshing} disabled={offlineMode || cooldown}>{offlineMode ? '离线只读' : cooldown ? retrySeconds + ' 秒后重试' : '刷新'}</Button>
      </div>}
      {unavailable && !offlineMode && <Alert type="warning" showIcon message={books ? '学校课题暂不可用，记录本可独立使用' : '学校课题暂不可用'} description={resource.syncError || resource.error?.response?.data?.detail} />}
      {pendingOperation && <Alert className="research-operation-notice" type="warning" showIcon message="科研报名操作结果待核验" description={pendingOperation.message} action={<Button loading={submitting} disabled={offlineMode} onClick={verifyPendingOperation}>核验报名结果</Button>} />}
      {data?.available && !offlineMode && !refreshing && syncWarning && <Alert className="research-sync-alert" type="warning"
        showIcon message={[job?.stage, syncWarning, '当前显示上次保存的课题'].filter(Boolean).join(' · ')} />}
      {eligibility && !eligibility.available && (
        <Alert className="research-eligibility-alert" type="warning" showIcon
          message="报名资格数据缺失" description={eligibility.reason} />
      )}

      {!unavailable && <Spin spinning={loading}>
        <Tabs activeKey={activeTab} onChange={setActiveTab} items={[
          {
            key: 'topics',
            label: '课题报名',
            children: (
              <>
                {batch && <Row className="research-rule-grid" aria-label="报名条件与批次信息">
                  <Col span={6}>最多报名<strong>{batch.max_topics} 项</strong></Col>
                  <Col span={6}>专业排名<strong>前 {batch.rank_limit_percent}%</strong></Col>
                  <Col span={6}>不及格成绩<strong>{batch.allow_failed_courses ? '允许' : '不允许'}</strong></Col>
                  <Col span={6}>课题总数<strong>{data?.total || 0}</strong></Col>
                </Row>}

                {isMobile && (
                  <>
                    <div className="research-mobile-tools">
                      <MobileFilterButton
                        activeCount={activeFilterCount}
                        onClick={() => {
                          setDraftFilters(filters);
                          setMobileFilterOpen(true);
                        }}
                      >
                        搜索与筛选
                      </MobileFilterButton>
                    </div>
                    <MobileFilterChips items={activeFilterChips} onClear={clearFilter} />
                  </>
                )}

                {!isMobile && <Card className="research-filter-card">
                  <div className="research-filter-grid">
                    <Input allowClear placeholder="研究题目或方向"
                      value={draftFilters.keyword}
                      onChange={(event) => setDraftFilters({
                        ...draftFilters, keyword: event.target.value
                      })}
                      onPressEnter={applyFilters} />
                    <Input allowClear placeholder="科研项目名称"
                      value={draftFilters.project_name}
                      onChange={(event) => setDraftFilters({
                        ...draftFilters, project_name: event.target.value
                      })}
                      onPressEnter={applyFilters} />
                    <Input allowClear placeholder="导师姓名"
                      value={draftFilters.advisor_name}
                      onChange={(event) => setDraftFilters({
                        ...draftFilters, advisor_name: event.target.value
                      })}
                      onPressEnter={applyFilters} />
                    <Space>
                      <Button type="primary" icon={<SearchOutlined />}
                        onClick={applyFilters}>搜索</Button>
                      <Button onClick={resetFilters}>清空</Button>
                    </Space>
                  </div>
                </Card>}
                {visibleTopics.length ? (
                  <div className="research-topic-grid">
                    {visibleTopics.map((topic) => renderTopic(topic))}
                  </div>
                ) : (!loading && <Empty description="当前条件下没有课题" />)}
                {filteredTopics.length > PAGE_SIZE && (
                  <Pagination className="research-pagination" current={page}
                    pageSize={PAGE_SIZE} total={filteredTopics.length}
                    showSizeChanger={false} onChange={setPage} />
                )}
              </>
            ),
          },
          {
            key: 'favorites',
            label: `我收藏的课题${data?.favorite_topics?.length ? ` (${data.favorite_topics.length})` : ''}`,
            children: data?.favorite_topics?.length ? (
              <div className="research-topic-grid">
                {data.favorite_topics.map((topic) => renderTopic(
                  topic,
                  { favoriteView: true },
                ))}
              </div>
            ) : <Empty description="暂未收藏课题" />,
          },
          {
            key: 'confirmed',
            label: '已确认课题',
            children: data?.confirmed_topics?.length ? (
              <div className="research-topic-grid">
                {data.confirmed_topics.map((topic) => (
                  <Card className="research-topic-card" key={topic.record_id}>
                    <div className="research-topic-card__header research-confirmed-heading">
                      <div>
                        <Title level={5}>{topic.title}</Title>
                        {topic.project_name && <Text type="secondary">{topic.project_name}</Text>}
                      </div>
                      <Button type="link" className="research-view-topic" disabled={offlineMode || !topic.record_id}
                        onClick={() => showConfirmedTopic(topic)}>查看课题</Button>
                    </div>
                    <div className="research-topic-card__meta">
                      <span><UserOutlined /> {topic.advisor_name || '导师待定'}</span>
                      {topic.department && <span><TeamOutlined /> {topic.department}</span>}
                      <span><ReadOutlined /> 科研记录 {topic.journal_count} 次</span>
                      <span><FileTextOutlined /> 学习总结{topic.summary_unavailable ? '待核对' : topic.has_attachment ? '已上传' : '未上传'}</span>
                    </div>
                    {(topic.score || topic.confirmed_status) && <Space wrap size={[6, 6]} className="research-confirmed-tags">
                      {topic.score && <Tag color="success">成绩：{topic.score}</Tag>}
                      {topic.confirmed_status && <Tag>{topic.confirmed_status}</Tag>}
                    </Space>}
                    {topic.record_id && books && (
                      <ActionGroup className="research-topic-card__actions" equal>
                        <Button type="primary" icon={<ReadOutlined />}
                          onClick={() => setBookTopic(bookTopicFor(topic))}>
                          {offlineMode ? '查看记录本' : '填写科研记录表'}
                        </Button>
                        <Button icon={<FileTextOutlined />} disabled={offlineMode} onClick={() => openSummary(topic)}>
                          上传学习总结
                        </Button>
                      </ActionGroup>
                    )}
                  </Card>
                ))}
              </div>
            ) : (!loading && <Empty description="暂无已确认课题" />),
          },
        ]} />
      </Spin>}

      {bookTopic && <ResearchBook key={bookTopic.batch_id + ':' + bookTopic.record_id} topic={bookTopic} offline={offlineMode}
        topics={(data?.confirmed_topics || []).map(bookTopicFor)} onLink={bookTopic.openSummary ? openSummary : setBookTopic}
        onSummaryUploaded={summaryUploaded}
        minimum={data?.batch?.minimum_journal_count} onClose={() => setBookTopic(null)} />}
      <Drawer title="课题详情" width={isMobile ? '100%' : 640}
        open={Boolean(detail)} onClose={() => {
          detailRequest.current += 1;
          setDetailLoading(false);
          setDetail(null);
          setJournalTopic(null);
          setJournals([]);
          setJournalsError('');
        }}>
        <Spin spinning={detailLoading}>
          {detail && (
            <>
              <Title level={4}>{detail.title}</Title>
              <Descriptions column={1} bordered size="small">
                <Descriptions.Item label="隶属项目">{detail.project_name || '—'}</Descriptions.Item>
                <Descriptions.Item label="所属专业">{detail.major || '—'}</Descriptions.Item>
                <Descriptions.Item label="所属院系">{detail.college || '—'}</Descriptions.Item>
                <Descriptions.Item label="导师">{detail.advisor_name || '—'} {detail.advisor_title || ''}</Descriptions.Item>
                <Descriptions.Item label="导师联系方式">{detail.contact || '—'}</Descriptions.Item>
                <Descriptions.Item label="招收人数">
                  {detail.capacity > 0 ? `${detail.capacity} 人` : '未公布'}
                </Descriptions.Item>
              </Descriptions>
              <Title level={5}>课题简介</Title>
              <Paragraph className="research-detail-text">{detail.introduction || '暂无简介'}</Paragraph>
              <Title level={5}>报名要求</Title>
              <Paragraph className="research-detail-text">{detail.requirements || '暂无额外要求'}</Paragraph>
              {journalTopic && (
                <section className="research-journals" aria-label="学生科研记录">
                  <Title level={5}>学生科研记录</Title>
                  {journalsError && (
                    <Alert type="warning" showIcon message={journalsError}
                      description="课题基础信息仍来自已确认课题列表；可稍后重试读取科研记录。"
                      action={<Button size="small" onClick={() => showConfirmedTopic(journalTopic)}>
                        重试
                      </Button>} />
                  )}
                  <Spin spinning={journalsLoading}>
                    {journals.length ? journals.map((journal) => (
                      <Card size="small" key={journal.record_id || `${journal.start_at}-${journal.end_at}`}>
                        <Space direction="vertical" size={4} style={{ width: '100%' }}>
                          <Space wrap>
                            {journal.status && <Tag color="processing">{journal.status}</Tag>}
                            {(journal.start_at || journal.end_at) && (
                              <Text type="secondary">
                                {journal.start_at || '起始时间待定'} 至 {journal.end_at || '结束时间待定'}
                              </Text>
                            )}
                          </Space>
                          <Paragraph className="research-detail-text">
                            {journal.content || '该条科研记录未填写内容'}
                          </Paragraph>
                          {journal.attachment && (
                            <Text type="secondary">已附科研记录材料</Text>
                          )}
                        </Space>
                      </Card>
                    )) : (!journalsLoading && (
                      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="官方系统暂无科研记录" />
                    ))}
                  </Spin>
                </section>
              )}
            </>
          )}
        </Spin>
      </Drawer>

      <AdaptiveModal title="科研训练课题报名" open={Boolean(enrollTopic)}
        rootClassName="research-enroll-modal"
        onCancel={() => setEnrollTopic(null)} onOk={submitEnrollment}
        okText="确认报名" cancelText="取消" confirmLoading={submitting}
        destroyOnClose>
        {enrollTopic && (
          <>
            <Alert type="info" showIcon message={enrollTopic.title}
              description="提交后将产生真实报名记录，请确认联系方式无误。" />
            <Descriptions size="small" column={2}
              className="research-eligibility-summary">
              <Descriptions.Item label="平均绩点">{eligibility?.gpa || '—'}</Descriptions.Item>
              <Descriptions.Item label="专业排名">{eligibility?.major_rank || '—'}</Descriptions.Item>
            </Descriptions>
            <Form form={form} layout="vertical">
              <Form.Item name="phone" label="联系电话"
                rules={[{ required: true, message: '请输入联系电话' }, { max: 16 }]}>
                <Input
                  prefix={<PhoneOutlined />}
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                />
              </Form.Item>
              <Form.Item name="email" label="电子邮箱" rules={[
                { required: true, message: '请输入电子邮箱' },
                { type: 'email', message: '电子邮箱格式不正确' },
                { max: 20 },
              ]}>
                <Input
                  prefix={<MailOutlined />}
                  type="email"
                  inputMode="email"
                  autoComplete="email"
                />
              </Form.Item>
              <Form.Item name="reason" label="申请理由"
                rules={[{ max: 300 }]}>
                <Input.TextArea rows={4} showCount maxLength={300} />
              </Form.Item>
            </Form>
          </>
        )}
      </AdaptiveModal>
      <MobileFilterDrawer
        open={mobileFilterOpen}
        onClose={() => setMobileFilterOpen(false)}
        onApply={() => {
          applyFilters();
          setMobileFilterOpen(false);
        }}
        onReset={resetFilters}
        title="搜索科研训练课题"
      >
        <Form layout="vertical">
          <Form.Item label="研究题目或方向">
            <Input
              allowClear
              value={draftFilters.keyword}
              onChange={event => setDraftFilters(current => ({
                ...current, keyword: event.target.value,
              }))}
            />
          </Form.Item>
          <Form.Item label="科研项目名称">
            <Input
              allowClear
              value={draftFilters.project_name}
              onChange={event => setDraftFilters(current => ({
                ...current, project_name: event.target.value,
              }))}
            />
          </Form.Item>
          <Form.Item label="导师姓名">
            <Input
              allowClear
              value={draftFilters.advisor_name}
              onChange={event => setDraftFilters(current => ({
                ...current, advisor_name: event.target.value,
              }))}
            />
          </Form.Item>
        </Form>
      </MobileFilterDrawer>
    </div>
  );
};

export default ResearchTrainingPage;
