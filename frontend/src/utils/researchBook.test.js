import { newBook, resizeBook, scheduleBook, weekRange, journalsInWeek, journalMatches } from './researchBook';

test('uses Sunday boundaries and clamps both final periods to the cutoff', () => {
  expect(weekRange('2026-12-17', 0)).toEqual(['2026-09-13', '2026-09-19']);
  expect(weekRange('2026-12-17', 13)).toEqual(['2026-12-13', '2026-12-17']);
  expect(weekRange('2024-03-02', 13)).toEqual(['2024-02-25', '2024-03-02']);
  expect(weekRange('2026-01-01', 13)).toEqual(['2025-12-28', '2026-01-01']);
  const book = newBook({ today: '2026-12-13' }, {});
  expect(book.weeks).toHaveLength(14);
  expect(book.weeks[13].start_at).toBe('2026-12-13T14:00');
  expect(book.weeks[13].mentor_end_at).toBe('2026-12-13T15:00');
});

test('resizing keeps the original calendar week and prevents losing drafted or linked weeks', () => {
  const book = newBook({ today: '2026-12-17' }, {});
  book.weeks[2] = { ...book.weeks[2], content: '实验记录', custom: true, complete: true };
  const expanded = resizeBook(book, book, 18, []);
  expect(expanded.next.weeks[6]).toEqual(book.weeks[2]);
  expect(resizeBook(book, book, 11, []).error).toMatch('第 3 周');
  expect(resizeBook(book, book, 13, [1]).error).toMatch('第 1 周');
  expect(resizeBook(book, book, 12, []).next.weeks[0]).toEqual(book.weeks[2]);
  const single = resizeBook(newBook({ today: '2026-12-17' }, {}), book, 1, []);
  expect(single.next.weeks).toHaveLength(1);
  expect(single.next.weeks[0].start_at).toBe('2026-12-15T14:00');
});

test('separate form text is preserved through rescheduling and used for official comparison', () => {
  const book = newBook({ today: '2026-12-17' }, {});
  const week = book.weeks[0];
  week.training_content = '教务内容';
  week.separate = true;
  expect(resizeBook(book, book, 13, []).error).toMatch('第 1 周');
  const row = { ...week, content: '教务内容' };
  week.content = '文件正文';
  expect(journalMatches(row, week)).toBe(true);
  expect(journalMatches(row, { ...week, separate: false })).toBe(false);
  expect(resizeBook(book, book, 15, []).next.weeks[1]).toEqual(week);
});

test('rescheduling preserves individual times and independent content', () => {
  const book = newBook({ today: '2026-12-17' }, {});
  book.weeks[0] = { ...book.weeks[0], content: '第一次', custom: true, complete: true };
  book.weeks[1] = { ...book.weeks[1], content: '第二次', complete: true };
  const next = scheduleBook({ ...book, training: { ...book.training, day: 3 } }, book.weeks);
  expect(next.weeks[0]).toEqual(book.weeks[0]);
  expect(next.weeks[1]).toMatchObject({ content: '第二次', complete: false, start_at: '2026-09-23T14:00' });
  const official = { ...next.weeks[1], start_at: '2026-09-23 14:00:00' };
  expect(journalsInWeek([official], book.anchor, 1)).toHaveLength(1);
  expect(journalMatches(official, next.weeks[1])).toBe(true);
  expect(journalMatches(official, next.weeks[0])).toBe(false);
  expect(journalMatches({ ...official, start_at: '2026-09-23 14:00:30' }, next.weeks[1])).toBe(false);
});
