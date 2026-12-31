import React, { useEffect, useMemo, useState } from 'react';
import { Alert, Badge, Button, Card, Empty, Input, Pagination, Select, Space, Spin, Tag, Typography } from 'antd';
import { ArrowLeftOutlined, ClockCircleOutlined, FilterOutlined, SearchOutlined } from '@ant-design/icons';
import { useNavigate, useParams } from 'react-router-dom';
import { getJwxkCatalogArchive } from '../services/api';
import { saveNativeFile } from '../services/nativeBridge';
import TimetablePage from './TimetablePage';
import SelectionCatalogFilters, { CatalogFilterTags, EMPTY_CATALOG_FILTERS, selectedSpecialFilters } from './SelectionCatalogFilters';
import {
  courseCampusLabels, matchesArchivedCourseFilters, sortCatalogByCredits,
  matchesCatalogAvailability, selectionParticipantCount, selectionParticipantLabel, uniqueDisplayLabels,
  selectionTeacher, selectionTimetableMetadata,
} from '../utils/jwxkSchedule';
import './CourseSelectionPage.css';

const COURSE_SCOPE_LABELS = {
  TJKC: '任务推荐班课程', FANKC: '培养方案内课', FAWKC: '培养方案外课程',
  XGKC: '通识选修课', CXKC: '重修课程', TYKC: '体育项目', FXKC: '辅修课程',
  ALLKC: '全校课程查询', BYKC: '本研课程', ZYNKC: '专业内课程', ROUND: '本轮课程',
};

const { Text, Title } = Typography;
const PAGE_SIZE = 20;
const option = value => ({ value, label: value });
const sortedOptions = values => uniqueDisplayLabels(values).sort((a, b) => a.localeCompare(b, 'zh-CN')).map(option);
const courseScopeLabel = value => COURSE_SCOPE_LABELS[value]
  || (/^[A-Z0-9_]+$/.test(String(value || '')) ? '其他课程' : value)
  || '其他课程';

const groupArchiveCourses = courses => {
  const groups = new Map();
  (courses || []).forEach(course => {
    const key = course.course_code || `${course.course_name}|${course.credits}|${course.department}`;
    if (!groups.has(key)) groups.set(key, {
      group_id: key,
      course_code: course.course_code || '',
      course_name: course.course_name || '未命名课程',
      credits: String(course.credits ?? ''),
      department: course.department || '',
      source_tags: new Set(),
      classes: [],
    });
    const group = groups.get(key);
    (course.source_tags || []).forEach(tag => group.source_tags.add(tag));
    group.classes.push(course);
  });
  return [...groups.values()].map(group => ({
    ...group,
    source_tags: [...group.source_tags],
    class_count: group.classes.length,
  }));
};

export const archiveOverlay = course => (course?.schedules || []).map((meeting, index) => ({
  ...meeting,
  ...selectionTimetableMetadata(meeting, course),
  id: `jwxk-archive-${course.class_id}-${index}`,
  meeting_id: `jwxk-archive-${course.class_id}-${index}`,
  source_id: course.class_id,
  course_name: course.course_name,
  course_code: course.course_code,
  teaching_class_id: course.class_id,
  weekday: Number(meeting.weekday || 0),
  start_section: Number(meeting.start_section || 0),
  end_section: Number(meeting.end_section || meeting.start_section || 0),
  weeks: Array.isArray(meeting.weeks) ? meeting.weeks.map(Number) : [],
  recurrence_unknown: Boolean(meeting.recurrence_unknown || !meeting.weeks?.length),
  teachers: [meeting.teacher || selectionTeacher(course)].filter(Boolean),
  course_type: course.course_nature || '',
  tags: ['历史备份'],
  color: '#64748b',
  layer: 'preview',
}));

export default function CourseSelectionArchivePage() {
  const { archiveId } = useParams();
  const navigate = useNavigate();
  const [archive, setArchive] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [keywordDraft, setKeywordDraft] = useState('');
  const [keyword, setKeyword] = useState('');
  const [scope, setScope] = useState('all');
  const [availability, setAvailability] = useState('all');
  const [filters, setFilters] = useState(EMPTY_CATALOG_FILTERS);
  const [filterOpen, setFilterOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [expanded, setExpanded] = useState('');
  const [preview, setPreview] = useState(null);

  useEffect(() => {
    const normalizedArchiveId = String(archiveId || '').trim();
    let active = true;
    setArchive(null);
    setLoadError('');
    setPreview(null);
    if (!/^[A-Za-z0-9]{32}$/.test(normalizedArchiveId)) {
      setLoading(false);
      return () => { active = false; };
    }
    setLoading(true);
    getJwxkCatalogArchive(normalizedArchiveId).then(result => {
      if (active) setArchive(result || null);
    }).catch(error => {
      if (active && error.response?.status !== 404) setLoadError(error.message || '请检查网络连接后重试');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [archiveId, attempt]);

  const filterOptions = useMemo(() => {
    const courses = archive?.courses || [];
    return {
      campuses: sortedOptions(courses.flatMap(courseCampusLabels)),
      course_natures: sortedOptions(courses.map(course => course.course_nature)),
      course_categories: sortedOptions(courses.flatMap(course => [
        course.normalized_course_category, ...(course.course_categories || []), course.course_category,
      ])),
      general_elective_categories: sortedOptions(courses.map(course => course.general_elective_category)),
      departments: sortedOptions(courses.map(course => course.department)),
    };
  }, [archive]);
  const categoryHasGeneralElectiveField = value => Boolean(value) && (archive?.courses || []).some(course => (
    course.general_elective_category
    && matchesArchivedCourseFilters(course, { courseCategory: value })
  ));

  const scopeOptions = useMemo(() => {
    const values = new Set((archive?.scope_options || []).map(item => item.code).filter(Boolean));
    (archive?.courses || []).flatMap(course => (
      course.source_scopes?.length ? course.source_scopes : [course.teaching_class_type]
    )).filter(Boolean).forEach(value => values.add(value));
    return [{ value: 'all', label: '全部课程来源' }, ...[...values].map(value => ({
      value,
      label: COURSE_SCOPE_LABELS[value] || '其他课程',
    }))];
  }, [archive]);

  const groups = useMemo(() => {
    const needle = keyword.trim().toLocaleLowerCase();
    const criteria = { ...filters, specialFilters: selectedSpecialFilters(filters) };
    const matching = (archive?.courses || []).filter(course => {
      if (scope !== 'all' && !new Set([
        course.teaching_class_type, ...(course.source_scopes || []),
      ]).has(scope)) return false;
      if (!matchesCatalogAvailability(course, availability, archive?.selection_type_code)) return false;
      if (!matchesArchivedCourseFilters(course, criteria)) return false;
      if (!needle) return true;
      return [course.course_name, course.course_code, course.teacher, course.department]
        .some(value => String(value || '').toLocaleLowerCase().includes(needle));
    });
    return sortCatalogByCredits(groupArchiveCourses(matching), filters.creditOrder);
  }, [archive, availability, filters, keyword, scope]);
  const visibleGroups = groups.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const advancedFilterCount = Object.values(filters).filter(Boolean).length - Number(Boolean(filters.campus));
  const clearFilter = key => {
    setFilters(previous => ({ ...previous, [key]: '' }));
    setPage(1);
  };

  if (loading) return <main className="course-selection-page"><Spin tip="读取历史轮次课程…" /></main>;
  if (loadError) return <main className="course-selection-page"><Alert type="error" showIcon message="读取课程备份失败" description={loadError} action={<Space><Button onClick={() => setAttempt(value => value + 1)}>重试</Button><Button onClick={() => navigate('/course-selection')}>返回批次</Button></Space>} /></main>;
  if (!archive) return <main className="course-selection-page"><Alert type="error" showIcon message="课程备份不存在或已经删除" action={<Button onClick={() => navigate('/course-selection')}>返回批次</Button>} /></main>;

  return <main className="course-selection-page jwxk-workspace">
    <header className="jwxk-workspace-header">
      <Button icon={<ArrowLeftOutlined />} onClick={() => navigate('/course-selection')}>批次</Button>
      <div><Title level={3}>{archive.batch_name}</Title><Text type="secondary">{archive.term_name || archive.term_code} · 历史课程备份</Text></div>
      <Tag icon={<ClockCircleOutlined />}>只读</Tag>
    </header>
    <Alert type="info" showIcon message="这是轮次结束时保留的课程数据，可检索、筛选和预览课表，但不提供选课、退课、投权或自动任务操作。" />
    <Button onClick={() => {
      const filename = `选课历史_${archiveId}.json`;
      const blob = new Blob([JSON.stringify(archive, null, 2)], { type: 'application/json' });
      if (saveNativeFile(filename, blob.type, blob)) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }}>导出完整轮次 JSON</Button>
    <section className="jwxk-live-schedule">
      <div className="jwxk-live-schedule__head">
        <div><Title level={4}>历史轮次课表预览</Title><Text type="secondary">选择教学班后叠加到对应学期的课表中比较时间。</Text></div>
        {preview && <Button size="small" onClick={() => setPreview(null)}>取消“{preview.course_name}”的课表预览</Button>}
      </div>
      <TimetablePage embedded preferredTermCode={archive.term_code} initialViewMode="term" overlayCourses={archiveOverlay(preview)} presentation="selection" />
    </section>
    <div className="jwxk-search-row jwxk-archive-search">
      <Input.Search allowClear enterButton="搜索" prefix={<SearchOutlined />} value={keywordDraft} onChange={event => setKeywordDraft(event.target.value)} onSearch={value => { setKeyword(value.trim()); setPage(1); }} placeholder="输入课程名称、代码、教师或单位" />
      <Select value={scope} options={scopeOptions} onChange={value => { setScope(value); setPage(1); }} />
      <Select value={availability} onChange={value => { setAvailability(value); setPage(1); }} options={[{ value: 'all', label: '全部状态' }, { value: 'selectable', label: '本轮可选' }, { value: 'available', label: archive.selection_type_code === '04' ? '当时未超容量' : '未报满' }, { value: 'conflict_free', label: '官方未标冲突' }, { value: 'selected', label: '当时已选' }]} />
      <Select allowClear placeholder="全部校区" value={filters.campus || undefined} options={filterOptions.campuses} onChange={value => { setFilters(previous => ({ ...previous, campus: value || '' })); setPage(1); }} />
      <Button icon={<FilterOutlined />} onClick={() => setFilterOpen(true)}>更多筛选{advancedFilterCount ? ` (${advancedFilterCount})` : ''}</Button>
    </div>
    <div className="jwxk-active-filters">
      <Text type="secondary">本地归档 {archive.courses?.length || 0} 个教学班，当前筛出 {groups.reduce((sum, group) => sum + group.class_count, 0)} 个</Text>
      <CatalogFilterTags filters={filters} onClear={clearFilter} />
      {(advancedFilterCount || filters.campus) && <Button type="link" size="small" onClick={() => { setFilters(EMPTY_CATALOG_FILTERS); setPage(1); }}>清除筛选</Button>}
    </div>
    <div className="jwxk-group-list">
      {visibleGroups.map(group => <Card key={group.group_id} className={`jwxk-course-group${expanded === group.group_id ? ' is-expanded' : ''}`} onClick={() => setExpanded(previous => previous === group.group_id ? '' : group.group_id)}>
        <div className="jwxk-course-group__head"><div><Space wrap>{uniqueDisplayLabels(group.source_tags, courseScopeLabel).map(label => <Tag key={label}>{label}</Tag>)}{uniqueDisplayLabels(group.classes.flatMap(courseCampusLabels)).map(label => <Tag color="blue" key={label}>{label}</Tag>)}</Space><Title level={4}>{group.course_name}</Title><Text type="secondary">{group.course_code || '课程代码待定'} · {group.credits || '-'} 学分{group.classes[0]?.exam_type && ` · ${group.classes[0].exam_type}`} · {group.department || '开课单位待定'}{group.classes[0]?.course_nature ? ` · ${group.classes[0].course_nature}` : ''}{group.classes[0]?.normalized_course_category || group.classes[0]?.course_category ? ` · ${group.classes[0].normalized_course_category || group.classes[0].course_category}` : ''}</Text></div><Badge count={group.class_count} /></div>
        <div className="jwxk-course-group__stats"><span>{group.classes.filter(item => item.eligibility_status === 'selectable').length} 个确认可选</span><span>{group.classes.filter(item => selectionParticipantCount(item, archive.selection_type_code) != null && Number(item.capacity || 0) > selectionParticipantCount(item, archive.selection_type_code)).length} 个{archive.selection_type_code === '04' ? '当时未超容量' : '未报满'}</span><b>{expanded === group.group_id ? '收起教学班' : '查看教学班'}</b></div>
        {expanded === group.group_id && <div className="jwxk-inline-classes" onClick={event => event.stopPropagation()}>{group.classes.map(course => <article className={`jwxk-inline-class${preview?.class_id === course.class_id ? ' is-previewing' : ''}`} key={course.class_id}>
          <div className="jwxk-inline-class__summary"><strong>{course.teacher || '教师待定'}</strong><span>{course.official_schedule || '时间待定'}</span><small>{courseCampusLabels(course).join('、') || '校区待定'} · {selectionParticipantLabel(course, archive.selection_type_code)} {selectionParticipantCount(course, archive.selection_type_code) ?? '-'} / 容量 {course.capacity ?? '-'}</small></div>
          <Space wrap className="jwxk-inline-class__states">{course.eligibility_status === 'selectable' && <Tag color="success">本轮可选</Tag>}{course.full && <Tag>已满</Tag>}{course.conflict && <Tag color="error">官方冲突</Tag>}</Space>
          <Space className="jwxk-inline-class__actions"><Button size="small" onClick={() => setPreview(previous => previous?.class_id === course.class_id ? null : course)}>{preview?.class_id === course.class_id ? '取消课表预览' : '在课表中预览'}</Button></Space>
        </article>)}<Button className="jwxk-collapse-classes" type="text" onClick={() => setExpanded('')}>收起教学班</Button></div>}
      </Card>)}
      {!visibleGroups.length && <Empty description={scope === 'ALLKC'
        ? '这份历史备份中没有已保存的全校课程查询结果'
        : '当前条件下没有课程'} />}
    </div>
    {groups.length > PAGE_SIZE && <Pagination current={page} pageSize={PAGE_SIZE} total={groups.length} showSizeChanger={false} onChange={setPage} />}
    {filterOpen && <SelectionCatalogFilters
      filters={filters} options={filterOptions} archiveCategory={categoryHasGeneralElectiveField}
      onCancel={() => setFilterOpen(false)}
      onApply={next => { setFilters(next); setPage(1); setFilterOpen(false); }}
    />}
  </main>;
}
