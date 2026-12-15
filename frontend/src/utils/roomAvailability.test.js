import { capacityRangeInvalid, exactRoomPeriods, queryRoomPeriods, roomSlotsForDates, roomUseDates, updateRoomFacet } from './roomAvailability';

test('validates a complete classroom capacity range', () => {
  expect(capacityRangeInvalid({ min_capacity: 60, max_capacity: 120 })).toBe(false);
  expect(capacityRangeInvalid({ min_capacity: 120, max_capacity: 60 })).toBe(true);
  expect(capacityRangeInvalid({ min_capacity: 60 })).toBe(false);
});

const weeks = [
  { number: 13, start_date: '2026-11-22', end_date: '2026-11-28' },
  { number: 14, start_date: '2026-11-29', end_date: '2026-12-05' },
  { number: 15, start_date: '2026-12-06', end_date: '2026-12-12' },
  { number: 16, start_date: '2026-12-13', end_date: '2026-12-19' },
];

const sunday = { week_start: 13, week_end: 13, weekday_start: 7, weekday_end: 7,
  start_section: 1, end_section: 2, joiner: 'and' };
const later = { ...sunday, start_section: 3, end_section: 4 };
const official = (...ids) => ({ source: 'official', items: ids.map(id => ({ id })) });

test('changing buildings removes only incompatible dependent filters', () => {
  const filters = { building: 'north', floor: '3.0', room_type: 'lab', max_capacity: 60, has_schedule: 'no' };
  const options = (key, draft) => key === 'room_type' && !draft.floor ? [{ value: 'lab' }] : [];
  expect(updateRoomFacet(filters, 'building', 'south', options)).toEqual({
    building: 'south', room_type: 'lab', max_capacity: 60, has_schedule: 'no',
  });
  expect(updateRoomFacet(filters, 'max_capacity', null, options)).not.toHaveProperty('max_capacity');
});

test('only short, exact and unambiguous groups use official dates', () => {
  expect(exactRoomPeriods([], sunday, [], weeks)[0].date).toBe('2026-11-22');
  expect(exactRoomPeriods([], sunday, [], [...weeks, weeks[0]])).toBeNull();
  expect(exactRoomPeriods([], sunday, [{ ...later, week_end: 14 }], weeks)).toBeNull();
  expect(exactRoomPeriods([], sunday, [later, later, later], weeks)).toBeNull();
  expect(exactRoomPeriods([], sunday, [later, { ...later, joiner: 'or' }], weeks)).toBeNull();
});

test.each([['and', ['b']], ['or', ['a', 'b', 'c']]])('combines official room IDs with %s and queries each period once', async (joiner, ids) => {
  const lookup = jest.fn().mockResolvedValueOnce(official('a', 'b')).mockResolvedValueOnce(official('b', 'c'));
  const slot = { ...later, joiner };
  const periods = exactRoomPeriods(['2026-11-22'], sunday, [slot, slot], weeks);
  const result = await queryRoomPeriods(periods, lookup, new AbortController().signal);
  expect(result.items.map(item => item.id)).toEqual(ids);
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(lookup.mock.calls[0][0]).toEqual({ date: '2026-11-22', start_section: 1, end_section: 2 });
});

test('honors an empty official intersection, partial fallback and cancellation', async () => {
  const periods = exactRoomPeriods([], sunday, [later], weeks);
  const controller = new AbortController();
  const lookup = jest.fn().mockResolvedValueOnce(official());
  expect(await queryRoomPeriods(periods, lookup, controller.signal)).toEqual({ items: [] });
  expect(lookup).toHaveBeenCalledTimes(1);
  lookup.mockResolvedValueOnce(official('a')).mockResolvedValueOnce({ source: 'schedule' });
  expect(await queryRoomPeriods(periods, lookup, controller.signal)).toEqual({ remaining: 1, items: [], allowed: new Set(['a']) });
  lookup.mockResolvedValueOnce(official('a')).mockResolvedValueOnce(null);
  expect(await queryRoomPeriods([periods[0], { ...periods[1], joiner: 'or' }], lookup, controller.signal))
    .toEqual({ remaining: 1, items: [{ id: 'a' }], allowed: null });
  lookup.mockImplementationOnce(() => { controller.abort(); return official('b'); });
  expect(await queryRoomPeriods(periods, lookup, controller.signal)).toBeNull();
  expect(lookup).toHaveBeenCalledTimes(6);
});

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
