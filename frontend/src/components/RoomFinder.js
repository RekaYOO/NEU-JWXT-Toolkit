import React, { useEffect, useId, useRef, useState } from 'react';
import { Alert, Button, Input, InputNumber, Popover, Progress, Segmented, Select } from 'antd';
import { CalendarOutlined, EnvironmentOutlined, SearchOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { AdaptiveModal } from './mobile/MobileUX';
import { getOfficialRoomAvailability, getRoomAvailability, getTimetableContext } from '../services/api';
import { ROOM_WEEKDAYS, roomSlotsForDates, roomUseDates, roomWeekdayLabel } from '../utils/roomAvailability';
import { resolveTimetableSections } from '../utils/timetableSections';
import { ActionGroup, ControlField, FieldGrid } from './controls/ControlLayout';
import { CalendarField, DateRangeFields } from './controls/DateFields';
import SectionSelect, { sectionTimeLabel } from './controls/SectionSelect';
import './RoomFinder.css';

const canFallback = error => [404, 405, 502, 503, 504].includes(error.response?.status)
  || ['ECONNABORTED', 'ETIMEDOUT', 'ERR_NETWORK'].includes(error.code);

const frequencies = [
  { value: 'once', label: '单次' }, { value: 'daily', label: '每天' },
  { value: 'repeat', label: '每周' }, { value: 'biweekly', label: '每两周' },
];

export default function RoomFinder({ open, onClose, today, term, terms, onTermChange, sections, sectionCampus, campuses,
  weeks, facetOptions, facetError, onRetryFacets, onSelect, errorText, unavailable }) {
  const [draft, setDraft] = useState({ mode: 'once', start: null, end: null, weekdays: [], interval: 1,
    startSection: 1, endSection: 2, capacity: '', campus: '', building: '', keyword: '' });
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const controllerRef = useRef(null);
  const formId = `room-finder-${useId().replace(/:/g, '')}`;
  const resultsRef = useRef(null);
  const revealResults = useRef(false);
  const start = draft.start ?? today;
  const end = draft.end ?? start;
  const selectedCampus = campuses.find(campus => String(campus.code) === draft.campus);
  const teachingPeriods = resolveTimetableSections({
    sections: !draft.campus || sectionCampus === draft.campus || !selectedCampus ? sections : [],
    sectionsByCampus: sectionCampus && sectionCampus !== 'all' ? { [sectionCampus]: sections } : {},
    campusCode: draft.campus,
    campusName: selectedCampus?.name,
    campuses,
  }).filter(section => section.number >= 1 && section.number <= 12);
  const { dates, error: dateError } = roomUseDates({ ...draft, start, end });
  const dateLabel = date => date?.slice(5).replace('-', '/');
  const repeatLabel = draft.mode === 'daily' ? '每天' : draft.interval === 2 ? '每两周' : '每周';
  const selectedDays = ROOM_WEEKDAYS.filter(day => draft.weekdays.includes(day)).map(roomWeekdayLabel).join('、');
  const firstHour = sectionTimeLabel(teachingPeriods.find(section => section.number === draft.startSection), 'start');
  const lastHour = sectionTimeLabel(teachingPeriods.find(section => section.number === draft.endSection), 'end');
  const timeLabel = `第 ${draft.startSection}${draft.startSection === draft.endSection ? '' : `–${draft.endSection}`} 节`;
  const buildingOptions = facetOptions('building', { campus: draft.campus });
  const lastTeachingDay = (weeks || []).reduce((last, week) => week.end_date > last ? week.end_date : last, '');

  const changeSchedule = value => {
    const mode = value === 'biweekly' ? 'repeat' : value;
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
    if (!term || unavailable || !dates || controllerRef.current) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    const { signal } = controller;
    const filters = {};
    if (draft.campus) filters.campus = draft.campus;
    if (draft.building) filters.building = draft.building;
    if (draft.capacity !== '') filters.min_capacity = Number(draft.capacity);
    const base = { term_code: term, filters, keyword: draft.keyword.trim() };
    const time = { start_section: draft.startSection, end_section: draft.endSection };
    const searchDates = resume ? result.dates : dates;
    const singleDate = searchDates.length === 1;
    if (!draft.start) setDraft(previous => ({ ...previous, start, end }));
    let progress = {
      items: [], scanned: 0, cursor: 0, candidateTotal: 0, seen: [], dates: searchDates,
      source: singleDate ? 'official' : 'schedule', ...(resume ? result : {}), paused: false, error: '',
    };
    const update = changes => {
      progress = { ...progress, ...changes };
      if (!signal.aborted) setResult(progress);
    };
    setLoading(true);
    update({});
    revealResults.current = !resume;
    try {
      if (progress.source === 'official') {
        const response = await getOfficialRoomAvailability({ ...base, date: searchDates[0], ...time }, signal)
          .catch(error => { if (canFallback(error)) return { source: 'schedule' }; throw error; });
        if (signal.aborted) return;
        if (response.source === 'official' && Array.isArray(response.items)) {
          update({ items: response.items, complete: true });
          return;
        }
        if (response.source !== 'schedule') throw new Error('空教室响应格式异常，请重试。');
        update({ source: 'schedule' });
      }
      if (!progress.request) {
        const toSlots = calendar => roomSlotsForDates(calendar || [], searchDates, draft.startSection, draft.endSection);
        let slots = toSlots(weeks);
        if (!slots) {
          const calendar = await getTimetableContext({ mode: 'personal', term_code: term, target_id: '' }, signal);
          if (signal.aborted) return;
          slots = toSlots(calendar.weeks);
        }
        if (!slots) throw new Error('部分日期无法对应所选学期的教学周，请调整日期范围或切换学期。');
        update({ request: { ...base, campus_code: filters.campus || 'all', slots } });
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
        for (const item of response.items || []) unique.set(item.id, item);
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
        {dateError ? <p role="status">{dateError}</p> : dates?.length > 1 && <Popover title="使用日期" trigger="click"
          content={<ul className="room-finder-date-preview" tabIndex={0}>{dates.map(date => (
            <li key={date}>{dateLabel(date)} {roomWeekdayLabel(dayjs(date).day() || 7)}</li>
          ))}</ul>}>
          <Button type="text" icon={<CalendarOutlined />} className="room-finder-plan-button">{dates.length} 个使用日</Button>
        </Popover>}
        <ActionGroup equal align="end">
          {loading ? <Button htmlType="button" onClick={stop}>暂停查询</Button> : <Button type="primary" htmlType="submit" form={formId}
            icon={<SearchOutlined aria-hidden="true" />} disabled={!term || Boolean(dateError) || unavailable}>查找教室</Button>}
        </ActionGroup>
      </div>
    )}>
    <div className="room-finder-layout">
      <form className="room-finder-form" id={formId} onSubmit={event => { event.preventDefault(); search(); }}>
        <section className="room-finder-fields" aria-labelledby="room-finder-time-title">
          <h3 id="room-finder-time-title">使用时间</h3>
          <Segmented block aria-label="使用频率" value={selectedFrequency} options={frequencies} onChange={changeSchedule} />
          {draft.mode === 'once' ? <ControlField label="使用日期">
              <CalendarField value={dayjs(start)} allowClear={false} onChange={next => {
                if (!next) return;
                const date = next.format('YYYY-MM-DD');
                change({ start: date, end: end >= date ? end : date });
              }} />
            </ControlField> : <DateRangeFields value={[dayjs(start), dayjs(end)]} onChange={changeDates} />}
          {draft.mode === 'repeat' && <fieldset><legend>使用星期</legend><div className="room-finder-days">
            {ROOM_WEEKDAYS.map(day => <Button key={day} aria-label={`星期${roomWeekdayLabel(day).slice(-1)}`} aria-pressed={draft.weekdays.includes(day)}
              onClick={() => change({ weekdays: draft.weekdays.includes(day)
                ? draft.weekdays.filter(item => item !== day) : [...draft.weekdays, day] })}>{roomWeekdayLabel(day).slice(-1)}</Button>)}
          </div></fieldset>}
          <FieldGrid className="room-finder-grid">
            <ControlField label="开始时间">
              <SectionSelect sections={teachingPeriods} boundary="start" value={draft.startSection} onChange={value => {
                change({ startSection: value, endSection: Math.max(value, draft.endSection) });
              }} />
            </ControlField>
            <ControlField label="结束时间">
              <SectionSelect sections={teachingPeriods.filter(section => section.number >= draft.startSection)} boundary="end"
                value={draft.endSection} onChange={value => change({ endSection: value })} />
            </ControlField>
          </FieldGrid>
        </section>
        <section className="room-finder-fields room-finder-location" aria-labelledby="room-finder-location-title">
          <h3 id="room-finder-location-title">教室条件</h3>
          {facetError && <Alert type="warning" message={facetError}
            action={<Button onClick={onRetryFacets} disabled={unavailable}>重载分类</Button>} />}
          <FieldGrid className="room-finder-grid">
            <ControlField label="校区">
              <Select value={draft.campus} options={[{ value: '', label: '不限校区' }, ...facetOptions('campus', {})]}
                onChange={value => change({ campus: value, building: '' })} />
            </ControlField>
            <ControlField label="教学楼">
              <Select showSearch optionFilterProp="label" value={draft.building}
                options={[{ value: '', label: '不限教学楼' }, ...buildingOptions]} onChange={value => change({ building: value })} />
            </ControlField>
            <ControlField label="最少人数">
              <InputNumber min={1} max={10000} precision={0} controls={false} inputMode="numeric" placeholder="不限人数"
                value={draft.capacity === '' ? null : draft.capacity} onChange={value => change({ capacity: value ?? '' })} />
            </ControlField>
            <ControlField label="教室关键词">
              <Input type="search" value={draft.keyword} placeholder="名称或代码" onChange={event => change({ keyword: event.target.value })} />
            </ControlField>
            {terms.length > 1 && <ControlField label="教学学期" wide>
              <Select value={term} options={terms.map(item => ({ value: item.code, label: item.name }))} onChange={value => {
                change({});
                onTermChange(value);
              }} />
            </ControlField>}
          </FieldGrid>
        </section>
      </form>
      <section className={`room-finder-results${result || unavailable ? '' : ' is-preview'}`} ref={resultsRef} aria-labelledby="room-finder-results-title">
        <header>
          <h3 id="room-finder-results-title">{result || unavailable ? '可用教室' : '本次安排'}</h3>
          {result && <strong aria-label="已找到的教室数量">{result.items.length}<small> 间</small></strong>}
        </header>
        <div className="room-finder-status" aria-live="polite">
          {unavailable && <Alert type="info" showIcon message="当前为离线查看，联网后可查询。" />}
          {result && <p>{result.source === 'official' ? (loading ? '正在查询教务系统…' : '来源 · 教务空闲教室')
            : `${result.dates.length === 1 ? '教务查询暂不可用，已改按课表核对' : '按课程表核对'} · 已检查 ${result.scanned}${result.candidateTotal ? ` / ${result.candidateTotal}` : ''} 间`}
          {result.paused && !result.error ? ' · 已暂停' : ''}{result.complete ? ' · 查询完成' : ''}</p>}
          {result?.source === 'schedule' && result.candidateTotal > 0 && <Progress
            aria-label="教室核对进度" percent={Math.min(100, Math.round(result.scanned / result.candidateTotal * 100))}
            status={loading ? 'active' : 'normal'} showInfo={false} strokeColor="var(--color-brand)" />}
          {result?.error && <Alert type="warning" showIcon message={result.error} />}
          {result?.paused && <Button onClick={() => search(true)} disabled={unavailable}>{result.error ? '重试' : '继续查找'}</Button>}
        </div>
        {!result && !unavailable && dates && <div className="room-finder-plan">
          <CalendarOutlined aria-hidden="true" />
          <div><strong>{dateLabel(dates[0])}{dates.length > 1 ? `–${dateLabel(dates.at(-1))}` : ''}</strong>
            <p>{timeLabel}{dates.length > 1 ? ` · ${repeatLabel}${draft.mode === 'repeat' ? ` ${selectedDays}` : ''}` : ''}</p>
            {firstHour && lastHour && <p>{firstHour} → {lastHour}</p>}</div>
        </div>}
        {result?.complete && !result.items.length && <div className="room-finder-placeholder"><SearchOutlined aria-hidden="true" />
          <strong>没有满足全部时段的教室</strong><p>可缩短日期范围、减少使用日，或放宽校区和人数条件。</p></div>}
        {!!result?.items.length && <ul className="room-finder-list">{result.items.map(item => <li key={item.id}>
          <div><strong>{item.name}</strong><p>{[item.details?.campus, item.details?.building]
            .filter(detail => detail && !item.name.includes(detail)).join(' · ') || item.id}</p>
            <small>{item.details?.capacity ? `${item.details.capacity} 人 · ` : ''}覆盖 {result.dates.length} 个时段</small></div>
          <Button type="link" htmlType="button" aria-label={`查看${item.name}课表`} onClick={() => { close(); onSelect(item); }}>查看课表</Button>
        </li>)}</ul>}
        {result?.items.length > 0 && <p className="room-finder-note"><EnvironmentOutlined aria-hidden="true" /> 借用与开放情况请向学校确认。</p>}
      </section>
    </div>
  </AdaptiveModal>;
}
