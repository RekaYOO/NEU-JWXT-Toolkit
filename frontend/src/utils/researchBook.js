import dayjs from 'dayjs';

export const defaultWeeks = 14;
export const maxWeeks = 104;
export const minSummaryLength = 2500;
export const defaultSummaryTitle = '科研训练学习总结';
export const summaryLength = text => Array.from(text.replace(/[\p{White_Space}\p{Cc}\p{Cf}]/gu, '')).length;
export const timeFields = {
  start_at: '科研训练开始时间', end_at: '科研训练结束时间',
  mentor_start_at: '教师指导开始时间', mentor_end_at: '教师指导结束时间',
};

export const trainingContent = week => week.separate ? week.training_content || '' : week.content;
export const hasText = week => Boolean(week.content || week.training_content);

export function weekRange(anchor, index, weekCount = defaultWeeks) {
  const end = dayjs(anchor);
  const start = end.subtract(end.day() + 7 * (weekCount - 1 - index), 'day');
  return [start.format('YYYY-MM-DD'), start.add(6, 'day').format('YYYY-MM-DD')];
}

export function endOfWeek(date) {
  return weekRange(date, 0, 1)[1];
}

export function teachingEnd(calendar, count) {
  return calendar[count - 1]?.end_date || dayjs(calendar[0].start_date).add(count * 7 - 1, 'day').format('YYYY-MM-DD');
}

function slotTimes(slot, start) {
  const date = dayjs(start).add(slot.day, 'day').format('YYYY-MM-DD');
  return [date + 'T' + slot.start, date + 'T' + slot.end];
}

export function scheduleBook(settings, previous = [], weekCount = settings.weeks?.length ?? defaultWeeks) {
  const weeks = Array.from({ length: weekCount }, (_, index) => {
    const [start] = weekRange(settings.anchor, index, weekCount);
    const week = previous[index];
    if (week?.custom) return week;
    const [start_at, end_at] = slotTimes(settings.training, start);
    const [mentor_start_at, mentor_end_at] = slotTimes(settings.guidance, start);
    const next = { ...week, start_at, end_at, mentor_start_at, mentor_end_at, content: week?.content || '' };
    next.complete = Boolean(week?.complete && Object.keys(timeFields).every(key => week[key] === next[key]));
    return next;
  });
  return { ...settings, anchor: endOfWeek(settings.anchor), weeks };
}

// Changing the length moves week numbers, but entries stay on their original Sundays.
export function resizeBook(book, values, count, locked) {
  const old = book.weeks;
  const first = dayjs(weekRange(values.anchor, 0, count)[0]);
  const offset = count === old.length ? 0 : first.diff(weekRange(book.anchor, 0, old.length)[0], 'week');
  const previous = Array.from({ length: count }, (_, i) => old[i + offset]);
  const next = scheduleBook(values, previous, count);
  // Earlier versions moved the last session up to the selected date. Preserve
  // those timestamps when editing the cover or resizing around the same week.
  const sameSlots = ['training', 'guidance'].every(slot =>
    ['day', 'start', 'end'].every(key => book[slot][key] === values[slot][key]));
  const changed = [];
  for (const [i, week] of old.entries()) {
    const index = i - offset;
    const target = next.weeks[index];
    const label = '第 ' + (i + 1) + ' 周';
    if (!target) {
      if (hasText(week) || week.custom || week.complete || locked[i]) {
        return { error: label + '已有记录或单独排期，请扩大日期范围以保留这一周' };
      }
      continue;
    }
    const [from, to] = weekRange(values.anchor, index, count);
    if (sameSlots && week.start_at.slice(0, 10) >= from && week.start_at.slice(0, 10) <= to) {
      next.weeks[index] = week;
      continue;
    }
    if (week.custom && Object.keys(timeFields).some(key => week[key].slice(0, 10) < from || week[key].slice(0, 10) > to)) {
      return { error: label + '超出新排期，请先恢复统一时段' };
    }
    if (Object.keys(timeFields).some(key => week[key] !== target[key])) {
      if (locked[i]) return { error: label + '已有教务记录，请保留这一周的时间' };
      if (hasText(week)) changed.push(i + 1);
    }
  }
  return { next, changed, offset };
}

export function newBook({ today, defaults }, topic, calendar = []) {
  return scheduleBook({
    ...defaults, title: topic.title || '', mentor: topic.advisor_name || '',
    anchor: calendar.length ? teachingEnd(calendar, defaultWeeks) : today,
    training: { day: 2, start: '14:00', end: '17:00' },
    guidance: { day: 2, start: '14:00', end: '15:00' },
  });
}

export function journalsInWeek(journals, anchor, index, count) {
  const [first, last] = weekRange(anchor, index, count);
  return journals.filter(row => {
    const date = row.start_at?.slice(0, 10);
    return date >= first && date <= last;
  });
}

export function journalMatches(row, week) {
  return row.content?.replace(/\r\n/g, '\n') === trainingContent(week) && Object.keys(timeFields).every(key => {
    const stamp = row[key]?.replace(' ', 'T');
    return stamp === week[key] || stamp === week[key] + ':00' || stamp === week[key] + ':00.000';
  });
}
