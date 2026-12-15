import React, { useEffect, useId, useRef, useState } from 'react';
import { Alert, Button, Input, InputNumber, Popover, Progress, Segmented, Select, Switch } from 'antd';
import { CalendarOutlined, EnvironmentOutlined, SearchOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { AdaptiveModal } from './mobile/MobileUX';
import { getOfficialRoomAvailability, getRoomAvailability, getTimetableContext, searchTimetableTargets } from '../services/api';
import { ROOM_FACETS, ROOM_WEEKDAYS, capacityRangeInvalid, exactRoomPeriods, formatRoomFloor, queryRoomPeriods, roomAvailabilityDateSlot,
  roomSlotsForDates, roomUseDates, roomWeekdayLabel, updateRoomFacet } from '../utils/roomAvailability';
import RoomPeriod from './RoomPeriod';
import { resolveTimetableSections } from '../utils/timetableSections';
import { ActionGroup, ControlField, FieldGrid } from './controls/ControlLayout';
import { DateRangeFields, EditableCalendarField } from './controls/DateFields';
import SectionSelect, { sectionTimeLabel } from './controls/SectionSelect';
import './RoomFinder.css';

const canFallback = error => [404, 405, 502, 503, 504].includes(error.response?.status)
  || ['ECONNABORTED', 'ETIMEDOUT', 'ERR_NETWORK'].includes(error.code);

const frequencies = [
  { value: 'once', label: '单次' }, { value: 'daily', label: '每天' },
  { value: 'repeat', label: '每周' }, { value: 'biweekly', label: '每两周' },
  { value: 'range', label: '周次' },
];

const defaultSlot = { start_section: 1, end_section: 2, joiner: 'and' };
const periodLabel = slot => {
  const bounds = (first, last, format) => first && first === last ? format(first)
    : `${first ? format(first) : '不限'}–${last ? format(last) : '不限'}`;
  return [slot.week_start || slot.week_end ? bounds(slot.week_start, slot.week_end, week => `第${week}周`) : '每周',
    slot.weekday_start || slot.weekday_end ? bounds(slot.weekday_start, slot.weekday_end, roomWeekdayLabel) : '每天',
    bounds(slot.start_section, slot.end_section, section => `第${section}节`)].join(' · ');
};

export default function RoomFinder({ open, onClose, today, term, terms, onTermChange, sections, sectionCampus, campuses,
  weeks, facetOptions, facetError, onRetryFacets, onSelect, errorText, unavailable }) {
  const [draft, setDraft] = useState({ mode: 'once', start: null, end: null, weekdays: [], interval: 1,
    startSection: 1, endSection: 2, filters: {}, keyword: '', freeOnly: true, range: defaultSlot, additional: [] });
  const { filters, freeOnly, additional } = draft;
  const rangeMode = draft.mode === 'range';
  const campus = filters.campus || '';
  const capacityError = capacityRangeInvalid(filters) ? '最少人数不能超过最多人数' : '';
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [invalidDates, setInvalidDates] = useState({});
  const controllerRef = useRef(null);
  const formId = `room-finder-${useId().replace(/:/g, '')}`;
  const resultsRef = useRef(null);
  const revealResults = useRef(false);
  const start = draft.start ?? today;
  const end = draft.end ?? start;
  const selectedCampus = campuses.find(item => String(item.code) === campus);
  const teachingPeriods = resolveTimetableSections({
    sections: !campus || sectionCampus === campus || !selectedCampus ? sections : [],
    sectionsByCampus: sectionCampus && sectionCampus !== 'all' ? { [sectionCampus]: sections } : {},
    campusCode: campus,
    campusName: selectedCampus?.name,
    campuses,
  }).filter(section => section.number >= 1 && section.number <= 12);
  const { dates, error: dateError } = !freeOnly || rangeMode ? { dates: [] } : roomUseDates({ ...draft, start, end });
  const invalidDateInput = invalidDates.start || invalidDates.end;
  const markInvalidDate = (field, invalid) => setInvalidDates(previous => ({ ...previous, [field]: invalid }));
  const dateLabel = date => date?.slice(5).replace('-', '/');
  const repeatLabel = draft.mode === 'daily' ? '每天' : draft.interval === 2 ? '每两周' : '每周';
  const selectedDays = ROOM_WEEKDAYS.filter(day => draft.weekdays.includes(day)).map(roomWeekdayLabel).join('、');
  const firstHour = sectionTimeLabel(teachingPeriods.find(section => section.number === draft.startSection), 'start');
  const lastHour = sectionTimeLabel(teachingPeriods.find(section => section.number === draft.endSection), 'end');
  const timeLabel = `第 ${draft.startSection}${draft.startSection === draft.endSection ? '' : `–${draft.endSection}`} 节`;
  const alternative = additional.some(slot => slot.joiner === 'or');
  const lastTeachingDay = (weeks || []).reduce((last, week) => week.end_date > last ? week.end_date : last, '');

  const changeSchedule = value => {
    if (value === 'range') {
      setInvalidDates({});
      const current = roomAvailabilityDateSlot(weeks, start, draft.startSection, draft.endSection);
      change({ mode: value, range: { ...draft.range, ...(current && !draft.range.week_start ? {
        week_start: current.week, week_end: current.week, weekday_start: current.weekday, weekday_end: current.weekday,
        start_section: current.start_section, end_section: current.end_section,
      } : {}) } });
      return;
    }
    const mode = value === 'biweekly' ? 'repeat' : value;
    if ((mode === 'once') !== (draft.mode === 'once')) setInvalidDates({});
    const first = start || today;
    const defaultEnd = mode === 'repeat' && lastTeachingDay > first
      ? lastTeachingDay : dayjs(first).add(mode === 'repeat' ? 14 : 1, 'day').format('YYYY-MM-DD');
    change({ mode, interval: value === 'biweekly' ? 2 : 1, start: first,
      end: mode === 'once' || (draft.mode !== 'once' && end > first) ? end : defaultEnd,
      weekdays: draft.weekdays.length ? draft.weekdays : [dayjs(first).day() || 7] });
  };

  useEffect(() => {
    setResult(null);
    setLoading(false);
    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [term]);
  useEffect(() => {
    if (!revealResults.current || !open || !result || loading) return;
    revealResults.current = false;
    if (window.matchMedia('(max-width: 767px)').matches) {
      resultsRef.current?.scrollIntoView({ block: 'start' });
    }
  }, [loading, open, result]);

  const stop = () => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    setLoading(false);
    setResult(previous => previous && !previous.complete ? { ...previous, paused: true } : previous);
  };

  const change = changes => {
    stop();
    setResult(null);
    setDraft(previous => ({ ...previous, start, end, ...changes }));
  };

  const close = () => {
    revealResults.current = false;
    if (controllerRef.current) stop();
    onClose();
  };

  const search = async (resume = false) => {
    if (!term || unavailable || !dates || (freeOnly && !rangeMode && invalidDateInput) || capacityError || controllerRef.current) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    const { signal } = controller;
    const base = { term_code: term, filters, keyword: draft.keyword.trim() };
    const time = { start_section: draft.startSection, end_section: draft.endSection };
    const searchDates = resume ? result.dates : dates;
    const periods = freeOnly && exactRoomPeriods(searchDates, rangeMode ? draft.range : time, additional, weeks);
    if (!draft.start) setDraft(previous => ({ ...previous, start, end }));
    let progress = {
      items: [], scanned: 0, cursor: 0, candidateTotal: 0, seen: [], dates: searchDates,
      source: !freeOnly ? 'directory' : periods ? 'official' : 'schedule', ...(resume ? result : {}), paused: false, error: '',
    };
    const update = changes => {
      progress = { ...progress, ...changes };
      if (!signal.aborted) setResult(progress);
    };
    setLoading(true);
    update({});
    revealResults.current = !resume;
    try {
      if (progress.source === 'directory') {
        const page = progress.cursor + 1;
        const response = await searchTimetableTargets({ ...base, mode: 'room', page, page_size: 20 });
        const items = [...progress.items, ...response.items];
        const complete = !response.items.length || items.length >= response.total;
        update({ items, cursor: page, candidateTotal: response.total, complete });
        return;
      }
      if (progress.source === 'official' && periods) {
        const official = await queryRoomPeriods(periods, period => getOfficialRoomAvailability({ ...base, ...period }, signal)
          .catch(error => { if (canFallback(error)) return null; throw error; }), signal);
        if (signal.aborted) return;
        if (official.remaining == null) {
          update({ items: official.items, complete: true });
          return;
        }
        update({ source: 'schedule', fallback: true, ...official });
      }
      if (!progress.request) {
        const toSlots = calendar => roomSlotsForDates(calendar || [], searchDates, draft.startSection, draft.endSection);
        let slots = progress.remaining ? [] : rangeMode ? [draft.range] : toSlots(weeks);
        if (!slots) {
          const calendar = await getTimetableContext({ mode: 'personal', term_code: term, target_id: '' }, signal);
          if (signal.aborted) return;
          slots = toSlots(calendar.weeks);
        }
        if (!slots) throw new Error('部分日期无法对应所选学期的教学周，请调整日期范围或切换学期。');
        if (slots.length + additional.length > 210) throw new Error('时段过多，请缩短范围。');
        const pending = progress.remaining ? additional.slice(progress.remaining - 1) : [...slots, ...additional];
        update({ request: { ...base, campus_code: filters.campus || 'all', slots: pending } });
      }
      let found = 0;
      while (!signal.aborted && found < 3) {
        const response = await getRoomAvailability({ ...progress.request, cursor: progress.cursor,
          scan_limit: 1, seen_room_ids: progress.seen }, signal);
        if (signal.aborted) return;
        if (!response.complete && !(response.cursor > progress.cursor)) {
          throw new Error('查询进度暂时无法继续，请重试。');
        }
        const unique = new Map(progress.items.map(item => [item.id, item]));
        for (const item of response.items || []) {
          if (!progress.allowed || progress.allowed.has(item.id)) unique.set(item.id, item);
        }
        found += unique.size - progress.items.length;
        update({ items: [...unique.values()], cursor: response.cursor ?? progress.cursor,
          scanned: progress.scanned + (response.scanned || 0), candidateTotal: response.candidate_total ?? progress.candidateTotal,
          seen: [...new Set([...progress.seen, ...(response.scanned_room_ids || [])])], complete: Boolean(response.complete) });
        if (progress.complete) break;
      }
      update({ paused: !progress.complete });
    } catch (error) {
      update({ error: errorText(error, error.message || '空教室查询失败，请重试。'), paused: true });
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        setLoading(false);
      }
    }
  };

  const selectedFrequency = draft.mode === 'repeat' && draft.interval === 2 ? 'biweekly' : draft.mode;
  const changeDates = ([first, last]) => change({ start: first.format('YYYY-MM-DD'), end: last.format('YYYY-MM-DD') });

  return <AdaptiveModal rootClassName="room-finder" viewportAligned open={open} onCancel={close}
    title="查空教室" width={840} footer={(
      <div className="room-finder-submit">
        {capacityError || dateError ? <p role="status">{capacityError || dateError}</p> : dates?.length > 1 && <Popover title="使用日期" trigger="click"
          content={<ul className="room-finder-date-preview" tabIndex={0}>{dates.map(date => (
            <li key={date}>{dateLabel(date)} {roomWeekdayLabel(dayjs(date).day() || 7)}</li>
          ))}</ul>}>
          <Button type="text" icon={<CalendarOutlined />} className="room-finder-plan-button">{dates.length} 个使用日</Button>
        </Popover>}
        <ActionGroup equal align="end">
          {loading ? <Button htmlType="button" onClick={stop}>暂停</Button> : <Button type="primary" htmlType="submit" form={formId}
            icon={<SearchOutlined aria-hidden="true" />} disabled={!term || Boolean(capacityError || dateError) || (freeOnly && !rangeMode && invalidDateInput) || unavailable}>查询</Button>}
        </ActionGroup>
      </div>
    )}>
    <div className="room-finder-layout">
      <form className="room-finder-form" id={formId} onSubmit={event => { event.preventDefault(); search(); }}>
        <section className="room-finder-fields" aria-labelledby="room-finder-time-title">
          <div className="room-finder-row"><h3 id="room-finder-time-title">使用时间</h3>
            <label>只看空闲 <Switch aria-label="只看空闲" checked={freeOnly} onChange={value => {
              setInvalidDates({});
              change({ freeOnly: value });
            }} /></label>
          </div>
          {freeOnly && <>
          <Segmented block aria-label="使用频率" value={selectedFrequency} options={frequencies} onChange={changeSchedule} />
          {rangeMode ? <RoomPeriod slot={draft.range} index={-1} weeks={weeks} sections={teachingPeriods}
            onChange={patch => change({ range: { ...draft.range, ...patch } })} /> : <>
          {draft.mode === 'once' ? <ControlField label="使用日期">
              <EditableCalendarField value={dayjs(start)} calendarLabel="选择使用日期"
                onInvalidChange={invalid => markInvalidDate('start', invalid)} onChange={next => {
                const date = next.format('YYYY-MM-DD');
                change({ start: date, end: end >= date ? end : date });
              }} />
            </ControlField> : <DateRangeFields editable value={[dayjs(start), dayjs(end)]}
              onChange={changeDates} onInvalidChange={markInvalidDate} />}
          {draft.mode === 'repeat' && <fieldset><legend>使用星期</legend><div className="room-finder-days">
            {ROOM_WEEKDAYS.map(day => <Button key={day} aria-label={`星期${roomWeekdayLabel(day).slice(-1)}`} aria-pressed={draft.weekdays.includes(day)}
              onClick={() => change({ weekdays: draft.weekdays.includes(day)
                ? draft.weekdays.filter(item => item !== day) : [...draft.weekdays, day] })}>{roomWeekdayLabel(day).slice(-1)}</Button>)}
          </div></fieldset>}
          <FieldGrid className="room-finder-grid">
            <ControlField label="开始时间">
              <SectionSelect showSearch={false} sections={teachingPeriods} boundary="start" value={draft.startSection} onChange={value => {
                change({ startSection: value, endSection: Math.max(value, draft.endSection) });
              }} />
            </ControlField>
            <ControlField label="结束时间">
              <SectionSelect showSearch={false} sections={teachingPeriods.filter(section => section.number >= draft.startSection)} boundary="end"
                value={draft.endSection} onChange={value => change({ endSection: value })} />
            </ControlField>
          </FieldGrid></>}
          {additional.map((slot, index) => <RoomPeriod key={index} index={index} slot={slot} sections={teachingPeriods} weeks={weeks}
            onChange={patch => change({ additional: additional.map((item, position) => position === index ? { ...item, ...patch } : item) })}
            onDelete={() => change({ additional: additional.filter((item, position) => position !== index) })} />)}
          <Button type="dashed" onClick={() => {
            const current = roomAvailabilityDateSlot(weeks, start, draft.startSection, draft.endSection);
            change({ additional: [...additional, additional.at(-1) || (rangeMode ? draft.range : {
              ...defaultSlot, start_section: draft.startSection, end_section: draft.endSection,
              week_start: current?.week, week_end: current?.week, weekday_start: current?.weekday, weekday_end: current?.weekday,
            })] });
          }}>＋ 添加时段</Button>
          </>}
        </section>
        <section className="room-finder-fields room-finder-location" aria-labelledby="room-finder-location-title">
          <div className="room-finder-row"><h3 id="room-finder-location-title">教室条件</h3>
            <Button type="link" size="small" onClick={() => change({ filters: {}, keyword: '' })}>清空筛选</Button>
          </div>
          {facetError && <Alert type="warning" message={facetError}
            action={<Button onClick={onRetryFacets} disabled={unavailable}>重载分类</Button>} />}
          <FieldGrid className="room-finder-grid">
            {ROOM_FACETS.map(([key, label]) => {
              const options = facetOptions(key, filters);
              if (!options.length && !filters[key] && !['campus', 'building'].includes(key)) return null;
              return <ControlField key={key} label={label}>
                <Select showSearch={false} value={filters[key] || ''} options={[{ value: '', label: `不限${label}` }, ...options]}
                  onChange={value => change({ filters: updateRoomFacet(filters, key, value, facetOptions) })} />
              </ControlField>;
            })}
            <ControlField label="排课状态">
              <Select showSearch={false} value={filters.has_schedule || ''} options={[{ value: '', label: '不限' },
                { value: 'yes', label: '已有排课' }, { value: 'no', label: '尚无排课' }]}
                onChange={value => change({ filters: updateRoomFacet(filters, 'has_schedule', value, facetOptions) })} />
            </ControlField>
          </FieldGrid>
          <FieldGrid className="room-finder-grid">
            {['min_capacity', 'max_capacity'].map((key, index) => <ControlField key={key} label={index ? '最多人数' : '最少人数'}>
              <InputNumber min={0} max={10000} precision={0} controls={false} inputMode="numeric" placeholder="不限人数"
                status={capacityError ? 'error' : undefined} value={filters[key] ?? null}
                onChange={value => change({ filters: updateRoomFacet(filters, key, value, facetOptions) })} />
            </ControlField>)}
            <ControlField label="教室关键词" wide={terms.length <= 1}>
              <Input type="search" value={draft.keyword} placeholder="名称或代码" onChange={event => change({ keyword: event.target.value })} />
            </ControlField>
            {terms.length > 1 && <ControlField label="教学学期">
              <Select showSearch={false} value={term} options={terms.map(item => ({ value: item.code, label: item.name }))} onChange={value => {
                change({ filters: {}, range: defaultSlot, additional: [] });
                onTermChange(value);
              }} />
            </ControlField>}
          </FieldGrid>
        </section>
      </form>
      <section className={`room-finder-results${result || unavailable ? '' : ' is-preview'}`} ref={resultsRef} aria-labelledby="room-finder-results-title">
        <header>
          <h3 id="room-finder-results-title">{!freeOnly ? '教室目录' : result || unavailable ? '可用教室' : '本次安排'}</h3>
          {result && <strong aria-label="已找到的教室数量">{result.items.length}<small> 间</small></strong>}
        </header>
        <div className="room-finder-status" aria-live="polite">
          {unavailable && <Alert type="info" showIcon message="当前为离线查看，联网后可查询。" />}
          {result && <p>{!freeOnly ? `共 ${result.candidateTotal} 间` : result.source === 'official' ? (loading ? '正在查询教务系统…' : '来源 · 教务空闲教室')
            : `${result.remaining ? '教务已确认部分时段，其余按课表核对' : result.fallback ? '教务查询暂不可用，已改按课表核对' : '按课程表核对'} · 已检查 ${result.scanned}${result.candidateTotal ? ` / ${result.candidateTotal}` : ''} 间`}
          {result.paused && !result.error ? ' · 已暂停' : ''}{result.complete ? ' · 查询完成' : ''}</p>}
          {result?.source === 'schedule' && result.candidateTotal > 0 && <Progress
            aria-label="教室核对进度" percent={Math.min(100, Math.round(result.scanned / result.candidateTotal * 100))}
            status={loading ? 'active' : 'normal'} showInfo={false} strokeColor="var(--color-brand)" />}
          {result?.error && <Alert type="warning" showIcon message={result.error} />}
          {result?.paused && <Button onClick={() => search(true)} disabled={unavailable}>{result.error ? '重试' : '继续查找'}</Button>}
        </div>
        {!result && !unavailable && !freeOnly && <p>按教室条件查找，不限使用时间。</p>}
        {!result && !unavailable && freeOnly && rangeMode && <p>{periodLabel(draft.range)}</p>}
        {!result && !unavailable && dates?.length > 0 && <div className="room-finder-plan">
          <CalendarOutlined aria-hidden="true" />
          <div><strong>{dateLabel(dates[0])}{dates.length > 1 ? `–${dateLabel(dates.at(-1))}` : ''}</strong>
            <p>{timeLabel}{dates.length > 1 ? ` · ${repeatLabel}${draft.mode === 'repeat' ? ` ${selectedDays}` : ''}` : ''}</p>
            {firstHour && lastHour && <p>{firstHour} → {lastHour}</p>}</div>
        </div>}
        {!result && !unavailable && freeOnly && additional.map((slot, index) => <p key={index}>
          {slot.joiner === 'or' ? '或' : '且'} {periodLabel(slot)}
        </p>)}
        {result?.complete && !result.items.length && <div className="room-finder-placeholder"><SearchOutlined aria-hidden="true" />
          <strong>{!freeOnly || alternative ? '没有符合条件的教室' : '没有满足全部时段的教室'}</strong><p>可放宽楼层、教室类型或人数条件。</p></div>}
        {!!result?.items.length && <ul className="room-finder-list">{result.items.map(item => <li key={item.id}>
          <div><strong>{item.name}</strong><p>{[item.details?.campus, item.details?.building, formatRoomFloor(item.details?.floor), item.details?.type]
            .filter(detail => detail && !item.name.includes(detail)).join(' · ') || item.id}</p>
            <small>{[item.details?.capacity && `${item.details.capacity} 人`, freeOnly && (alternative ? '符合组合条件'
              : !additional.length && item.availability?.time ? item.availability.time
              : rangeMode ? '覆盖所选周次' : `覆盖 ${result.dates.length + additional.length} 个时段`)].filter(Boolean).join(' · ')}</small></div>
          <Button type="link" htmlType="button" aria-label={`查看${item.name}课表`} onClick={() => { close(); onSelect(item); }}>查看课表</Button>
        </li>)}</ul>}
        {result?.source === 'directory' && !loading && !result.complete && !result.paused &&
          <Button block onClick={() => search(true)} disabled={unavailable}>加载更多教室</Button>}
        {result?.items.length > 0 && <p className="room-finder-note"><EnvironmentOutlined aria-hidden="true" /> 借用与开放情况请向学校确认。</p>}
      </section>
    </div>
  </AdaptiveModal>;
}
