import React, { useState } from 'react';
import { Button, Select, Tag } from 'antd';
import { AdaptiveModal } from '../components/mobile/MobileUX';
import { isGeneralElectiveCategory, LAST_SECTION } from '../utils/jwxkSchedule';

export const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const sections = Array.from({ length: LAST_SECTION }, (_, index) => ({
  value: String(index + 1), label: `第${index + 1}节`,
}));
export const FILTER_LABELS = {
  campus: '校区', courseNature: '课程性质', courseCategory: '课程类别',
  generalElectiveCategory: '通识选修课类别', onlineMode: '在线课', department: '开课单位',
  weekday: '星期', examType: '考核方式', creditOrder: '学分排序', startSection: '开始节次', endSection: '结束节次',
};
const special = {
  first_half: '仅前半学期', second_half: '仅后半学期',
  no_first: '不上早八', no_twelfth: '不上晚十', no_experiment: '不上实验',
};
const choices = {
  onlineMode: { online: '在线式', offline: '线下课' },
  creditOrder: { asc: '学分升序', desc: '学分降序' },
  examType: { 考试: '考试', 考查: '考查' },
  weekday: Object.fromEntries(WEEKDAYS.map((day, i) => [i + 1, `周${day}`])),
};
const specialKeys = Object.keys(special);
export const selectedSpecialFilters = filters => specialKeys.filter(key => filters[key]);
export const EMPTY_CATALOG_FILTERS = Object.fromEntries([...Object.keys(FILTER_LABELS), ...specialKeys].map(key => [key, '']));

export function CatalogFilterTags({ filters, onClear, campusLabel }) {
  return Object.entries(filters).filter(([, value]) => value).map(([key, value]) => {
    let text = choices[key]?.[value] || value;
    if (key === 'campus' && campusLabel) text = campusLabel(value);
    if (key === 'startSection' || key === 'endSection') text = `第${value}节`;
    return <Tag key={key} closable onClose={() => onClear(key)}>
      {special[key] || (key === 'creditOrder' ? text : `${FILTER_LABELS[key]} · ${text}`)}
    </Tag>;
  });
}

export default function SelectionCatalogFilters({
  filters, options, onApply, onCancel, defaultCampus = '', online = false, loading, archiveCategory,
}) {
  const [draft, setDraft] = useState(filters);
  const hasSubcategory = category => isGeneralElectiveCategory(category) || archiveCategory?.(category);
  const subcategory = hasSubcategory(draft.courseCategory);
  const change = (key, value = '') => {
    const next = { ...draft, [key]: value };
    if (key === 'courseCategory' && !hasSubcategory(value)) next.generalElectiveCategory = '';
    if (key === 'startSection' && next.endSection && Number(value) > Number(next.endSection)) next.endSection = value;
    if (key === 'first_half') next.second_half = false;
    if (key === 'second_half') next.first_half = false;
    setDraft(next);
  };
  const field = (key, placeholder, items, wide = false) => (
    <label className={wide ? 'jwxk-filter-grid__wide' : undefined}>
      {FILTER_LABELS[key]}
      <Select aria-label={FILTER_LABELS[key]} allowClear value={draft[key] || undefined}
        showSearch={key === 'department' || key === 'generalElectiveCategory'} optionFilterProp="label"
        onChange={value => change(key, value)} placeholder={loading && !items?.length && !choices[key] ? '正在加载' : placeholder}
        options={items || Object.entries(choices[key]).map(([value, label]) => ({ value, label }))} />
    </label>
  );
  const toggle = (key, hint) => (
    <button type="button" aria-pressed={Boolean(draft[key])} onClick={() => change(key, !draft[key])}>
      {special[key]}{hint && <small>{hint}</small>}
    </button>
  );
  return <AdaptiveModal open centered viewportAligned width={520} className="jwxk-catalog-filters"
    title={archiveCategory ? '更多本地筛选' : '课程筛选'} onCancel={onCancel} cancelText="取消"
    okText="应用筛选" onOk={() => onApply(draft)}
    footer={(_, { OkBtn, CancelBtn }) => <>
      <Button type="text" onClick={() => setDraft({ ...EMPTY_CATALOG_FILTERS, campus: defaultCampus })}>重置</Button>
      <CancelBtn /><OkBtn />
    </>}
  >
    <div className="jwxk-filter-grid">
      {field('courseNature', '全部性质', options.course_natures)}
      {field('courseCategory', '全部类别', options.course_categories)}
      {subcategory && field('generalElectiveCategory', '全部通识类别', options.general_elective_categories, !online)}
      {field('department', '全部单位', options.departments, online && !subcategory)}
      {online && field('onlineMode', '不限')}
      {field('weekday', '全部星期')}
      {field('examType', '不限')}
      {field('creditOrder', '默认排序')}
      {field('startSection', '不限', sections)}
      {field('endSection', '不限', sections.slice(Math.max(0, Number(draft.startSection) - 1)))}
    </div>
    <section className="jwxk-special-filter-group" aria-label="特殊筛选">
      <strong>特殊筛选</strong>
      <div>
        {toggle('first_half', '第 9 周及以前结课')}
        {toggle('second_half', '第 9 周及以后开课')}
      </div>
      <div>{toggle('no_first')}{toggle('no_twelfth')}{toggle('no_experiment')}</div>
    </section>
  </AdaptiveModal>;
}
