import React from 'react';
import { Button, Segmented, Select } from 'antd';
import { DeleteOutlined } from '@ant-design/icons';
import { ControlField, FieldGrid } from './controls/ControlLayout';
import SectionSelect from './controls/SectionSelect';
import { roomWeekdayLabel } from '../utils/roomAvailability';

const days = [7, 1, 2, 3, 4, 5, 6].map(value => ({ value, label: roomWeekdayLabel(value) }));

export default function RoomPeriod({ slot, index, sections, weeks, onChange, onDelete }) {
  const weekChoices = weeks.length ? weeks.map(week => Number(week.number)).filter(number => number > 0 && number <= 30)
    : Array.from({ length: 30 }, (_, position) => position + 1);
  const weekOptions = weekChoices.map(value => ({ label: `第 ${value} 周`, value }));
  const range = (field, label, options) => {
    const start = `${field}_start`;
    const end = `${field}_end`;
    const position = value => options.findIndex(item => item.value === value);
    const unlimited = { value: '', label: '不限' };
    return <>
      <ControlField label={`起始${label}`}><Select showSearch={false} value={slot[start] ?? ''}
        options={[unlimited, ...options]} onChange={value => onChange({ [start]: value || undefined,
          [end]: value && (!slot[end] || position(slot[end]) < position(value)) ? value : slot[end] })} /></ControlField>
      <ControlField label={`结束${label}`}><Select showSearch={false} value={slot[end] ?? ''}
        options={[unlimited, ...options.filter((item, offset) => offset >= position(slot[start]))]}
        onChange={value => onChange({ [end]: value || undefined })} /></ControlField>
    </>;
  };
  return <section className="room-period room-finder-fields" aria-label={`时段 ${index + 2}`}>
    {index >= 0 && <div className="room-finder-row">
      <Segmented aria-label={`时段 ${index + 2} 与前面条件的关系`} value={slot.joiner}
        options={[{ value: 'and', label: '同时满足' }, { value: 'or', label: '或' }]}
        onChange={joiner => onChange({ joiner })} />
      <Button type="text" icon={<DeleteOutlined />} aria-label={`删除时段 ${index + 2}`} onClick={onDelete} />
    </div>}
    <FieldGrid className="room-finder-grid">
      {range('week', '周次', weekOptions)}
      {range('weekday', '星期', days)}
      <ControlField label="开始时间"><SectionSelect showSearch={false} sections={sections} boundary="start"
        value={slot.start_section} onChange={value => onChange({ start_section: value, end_section: Math.max(value, slot.end_section) })} /></ControlField>
      <ControlField label="结束时间"><SectionSelect showSearch={false} sections={sections.filter(section => section.number >= slot.start_section)}
        boundary="end" value={slot.end_section} onChange={end_section => onChange({ end_section })} /></ControlField>
    </FieldGrid>
  </section>;
}
