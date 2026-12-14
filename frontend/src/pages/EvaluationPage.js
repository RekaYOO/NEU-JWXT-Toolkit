import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Card, Table, Button, Tag, Space, Modal, Descriptions, Spin,
  message, Alert, Progress, Select, Typography, Divider,
  Badge, Radio, Input, List, Form, Grid, Checkbox,
} from 'antd';
import {
  StarOutlined, EyeOutlined, ThunderboltOutlined,
  ExclamationCircleOutlined,
  CheckCircleOutlined, CloseCircleOutlined, TrophyOutlined,
  LoadingOutlined, LeftOutlined, UnorderedListOutlined,
  EditOutlined, FileTextOutlined,
} from '@ant-design/icons';
import {
  getEvaluationTasks, getEvaluationCourses, getEvaluationIndicators,
  submitEvaluation,
} from '../services/api';
import { synchronizeEvaluationViews } from '../features/evaluationConsistency';
import { evaluationConfirmationText } from '../features/evaluationConfirmation';
import { evaluationOptions, evaluationGradeLabel, applyEvaluationStrategy, evaluationInputErrors } from '../features/evaluationScoring';
import { MobileActionBar } from '../components/mobile/MobileUX';
import './EvaluationPage.css';

const { Text, Title } = Typography;
const { TextArea } = Input;
const { useBreakpoint } = Grid;

export class EvaluationProgressHistory extends React.Component {
  viewport = React.createRef();

  getSnapshotBeforeUpdate(previous) {
    const list = this.viewport.current;
    if (previous.results.length === this.props.results.length) return null;
    if (!previous.results.length || !this.props.results.length || list.scrollTop <= 1) return 0;
    return list.scrollHeight - list.scrollTop;
  }

  componentDidUpdate(previous, state, distance) {
    if (distance == null) return;
    const list = this.viewport.current;
    list.scrollTop = distance ? list.scrollHeight - distance : 0;
  }

  render() {
    return (
      <div className="evaluation-progress-history" ref={this.viewport} tabIndex={0} role="region" aria-label="提交记录，最新在前">
        <List size="small" bordered rowKey="sequence" dataSource={this.props.results}
          renderItem={this.props.renderItem} locale={{ emptyText: '暂无提交记录' }} />
      </div>
    );
  }
}

const rememberInterruptedRead = (reads, key, error, retry) => {
  if (error.response?.data?.pending_auth?.target_service !== 'evaluation') return false;
  reads.set(key, retry);
  return true;
};

const EvaluationPage = () => {
  // ── 状态 ────────────────────────────────────────────────────────────────
  const [tasks, setTasks] = useState([]);
  const [evaluationNotice, setEvaluationNotice] = useState('');
  const [evaluationReason, setEvaluationReason] = useState('');
  const evaluationNoticeRef = useRef(null);
  useEffect(() => {
    if (evaluationNotice && evaluationNoticeRef.current) {
      evaluationNoticeRef.current.focus();
      evaluationNoticeRef.current.scrollIntoView({ block: 'nearest' });
    }
  }, [evaluationNotice]);
  const [tasksLoading, setTasksLoading] = useState(true);
  const [tasksError, setTasksError] = useState('');
  const [selectedTask, setSelectedTask] = useState(null);
  const [courses, setCourses] = useState([]);
  const [coursesLoading, setCoursesLoading] = useState(false);

  // 详情弹窗（已评课程查看详情）
  const [detailModalVisible, setDetailModalVisible] = useState(false);
  const [currentDetail, setCurrentDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // 全局策略
  const [globalStrategy, setGlobalStrategy] = useState('highest');

  // 批量评教
  const [selectedXspjIds, setSelectedXspjIds] = useState([]);
  const [batchRunning, setBatchRunning] = useState(false);

  const submissionIntentLockRef = useRef(false);

  // 单独评价弹窗
  const [evaluateModalVisible, setEvaluateModalVisible] = useState(false);
  const [evaluateCourse, setEvaluateCourse] = useState(null);
  const [evaluateIndicators, setEvaluateIndicators] = useState([]);
  const [evaluateStrategy, setEvaluateStrategy] = useState('custom');
  const [evaluateLoading, setEvaluateLoading] = useState(false);
  const [evaluateSubmitting, setEvaluateSubmitting] = useState(false);

  // 批量进度弹窗
  const [progressModalVisible, setProgressModalVisible] = useState(false);
  const [progressCurrent, setProgressCurrent] = useState(0);
  const [progressTotal, setProgressTotal] = useState(0);
  const [progressResults, setProgressResults] = useState([]);
  const [progressCourseName, setProgressCourseName] = useState('');
  const abortBatchRef = useRef(false);
  const interruptedReads = useRef(new Map());
  const screens = useBreakpoint();
  const isMobile = !screens.md;

  // ── 加载任务列表（一级） ────────────────────────────────────────────────
  const loadTasks = useCallback(async () => {
    interruptedReads.current.delete('tasks');
    setTasksLoading(true);
    setTasksError('');
    try {
      const data = await getEvaluationTasks();
      setTasks(data.tasks || []);
    } catch (error) {
      rememberInterruptedRead(interruptedReads.current, 'tasks', error, loadTasks);
      const detail = error.response?.data?.detail;
      setTasksError(typeof detail === 'string' && detail.trim() ? detail : '评教任务读取失败，请检查连接后重试。');
    } finally {
      setTasksLoading(false);
    }
  }, []);

  useEffect(() => {
    loadTasks();
    const resume = event => {
      if (event.detail?.target_service !== 'evaluation') return;
      const reads = Array.from(interruptedReads.current.values());
      interruptedReads.current.clear();
      reads.forEach(read => read());
    };
    window.addEventListener('neu-service-auth-recovered', resume);
    return () => window.removeEventListener('neu-service-auth-recovered', resume);
  }, [loadTasks]);

  // ── 选中任务 → 加载课程列表（二级） ────────────────────────────────────
  const loadCourses = async (task) => {
    interruptedReads.current.delete('courses');
    setCoursesLoading(true);
    try {
      const data = await getEvaluationCourses(task.task_id);
      setCourses(data.courses || []);
    } catch (error) {
      if (!rememberInterruptedRead(interruptedReads.current, 'courses', error, () => loadCourses(task))) {
        message.error(error.response?.data?.detail || '获取课程列表失败');
      }
    } finally {
      setCoursesLoading(false);
    }
  };

  const handleSelectTask = (task) => {
    setSelectedTask(task);
    setSelectedXspjIds([]);
    loadCourses(task);
  };

  // ── 查看详情（已评课程） ────────────────────────────────────────────────
  const handleViewDetail = async (record) => {
    interruptedReads.current.delete('detail');
    setDetailLoading(true);
    setDetailModalVisible(true);
    try {
      const data = await getEvaluationIndicators(record.xspjid, record.task_id);
      setCurrentDetail({
        ...data,
        course_name: record.course_name,
        teacher_name: record.teacher_name,
        is_evaluated: record.is_evaluated,
        score: record.score,
        avg_score: record.avg_score,
      });
    } catch (error) {
      if (!rememberInterruptedRead(interruptedReads.current, 'detail', error, () => handleViewDetail(record))) {
        message.error(error.response?.data?.detail || '获取评教指标失败');
      }
    } finally {
      setDetailLoading(false);
    }
  };

  // ── 打开单独评价弹窗 ───────────────────────────────────────────────────
  const handleOpenEvaluate = async (record) => {
    interruptedReads.current.delete('indicators');
    setEvaluateCourse(record);
    setEvaluateModalVisible(true);
    setEvaluateLoading(true);
    setEvaluateIndicators([]);
    setEvaluationNotice('');
    setEvaluationReason('');
    setEvaluateStrategy('custom');
    try {
      const data = await getEvaluationIndicators(record.xspjid, record.task_id);
      const indicators = (data.indicators || []).map(ind => ({
        ...ind,
        // 默认未选择
        _customDfdj: ind.evaltype === 1 ? undefined : ind.dfdj,
        _customResult: ind.result || '',
      }));
      setEvaluateIndicators(indicators);
    } catch (error) {
      if (!rememberInterruptedRead(interruptedReads.current, 'indicators', error, () => handleOpenEvaluate(record))) {
        message.error(error.response?.data?.detail || '获取评教指标失败');
      }
    } finally {
      setEvaluateLoading(false);
    }
  };

  // ── 修改单独评价的某题分数 ──────────────────────────────────────────────
  const handleScoreChange = (zbid, value) => {
    setEvaluateStrategy('custom');
    setEvaluateIndicators(prev =>
      prev.map(ind =>
        ind.zbid === zbid ? { ...ind, _customDfdj: value } : ind
      )
    );
  };

  // ── 修改单独评价的文本结果 ──────────────────────────────────────────────
  const handleResultChange = (zbid, value) => {
    setEvaluateIndicators(prev =>
      prev.map(ind =>
        ind.zbid === zbid ? { ...ind, _customResult: value } : ind
      )
    );
  };

  // ── 应用策略填充到评价弹窗 ──────────────────────────────────────────────
  const handleApplyStrategy = (strategy) => {
    setEvaluateStrategy(strategy);
    setEvaluateIndicators(prev => applyEvaluationStrategy(prev, strategy));
  };

  // ── 提交单独评价 ────────────────────────────────────────────────────────
  const handleSubmitEvaluate = async () => {
    if (!evaluateCourse || !selectedTask) return;

    // 验证
    const errors = evaluationInputErrors(evaluateIndicators);
    if (errors.length > 0) {
      Modal.error({ title: '评分验证失败', content: errors.join('；') });
      return;
    }

    const customScores = {};
    const textResults = {};
    for (const ind of evaluateIndicators) {
      if (ind.evaltype === 1 && ind._customDfdj !== undefined && ind._customDfdj !== null) {
        customScores[ind.zbid] = ind._customDfdj;
      } else if (ind.evaltype !== 1 && ind._customResult) {
        textResults[ind.zbid] = ind._customResult;
      }
    }

    if (submissionIntentLockRef.current) {
      message.warning('已有评教操作正在确认或提交');
      return;
    }
    submissionIntentLockRef.current = true;
    Modal.confirm({
      title: '确认提交评教',
      content: evaluationConfirmationText(evaluateStrategy, 1),
      okText: '确认提交',
      okType: 'danger',
      cancelText: '返回检查',
      onCancel: () => {
        submissionIntentLockRef.current = false;
      },
      onOk: async () => {
        setEvaluateSubmitting(true);
        try {
          const result = await submitEvaluation(
            selectedTask.task_id,
            evaluateCourse.xspjid,
            'custom',
            customScores,
            textResults,
            false,
            evaluationReason,
          );
          if (result.success) {
            message.success(`${evaluateCourse.course_name} 评教提交成功`);
            setEvaluateModalVisible(false);
            try {
              await synchronizeEvaluationViews(result.refetches, {
                loadTasks,
                loadCourses: () => selectedTask && handleSelectTask(selectedTask),
              });
            } catch (_refreshError) {
              message.warning('评教已提交成功，但页面状态刷新失败，请稍后手动刷新');
            }
          } else if (result.unknown) {
            setEvaluationNotice(result.message || '提交结果尚未确认，请核对学校记录。');
          } else {
            message.error(result.message || '提交失败，请检查评分内容');
          }
        } catch (error) {
          if (!error.response || (error.response.status >= 500 && !error.response.data?.error_code)) setEvaluationNotice('提交结果尚未确认，填写内容已保留，请先核对学校记录。');
          message.error(error.response?.data?.detail || error.message || '提交异常');
        } finally {
          setEvaluateSubmitting(false);
          submissionIntentLockRef.current = false;
        }
      },
    });
  };

  // ── 批量评教 ────────────────────────────────────────────────────────────
  const handleBatchEvaluate = () => {
    if (!selectedTask) {
      message.warning('请先选择评教任务');
      return;
    }
    const pendingCourses = courses.filter(c => !c.is_evaluated);

    if (selectedXspjIds.length === 0) {
      message.warning('请先勾选至少一门待评课程');
      return;
    }

    const targetCourses = pendingCourses.filter(c => selectedXspjIds.includes(c.xspjid));

    if (submissionIntentLockRef.current) {
      message.warning('已有评教操作正在确认或提交');
      return;
    }
    submissionIntentLockRef.current = true;
    // 实际批量提交（带进度条）
    const confirmModal = Modal.confirm({
      title: '确认提交评教',
      content: evaluationConfirmationText(globalStrategy, targetCourses.length),
      okText: '确认提交',
      okType: 'danger',
      cancelText: '取消',
      onCancel: () => {
        submissionIntentLockRef.current = false;
      },
      onOk: async () => {
        confirmModal.destroy();
        abortBatchRef.current = false;
        setBatchRunning(true);
        setProgressModalVisible(true);
        setProgressTotal(targetCourses.length);
        setProgressCurrent(0);
        setProgressResults([]);

        const results = [];
        const requiredRefetches = new Set();
        for (let i = 0; i < targetCourses.length; i++) {
          if (abortBatchRef.current) {
            message.warning('批量评教已终止');
            break;
          }

          const course = targetCourses[i];
          setProgressCurrent(i + 1);
          setProgressCourseName(course.course_name);

          try {
            const result = await submitEvaluation(
              selectedTask.task_id,
              course.xspjid,
              globalStrategy,
              null,
              null,
              false,
            );
            const item = {
              course_name: course.course_name,
              teacher_name: course.teacher_name,
              success: result.success,
              unknown: Boolean(result.unknown),
              message: result.message || (result.success ? '提交成功' : '处理失败'),
              avg_score: result.preview?.average_score ?? result.summary?.average_score,
              total_score: result.preview?.total_score ?? result.summary?.total_score,
            };
            results.push(item);
            (result.refetches || []).forEach(resource => requiredRefetches.add(resource));
            setProgressResults(prev => [{ ...item, sequence: i }, ...prev]);

            if (result.success) {
              message.success(`${course.course_name} 提交成功`);
            } else if (result.unknown) {
              abortBatchRef.current = true;
              message.warning(`${course.course_name} 结果待核对，已停止后续提交`);
            } else {
              message.error(`${course.course_name} 提交失败: ${result.message}`);
            }
          } catch (error) {
            const item = {
              course_name: course.course_name,
              teacher_name: course.teacher_name,
              success: false,
              unknown: !error.response || (error.response.status >= 500 && !error.response.data?.error_code),
              message: error.response?.data?.detail || '提交结果未确认，请核对学校记录',
            };
            results.push(item);
            setProgressResults(prev => [{ ...item, sequence: i }, ...prev]);
            if (item.unknown) abortBatchRef.current = true;
            if (item.unknown) {
              message.warning(`${course.course_name} 结果待核对，已停止后续提交`);
            } else {
              message.error(`${course.course_name}：${item.message}`);
            }
          }

          // 间隔 0.5 秒（最后一个不需要）
          if (i < targetCourses.length - 1 && !abortBatchRef.current) {
            await new Promise(r => setTimeout(r, 500));
          }
        }

        const successCount = results.filter(r => r.success).length;
        const totalProcessed = results.length;
        if (!abortBatchRef.current) {
          message.info(`批量评教完成：成功 ${successCount}/${totalProcessed}`);
        } else {
          message.info(`批量评教已终止：成功 ${successCount}/${totalProcessed}`);
        }

        try {
          await synchronizeEvaluationViews([...requiredRefetches], {
            loadTasks,
            loadCourses: () => selectedTask && handleSelectTask(selectedTask),
          });
        } catch (_refreshError) {
          message.warning('评教处理已完成，但页面状态刷新失败，请稍后手动刷新');
        } finally {
          setBatchRunning(false);
          submissionIntentLockRef.current = false;
        }
      },
    });
  };

  // ── 关闭进度弹窗 ────────────────────────────────────────────────────────
  const handleCloseProgress = () => {
    setProgressModalVisible(false);
  };

  // ── 一级任务列 ──────────────────────────────────────────────────────────
  const taskColumns = [
    {
      title: '任务名称',
      dataIndex: 'task_name',
      key: 'task_name',
      ellipsis: true,
    },
    {
      title: '总课程数',
      dataIndex: 'total_count',
      key: 'total_count',
      width: 100,
      align: 'center',
    },
    {
      title: '待评',
      dataIndex: 'pending_count',
      key: 'pending_count',
      width: 80,
      align: 'center',
      render: (val) => val > 0
        ? <Badge count={val} style={{ backgroundColor: '#fa8c16' }} />
        : <Text type="success">0</Text>,
    },
    {
      title: '已评',
      dataIndex: 'evaluated_count',
      key: 'evaluated_count',
      width: 80,
      align: 'center',
      render: (val) => <Text type="success">{val}</Text>,
    },
    {
      title: '操作',
      key: 'action',
      width: 100,
      render: (_, record) => (
        <Button
          size="small"
          type={selectedTask?.task_id === record.task_id ? 'default' : 'primary'}
          icon={<UnorderedListOutlined />}
          onClick={() => handleSelectTask(record)}
        >
          {selectedTask?.task_id === record.task_id ? '已选中' : '查看课程'}
        </Button>
      ),
    },
  ];

  // ── 待评课程列 ──────────────────────────────────────────────────────────
  const pendingColumns = [
    {
      title: '课程名称',
      dataIndex: 'course_name',
      key: 'course_name',
      width: 220,
      ellipsis: true,
    },
    {
      title: '教师姓名',
      dataIndex: 'teacher_name',
      key: 'teacher_name',
      width: 100,
    },
    {
      title: '开课单位',
      dataIndex: 'department',
      key: 'department',
      width: 150,
      ellipsis: true,
    },
    {
      title: '评价状态',
      dataIndex: 'is_evaluated',
      key: 'is_evaluated',
      width: 100,
      render: () => <Tag color="orange" icon={<ExclamationCircleOutlined />}>未评</Tag>,
    },
    {
      title: '操作',
      key: 'action',
      width: 120,
      render: (_, record) => (
        <Button
          size="small"
          type="primary"
          icon={<EditOutlined />}
          onClick={() => handleOpenEvaluate(record)}
        >
          评价
        </Button>
      ),
    },
  ];

  // ── 已评课程列 ──────────────────────────────────────────────────────────
  const completedColumns = [
    {
      title: '课程名称',
      dataIndex: 'course_name',
      key: 'course_name',
      width: 220,
      ellipsis: true,
    },
    {
      title: '教师姓名',
      dataIndex: 'teacher_name',
      key: 'teacher_name',
      width: 100,
    },
    {
      title: '开课单位',
      dataIndex: 'department',
      key: 'department',
      width: 150,
      ellipsis: true,
    },
    {
      title: '课程属性',
      dataIndex: 'course_type_name',
      key: 'course_type_name',
      width: 100,
      ellipsis: true,
    },
    {
      title: '评价状态',
      dataIndex: 'is_evaluated',
      key: 'is_evaluated',
      width: 100,
      render: () => <Tag color="green" icon={<CheckCircleOutlined />}>已评</Tag>,
    },
    {
      title: '已评均分',
      dataIndex: 'avg_score',
      key: 'avg_score',
      width: 100,
      align: 'center',
      render: (val) => val !== undefined && val !== null
        ? <Text strong style={{ color: '#52c41a' }}>{val}</Text>
        : <Text type="secondary">-</Text>,
    },
    {
      title: '操作',
      key: 'action',
      width: 100,
      render: (_, record) => (
        <Button
          size="small"
          icon={<FileTextOutlined />}
          onClick={() => handleViewDetail(record)}
        >
          详情
        </Button>
      ),
    },
  ];

  // ── 详情弹窗中的指标列（已评课程，不显示选项） ──────────────────────────
  const detailIndicatorColumns = [
    {
      title: '指标名称',
      dataIndex: 'zbmc',
      key: 'zbmc',
      width: 200,
      ellipsis: true,
    },
    {
      title: '类型',
      dataIndex: 'evaltype',
      key: 'evaltype',
      width: 80,
      render: (type) => type === 1 ? '选择' : '文本',
    },
    {
      title: '多选',
      dataIndex: 'sfdx',
      key: 'sfdx',
      width: 60,
      render: (val) => val === 1 ? '是' : '否',
    },
    {
      title: '必填',
      dataIndex: 'sfbt',
      key: 'sfbt',
      width: 60,
      render: (val) => val === 1 ? <Tag color="red">必填</Tag> : <Tag>选填</Tag>,
    },
    {
      title: '权重',
      dataIndex: 'weight',
      key: 'weight',
      width: 80,
      render: (val) => val > 0 ? `${val}%` : '-',
    },
    {
      title: '分值',
      dataIndex: 'fz',
      key: 'fz',
      width: 80,
      render: (val) => val > 0 ? `${val}` : '-',
    },
    {
      title: '已评等级',
      dataIndex: 'dfdj',
      key: 'dfdj',
      width: 120,
      render: (val, indicator) => {
        if (val === undefined || val === null) return <Text type="secondary">-</Text>;
        if (Array.isArray(val)) {
          return val.map(v => <Tag key={v} color="blue">{evaluationGradeLabel(indicator, v)}</Tag>);
        }
        return <Tag color="blue">{evaluationGradeLabel(indicator, val)}</Tag>;
      },
    },
    {
      title: '已评分数',
      dataIndex: 'score',
      key: 'score',
      width: 100,
      render: (val) => {
        if (val === undefined || val === null) return <Text type="secondary">-</Text>;
        if (Array.isArray(val)) {
          return val.map(v => <Text key={v} strong type="success">{v}</Text>);
        }
        return <Text strong type="success">{val}</Text>;
      },
    },
  ];

  // ── 预览指标列 ──────────────────────────────────────────────────────────
  const previewIndicatorColumns = [
    {
      title: '指标名称',
      dataIndex: 'zbmc',
      key: 'zbmc',
      width: 200,
      ellipsis: true,
    },
    {
      title: '类型',
      dataIndex: 'evaltype',
      key: 'evaltype',
      width: 80,
      render: (type) => type === 1 ? '选择' : '文本',
    },
    {
      title: '评分等级',
      dataIndex: 'dfdj',
      key: 'dfdj',
      width: 120,
      render: (val, indicator) => {
        if (!val && val !== 0) return '-';
        if (Array.isArray(val)) return val.map(v => evaluationGradeLabel(indicator, v)).join(', ');
        return evaluationGradeLabel(indicator, val);
      },
    },
    {
      title: '对应分数',
      dataIndex: 'score',
      key: 'score',
      width: 120,
      render: (val) => {
        if (Array.isArray(val)) return val.map(v => <Text key={v} strong type="success">{v}</Text>);
        return val !== undefined ? <Text strong type="success">{val}</Text> : '-';
      },
    },
  ];

  // ── 统计 ────────────────────────────────────────────────────────────────
  const pendingCourses = courses.filter(c => !c.is_evaluated);
  const completedCourses = courses.filter(c => c.is_evaluated);

  const mobileTaskList = (
    <div className="mobile-evaluation-list">
      {tasks.length > 0 ? tasks.map(task => (
        <button
          type="button"
          key={task.task_id}
          className={`mobile-task-card${selectedTask?.task_id === task.task_id ? ' is-selected' : ''}`}
          onClick={() => handleSelectTask(task)}
        >
          <span className="mobile-task-main">
            <strong>{task.task_name}</strong>
            <small>共 {task.total_count} 门课程</small>
          </span>
          <span className="mobile-task-counts">
            <Tag color={task.pending_count > 0 ? 'warning' : 'default'}>
              待评 {task.pending_count}
            </Tag>
            <Tag color="success">已评 {task.evaluated_count}</Tag>
          </span>
        </button>
      )) : <div className="mobile-empty">{tasksLoading ? '正在读取评教任务…' : '暂无评教任务'}</div>}
    </div>
  );

  const mobileCourseList = (items, pending) => (
    <div className="mobile-evaluation-list">
      {items.map(course => {
        const selected = selectedXspjIds.includes(course.xspjid);
        return (
          <div
            key={course.xspjid}
            className={`mobile-evaluation-course ${pending ? 'is-pending' : 'is-completed'}${selected ? ' is-selected' : ''}`}
          >
            {pending && (
              <Checkbox
                checked={selected}
                aria-label={`选择 ${course.course_name}`}
                onChange={(event) => {
                  setSelectedXspjIds(previous => event.target.checked
                    ? [...new Set([...previous, course.xspjid])]
                    : previous.filter(key => key !== course.xspjid));
                }}
              />
            )}
            <div className="mobile-evaluation-course-main">
              <strong>{course.course_name}</strong>
              <span>{course.teacher_name || '教师待定'}</span>
              <small>{course.department || course.course_type_name || '开课单位未知'}</small>
            </div>
            <div className="mobile-evaluation-course-action">
              {pending ? (
                <>
                  <Tag color="warning">未评</Tag>
                  <Button
                    size="small"
                    type="primary"
                    icon={<EditOutlined />}
                    onClick={() => handleOpenEvaluate(course)}
                  >
                    评价
                  </Button>
                </>
              ) : (
                <>
                  <Tag color="success">
                    {course.avg_score !== undefined && course.avg_score !== null
                      ? `已评 · ${course.avg_score}`
                      : '已评'}
                  </Tag>
                  <Button
                    size="small"
                    icon={<FileTextOutlined />}
                    onClick={() => handleViewDetail(course)}
                  >
                    详情
                  </Button>
                </>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );

  return (
    <div className="evaluation-page">
      {/* 控制面板 */}
      <Card
        className="evaluation-control-card"
        title={
          <Space className="evaluation-card-extra">
            <StarOutlined />
            <span>教学质量评价</span>
          </Space>
        }
        extra={
          <Space>
            <Button onClick={loadTasks} loading={tasksLoading}>
              刷新任务
            </Button>
          </Space>
        }
        style={{ marginBottom: 16 }}
      >
        {/* 策略选择 */}
        <Space wrap className="evaluation-strategy">
          <Text strong>评分策略：</Text>
          <Select
            value={globalStrategy}
            onChange={setGlobalStrategy}
            className="evaluation-strategy-select"
            options={[
              { value: 'highest', label: '最高分（按官方选项预填）' },
              { value: 'lowest', label: '最低分（按官方选项预填）' },
            ]}
          />
          {selectedTask && (
            <>
              <Divider type="vertical" />
              <Text type="secondary">
                待评: <Text strong style={{ color: '#fa8c16' }}>{pendingCourses.length}</Text>
                &nbsp;已评: <Text strong style={{ color: '#52c41a' }}>{completedCourses.length}</Text>
              </Text>
            </>
          )}
        </Space>

        {/* 批量操作 */}
        {pendingCourses.length > 0 && (
          <Space className="evaluation-batch-actions" wrap>
            <Button
              type="primary"
              icon={<ThunderboltOutlined />}
              onClick={() => setSelectedXspjIds(pendingCourses.map(c => c.xspjid))}
            >
              全选待评教
            </Button>
            <Button
              onClick={() => setSelectedXspjIds([])}
              disabled={selectedXspjIds.length === 0}
            >
              清除选择
            </Button>
            <Button
              type="primary"
              danger
              icon={<ThunderboltOutlined />}
              onClick={handleBatchEvaluate}
              loading={batchRunning}
              disabled={pendingCourses.length === 0 || selectedXspjIds.length === 0}
            >
              批量提交 ({selectedXspjIds.length})
            </Button>
          </Space>
        )}
      </Card>

      {/* 一级：评教任务列表 */}
      <Card
        className="evaluation-tasks-card"
        title={
          <Space>
            <UnorderedListOutlined />
            <span>评教任务</span>
          </Space>
        }
        style={{ marginBottom: 16 }}
      >
        {tasksError && <Alert type="error" showIcon message={tasksError} />}
        <Spin spinning={tasksLoading}>
          {tasksError && tasks.length === 0 ? null : isMobile ? mobileTaskList : (
            <Table
              dataSource={tasks}
              columns={taskColumns}
              rowKey="task_id"
              loading={tasksLoading}
              size="small"
              pagination={false}
              rowClassName={(record) => selectedTask?.task_id === record.task_id ? 'ant-table-row-selected' : ''}
              locale={{ emptyText: tasksLoading ? '正在读取评教任务…' : '暂无评教任务' }}
            />
          )}
        </Spin>
      </Card>

      {/* 二级：课程列表（选中任务后展示） */}
      {selectedTask && (
        <Card
          className="evaluation-courses-card"
          title={
            <Space>
              <Button
                type="text"
                className="evaluation-back-button"
                icon={<LeftOutlined />}
                aria-label="返回评教任务列表"
                onClick={() => { interruptedReads.current.delete('courses'); setSelectedTask(null); setCourses([]); }}
              />
              <ExclamationCircleOutlined style={{ fontSize: 18 }} />
              <span>{selectedTask.task_name} - 课程列表</span>
            </Space>
          }
          style={{ marginBottom: 16 }}
        >
          <Spin spinning={coursesLoading}>
            {/* 待评教 */}
            {pendingCourses.length > 0 && (
              <div style={{ marginBottom: 16 }}>
                <Title level={5} style={{ marginBottom: 8 }}>
                  待评教课程 ({pendingCourses.length})
                </Title>
                {isMobile ? mobileCourseList(pendingCourses, true) : (
                  <Table
                    dataSource={pendingCourses}
                    columns={pendingColumns}
                    rowKey="xspjid"
                    size="small"
                    pagination={false}
                    rowSelection={{
                      selectedRowKeys: selectedXspjIds,
                      onChange: (keys) => setSelectedXspjIds(keys),
                    }}
                    locale={{ emptyText: '暂无待评教课程' }}
                  />
                )}
              </div>
            )}

            {/* 已评教 */}
            {completedCourses.length > 0 && (
              <div>
                <Title level={5} style={{ marginBottom: 8 }}>
                  已评教课程 ({completedCourses.length})
                </Title>
                {isMobile ? mobileCourseList(completedCourses, false) : (
                  <Table
                    dataSource={completedCourses}
                    columns={completedColumns}
                    rowKey="xspjid"
                    size="small"
                    pagination={false}
                    locale={{ emptyText: '暂无已评教课程' }}
                  />
                )}
              </div>
            )}

            {!coursesLoading && courses.length === 0 && (
              <div style={{ textAlign: 'center', padding: 40 }}>
                <Text type="secondary">该任务下没有课程</Text>
              </div>
            )}
          </Spin>
        </Card>
      )}

      <MobileActionBar
        visible={
          isMobile
          && Boolean(selectedTask)
          && pendingCourses.length > 0
          && !evaluateModalVisible
          && !progressModalVisible
        }
        className="evaluation-mobile-action-bar"
      >
        <Button
          onClick={() => {
            const allSelected = selectedXspjIds.length === pendingCourses.length;
            setSelectedXspjIds(allSelected ? [] : pendingCourses.map((course) => course.xspjid));
          }}
        >
          {selectedXspjIds.length === pendingCourses.length ? '清除选择' : '全选待评'}
        </Button>
        <Button
          type="primary"
          danger
          icon={<ThunderboltOutlined />}
          onClick={handleBatchEvaluate}
          loading={batchRunning}
          disabled={selectedXspjIds.length === 0}
        >
          提交所选 ({selectedXspjIds.length})
        </Button>
      </MobileActionBar>

      {/* ── 详情弹窗（已评课程） ──────────────────────────────────────────── */}
      <Modal
        title="评教详情"
        open={detailModalVisible}
        onCancel={() => { interruptedReads.current.delete('detail'); setDetailModalVisible(false); setCurrentDetail(null); }}
        rootClassName="evaluation-modal"
        width={isMobile ? 'calc(100vw - 16px)' : 900}
        styles={{ body: { maxHeight: isMobile ? 'calc(100dvh - 112px)' : '75vh', overflowY: 'auto' } }}
        footer={null}
      >
        {detailLoading ? (
          <div style={{ textAlign: 'center', padding: 40 }}>
            <Spin indicator={<LoadingOutlined style={{ fontSize: 32 }} />} />
          </div>
        ) : currentDetail ? (
          <div>
            <Descriptions bordered size="small" column={isMobile ? 1 : 2} style={{ marginBottom: 16 }}>
              <Descriptions.Item label="指标库名称">{currentDetail.libname || '-'}</Descriptions.Item>
              <Descriptions.Item label="课程">{currentDetail.course_name}</Descriptions.Item>
              <Descriptions.Item label="教师">{currentDetail.teacher_name}</Descriptions.Item>
              <Descriptions.Item label="评价状态">
                <Tag color="green" icon={<CheckCircleOutlined />}>已评</Tag>
              </Descriptions.Item>
              <Descriptions.Item label="总分">{currentDetail.total_score}</Descriptions.Item>
              <Descriptions.Item label="已评均分">
                {currentDetail.avg_score !== undefined && currentDetail.avg_score !== null
                  ? <Text strong style={{ color: '#52c41a' }}>{currentDetail.avg_score}</Text>
                  : <Text type="secondary">-</Text>}
              </Descriptions.Item>
              <Descriptions.Item label="选择型指标">{currentDetail.selection_count} 项</Descriptions.Item>
              <Descriptions.Item label="文本型指标">{currentDetail.text_count} 项</Descriptions.Item>
            </Descriptions>

            {currentDetail.preface && (
              <Alert
                message="评教说明"
                description={currentDetail.preface}
                type="info"
                style={{ marginBottom: 16 }}
              />
            )}

            {isMobile ? (
              <div className="mobile-indicator-list">
                {(currentDetail.indicators || []).map(indicator => (
                  <div key={indicator.zbid} className="mobile-indicator-card">
                    <strong>{indicator.zbmc}</strong>
                    <div className="mobile-indicator-meta">
                      <Tag>{indicator.evaltype === 1 ? '选择' : '文本'}</Tag>
                      {indicator.sfbt === 1 && <Tag color="error">必填</Tag>}
                      {indicator.weight > 0 && <span>权重 {indicator.weight}%</span>}
                    </div>
                    <div className="mobile-indicator-result">
                      <span>等级：{Array.isArray(indicator.dfdj)
                        ? indicator.dfdj.map(value => evaluationGradeLabel(indicator, value)).join('、')
                        : evaluationGradeLabel(indicator, indicator.dfdj)}</span>
                      <span>分数：{Array.isArray(indicator.score)
                        ? indicator.score.join('、')
                        : indicator.score ?? '-'}</span>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <Table
                dataSource={currentDetail.indicators || []}
                columns={detailIndicatorColumns}
                rowKey="zbid"
                size="small"
                pagination={false}
                scroll={{ y: 400 }}
              />
            )}
          </div>
        ) : (
          <Text type="secondary">无数据</Text>
        )}
      </Modal>

      {/* ── 单独评价弹窗 ──────────────────────────────────────────────────── */}
      <Modal
        title={
          <Space>
            <EditOutlined />
            <span>评价课程</span>
          </Space>
        }
        open={evaluateModalVisible}
        onCancel={() => { interruptedReads.current.delete('indicators'); setEvaluateModalVisible(false); }}
        rootClassName="evaluation-modal"
        width={isMobile ? 'calc(100vw - 16px)' : 800}
        confirmLoading={evaluateSubmitting}
        okText="提交评教"
        okButtonProps={{ danger: true, 'aria-label': '提交评教', 'aria-busy': evaluateSubmitting, disabled: evaluateLoading || !evaluateIndicators.length || Boolean(evaluationNotice) }}
        cancelText="取消"
        onOk={handleSubmitEvaluate}
        styles={{ body: { maxHeight: '70vh', overflow: 'auto' } }}
      >
        {evaluateLoading ? (
          <div style={{ textAlign: 'center', padding: 40 }}>
            <Spin indicator={<LoadingOutlined style={{ fontSize: 32 }} />} />
          </div>
        ) : evaluateCourse ? (
          <div>
            {evaluationNotice && <div className="evaluation-result-notice" ref={evaluationNoticeRef} tabIndex={-1} aria-label="结果待核对" style={{ marginBottom: 16 }}><Alert type="warning" showIcon role="alert" message="结果待核对" description={evaluationNotice}
              action={<Button onClick={async () => {
                try {
                  const data = await getEvaluationCourses(evaluateCourse.task_id);
                  const course = (data.courses || []).find(item => item.xspjid === evaluateCourse.xspjid);
                  if (course?.is_evaluated) {
                    message.success('学校记录已确认评价完成');
                    setEvaluateModalVisible(false);
                    setCourses(data.courses);
                    await loadTasks();
                  } else setEvaluationNotice('学校尚未确认完成，内容已保留。请稍后再次核对，或在学校网站检查该课程。');
                } catch (_error) { message.error('暂时无法核对，填写内容已保留'); }
              }}>核对提交结果</Button>} /></div>}
            <Descriptions bordered size="small" column={isMobile ? 1 : 2} style={{ marginBottom: 16 }}>
              <Descriptions.Item label="课程">{evaluateCourse.course_name}</Descriptions.Item>
              <Descriptions.Item label="教师">{evaluateCourse.teacher_name}</Descriptions.Item>
              <Descriptions.Item label="开课单位">{evaluateCourse.department || '-'}</Descriptions.Item>
              <Descriptions.Item label="课程属性">{evaluateCourse.course_type_name || '-'}</Descriptions.Item>
            </Descriptions>

            <Alert
              message="评分提示"
              description={
                <div>
                  <div>1. 选择型指标请点击对应的评分等级</div>
                  <div>2. 文本型指标可填写评价内容（选填可不填）</div>
                  <div>3. 评价选项不能全部相同，否则会被系统拦截</div>
                  <div>4. 可使用下方快捷按钮一键填充</div>
                </div>
              }
              type="info"
              showIcon
              style={{ marginBottom: 16 }}
            />

            <Space className="evaluation-fill-actions" wrap>
              <Button size="small" onClick={() => handleApplyStrategy('highest')}>
                最高分填充
              </Button>
              <Button size="small" danger onClick={() => handleApplyStrategy('lowest')}>
                最低分填充
              </Button>
            </Space>

            <div>
              {evaluateIndicators.map((ind, idx) => (
                <div
                  key={ind.zbid}
                  style={{
                    marginBottom: 12,
                    padding: 12,
                    background: '#fafafa',
                    borderRadius: 8,
                    border: '1px solid #f0f0f0',
                  }}
                >
                  <div style={{ marginBottom: 8, fontWeight: 500 }}>
                    {idx + 1}. {ind.zbmc}
                    {ind.sfbt === 1 && <Tag color="red" style={{ marginLeft: 8 }}>必填</Tag>}
                    {ind.evaltype === 1 ? <Tag style={{ marginLeft: 8 }}>选择</Tag> : <Tag style={{ marginLeft: 8 }}>文本</Tag>}
                    {ind.weight > 0 && <Text type="secondary" style={{ marginLeft: 8 }}>权重 {ind.weight}%</Text>}
                  </div>

                  {ind.evaltype === 1 && ind.sfdx === 1 ? (
                    <Checkbox.Group aria-label={ind.zbmc} className="evaluation-score-options"
                      options={evaluationOptions(ind)} value={Array.isArray(ind._customDfdj) ? ind._customDfdj : []}
                      onChange={values => handleScoreChange(ind.zbid, values)} />
                  ) : ind.evaltype === 1 ? (
                    <Radio.Group
                      aria-label={ind.zbmc}
                      className="evaluation-score-options"
                      value={
                        Array.isArray(ind._customDfdj)
                          ? ind._customDfdj[0]
                          : ind._customDfdj
                      }
                      onChange={(e) => {
                        const val = e.target.value;
                        handleScoreChange(ind.zbid, val);
                      }}
                    >
                      {evaluationOptions(ind).map(opt => (
                        <Radio.Button key={opt.value} value={opt.value}>
                          {opt.label}
                        </Radio.Button>
                      ))}
                    </Radio.Group>
                  ) : (
                    <TextArea
                      aria-label={ind.zbmc}
                      rows={2}
                      maxLength={2000}
                      placeholder={ind.sfbt === 1 ? '请输入评价内容（必填）' : '请输入评价内容（选填）'}
                      value={ind._customResult}
                      onChange={(e) => handleResultChange(ind.zbid, e.target.value)}
                    />
                  )}
                </div>
              ))}
              <Form.Item label="评分原因（选填）">
                <TextArea aria-label="评分原因" maxLength={2000} rows={2} value={evaluationReason} onChange={event => setEvaluationReason(event.target.value)} />
              </Form.Item>
            </div>
          </div>
        ) : (
          <Text type="secondary">无数据</Text>
        )}
      </Modal>

      {/* ── 批量进度弹窗 ──────────────────────────────────────────────────── */}
      <Modal
        title="批量评教进度"
        open={progressModalVisible}
        onCancel={handleCloseProgress}
        rootClassName="evaluation-modal"
        footer={
          <Space>
            {batchRunning && (
              <Button danger onClick={() => { abortBatchRef.current = true; }}>
                终止
              </Button>
            )}
            <Button onClick={handleCloseProgress} disabled={batchRunning}>
              {batchRunning ? '提交中...' : '关闭'}
            </Button>
          </Space>
        }
        closable={!batchRunning}
        maskClosable={!batchRunning}
        width={isMobile ? 'calc(100vw - 16px)' : 600}
        styles={{ body: { maxHeight: isMobile ? 'calc(100dvh - 180px)' : 500, overflowY: 'auto' } }}
      >
        <div style={{ marginBottom: 16 }}>
          <Progress
            percent={progressTotal > 0 ? Math.round((progressCurrent / progressTotal) * 100) : 0}
            status={batchRunning ? 'active' : progressResults.some(item => !item.success) ? 'exception' : progressCurrent === progressTotal ? 'success' : 'normal'}
            format={() => `${progressCurrent} / ${progressTotal}`}
          />
          {batchRunning && progressCourseName && (
            <div style={{ textAlign: 'center', marginTop: 8 }}>
              <Text type="secondary">
                正在提交：<Text strong>{progressCourseName}</Text>
              </Text>
            </div>
          )}
        </div>

        <EvaluationProgressHistory
          results={progressResults}
          renderItem={(item) => (
            <List.Item>
              <div className="evaluation-progress-item">
                {item.success
                  ? <CheckCircleOutlined style={{ color: '#52c41a' }} />
                  : <CloseCircleOutlined style={{ color: '#ff4d4f' }} />
                }
                <Text>{item.course_name}</Text>
                <Text type="secondary">{item.teacher_name}</Text>
                {item.total_score != null ? <Tag color="blue">总分 {item.total_score}</Tag> : item.avg_score != null && (
                  <Tag color="blue">均分 {item.avg_score}</Tag>
                )}
                <Text type={item.success ? 'secondary' : 'danger'}>{item.message}</Text>
                {item.unknown && <Tag color="warning">结果待核对</Tag>}
              </div>
            </List.Item>
          )}
        />

        {!batchRunning && progressResults.length > 0 && (
          <div style={{ marginTop: 16, textAlign: 'center' }}>
            <Text strong>
              已处理 {progressResults.length} / {progressTotal}，成功 {progressResults.filter(r => r.success).length} 门
            </Text>
          </div>
        )}
      </Modal>
    </div>
  );
};

export default EvaluationPage;
