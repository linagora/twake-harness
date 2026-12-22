import { dayAfter, daysFrom, instantIn, isoIn, weekdayOf } from '../agent/clock.js';

export interface Busy {
	readonly start: string;
	readonly end: string;
}

export interface Person {
	readonly id: string;
	readonly name: string;
	readonly self: boolean;
	// Null when their agenda is not visible to the person who asks: never counted free or absent
	readonly busy: readonly Busy[] | null;
}

export interface Rules {
	readonly durationMinutes: number;
	readonly dayPart: 'morning' | 'afternoon' | null;
	readonly excludedDays: readonly string[];
	readonly optional: readonly string[];
}

// Days as dateIn writes them, both included
export interface Days {
	readonly start: string;
	readonly end: string;
}

export interface SearchInput {
	readonly timeZone: string;
	readonly period: Days;
	readonly people: readonly Person[];
	readonly rules: Rules;
}

export interface MeetingSlot {
	readonly start: string;
	readonly end: string;
	// Those who must come and are busy, those who may not come and are busy, those whose agenda is
	// unknown, and those who are free but busy within half an hour of the slot
	readonly missing: string[];
	readonly optionalMissing: string[];
	readonly unknown: string[];
	readonly chained: string[];
}

export interface Found {
	// True when nobody who must come is missing from any slot
	readonly exact: boolean;
	readonly slots: readonly MeetingSlot[];
}

const MAX_SLOTS = 3;
const MINUTE_MS = 60_000;
// A slot starts on the hour or the half hour, in working hours, and runs over the lunch break only
// when it is too long for either side of it
const STEP = 30;
const DAY_START = 9 * 60;
const DAY_END = 18 * 60;
// Someone who asks for the morning does not expect noon to half past, though it is before lunch
const NOON = 12 * 60;
const LUNCH_START = 12 * 60 + 30;
const LUNCH_END = 14 * 60;
// The longest stretch of a day without the lunch break, 14:00 to 18:00: a longer meeting has to run
// over it, wherever it starts
const LONGEST_STRETCH = DAY_END - LUNCH_END;
// Busy this close to a slot leaves a person no break
const BREAK_MS = 30 * MINUTE_MS;

interface Span {
	readonly start: number;
	readonly end: number;
}

// A slot whose instants are not yet written: only the ones that are returned are
interface Candidate extends Omit<MeetingSlot, 'start' | 'end'> {
	readonly start: number;
	readonly end: number;
}

// A span that only touches another at a point does not overlap it: a meeting that ends when the
// next starts leaves both free
const overlaps = (spans: readonly Span[], from: number, to: number): boolean =>
	spans.some((span) => span.start < to && span.end > from);

function startsOf(rules: Rules): number[] {
	const { durationMinutes, dayPart } = rules;
	const starts: number[] = [];
	for (let at = DAY_START; at + durationMinutes <= DAY_END; at += STEP) {
		const end = at + durationMinutes;
		const inLunch = durationMinutes <= LONGEST_STRETCH && at < LUNCH_END && end > LUNCH_START;
		const inPart = dayPart === 'morning' ? end <= NOON : dayPart !== 'afternoon' || at >= LUNCH_END;
		if (!inLunch && inPart) starts.push(at);
	}
	return starts;
}

// The slot as everyone sees it, or null when the person who asks is busy
function candidateAt(
	people: readonly { readonly person: Person; readonly spans: readonly Span[] | null }[],
	optional: ReadonlySet<string>,
	start: number,
	end: number
): Candidate | null {
	const slot: Candidate = {
		start,
		end,
		missing: [],
		optionalMissing: [],
		unknown: [],
		chained: []
	};
	for (const { person, spans } of people) {
		if (spans === null) slot.unknown.push(person.id);
		else if (overlaps(spans, start, end)) {
			if (person.self) return null;
			(optional.has(person.id) ? slot.optionalMissing : slot.missing).push(person.id);
		} else if (overlaps(spans, start - BREAK_MS, start) || overlaps(spans, end, end + BREAK_MS)) {
			slot.chained.push(person.id);
		}
	}
	return slot;
}

const rank = ({ missing, optionalMissing, chained }: Candidate): number[] => [
	missing.length,
	optionalMissing.length,
	chained.length
];

function byRank(a: Candidate, b: Candidate): number {
	const [x, y] = [rank(a), rank(b)];
	for (const [i, n] of x.entries()) if (n !== (y[i] ?? 0)) return n - (y[i] ?? 0);
	return a.start - b.start;
}

export const isWorkday = (day: string): boolean => !['saturday', 'sunday'].includes(weekdayOf(day));

// Every slot of the period that the person who asks can attend, from the present on, in the order
// of the days and of the hours
function candidatesOf(input: SearchInput, now: Date): Candidate[] {
	const { timeZone, period, people, rules } = input;
	const optional = new Set(rules.optional);
	const excluded = new Set(rules.excludedDays);
	const read = people.map((person) => ({
		person,
		spans:
			person.busy?.map(({ start, end }) => ({ start: Date.parse(start), end: Date.parse(end) })) ??
			null
	}));
	const starts = startsOf(rules);
	const found: Candidate[] = [];
	// Counted, not compared: the day after the last day the calendar can write is not after it
	const days = daysFrom(period.start, period.end);
	for (let counted = 0, day = period.start; counted <= days; counted += 1, day = dayAfter(day)) {
		if (excluded.has(day) || !isWorkday(day)) continue;
		for (const at of starts) {
			const start = instantIn(day, at, timeZone).getTime();
			if (start < now.getTime()) continue;
			const end = start + rules.durationMinutes * MINUTE_MS;
			const candidate = candidateAt(read, optional, start, end);
			if (candidate !== null) found.push(candidate);
		}
	}
	return found;
}

// The best candidates in order, none overlapping another
function bestOf(pool: Candidate[]): Candidate[] {
	const picked: Candidate[] = [];
	for (const candidate of pool.sort(byRank)) {
		if (picked.length === MAX_SLOTS) break;
		if (picked.every((p) => candidate.end <= p.start || candidate.start >= p.end)) {
			picked.push(candidate);
		}
	}
	return picked;
}

// The three best slots of the period, none overlapping another: where nobody who must come is
// missing when such a slot exists, the least bad otherwise. The earliest start is the present or
// later, so that nothing is proposed in the past.
export function findMeetingSlots(input: SearchInput, now: Date): Found {
	const found = candidatesOf(input, now);
	const exact = found.filter(({ missing }) => missing.length === 0);
	const picked = bestOf(exact.length > 0 ? exact : found);
	return {
		exact: exact.length > 0,
		slots: picked.map(({ start, end, ...who }) => ({
			start: isoIn(new Date(start), input.timeZone),
			end: isoIn(new Date(end), input.timeZone),
			...who
		}))
	};
}
