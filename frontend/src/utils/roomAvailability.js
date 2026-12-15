import dayjs from 'dayjs';
import { agendaDateForDay, agendaDayContext } from './timetableAgenda';

export const ROOM_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7];
export const roomWeekdayLabel = day => `周${'一二三四五六日'[day - 1]}`;
export const formatRoomFloor = value => String(value ?? '').trim().replace(/^([+-]?\d+)\.0+(层?)$/, '$1$2');

export const capacityRangeInvalid = filters => (
  Number.isFinite(filters?.min_capacity)
  && Number.isFinite(filters?.max_capacity)
  && filters.min_capacity > filters.max_capacity
);

export const ROOM_FACETS = [
  ['campus', '校区'], ['building', '教学楼'], ['floor', '楼层'], ['room_type', '教室类型'],
  ['department', '管理单位'], ['use_scope', '使用范围'], ['lab_center', '实验中心'],
];

export const updateRoomFacet = (filters, key, value, options) => {
  const next = { ...filters, [key]: value };
  if (value == null || value === '') delete next[key];
  const position = ROOM_FACETS.findIndex(([field]) => field === key);
  if (position >= 0) {
    for (const [field] of ROOM_FACETS.slice(position + 1)) {
      if (next[field] && !options(field, next).some(option => option.value === next[field])) delete next[field];
    }
  }
  return next;
};

export function exactRoomPeriods(dates, first, additional, weeks) {
  if (dates.length > 1 || additional.length > 2 || new Set(additional.map(slot => slot.joiner)).size > 1) return null;
  const periods = [];
  for (const slot of [first, ...additional]) {
    let date = !periods.length && dates[0];
    if (!date) {
      if (!slot.week_start || slot.week_start !== slot.week_end || !slot.weekday_start || slot.weekday_start !== slot.weekday_end) return null;
      date = agendaDateForDay(weeks, slot.week_start, slot.weekday_start);
      if (!date || (dayjs(date).day() || 7) !== slot.weekday_start
        || roomAvailabilityDateSlot(weeks, date, slot.start_section, slot.end_section)?.week !== slot.week_start) return null;
    }
    periods.push({ date, start_section: slot.start_section, end_section: slot.end_section, joiner: slot.joiner });
  }
  return periods;
}

export async function queryRoomPeriods(periods, lookup, signal) {
  let matches;
  const fetched = new Map();
  for (const [index, { joiner, ...period }] of periods.entries()) {
    if (signal.aborted) return null;
    if (matches?.size === 0 && joiner !== 'or') continue;
    const key = JSON.stringify(period);
    if (!fetched.has(key)) {
      const response = await lookup(period);
      if (signal.aborted) return null;
      if (response?.source !== 'official' || !Array.isArray(response.items) || response.items.some(item => !item?.id)) {
        return { remaining: index, items: joiner === 'or' ? [...matches.values()] : [],
          allowed: matches && joiner !== 'or' ? new Set(matches.keys()) : null };
      }
      fetched.set(key, new Map(response.items.map(item => [item.id, item])));
    }
    const current = fetched.get(key);
    if (!matches || joiner === 'or') matches = new Map([...(matches || []), ...current]);
    else for (const id of matches.keys()) if (!current.has(id)) matches.delete(id);
  }
  return { items: [...matches.values()] };
}

export const roomAvailabilityDateSlot = (weeks, date, start, end) => {
  const bounds = weeks.filter(week => week.start_date && week.end_date
    && week.start_date <= date && date <= week.end_date);
  if (bounds.length !== 1) return null;
  const day = agendaDayContext(bounds, date);
  if (!day || !Number.isInteger(day.week) || day.week < 1 || day.week > 30) return null;
  return { week: day.week, weekday: day.day, start_section: start, end_section: end, joiner: 'and' };
};

export function roomUseDates({ mode, start, end, weekdays, interval }) {
  const first = dayjs(start);
  const last = dayjs(mode === 'once' ? start : end);
  if (!start || first.format('YYYY-MM-DD') !== start || !last.isValid()
    || (mode !== 'once' && last.format('YYYY-MM-DD') !== end)) {
    return { error: '请选择有效日期。' };
  }
  const span = last.diff(first, 'day');
  if (span < 0) return { error: '结束日期须在开始日期当天或之后。' };
  if (span >= 210) return { error: '请选择一个学期内的日期范围。' };
  if (mode === 'repeat' && !weekdays.length) return { error: '请至少选择一个使用日。' };

  const firstSunday = first.subtract(first.day(), 'day');
  let anchorWeek;
  const dates = [];
  for (let offset = 0; offset <= span; offset += 1) {
    const date = first.add(offset, 'day');
    if (mode === 'repeat') {
      if (!weekdays.includes(date.day() || 7)) continue;
      const week = Math.floor(date.diff(firstSunday, 'day') / 7);
      anchorWeek ??= week;
      if ((week - anchorWeek) % interval !== 0) continue;
    }
    dates.push(date.format('YYYY-MM-DD'));
  }
  return dates.length ? { dates } : { error: '所选日期范围内没有符合的使用日。' };
}

export function roomSlotsForDates(weeks, dates, start, end) {
  const exact = dates.map(date => roomAvailabilityDateSlot(weeks, date, start, end));
  if (exact.some(slot => !slot)) return null;
  if (exact.length <= 1) return exact;

  const groups = [];
  for (const weekday of [7, ...ROOM_WEEKDAYS.slice(0, 6)]) {
    const days = [...new Set(exact.filter(slot => slot.weekday === weekday).map(slot => slot.week))]
      .sort((left, right) => left - right);
    let range;
    for (const week of days) {
      if (range?.week_end === week - 1) {
        range.week_end = week;
      } else {
        range = { week_start: week, week_end: week, weekday_start: weekday, weekday_end: weekday,
          start_section: start, end_section: end, joiner: 'and' };
        groups.push(range);
      }
    }
  }

  const merged = [];
  for (const range of groups) {
    const adjacent = merged.find(item => item.week_start === range.week_start
      && item.week_end === range.week_end && item.weekday_end % 7 + 1 === range.weekday_start % 7);
    if (adjacent) adjacent.weekday_end = range.weekday_end;
    else merged.push(range);
  }
  return merged;
}
