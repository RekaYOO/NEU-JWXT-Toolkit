import React from 'react';
import { Button, InputNumber, Space, Tooltip } from 'antd';

export const parseRangeFilter = value => {
  try {
    const range = value && JSON.parse(value);
    return range && typeof range === 'object' ? range : {};
  } catch {
    return {};
  }
};

const setRangeFilterValue = (setSelectedKeys, range) => {
  const hasMin = range.min !== undefined && range.min !== null && range.min !== '';
  const hasMax = range.max !== undefined && range.max !== null && range.max !== '';
  setSelectedKeys(hasMin || hasMax ? [JSON.stringify({
    min: hasMin ? range.min : null,
    max: hasMax ? range.max : null,
  })] : []);
};

export const numericRangeFilterDropdown = (minPlaceholder = '最小值', maxPlaceholder = '最大值') => (
  { setSelectedKeys, selectedKeys, confirm, clearFilters }
) => {
  const range = parseRangeFilter(selectedKeys?.[0]);
  return (
    <div style={{ padding: 8 }}>
      <Space direction="vertical">
        <InputNumber
          placeholder={minPlaceholder}
          value={range.min}
          onChange={(value) => setRangeFilterValue(setSelectedKeys, { ...range, min: value })}
          style={{ width: 120 }}
        />
        <InputNumber
          placeholder={maxPlaceholder}
          value={range.max}
          onChange={(value) => setRangeFilterValue(setSelectedKeys, { ...range, max: value })}
          style={{ width: 120 }}
        />
        <Space>
          <Button type="primary" size="small" onClick={() => confirm()}>确定</Button>
          <Button
            size="small"
            onClick={() => clearFilters?.({ confirm: true, closeDropdown: true })}
          >
            重置
          </Button>
        </Space>
      </Space>
    </div>
  );
};

export const inNumericRange = (value, min, max) => {
  if (min == null && max == null) return true;
  if (value == null || value === '' || !Number.isFinite(Number(value))) return false;
  return (min == null || Number(value) >= min) && (max == null || Number(value) <= max);
};

export const matchesNumericRange = (filter, value) => {
  const { min, max } = parseRangeFilter(filter);
  return inNumericRange(value, min, max);
};

const impactHelp = {
  mean_adjust_delta: '这门课相对平均 GPA 的贡献量，正数表示拉高 GPA',
  exclude_delta: '保留这门课相对剔除它的贡献量，正数表示拉高 GPA',
};

export const IMPACT_COLUMN_KEYS = Object.keys(impactHelp);

// 仅显示和范围筛选使用四位小数，避免浮点尾差被显示为负零或落在筛选区间外。
export const displayedImpact = value => Number.isFinite(value) ? Number(value.toFixed(4)) : null;

export const renderGpaImpact = (key, value) => {
  const delta = displayedImpact(value);
  if (delta === null) return '-';
  const sign = delta > 0 ? 'positive' : delta < 0 ? 'negative' : 'zero';
  return (
    <Tooltip title={impactHelp[key]}>
      <span className={`impact-delta impact-${sign}`}>{delta > 0 ? '+' : ''}{delta.toFixed(4)}</span>
    </Tooltip>
  );
};

export const compareGpaImpacts = (left, right, order) => {
  if (left == null) return right == null ? 0 : 1;
  if (right == null) return -1;
  return order === 'descend' ? right - left : left - right;
};

export const gpaImpactColumn = key => ({
  key,
  dataIndex: key,
  // Ant Design 会对降序的比较结果再取反，空值在两种排序中都应排在最后。
  sorter: (a, b, order) => compareGpaImpacts(a[key], b[key], order) * (order === 'descend' ? -1 : 1),
  filterDropdown: numericRangeFilterDropdown(),
  onFilter: (filter, row) => matchesNumericRange(filter, displayedImpact(row[key])),
  render: value => renderGpaImpact(key, value),
});
