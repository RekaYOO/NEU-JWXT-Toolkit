import { roomSlotsForDates, roomUseDates } from './roomAvailability';

const weeks = [
  { number: 13, start_date: '2026-11-22', end_date: '2026-11-28' },
  { number: 14, start_date: '2026-11-29', end_date: '2026-12-05' },
  { number: 15, start_date: '2026-12-06', end_date: '2026-12-12' },
  { number: 16, start_date: '2026-12-13', end_date: '2026-12-19' },
];

test('maps a single day only when its teaching week is unambiguous', () => {
  expect(roomSlotsForDates(weeks, ['2026-11-22'], 3, 4)).toEqual([
    { week: 13, weekday: 7, start_section: 3, end_section: 4, joiner: 'and' },
  ]);
  expect(roomSlotsForDates(weeks, ['2026-11-21', '2026-11-22'], 3, 4)).toBeNull();
  expect(roomSlotsForDates([...weeks, { ...weeks[0], number: 12 }], ['2026-11-22'], 3, 4)).toBeNull();
});

test('includes both ends of a daily range without inventing dates across a week boundary', () => {
  const query = roomUseDates({ mode: 'daily', start: '2026-11-28', end: '2026-11-30' });
  expect(query.dates).toEqual(['2026-11-28', '2026-11-29', '2026-11-30']);
  expect(roomSlotsForDates(weeks, query.dates, 3, 4)).toEqual([
    { week_start: 14, week_end: 14, weekday_start: 7, weekday_end: 1, start_section: 3, end_section: 4, joiner: 'and' },
    { week_start: 13, week_end: 13, weekday_start: 6, weekday_end: 6, start_section: 3, end_section: 4, joiner: 'and' },
  ]);
});

test('anchors every two weeks to the first selected date and preserves gaps', () => {
  const query = roomUseDates({ mode: 'repeat', start: '2026-11-28', end: '2026-12-19', weekdays: [3], interval: 2 });
  expect(query.dates).toEqual(['2026-12-02', '2026-12-16']);
  expect(roomSlotsForDates(weeks, query.dates, 1, 2).map(slot => [slot.week_start, slot.week_end, slot.weekday_start, slot.joiner]))
    .toEqual([[14, 14, 3, 'and'], [16, 16, 3, 'and']]);
  expect(roomUseDates({ mode: 'repeat', start: '2026-11-28', end: '2026-11-29', weekdays: [3], interval: 1 }).error).toBeTruthy();
  expect(roomUseDates({ mode: 'daily', start: '2026-02-31', end: '2026-03-10' }).error).toBeTruthy();
});
