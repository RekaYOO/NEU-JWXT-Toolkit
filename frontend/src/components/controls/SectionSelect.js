import React from 'react';
import { Select } from 'antd';

const parts = [
  { label: '上午', first: 1, last: 4 },
  { label: '下午', first: 5, last: 8 },
  { label: '晚上', first: 9, last: 12 },
];

const formatTime = (section, boundary) => {
  if (boundary) return section[`${boundary}_time`];
  return section.start_time && section.end_time ? `${section.start_time}–${section.end_time}` : '';
};

export function sectionTimeLabel(section, boundary) {
  const variants = (section?.time_variants || []).filter(variant => formatTime(variant, boundary));
  if (variants.length > 1) {
    return variants.map(variant => `${variant.short_labels.join('/')} ${formatTime(variant, boundary)}`).join(' / ');
  }
  return section ? formatTime(section, boundary) || '' : '';
}

export default function SectionSelect({ sections, boundary, ...props }) {
  const options = parts.map(({ label, first, last }) => ({
    label,
    options: sections.filter(section => section.number >= first && section.number <= last).map(section => {
      const time = sectionTimeLabel(section, boundary);
      const name = `第${section.number}节`;
      return { value: section.number, label: time ? `${time} · ${name}` : name, time, name };
    }),
  })).filter(group => group.options.length);

  return (
    <Select showSearch optionFilterProp="label" options={options} popupMatchSelectWidth={280}
      optionRender={({ data }) => data.time ? (
        <span className="section-select-option"><strong>{data.time}</strong><span>{data.name}</span></span>
      ) : data.name}
      {...props} />
  );
}
