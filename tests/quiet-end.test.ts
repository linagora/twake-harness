import { describe, expect, it } from 'vitest';

import { isQuietAt, parseQuietHours, quietEndAfter } from '../src/quiet/hours.js';

describe('the end of quiet hours after six whole quiet days', () => {
	const days = 'tuesday wednesday thursday friday saturday sunday';
	const hours = parseQuietHours(`05:45-00:15 ${days}`)!;

	it.each([
		['UTC', '2026-11-02T12:00:00Z', '2026-11-09T00:15:00Z'],
		['Pacific/Chatham', '1900-01-01T00:00:00Z', '1900-01-07T12:00:00Z']
	])('includes the last quarter hour on the next Monday in %s', (zone, start, expected) => {
		const end = quietEndAfter(hours, zone, new Date(start))!;
		expect(end).toEqual(new Date(expected));
		expect(isQuietAt(hours, zone, new Date(end.getTime() - 1))).toBe(true);
		expect(isQuietAt(hours, zone, end)).toBe(false);
	});

	it('keeps the bound at the next Monday midnight when every day is quiet', () => {
		const allWeek = parseQuietHours(`monday ${days}`)!;
		const at = new Date('2026-11-02T12:00:00Z');
		expect(quietEndAfter(allWeek, 'UTC', at)).toEqual(new Date('2026-11-09T00:00:00Z'));
	});

	it('ends at midnight when the range has no morning part', () => {
		const evening = parseQuietHours(`05:45-00:00 ${days}`)!;
		const at = new Date('2026-11-02T12:00:00Z');
		expect(quietEndAfter(evening, 'UTC', at)).toEqual(new Date('2026-11-09T00:00:00Z'));
	});
});
