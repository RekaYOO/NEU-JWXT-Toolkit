import React, { forwardRef, useRef } from 'react';
import { DatePicker, TimePicker } from 'antd';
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

export const ClockField = forwardRef(function ClockField(props, ref) {
  return <PickerField picker={TimePicker} ref={ref} format="HH:mm" showNow={false} {...props} />;
});

export function DateRangeFields({ value, onChange, disabled, minDate, maxDate }) {
  const [start, end] = value || [];
  const earliestEnd = start && (!minDate || start.isAfter(minDate, 'day')) ? start : minDate;
  return (
    <FieldGrid className="control-date-range" role="group" aria-label="日期范围（含首尾）">
      <ControlField label="起始日期">
        <CalendarField value={start ?? null} disabled={disabled} minDate={minDate} maxDate={maxDate}
          allowClear={false} onChange={next => next && onChange([next, !end || next.isAfter(end, 'day') ? next : end])} />
      </ControlField>
      <ControlField label="结束日期">
        <CalendarField value={end ?? null} disabled={disabled} minDate={earliestEnd} maxDate={maxDate}
          allowClear={false} onChange={next => next && onChange([start || next, next])} />
      </ControlField>
    </FieldGrid>
  );
}
