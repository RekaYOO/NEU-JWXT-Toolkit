import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Card, Col, Empty, Modal, Row, Select, Space, Tag, Typography, message } from 'antd';
import { ClockCircleOutlined, DeleteOutlined, HistoryOutlined, ReloadOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import dayjs from 'dayjs';
import {
  confirmJwxkBatch, deleteJwxkCatalogArchive, getJwxkCatalogArchives,
  getJwxkStatus, reloginJwxk, updateJwxkSettings,
  syncJwxkAutomationTaskTimes,
} from '../services/api';
import { changedOfficialBatchTimes, courseCampusLabels, selectionParticipantCount } from '../utils/jwxkSchedule';
import { jwxkBatchAccessMeta } from '../utils/jwxkModes';
import { ServiceAuthNotice, ServiceRouteControl, ServiceWebVPNLogin } from '../components/ServiceConnection';
import OfficialWithdrawalCard from '../components/OfficialWithdrawalCard';
import SelectionAutomationSettings from './SelectionAutomationSettings';
import './CourseSelectionPage.css';

const { Paragraph, Text, Title } = Typography;

const TYPE_LABELS = { '02': '抢选', '04': '权重选课' };

const CourseSelectionPage = () => {
  const navigate = useNavigate();
  const serviceLogin = useRef(null);
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState('');
  const [archives, setArchives] = useState([]);
  const [archiveDetail, setArchiveDetail] = useState(null);
  const [archiveCampus, setArchiveCampus] = useState('all');
  const statusRequestGeneration = useRef(0);
  const changeJwxkNetworkMode = async networkMode => {
    serviceLogin.current?.close();
    const generation = ++statusRequestGeneration.current;
    setLoading(false);
    setStatus(current => current ? {
      ...current,
      network_mode: networkMode,
      effective_network_mode: networkMode === 'follow'
        ? current.effective_network_mode
        : networkMode,
      service_authenticated: false,
      authenticated: false,
      service_auth_state: 'service_unavailable',
      error_code: null,
      message: `正在核验${networkMode === 'webvpn' ? ' WebVPN' : networkMode === 'direct' ? '直连' : '跟随教务'}线路…`,
    } : current);
    setSaving(true);
    try {
      const saved = await updateJwxkSettings(networkMode);
      if (generation !== statusRequestGeneration.current) return;
      setStatus(current => ({
        ...current,
        ...saved,
        batches: current?.batches?.length ? current.batches : (saved.batches || []),
      }));
      message.success(
        networkMode === 'direct'
          ? '选课线路已切换为直连'
          : networkMode === 'webvpn'
            ? '选课线路已切换为 WebVPN'
            : '选课线路已改为跟随教务',
      );
      setSaving(false);
      await load();
    } catch (error) {
      if (generation !== statusRequestGeneration.current) return;
      setStatus(current => ({
        ...current, service_auth_state: 'service_unavailable',
        message: '线路设置未能确认，请重新检测。',
        error_code: 'JWXK_SETTINGS_FAILED',
      }));
      message.error(error.message || '线路设置已提交，但可用性核验失败，请刷新确认');
    } finally {
      if (generation === statusRequestGeneration.current) setSaving(false);
    }
  };


  const promptTaskTimeSync = changes => Modal.confirm({
    title: '官方选课轮次时间已变更',
    width: 680,
    content: (
      <div className="course-selection-time-change-list">
        <Paragraph>同步后，未完成任务的开抢、停止、结束提醒和最终检查都会改用新时间。</Paragraph>
        {changes.map(change => (
          <div key={change.batch_code}>
            <strong>{change.batch_name}</strong>
            <span>原时间：{dayjs(change.old_start_at).format('YYYY-MM-DD HH:mm')} — {dayjs(change.old_end_at).format('YYYY-MM-DD HH:mm')}</span>
            <span>新时间：{dayjs(change.start_at).format('YYYY-MM-DD HH:mm')} — {dayjs(change.end_at).format('YYYY-MM-DD HH:mm')}</span>
          </div>
        ))}
      </div>
    ),
    okText: '同步自动任务时间',
    cancelText: '暂不同步',
    onOk: async () => {
      try {
        const results = await Promise.all(changes.map(change => syncJwxkAutomationTaskTimes({
          batch_code: change.batch_code,
          start_at: change.start_at,
          end_at: change.end_at,
        })));
        const changedTaskCount = results.reduce((sum, result) => (
          sum + Number(result.changed_task_count || 0)
        ), 0);
        message.success(changedTaskCount
          ? `已同步 ${changedTaskCount} 个自动任务的轮次时间`
          : '轮次时间已确认，当前没有需要更新的未完成任务');
      } catch (error) {
        message.error(error.message || '同步自动任务时间失败');
        throw error;
      }
    },
  });

  const load = async ({ manual = false, relogin = false } = {}) => {
    const generation = ++statusRequestGeneration.current;
    setLoading(true);
    let timeChanges = [];
    const archivesRequest = getJwxkCatalogArchives()
      .then(payload => {
        if (generation === statusRequestGeneration.current) setArchives(payload.archives || []);
      })
      .catch(() => {});
    try {
      if (!status) {
        const localStatus = await getJwxkStatus({ params: { probe: false }, timeout: 5000 });
        if (generation !== statusRequestGeneration.current) return;
        setStatus(localStatus);
      }
      const nextStatus = await (relogin ? reloginJwxk() : getJwxkStatus());
      if (generation !== statusRequestGeneration.current) return;
      if (manual) {
        timeChanges = changedOfficialBatchTimes(status?.batches || [], nextStatus.batches || []);
      }
      setStatus(nextStatus);
      if (nextStatus.service_auth_state === 'interaction_required') {
        await serviceLogin.current?.continuePending?.();
      }
    }
    catch (error) {
      if (generation !== statusRequestGeneration.current) return;
      const timedOut = error?.code === 'ECONNABORTED';
      setStatus(current => ({
        ...current,
        service_authenticated: false,
        authenticated: false,
        service_auth_state: 'service_unavailable',
        message: timedOut
          ? '选课系统状态核验超时，已保留历史工作台；请稍后重试或切换线路。'
          : '选课系统状态核验失败，已保留历史工作台；请重新检测。',
        error_code: timedOut ? 'JWXK_STATUS_TIMEOUT' : 'JWXK_STATUS_FAILED',
      }));
      message.error(timedOut ? '选课系统状态核验超时，已保留历史工作台' : (error.message || '读取选课批次失败'));
    }
    finally {
      if (generation === statusRequestGeneration.current) setLoading(false);
      await archivesRequest;
    }
    if (generation === statusRequestGeneration.current && timeChanges.length) promptTaskTimeSync(timeChanges);
  };

  useEffect(() => {
    load();
    return () => { statusRequestGeneration.current += 1; };
  }, []);

  const onServiceAuthenticated = async result => {
    const state = result?.service_auth_state;
    const notices = {
      not_in_selection_round: ['JWXK_NOT_IN_SELECTION_ROUND', '当前账号不在学校开放的选课轮次中，暂时不能进入选课系统。历史课程备份仍可查看。'],
      service_unavailable: ['JWXK_SERVICE_UNAVAILABLE', 'WebVPN 认证已完成，但选课系统暂不可用；无需重复认证，历史课程备份仍可查看。'],
      login_required: ['SERVICE_AUTH_REQUIRED', 'WebVPN 已登录，但选课系统仍需认证。历史课程备份仍可查看。'],
    };
    if (Object.hasOwn(notices, state)) {
      statusRequestGeneration.current += 1;
      setLoading(false);
      setStatus(previous => ({
        ...previous, service_authenticated: false, authenticated: false,
        service_auth_state: state,
        error_code: notices[state][0], message: notices[state][1],
      }));
      return;
    }
    await load();
  };

  const groups = useMemo(() => {
    const result = { active: [], not_started: [], ended: [], unknown: [] };
    (status?.batches || []).forEach(batch => (result[batch.state] || result.unknown).push(batch));
    return result;
  }, [status]);

  const enter = async batch => {
    const access = jwxkBatchAccessMeta(batch, status?.service_authenticated);
    if (!access.canUse) {
      message.warning(access.kind === 'account_unavailable'
        ? '该轮次由选课接口返回，但当前账号不可参与'
        : '该轮次仅供查看，当前账号不能进入');
      return;
    }
    if (batch.need_confirm && !batch.confirmed) {
      setConfirming(batch.code);
      try {
        const result = await confirmJwxkBatch(batch.code);
        if (!result.success) throw new Error(result.message || '确认失败');
        await load();
      } catch (error) {
        message.error(error.message || '确认轮次须知失败');
        return;
      } finally { setConfirming(''); }
    }
    navigate(`/course-selection/${encodeURIComponent(batch.code)}/catalog`);
  };

  const removeArchive = archive => Modal.confirm({
    title: `删除“${archive.batch_name}”的课程备份？`,
    content: '删除后无法从本地恢复，不会影响官方选课记录。',
    okText: '删除备份',
    okButtonProps: { danger: true },
    cancelText: '取消',
    onOk: async () => {
      await deleteJwxkCatalogArchive(archive.archive_id);
      setArchives(previous => previous.filter(item => item.archive_id !== archive.archive_id));
      if (archiveDetail?.archive_id === archive.archive_id) setArchiveDetail(null);
      message.success('课程备份已删除');
    },
  });

  const archiveUnderfilled = archive => (archive.courses || []).filter(course => (
    (course.eligibility_status === 'selectable' || (
      course.teaching_class_type && course.teaching_class_type !== 'ALLKC'
      && course.eligibility_status !== 'unavailable'
    ))
    && Number(course.capacity || 0) > 0
    && selectionParticipantCount(course, archive.selection_type_code) != null
    && selectionParticipantCount(course, archive.selection_type_code) < Number(course.capacity || 0)
  ));
  const archiveUnderfilledGroups = archive => {
    const grouped = new Map();
    archiveUnderfilled(archive).forEach(course => {
      const campus = courseCampusLabels(course).join('、') || '校区待定';
      if (archiveCampus !== 'all' && campus !== archiveCampus) return;
      if (!grouped.has(campus)) grouped.set(campus, []);
      grouped.get(campus).push(course);
    });
    const order = value => ({ 浑南校区: 0, 南湖校区: 1, 校区待定: 99 }[value] ?? 50);
    return [...grouped.entries()].sort(([left], [right]) => order(left) - order(right) || left.localeCompare(right, 'zh-CN'));
  };

  const roundSection = (key, title) => groups[key].length > 0 && (
    <section className="course-selection-rounds" data-stage={key}>
      <Title level={4}>{title}</Title>
      {groups[key].map(batch => {
        const type = TYPE_LABELS[batch.selection_type_code];
        const access = jwxkBatchAccessMeta(batch, status?.service_authenticated);
        const eventTime = dayjs(key === 'active' ? batch.end_time || null : batch.begin_time || null);
        return <article className="course-selection-batch" data-mode={batch.selection_type_code} key={batch.code}>
          {key !== 'ended' && key !== 'unknown' && eventTime.isValid() && <div className="round-time">
            <span>{eventTime.format('M月D日')} {key === 'active' ? '截止' : '开放'}</span>
            <b>{eventTime.format('HH:mm')}</b>
          </div>}
          <div>
            <Title level={5}>{batch.name}</Title>
            <div className="course-selection-time"><ClockCircleOutlined />
              <span>{[batch.begin_time, batch.end_time].map(value => value && dayjs(value).isValid() ? dayjs(value).format('YYYY-MM-DD HH:mm') : '时间待定').join(' — ')}</span>
            </div>
            <Space wrap>
              <Text type="secondary">{[type || batch.selection_type, batch.term_name].filter(Boolean).join(' · ')}</Text>
              {!type && batch.tactic_name && <Text>{batch.tactic_name}</Text>}
              {!access.canUse && <Tag color={access.tagColor}>{access.kind === 'account_selectable' ? '登录后进入' : access.label}</Tag>}
              {batch.need_confirm && !batch.confirmed && access.canUse && <Text type="warning">进入前需确认轮次须知</Text>}
            </Space>
          </div>
          <div className="course-selection-round-actions">
            <SelectionAutomationSettings batch={batch} authenticated={status?.service_authenticated} />
            <Button type={key === 'ended' ? 'default' : 'primary'} loading={confirming === batch.code} disabled={!access.canUse} onClick={() => enter(batch)}>
              {key === 'ended' ? '查看结果' : '进入选课工作台'}
            </Button>
          </div>
        </article>;
      })}
    </section>
  );

  return (
    <main className="course-selection-page">
      <section className="course-selection-heading">
        <Title level={2}>选课轮次</Title>
        <Button icon={<ReloadOutlined />} loading={loading} disabled={saving} onClick={() => load({ manual: true })}>刷新批次</Button>
      </section>
      {loading && !status && (
        <Alert showIcon type="info" message="正在后台读取官方选课批次，已保存的课程备份可继续查看" />
      )}
      <ServiceAuthNotice className="course-selection-auth-alert" status={status} busy={loading || saving}
        onChange={changeJwxkNetworkMode} onCheck={() => load({ manual: true })}
        onRelogin={() => load({ relogin: true })}
        onLogin={view => view === 'pending'
          ? serviceLogin.current?.continuePending?.()
          : serviceLogin.current?.open(view)} />
      <ServiceWebVPNLogin ref={serviceLogin} service="jwxk" username={status?.current_user || ''}
        onAuthenticated={onServiceAuthenticated} onBlocked={() => {
          statusRequestGeneration.current += 1;
          setLoading(false);
          setStatus(previous => ({
            ...previous, service_authenticated: false, service_auth_state: 'campus_network_blocked',
            message: '校园网环境下学校 WebVPN 不可用，请将选课线路切换为直连或跟随教务。',
          }));
        }} />
      <div className="course-selection-services">
        <Card className="course-selection-settings" title="选课系统线路">
          <ServiceRouteControl status={status} busy={loading || saving} saving={saving}
            onChange={changeJwxkNetworkMode} onCheck={() => load()} />
        </Card>
        <OfficialWithdrawalCard />
      </div>
      {roundSection('active', '正在进行')}
      {roundSection('not_started', '即将开始')}
      {roundSection('unknown', '状态待确认')}
      {roundSection('ended', '已结束')}
      {archives.length > 0 && (
        <section className="course-selection-section course-selection-archives">
          <div className="course-selection-section__title"><div><Title level={4}>课程备份</Title></div></div>
          <Row gutter={[16, 16]}>{archives.map(archive => {
            const underfilled = archiveUnderfilled(archive);
            const selectable = archive.selectable_count ?? (archive.courses || []).filter(course => course.eligibility_status === 'selectable').length;
            return <Col xs={24} md={12} xl={8} key={archive.archive_id}><Card className="course-selection-archive-card">
              <Space wrap>
                <Tag color={archive.archived ? 'default' : 'processing'}>{archive.archived ? '历史备份' : '持续记录中'}</Tag>
                {!archive.archived && <Tag color={archive.sync_status === 'complete' ? 'success' : archive.sync_status === 'failed' ? 'error' : 'processing'}>{archive.sync_status === 'complete' ? '完整目录已保存' : archive.sync_status === 'failed' ? '目录同步失败' : archive.sync_status === 'running' ? `正在整理 ${archive.sync_loaded || 0}/${archive.sync_total || '?'}` : '等待整理完整目录'}</Tag>}
                {archive.archived && <Tag color={archive.final_refresh_status === 'complete' ? 'success' : 'warning'}>{archive.final_refresh_status === 'complete' ? '最终人数已更新' : '未完成最终刷新'}</Tag>}
                {archive.term_name && <Tag>{archive.term_name}</Tag>}
              </Space>
              <Title level={4}>{archive.batch_name}</Title>
              <div className="course-selection-archive-stats"><span><b>{archive.course_count ?? archive.courses?.length ?? 0}</b> 个教学班</span><span><b>{selectable}</b> 个确认可选</span><span><b>{underfilled.length}</b> 个未报满</span></div>
              <Text type="secondary">{archive.final_refresh_at ? `最终人数更新：${dayjs(archive.final_refresh_at).format('YYYY-MM-DD HH:mm')}` : `最近记录：${dayjs(archive.updated_at).format('YYYY-MM-DD HH:mm')}`}</Text>
              <div className="course-selection-archive-actions">
                <Button type="primary" onClick={() => navigate(`/course-selection/archive/${encodeURIComponent(archive.archive_id)}`)}>进入只读工作台</Button>
                <Button icon={<HistoryOutlined />} onClick={() => { setArchiveCampus('all'); setArchiveDetail(archive); }}>查看未报满课程</Button>
                <Button danger icon={<DeleteOutlined />} title="删除课程备份"
                  aria-label={`删除“${archive.batch_name}”的课程备份`} onClick={() => removeArchive(archive)} />
              </div>
            </Card></Col>;
          })}</Row>
        </section>
      )}
      <Modal open={Boolean(archiveDetail)} title={archiveDetail?.batch_name || '课程备份'} footer={null} width={760} onCancel={() => setArchiveDetail(null)}>
        <div className="course-selection-archive-list">
          {archiveDetail && archiveUnderfilled(archiveDetail).length > 0 && <div className="course-selection-archive-campus-toolbar">
            <Text type="secondary">按校区查看</Text>
            <Select value={archiveCampus} onChange={setArchiveCampus} options={[{ value: 'all', label: '全部校区' }, ...[...new Set(archiveUnderfilled(archiveDetail).map(course => courseCampusLabels(course).join('、') || '校区待定'))].map(value => ({ value, label: value }))]} />
          </div>}
          {archiveDetail && archiveUnderfilledGroups(archiveDetail).length > 0 ? archiveUnderfilledGroups(archiveDetail).map(([campus, courses]) => <section className="course-selection-archive-campus-group" key={campus}>
            <div className="course-selection-archive-campus-head"><strong>{campus}</strong><Tag>{courses.length} 个教学班</Tag></div>
            {courses.sort((left, right) => (Number(left.capacity || 0) - selectionParticipantCount(left, archiveDetail.selection_type_code)) - (Number(right.capacity || 0) - selectionParticipantCount(right, archiveDetail.selection_type_code))).map(course => <div className="course-selection-archive-row" key={course.class_id}>
              <div><strong>{course.course_name}</strong><span>{course.course_code || '课程代码待定'} · {course.teacher || '教师待定'}</span></div>
              <Tag color="success">{archiveDetail.selection_type_code === '04' ? '容量内余' : '余'} {Number(course.capacity || 0) - selectionParticipantCount(course, archiveDetail.selection_type_code)} / {course.capacity}</Tag>
            </div>)}
          </section>) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={archiveCampus === 'all' ? '当前备份中没有确认可选且未报满的课程' : '该校区没有确认可选且未报满的课程'} />}
        </div>
      </Modal>
    </main>
  );
};

export default CourseSelectionPage;
