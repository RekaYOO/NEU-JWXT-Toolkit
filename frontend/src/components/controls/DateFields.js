import React, { forwardRef, useId, useRef, useState } from 'react';
import { CalendarOutlined } from '@ant-design/icons';
import { Button, DatePicker, Input, Space, TimePicker } from 'antd';
import dayjs from 'dayjs';
import { ControlField, FieldGrid } from './ControlLayout';

const PickerField = forwardRef(function PickerField({ picker: Picker, onOpenChange, onKeyDown, ...props }, ref) {
  const popupOpen = useRef(false);
  return (
    <Picker {...props} ref={ref} onOpenChange={open => {
      popupOpen.current = open;
      onOpenChange?.(open);
    }} onKeyDown={(event, preventDefault) => {
      if (event.key === 'Escape' && (props.open ?? popupOpen.current)) event.stopPropagation();
      onKeyDown?.(event, preventDefault);
    }} />
  );
});

export const CalendarField = forwardRef(function CalendarField(props, ref) {
  return <PickerField picker={DatePicker} ref={ref} format="YYYY-MM-DD" {...props} />;
});

function parseCalendarInput(text) {
  const normalized = text.trim().normalize('NFKC');
  const parts = /^(\d{4})(\d{2})(\d{2})$/.exec(normalized)
    || /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/.exec(normalized);
  if (!parts) return null;
  const [, year, month, day] = parts;
  const formatted = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const value = dayjs(formatted);
  return value.format('YYYY-MM-DD') === formatted ? value : null;
}

export function EditableCalendarField({ id, 'aria-labelledby': labelledBy, calendarLabel, value,
  onChange, onInvalidChange, disabled, minDate, maxDate }) {
  const [text, setText] = useState(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const errorId = useId();
  const calendarButton = useRef(null);

  const accept = next => {
    setText(null);
    setError('');
    onInvalidChange?.(false);
    if (!value?.isSame(next, 'day')) onChange(next);
  };

  const commit = () => {
    if (text === null) return;
    const next = parseCalendarInput(text);
    if (next && (!minDate || !next.isBefore(minDate, 'day')) && (!maxDate || !next.isAfter(maxDate, 'day'))) {
      accept(next);
      return;
    }
    setError(next ? '日期超出可选范围' : '请输入有效日期，如 20260909');
    onInvalidChange?.(true);
  };

  const closeCalendar = () => {
    setOpen(false);
    calendarButton.current?.focus({ preventScroll: true });
  };

  return (
    <div className="control-editable-date" onKeyDown={event => {
      if (event.key !== 'Escape' || !open) return;
      event.stopPropagation();
      closeCalendar();
    }}>
      <Space.Compact block>
        <Input id={id} aria-labelledby={labelledBy} aria-describedby={error ? errorId : undefined}
          aria-invalid={Boolean(error)} status={error ? 'error' : undefined} disabled={disabled}
          inputMode="numeric" placeholder="YYYYMMDD" value={text ?? value?.format('YYYY-MM-DD') ?? ''}
          onFocus={() => setOpen(false)} onChange={event => setText(event.target.value)} onBlur={commit}
          onPressEnter={event => {
            if (event.nativeEvent.isComposing) return;
            event.preventDefault();
            commit();
          }} />
        <Button ref={calendarButton} disabled={disabled} aria-label={calendarLabel} aria-expanded={open}
          icon={<CalendarOutlined aria-hidden="true" />} onClick={() => {
            calendarButton.current?.focus({ preventScroll: true });
            setOpen(!open);
          }} />
      </Space.Compact>
      <CalendarField className="control-editable-date-anchor" aria-hidden="true" tabIndex={-1}
        inputReadOnly allowClear={false} open={open && !disabled} disabled={disabled} value={error ? null : value}
        defaultPickerValue={value}
        minDate={minDate} maxDate={maxDate} onOpenChange={visible => { if (!visible) setOpen(false); }}
        onChange={next => { if (next) accept(next); closeCalendar(); }} />
      {error && <span className="control-editable-date-error" id={errorId} role="status">{error}</span>}
    </div>
  );
}

export const ClockField = forwardRef(function ClockField(props, ref) {
  return <PickerField picker={TimePicker} ref={ref} format="HH:mm" showNow={false} {...props} />;
});

export function DateRangeFields({ value, onChange, disabled, minDate, maxDate, editable = false, onInvalidChange }) {
  const [start, end] = value || [];
  const earliestEnd = start && (!minDate || start.isAfter(minDate, 'day')) ? start : minDate;
  const Calendar = editable ? EditableCalendarField : CalendarField;
  return (
    <FieldGrid className="control-date-range" role="group" aria-label="日期范围（含首尾）">
      <ControlField label="起始日期">
        <Calendar value={start ?? null} disabled={disabled} minDate={minDate} maxDate={maxDate}
          {...(editable && { calendarLabel: '选择起始日期', onInvalidChange: invalid => onInvalidChange?.('start', invalid) })}
          allowClear={false} onChange={next => next && onChange([next, !end || next.isAfter(end, 'day') ? next : end])} />
      </ControlField>
      <ControlField label="结束日期">
        <Calendar value={end ?? null} disabled={disabled} minDate={earliestEnd} maxDate={maxDate}
          {...(editable && { calendarLabel: '选择结束日期', onInvalidChange: invalid => onInvalidChange?.('end', invalid) })}
          allowClear={false} onChange={next => next && onChange([start || next, next])} />
      </ControlField>
    </FieldGrid>
  );
}
