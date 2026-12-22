import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { findMeetingSlots } from '../src/meetings/slots.js';

// The pure search behind POST /v1/meeting-slots, as the contract of 2026-12-21 states it. Instants
// go in and out as ISO strings with an offset, the second argument is the present as a Date, and the
// result is { exact, slots } with, per slot, start, end, missing, optionalMissing, unknown, chained.

const PARIS = 'Europe/Paris';
const ME = 'p-me';
const ANA = 'p-ana';
const BOB = 'p-bob';
const CAROL = 'p-carol';

// January 2027: Monday the 4th, Friday the 8th, then the weekend, then Monday the 11th. The present
// is the Sunday before, so that nothing is in the past unless a test says so.
const SUNDAY = new Date('2027-01-03T12:00:00+01:00');
const MONDAY = '2027-01-04';
const TUESDAY = '2027-01-05';

interface Busy {
	readonly start: string;
	readonly end: string;
}
interface Person {
	readonly id: string;
	readonly name: string;
	readonly self: boolean;
	readonly busy: readonly Busy[] | null;
}
interface Rules {
	readonly durationMinutes: number;
	readonly dayPart: 'morning' | 'afternoon' | null;
	readonly excludedDays: readonly string[];
	readonly optional: readonly string[];
}
interface Found {
	readonly exact: boolean;
	readonly slots: readonly {
		readonly start: string;
		readonly end: string;
		readonly missing: string[];
		readonly optionalMissing: string[];
		readonly unknown: string[];
		readonly chained: string[];
	}[];
}

const person = (id: string, busy: readonly Busy[] | null = [], self = false): Person => ({
	id,
	name: `Name of ${id}`,
	self,
	busy
});
const me = (busy: readonly Busy[] = []): Person => person(ME, busy, true);
const busy = (start: string, end: string): Busy => ({ start, end });
// Busy from the evening before to the evening after, in Paris winter time: the whole day
const allDay = (day: string): Busy => busy(`${day}T00:00:00+01:00`, `${day}T23:59:00+01:00`);

interface Search {
	readonly people?: readonly Person[];
	readonly period?: { start: string; end: string };
	readonly rules?: Partial<Rules>;
	readonly timeZone?: string;
	readonly now?: Date;
}

function search(options: Search = {}): Found {
	const input = {
		timeZone: options.timeZone ?? PARIS,
		period: options.period ?? { start: MONDAY, end: MONDAY },
		people: options.people ?? [me(), person(ANA), person(BOB)],
		rules: {
			durationMinutes: 60,
			dayPart: null,
			excludedDays: [],
			optional: [],
			...options.rules
		}
	};
	return findMeetingSlots(input, options.now ?? SUNDAY) as Found;
}

// "2027-01-04 09:00": the wall time of an instant in Paris, whatever offset its text carries
const wall = new Intl.DateTimeFormat('sv-SE', {
	timeZone: PARIS,
	year: 'numeric',
	month: '2-digit',
	day: '2-digit',
	hour: '2-digit',
	minute: '2-digit',
	hourCycle: 'h23'
});
const parisTime = (iso: string): string => wall.format(new Date(iso));
const starts = (found: Found): string[] => found.slots.map((slot) => parisTime(slot.start));

describe('the order and the number of the slots', () => {
	it('gives the three earliest when everyone is free, back to back, each as long as asked', () => {
		const found = search({ period: { start: MONDAY, end: '2027-01-08' } });
		expect(found.exact).toBe(true);
		expect(starts(found)).toEqual(['2027-01-04 09:00', '2027-01-04 10:00', '2027-01-04 11:00']);
		for (const slot of found.slots) {
			expect(new Date(slot.end).getTime() - new Date(slot.start).getTime()).toBe(60 * 60_000);
			expect(slot).toMatchObject({ missing: [], optionalMissing: [], unknown: [], chained: [] });
		}
	});

	it('never gives two slots that overlap, even when the later one would start earlier than the first ends', () => {
		const found = search({ rules: { durationMinutes: 90 } });
		expect(starts(found)).toEqual(['2027-01-04 09:00', '2027-01-04 10:30', '2027-01-04 14:00']);
		for (const [i, slot] of found.slots.entries()) {
			const next = found.slots[i + 1];
			if (next !== undefined) {
				expect(new Date(slot.end).getTime()).toBeLessThanOrEqual(new Date(next.start).getTime());
			}
		}
	});

	it('writes the instants with the offset of the time zone asked', () => {
		const found = search();
		expect(found.slots[0]?.start).toMatch(/^2027-01-04T09:00(:00)?(\.000)?\+01:00$/);
		expect(found.slots[0]?.end).toMatch(/^2027-01-04T10:00(:00)?(\.000)?\+01:00$/);
		const tokyo = search({ timeZone: 'Asia/Tokyo' });
		expect(tokyo.slots[0]?.start).toMatch(/^2027-01-04T09:00(:00)?(\.000)?\+09:00$/);
	});

	it('keeps only the slots where nobody who must come is missing, as soon as one exists', () => {
		const found = search({
			period: { start: MONDAY, end: TUESDAY },
			people: [me(), person(ANA, [allDay(MONDAY)]), person(BOB)]
		});
		expect(found.exact).toBe(true);
		expect(starts(found)).toEqual(['2027-01-05 09:00', '2027-01-05 10:00', '2027-01-05 11:00']);
		for (const slot of found.slots) expect(slot.missing).toEqual([]);
	});

	it('says it is not exact and gives the least bad when nobody can have everyone', () => {
		const found = search({
			people: [
				me(),
				person(ANA, [busy(`${MONDAY}T09:00:00+01:00`, `${MONDAY}T12:30:00+01:00`)]),
				person(BOB, [busy(`${MONDAY}T14:00:00+01:00`, `${MONDAY}T18:00:00+01:00`)])
			]
		});
		expect(found.exact).toBe(false);
		expect(starts(found)).toEqual(['2027-01-04 09:00', '2027-01-04 10:00', '2027-01-04 11:00']);
		for (const slot of found.slots) expect(slot.missing).toEqual([ANA]);
	});

	it('prefers fewer absent people to an earlier slot, then a slot where nobody is without a break', () => {
		const found = search({
			people: [
				me(),
				person(ANA, [busy(`${MONDAY}T09:00:00+01:00`, `${MONDAY}T12:30:00+01:00`)]),
				person(BOB, [busy(`${MONDAY}T14:00:00+01:00`, `${MONDAY}T18:00:00+01:00`)]),
				// Busy until ten to ten: 09:00 and 09:30 lose Carol too, 10:00 follows her meeting at once
				person(CAROL, [busy(`${MONDAY}T09:00:00+01:00`, `${MONDAY}T09:50:00+01:00`)])
			]
		});
		expect(found.exact).toBe(false);
		expect(starts(found)).toEqual(['2027-01-04 10:30', '2027-01-04 11:30', '2027-01-04 14:00']);
		expect(found.slots.map((slot) => slot.missing)).toEqual([[ANA], [ANA], [BOB]]);
	});

	it('tells who has no break, busy within 30 minutes before or after the slot', () => {
		const found = search({
			rules: { durationMinutes: 30 },
			people: [
				me(),
				// Free from 09:50 to 10:50: the only slot of 30 minutes is 10:00, 10 minutes after one
				// meeting and 20 before the next
				person(ANA, [
					busy(`${MONDAY}T09:00:00+01:00`, `${MONDAY}T09:50:00+01:00`),
					busy(`${MONDAY}T10:50:00+01:00`, `${MONDAY}T18:00:00+01:00`)
				]),
				person(BOB)
			]
		});
		expect(found.exact).toBe(true);
		expect(starts(found)).toEqual(['2027-01-04 10:00']);
		expect(found.slots[0]?.chained).toEqual([ANA]);
	});

	it('prefers a slot where nobody is without a break to an earlier one', () => {
		const found = search({
			rules: { durationMinutes: 30 },
			people: [
				me(),
				person(ANA),
				person(BOB, [busy(`${MONDAY}T09:10:00+01:00`, `${MONDAY}T09:50:00+01:00`)])
			]
		});
		expect(starts(found)).toEqual(['2027-01-04 10:30', '2027-01-04 11:00', '2027-01-04 11:30']);
	});
});

describe('who has no break, and the present on the half hour', () => {
	const at = (time: string): string => `${MONDAY}T${time}:00+01:00`;

	it('does not count a busy range that ended exactly 30 minutes before the slot', () => {
		const found = search({
			rules: { durationMinutes: 30 },
			people: [me(), person(ANA, [busy(at('09:00'), at('10:00'))]), person(BOB)]
		});
		expect(starts(found)).toEqual(['2027-01-04 10:30', '2027-01-04 11:00', '2027-01-04 11:30']);
		for (const slot of found.slots) expect(slot.chained).toEqual([]);
	});

	it('does not count a busy range that starts exactly 30 minutes after the slot, and counts one that touches it', () => {
		const found = search({
			rules: { durationMinutes: 30 },
			people: [me(), person(ANA, [busy(at('10:30'), at('18:00'))]), person(BOB)]
		});
		expect(found.exact).toBe(true);
		expect(starts(found)).toEqual(['2027-01-04 09:00', '2027-01-04 09:30', '2027-01-04 10:00']);
		expect(found.slots.map((slot) => slot.chained)).toEqual([[], [], [ANA]]);
	});

	it('counts the person who asks, when a busy range touches the slot on both sides', () => {
		const found = search({
			rules: { durationMinutes: 30 },
			people: [
				me([busy(at('09:00'), at('10:00')), busy(at('10:30'), at('18:00'))]),
				person(ANA),
				person(BOB)
			]
		});
		expect(starts(found)).toEqual(['2027-01-04 10:00']);
		expect(found.slots[0]?.chained).toEqual([ME]);
	});

	it('still offers the slot that starts at 10:00 when it is 10:00, and the one at 10:30 at half past', () => {
		const at10 = search({ now: new Date(at('10:00')), rules: { durationMinutes: 30 } });
		expect(starts(at10)).toEqual(['2027-01-04 10:00', '2027-01-04 10:30', '2027-01-04 11:00']);
		const at1030 = search({ now: new Date(at('10:30')), rules: { durationMinutes: 30 } });
		expect(starts(at1030)[0]).toBe('2027-01-04 10:30');
	});

	it('says it is not exact, with no slot, when there is none at all', () => {
		const weekend = search({ period: { start: '2027-01-09', end: '2027-01-10' } });
		expect(weekend.exact).toBe(false);
		expect(weekend.slots).toEqual([]);
		const busyMe = search({ people: [me([allDay(MONDAY)]), person(ANA), person(BOB)] });
		expect(busyMe.exact).toBe(false);
		expect(busyMe.slots).toEqual([]);
	});
});

describe('the people who may be missing, and those whose agenda is not visible', () => {
	it('never makes the search inexact for an absent optional person, and names them', () => {
		const found = search({
			rules: { optional: [BOB] },
			people: [me(), person(ANA), person(BOB, [allDay(MONDAY)])]
		});
		expect(found.exact).toBe(true);
		expect(starts(found)).toEqual(['2027-01-04 09:00', '2027-01-04 10:00', '2027-01-04 11:00']);
		for (const slot of found.slots) {
			expect(slot.missing).toEqual([]);
			expect(slot.optionalMissing).toEqual([BOB]);
		}
	});

	it('prefers a slot where the optional person comes to an earlier one where they do not', () => {
		const found = search({
			rules: { optional: [BOB] },
			// Bob is busy until ten past ten: 10:30 follows his meeting closely, 11:00 does not
			people: [
				me(),
				person(ANA),
				person(BOB, [busy(`${MONDAY}T09:00:00+01:00`, `${MONDAY}T10:10:00+01:00`)])
			]
		});
		expect(starts(found)).toEqual(['2027-01-04 11:00', '2027-01-04 14:00', '2027-01-04 15:00']);
		for (const slot of found.slots) expect(slot.optionalMissing).toEqual([]);
	});

	it('counts a person whose agenda is not visible neither free nor absent, and lists them as unknown', () => {
		const found = search({
			rules: { optional: [ANA] },
			people: [me(), person(ANA, null), person(BOB, null)]
		});
		expect(found.exact).toBe(true);
		expect(found.slots.length).toBe(3);
		for (const slot of found.slots) {
			expect([...slot.unknown].sort()).toEqual([ANA, BOB]);
			expect(slot.missing).toEqual([]);
			expect(slot.optionalMissing).toEqual([]);
			expect(slot.chained).toEqual([]);
		}
	});

	it('never gives a slot where the person who asks is busy, even when it would be the only one', () => {
		const found = search({
			period: { start: MONDAY, end: TUESDAY },
			people: [me([allDay(MONDAY)]), person(ANA), person(BOB)]
		});
		expect(starts(found)).toEqual(['2027-01-05 09:00', '2027-01-05 10:00', '2027-01-05 11:00']);
		const never = search({ people: [me([allDay(MONDAY)]), person(ANA), person(BOB)] });
		expect(never.slots).toEqual([]);
	});
});

describe('the hours that count', () => {
	it('gives nothing in the lunch break from 12:30 to 14:00, and a slot may end at 12:30 or start at 14:00', () => {
		const found = search({
			period: { start: MONDAY, end: TUESDAY },
			rules: { durationMinutes: 90 },
			people: [
				me(),
				person(ANA, [busy(`${MONDAY}T09:00:00+01:00`, `${MONDAY}T12:00:00+01:00`)]),
				person(BOB)
			]
		});
		expect(starts(found)).toEqual(['2027-01-04 14:00', '2027-01-04 15:30', '2027-01-05 09:00']);
		const edge = search({
			rules: { durationMinutes: 30 },
			people: [
				me(),
				person(ANA, [
					busy(`${MONDAY}T09:00:00+01:00`, `${MONDAY}T12:00:00+01:00`),
					busy(`${MONDAY}T14:00:00+01:00`, `${MONDAY}T18:00:00+01:00`)
				]),
				person(BOB)
			]
		});
		expect(starts(edge)).toEqual(['2027-01-04 12:00']);
	});

	it('stays between 9:00 and 18:00, a slot ending at 18:00 being allowed', () => {
		const found = search({
			people: [
				me(),
				person(ANA, [busy(`${MONDAY}T09:00:00+01:00`, `${MONDAY}T17:00:00+01:00`)]),
				person(BOB)
			]
		});
		expect(found.exact).toBe(true);
		expect(starts(found)).toEqual(['2027-01-04 17:00']);
		expect(found.slots[0]?.end).toMatch(/T18:00/);
	});

	it('gives nothing on a Saturday or a Sunday, and goes on to the Monday', () => {
		expect(search({ period: { start: '2027-01-09', end: '2027-01-10' } }).slots).toEqual([]);
		const found = search({
			period: { start: '2027-01-08', end: '2027-01-11' },
			people: [me(), person(ANA, [allDay('2027-01-08')]), person(BOB)]
		});
		expect(starts(found)).toEqual(['2027-01-11 09:00', '2027-01-11 10:00', '2027-01-11 11:00']);
	});

	it('gives nothing in the past, the first slot starting at the next half hour', () => {
		const tenPastTen = new Date(`${MONDAY}T10:10:00+01:00`);
		expect(starts(search({ now: tenPastTen, rules: { durationMinutes: 30 } }))).toEqual([
			'2027-01-04 10:30',
			'2027-01-04 11:00',
			'2027-01-04 11:30'
		]);
	});

	it('goes to the afternoon when the next half hour is in the lunch break, and to the next day once the day is over', () => {
		const twentyToOne = new Date(`${MONDAY}T12:40:00+01:00`);
		expect(starts(search({ now: twentyToOne, rules: { durationMinutes: 30 } }))[0]).toBe(
			'2027-01-04 14:00'
		);
		const evening = new Date(`${MONDAY}T19:00:00+01:00`);
		const found = search({ now: evening, period: { start: MONDAY, end: TUESDAY } });
		expect(starts(found)).toEqual(['2027-01-05 09:00', '2027-01-05 10:00', '2027-01-05 11:00']);
	});

	it('skips the days the period excludes', () => {
		const found = search({
			period: { start: MONDAY, end: '2027-01-06' },
			rules: { excludedDays: [MONDAY, TUESDAY] }
		});
		expect(starts(found)).toEqual(['2027-01-06 09:00', '2027-01-06 10:00', '2027-01-06 11:00']);
	});
});

describe('the part of the day', () => {
	// The organizer busy until then: no slot of the morning is left for anybody
	const meBusyUntil = (time: string) => [
		me([busy(`${MONDAY}T09:00:00+01:00`, `${MONDAY}T${time}:00+01:00`)]),
		person(ANA),
		person(BOB)
	];
	const anaBusyUntil = (time: string) => [
		me(),
		person(ANA, [busy(`${MONDAY}T09:00:00+01:00`, `${MONDAY}T${time}:00+01:00`)]),
		person(BOB)
	];

	it('keeps the mornings to slots that end at 12:00 at the latest', () => {
		const found = search({
			period: { start: MONDAY, end: TUESDAY },
			rules: { dayPart: 'morning', durationMinutes: 90 }
		});
		expect(starts(found)).toEqual(['2027-01-04 09:00', '2027-01-04 10:30', '2027-01-05 09:00']);
		expect(found.slots[1]?.end).toMatch(/T12:00/);
	});

	it('offers 11:30 to 12:00 in the morning, and never 12:00 to 12:30', () => {
		const found = search({
			rules: { dayPart: 'morning', durationMinutes: 30 },
			people: anaBusyUntil('11:30')
		});
		expect(found.exact).toBe(true);
		expect(starts(found)).toEqual(['2027-01-04 11:30']);
		expect(found.slots[0]?.end).toMatch(/T12:00/);
		const noRoom = search({
			rules: { dayPart: 'morning', durationMinutes: 30 },
			people: meBusyUntil('12:00')
		});
		expect(noRoom.slots).toEqual([]);
	});

	it('never offers a morning slot that ends at 12:30, such as 11:30 to 12:30', () => {
		const found = search({
			rules: { dayPart: 'morning', durationMinutes: 60 },
			people: anaBusyUntil('11:00')
		});
		expect(starts(found)).toEqual(['2027-01-04 11:00']);
		const none = search({
			rules: { dayPart: 'morning', durationMinutes: 60 },
			people: meBusyUntil('11:30')
		});
		expect(none.slots).toEqual([]);
	});

	it('still offers 12:00 to 12:30 when no part of the day is asked', () => {
		const found = search({
			rules: { dayPart: null, durationMinutes: 30 },
			people: [
				me(),
				person(ANA, [
					busy(`${MONDAY}T09:00:00+01:00`, `${MONDAY}T12:00:00+01:00`),
					busy(`${MONDAY}T14:00:00+01:00`, `${MONDAY}T18:00:00+01:00`)
				]),
				person(BOB)
			]
		});
		expect(starts(found)).toEqual(['2027-01-04 12:00']);
		expect(found.slots[0]?.end).toMatch(/T12:30/);
	});

	it('keeps the afternoons to slots that start at 14:00 at the earliest', () => {
		const found = search({ rules: { dayPart: 'afternoon', durationMinutes: 30 } });
		expect(starts(found)).toEqual(['2027-01-04 14:00', '2027-01-04 14:30', '2027-01-04 15:00']);
	});
});

describe('the busy ranges as the calendars give them', () => {
	it('reads a range given in another offset as the instant it is', () => {
		// 09:00 to 11:00 in New York is 15:00 to 17:00 in Paris
		const found = search({
			rules: { dayPart: 'afternoon' },
			people: [
				me(),
				person(ANA, [busy(`${MONDAY}T09:00:00-05:00`, `${MONDAY}T11:00:00-05:00`)]),
				person(BOB)
			]
		});
		expect(found.exact).toBe(true);
		expect(starts(found)).toEqual(['2027-01-04 14:00', '2027-01-04 17:00']);
	});

	it('reads a range over midnight on both of its days', () => {
		const overNight = busy('2027-01-04T16:40:00+01:00', '2027-01-05T09:40:00+01:00');
		const monday = search({
			rules: { dayPart: 'afternoon' },
			people: [me(), person(ANA, [overNight]), person(BOB)]
		});
		expect(monday.exact).toBe(true);
		expect(starts(monday)).toEqual(['2027-01-04 14:00', '2027-01-04 15:00']);
		const tuesday = search({
			period: { start: TUESDAY, end: TUESDAY },
			people: [me(), person(ANA, [overNight]), person(BOB)]
		});
		expect(tuesday.exact).toBe(true);
		expect(tuesday.slots.length).toBeGreaterThan(0);
		for (const slot of tuesday.slots) {
			expect(new Date(slot.start).getTime()).toBeGreaterThanOrEqual(
				new Date('2027-01-05T10:00:00+01:00').getTime()
			);
		}
	});
});

describe('the change to summer time in Paris, on the last Sunday of March', () => {
	// Friday 26 March 2027 is at +01:00, Monday 29 March at +02:00: the working day is the same on
	// the wall, an hour earlier in UTC
	const FRIDAY = '2027-03-26';
	const MONDAY_AFTER = '2027-03-29';
	const before = new Date('2027-03-20T12:00:00Z');

	it('keeps 9:00 at 9:00 on the wall, with the offset of its day', () => {
		const friday = search({ now: before, period: { start: FRIDAY, end: FRIDAY } });
		const monday = search({ now: before, period: { start: MONDAY_AFTER, end: MONDAY_AFTER } });
		expect(starts(friday)).toEqual(['2027-03-26 09:00', '2027-03-26 10:00', '2027-03-26 11:00']);
		expect(starts(monday)).toEqual(['2027-03-29 09:00', '2027-03-29 10:00', '2027-03-29 11:00']);
		expect(friday.slots[0]?.start).toMatch(/\+01:00$/);
		expect(monday.slots[0]?.start).toMatch(/\+02:00$/);
		expect(new Date(friday.slots[0]?.start ?? '').toISOString()).toBe('2027-03-26T08:00:00.000Z');
		expect(new Date(monday.slots[0]?.start ?? '').toISOString()).toBe('2027-03-29T07:00:00.000Z');
	});

	it('reads the same busy hour the same way on both sides, the Monday against the Friday', () => {
		// 09:00 to 10:10 on the wall, given in UTC
		const fridayBusy = busy('2027-03-26T08:00:00Z', '2027-03-26T09:10:00Z');
		const mondayBusy = busy('2027-03-29T07:00:00Z', '2027-03-29T08:10:00Z');
		const friday = search({
			now: before,
			period: { start: FRIDAY, end: FRIDAY },
			rules: { durationMinutes: 30 },
			people: [me(), person(ANA, [fridayBusy]), person(BOB)]
		});
		const monday = search({
			now: before,
			period: { start: MONDAY_AFTER, end: MONDAY_AFTER },
			rules: { durationMinutes: 30 },
			people: [me(), person(ANA, [mondayBusy]), person(BOB)]
		});
		expect(starts(friday)).toEqual(['2027-03-26 11:00', '2027-03-26 11:30', '2027-03-26 12:00']);
		expect(starts(monday)).toEqual(['2027-03-29 11:00', '2027-03-29 11:30', '2027-03-29 12:00']);
	});

	it('ends the working day at 18:00 on the wall after the change too', () => {
		const monday = search({
			now: before,
			period: { start: MONDAY_AFTER, end: MONDAY_AFTER },
			people: [
				me(),
				person(ANA, [busy('2027-03-29T09:00:00+02:00', '2027-03-29T17:00:00+02:00')]),
				person(BOB)
			]
		});
		expect(starts(monday)).toEqual(['2027-03-29 17:00']);
		expect(monday.slots[0]?.end).toMatch(/T18:00(:00)?(\.000)?\+02:00$/);
	});
});

describe('the longest meetings, which may run over the lunch break', () => {
	it('puts nothing over the lunch break up to 240 minutes, the longest stretch without it', () => {
		const found = search({ rules: { durationMinutes: 240 } });
		expect(starts(found)).toEqual(['2027-01-04 14:00']);
	});

	it('lets a meeting of more than 240 minutes run over the lunch break, from the first hour of the day', () => {
		const found = search({ rules: { durationMinutes: 241 } });
		expect(starts(found)[0]).toBe('2027-01-04 09:00');
		expect(found.exact).toBe(true);
		expect(
			new Date(found.slots[0]?.end ?? '').getTime() -
				new Date(found.slots[0]?.start ?? '').getTime()
		).toBe(241 * 60_000);
	});

	it('finds a slot of five hours, nine to two, and still none in the afternoon or the morning only', () => {
		const long = search({ rules: { durationMinutes: 300 } });
		expect(starts(long)[0]).toBe('2027-01-04 09:00');
		expect(long.slots[0]?.end).toMatch(/T14:00/);
		expect(search({ rules: { durationMinutes: 300, dayPart: 'morning' } }).slots).toEqual([]);
		expect(search({ rules: { durationMinutes: 300, dayPart: 'afternoon' } }).slots).toEqual([]);
	});
});

describe('a busy range whose end comes before its start', () => {
	it('is ignored, for the people asked and for the person who asks', () => {
		const reversed = busy(`${MONDAY}T12:00:00+01:00`, `${MONDAY}T09:00:00+01:00`);
		const found = search({
			people: [me([reversed]), person(ANA, [reversed]), person(BOB)]
		});
		expect(found.exact).toBe(true);
		expect(starts(found)).toEqual(['2027-01-04 09:00', '2027-01-04 10:00', '2027-01-04 11:00']);
		for (const slot of found.slots) expect(slot).toMatchObject({ missing: [], chained: [] });
	});
});

// The search of a period that ends on the last day the calendar can write used to loop for ever
// on the day after it, and a loop like that blocks its thread: no test timeout, no SIGTERM stops
// it. So it runs in a process of its own that the test kills, whatever happens.
describe('a period on the last day the calendar can write', () => {
	const SLOTS = fileURLToPath(new URL('../src/meetings/slots.ts', import.meta.url));
	// The clock of the search starts once the process has loaded the code: on a loaded machine the
	// start alone may take long, and a loop that never ends is killed a few seconds after it began
	const START_MS = 60_000;
	const SEARCH_MS = 5000;
	const children: ChildProcess[] = [];
	afterEach(() => {
		for (const child of children.splice(0)) child.kill('SIGKILL');
	});

	function searchApart(
		period: { start: string; end: string },
		selfBusy: readonly Busy[]
	): Promise<{ exited: boolean; out: string }> {
		const script = `
			const { findMeetingSlots } = await import(${JSON.stringify(SLOTS)});
			const me = { id: 'me', name: 'Me', self: true, busy: ${JSON.stringify(selfBusy)} };
			const ana = { id: 'ana', name: 'Ana', self: false, busy: [] };
			console.log('ready');
			const found = findMeetingSlots({
				timeZone: 'Europe/Paris',
				period: ${JSON.stringify(period)},
				people: [me, ana],
				rules: { durationMinutes: 60, dayPart: null, excludedDays: [], optional: [] }
			}, new Date('2027-01-03T12:00:00+01:00'));
			console.log(JSON.stringify({ count: found.slots.length }));`;
		const child = spawn(
			process.execPath,
			['--input-type=module', '--import', 'tsx', '-e', script],
			{
				stdio: ['ignore', 'pipe', 'inherit']
			}
		);
		children.push(child);
		let out = '';
		return new Promise((resolve) => {
			const kill = (): void => {
				child.kill('SIGKILL');
				resolve({ exited: false, out });
			};
			let timer = setTimeout(kill, START_MS);
			child.stdout.on('data', (chunk: Buffer) => {
				const text = chunk.toString('utf8');
				if (text.startsWith('ready')) {
					clearTimeout(timer);
					timer = setTimeout(kill, SEARCH_MS);
				}
				out += text.replace(/^ready\n/, '');
			});
			child.on('exit', () => {
				clearTimeout(timer);
				resolve({ exited: true, out });
			});
		});
	}

	it.each<[string, { start: string; end: string }]>([
		['a single day', { start: '9999-12-31', end: '9999-12-31' }],
		['two days', { start: '9999-12-30', end: '9999-12-31' }]
	])('answers, with or without a slot, for %s, instead of looping', async (_, period) => {
		const result = await searchApart(period, []);
		expect(result.exited, 'the search did not return in time and was killed').toBe(true);
		const { count } = JSON.parse(result.out) as { count: number };
		expect(count).toBeLessThanOrEqual(3);
	});

	it('answers when the person who asks is busy for ever, the other way to reach the end', async () => {
		const result = await searchApart({ start: '9999-12-31', end: '9999-12-31' }, [
			busy('2000-01-01T00:00:00Z', '9999-12-31T23:59:00Z')
		]);
		expect(result.exited, 'the search did not return in time and was killed').toBe(true);
		expect(JSON.parse(result.out)).toEqual({ count: 0 });
	});
});
