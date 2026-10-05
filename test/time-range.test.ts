import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTimeRange } from '../src/ui/time-range.ts';

const local = (hour: number, minute: number, day = 30, month = 8) => new Date(2026, month, day, hour, minute).getTime();

for (const [name, start, end, expected] of [
  ['same AM', local(9, 29), local(9, 51), '9:29–9:51 AM'],
  ['same PM', local(16, 29), local(16, 51), '4:29–4:51 PM'],
  ['same minute', local(16, 29), local(16, 29), '4:29–4:29 PM'],
  ['hour boundary', local(16, 59), local(17, 1), '4:59–5:01 PM'],
  ['noon', local(11, 58), local(12, 4), '11:58 AM–12:04 PM'],
  ['midnight start', local(0, 1), local(0, 4), '12:01–12:04 AM'],
  ['day and month boundary', local(23, 58), local(0, 4, 1, 9), 'Sep 30 · 11:58 PM → Oct 1 · 12:04 AM'],
  ['whole day with same clock time', local(9, 29, 29), local(9, 29), 'Sep 29 · 9:29 AM → Sep 30 · 9:29 AM'],
] as const) {
  test(`settled local time range: ${name}`, () => {
    assert.equal(formatTimeRange(start, end, true), expected);
  });
}

test('History retains both period labels instead of inheriting settled compact grammar', () => {
  assert.equal(formatTimeRange(local(16, 29), local(16, 51)), '4:29 PM–4:51 PM');
});
