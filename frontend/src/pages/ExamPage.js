import React, { useState, useEffect, useRef } from 'react';
import {
  Card, Select, Button, Tag, Empty, Spin, Alert, Statistic, Row, Col,
  Timeline, Tooltip, Badge, message, Grid, Segmented
} from 'antd';
import {
  CalendarOutlined, ExportOutlined, ClockCircleOutlined,
  EnvironmentOutlined, UserOutlined, BookOutlined,
  CheckCircleOutlined, HourglassOutlined, FlagOutlined,
  FileTextOutlined, ReloadOutlined
} from '@ant-design/icons';
import { getExamTerms, getExams, exportExamsICS } from '../services/api';
import { saveNativeFile } from '../services/nativeBridge';
import { useCachedResource } from '../resources/ResourceStore';
import SystemMessageNotice from '../components/SystemMessageNotice';
import { ActionGroup } from '../components/controls/ControlLayout';
import './ExamPage.css';

const { Option } = Select;
const emptyStats = { total: 0, upcoming: 0, ongoing: 0, finished: 0 };

const STATUS_MAP = {
  0: { label: '待考', color: 'blue', icon: <HourglassOutlined /> },
  1: { label: '进行中', color: 'orange', icon: <ClockCircleOutlined /> },
  2: { label: '已结束', color: 'default', icon: <CheckCircleOutlined /> },
};

const ExamPage = () => {
  const [terms, setTerms] = useState([]);
  const [refresh, setRefresh] = useState(0);
  const snapshot = useRef(null);
  const [selectedTerm, setSelectedTerm] = useState('');
  const [exams, setExams] = useState([]);
  const [stats, setStats] = useState(emptyStats);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState(null);
  const [mobileView, setMobileView] = useState('upcoming');
  const examRequestGeneration = useRef(0);
  const screens = Grid.useBreakpoint();
  const isMobile = !screens.md;
  const systemMessagesResource = useCachedResource('system-messages', { autoRefresh: true });

  // 加载学期列表
  useEffect(() => {
    const loadTerms = async () => {
      try {
        const data = await getExamTerms();
        setTerms(data.terms || []);
        setSelectedTerm(data.current || '');
      } catch (e) {
        setError('获取学期列表失败');
      }
    };
    loadTerms();
  }, []);

  // 加载考试列表
  useEffect(() => {
    if (!selectedTerm) return;
    const generation = ++examRequestGeneration.current;
    const loadExams = async () => {
      setLoading(true);
      setError(null);
      if (snapshot.current?.term !== selectedTerm) {
        snapshot.current = null;
        setExams([]);
        setStats(emptyStats);
      }
      try {
        const data = await getExams(selectedTerm);
        if (generation !== examRequestGeneration.current) return;
        if (!Array.isArray(data.exams) || (data.term_code && data.term_code !== selectedTerm)
          || (data.total != null && Number(data.total) !== data.exams.length)) throw new Error('考试安排不完整');
        snapshot.current = { term: selectedTerm, time: new Date().toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) };
        setExams(data.exams);
        setStats({
          total: data.total || 0,
          upcoming: data.upcoming || 0,
          ongoing: data.ongoing || 0,
          finished: data.finished || 0,
        });
      } catch (e) {
        if (generation !== examRequestGeneration.current) return;
        setError(snapshot.current ? '刷新失败，当前显示 ' + snapshot.current.time + ' 的结果' : '获取考试安排失败');
      } finally {
        if (generation === examRequestGeneration.current) {
          setLoading(false);
        }
      }
    };
    loadExams();
    return () => {
      examRequestGeneration.current += 1;
    };
  }, [selectedTerm, refresh]);

  const handleExportICS = async () => {
    setExporting(true);
    try {
      const blob = await exportExamsICS(selectedTerm);
      const filename = `exams_${selectedTerm}.ics`;
      if (saveNativeFile(filename, 'text/calendar', blob)) {
        message.success('ICS 文件已导出');
        return;
      }
      const url = window.URL.createObjectURL(new Blob([blob], { type: 'text/calendar' }));
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', filename);
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
      message.success('ICS 文件已导出');
    } catch (e) {
      message.error('导出 ICS 失败');
    } finally {
      setExporting(false);
    }
  };

  const visibleExams = isMobile && mobileView === 'upcoming'
    ? exams.filter(exam => exam.exam_status !== 2)
    : exams;
  const groupedExams = visibleExams.reduce((acc, exam) => {
    const status = exam.exam_status;
    if (!acc[status]) acc[status] = [];
    acc[status].push(exam);
    return acc;
  }, {});

  const renderExamCard = (exam) => {
    const status = STATUS_MAP[exam.exam_status] || STATUS_MAP[0];
    return (
      <Card
        key={exam.task_id}
        className={`exam-card exam-status-${exam.exam_status}`}
        size="small"
      >
        <div className="exam-card-header">
          <div className="exam-course-name">
            <BookOutlined /> {exam.course_name}
          </div>
          <Tag color={status.color} icon={status.icon}>
            {status.label}
          </Tag>
        </div>
        <div className="exam-card-body">
          <div className="exam-info-row">
            <Tooltip title="考试时间">
              <span className="exam-info-item">
                <ClockCircleOutlined /> {exam.exam_time_description}
              </span>
            </Tooltip>
          </div>
          <div className="exam-info-row">
            <Tooltip title="考场">
              <span className="exam-info-item">
                <EnvironmentOutlined /> {exam.exam_place || '待定'}
              </span>
            </Tooltip>
            <Tooltip title="座位号">
              <span className="exam-info-item">
                <FlagOutlined /> 座位 {exam.exam_seat_no || '待定'}
              </span>
            </Tooltip>
          </div>
          <div className="exam-info-row">
            <Tooltip title="任课教师">
              <span className="exam-info-item">
                <UserOutlined /> {exam.teachers || '—'}
              </span>
            </Tooltip>
            <Tooltip title="考试类型">
              <span className="exam-info-item">
                <FileTextOutlined /> {exam.exam_type}
              </span>
            </Tooltip>
          </div>
        </div>
      </Card>
    );
  };

  return (
    <div className="exam-page">
      <div className="exam-page-header">
        <h2><CalendarOutlined /> 我的考试</h2>
        <ActionGroup className="exam-header-actions">
          <Select
            className="control-grow"
            aria-label="考试学期"
            value={selectedTerm}
            onChange={setSelectedTerm}
            style={{ width: 220 }}
            placeholder="选择学期"
            loading={terms.length === 0}
          >
            {terms.map(t => (
              <Option key={t.item_code} value={t.item_code}>
                {t.item_name} {t.selected ? '(当前)' : ''}
              </Option>
            ))}
          </Select>
          <Button aria-label="刷新考试安排" icon={<ReloadOutlined />} disabled={!selectedTerm || exporting}
            loading={loading} onClick={() => setRefresh(value => value + 1)}>刷新</Button>
          <Button
            type="primary"
            icon={<ExportOutlined />}
            onClick={handleExportICS}
            loading={exporting}
            disabled={loading || Boolean(error) || exams.length === 0}
          >
            导出 ICS
          </Button>
        </ActionGroup>
      </div>

      <SystemMessageNotice kind="exam" messages={systemMessagesResource.data?.messages} />

      {error && (
        <Alert message={error} type="error" showIcon style={{ marginBottom: 16 }} />
      )}

      <Row gutter={16} className="exam-stats-row">
        <Col xs={12} sm={6}>
          <Card className="stat-card">
            <Statistic
              title="总考试"
              value={stats.total}
              prefix={<CalendarOutlined />}
            />
          </Card>
        </Col>
        <Col xs={12} sm={6}>
          <Card className="stat-card stat-upcoming">
            <Statistic
              title="待考"
              value={stats.upcoming}
              valueStyle={{ color: 'var(--color-primary)' }}
              prefix={<HourglassOutlined />}
            />
          </Card>
        </Col>
        <Col xs={12} sm={6}>
          <Card className="stat-card stat-ongoing">
            <Statistic
              title="进行中"
              value={stats.ongoing}
              valueStyle={{ color: 'var(--color-primary)' }}
              prefix={<ClockCircleOutlined />}
            />
          </Card>
        </Col>
        <Col xs={12} sm={6}>
          <Card className="stat-card stat-finished">
            <Statistic
              title="已结束"
              value={stats.finished}
              valueStyle={{ color: 'var(--color-text-secondary)' }}
              prefix={<CheckCircleOutlined />}
            />
          </Card>
        </Col>
      </Row>

      {isMobile && (
        <Segmented
          className="exam-mobile-view"
          block
          value={mobileView}
          options={[
            { label: `待考与进行中 ${stats.upcoming + stats.ongoing}`, value: 'upcoming' },
            { label: `全部 ${stats.total}`, value: 'all' },
          ]}
          onChange={setMobileView}
        />
      )}

      <Spin spinning={loading} tip="加载中...">
        {visibleExams.length === 0 && !loading && !error ? (
          <Empty description={mobileView === 'upcoming' ? '当前没有待考或进行中的考试' : '该学期暂无考试安排'} />
        ) : (
          <div className="exam-timeline" aria-busy={loading}>
            {/* 待考 */}
            {groupedExams[0] && groupedExams[0].length > 0 && (
              <div className="exam-group">
                <div className="exam-group-title">
                  <Badge color="blue" /> 待考考试 ({groupedExams[0].length})
                </div>
                <div className="exam-cards">
                  {groupedExams[0].map(renderExamCard)}
                </div>
              </div>
            )}

            {/* 进行中 */}
            {groupedExams[1] && groupedExams[1].length > 0 && (
              <div className="exam-group">
                <div className="exam-group-title">
                  <Badge color="orange" /> 进行中 ({groupedExams[1].length})
                </div>
                <div className="exam-cards">
                  {groupedExams[1].map(renderExamCard)}
                </div>
              </div>
            )}

            {/* 已结束 */}
            {groupedExams[2] && groupedExams[2].length > 0 && (
              <div className="exam-group">
                <div className="exam-group-title">
                  <Badge color="default" /> 已结束 ({groupedExams[2].length})
                </div>
                <div className="exam-cards">
                  {groupedExams[2].map(renderExamCard)}
                </div>
              </div>
            )}
          </div>
        )}
      </Spin>
    </div>
  );
};

export default ExamPage;
