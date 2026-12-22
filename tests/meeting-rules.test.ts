import { describe, expect, it } from 'vitest';

import type {
	LlmClient,
	LlmCompletion,
	LlmMessage,
	LlmToolCall,
	LlmToolDefinition
} from '../src/llm/client.js';
import { meetingSlotsSchema, type MeetingSlotsRequest } from '../src/meetings/request.js';
import { readMeetingRules, readRules, SET_MEETING_RULES } from '../src/meetings/rules.js';
import { findMeetingSlots } from '../src/meetings/slots.js';

// What the code makes of the rules the model read, with no database and no model: readRules is
// given the request and the tool calls, and gives the period and the rules the search runs with.
//
// The days the sentence names reach the code as `onlyDays`, the only days that suit, written
// YYYY-MM-DD. The model computes nothing else: the code turns them into a period and into days to
// leave out (H12 of the notes of 2026-12-21).

const PARIS = 'Europe/Paris';
const ME = 'p0';
const ANA = 'p1';
const BOB = 'p2';

// January 2027, the horizon of 14 days from Monday the 4th, the period of the week of the 4th
const MON = '2027-01-04';
const TUE = '2027-01-05';
const WED = '2027-01-06';
const THU = '2027-01-07';
const FRI = '2027-01-08';
const MON2 = '2027-01-11';
const TUE2 = '2027-01-12';
const WED2 = '2027-01-13';
const THU2 = '2027-01-14';
const FRI2 = '2027-01-15';
const HORIZON = { start: MON, end: '2027-01-17' };
const WEEK = { start: MON, end: '2027-01-10' };
// The Sunday before: nothing of the horizon is in the past
const SUNDAY = new Date('2027-01-03T12:00:00+01:00');

const RULES = {
	durationMinutes: 60,
	dayPart: null as 'morning' | 'afternoon' | null,
	excludedDays: [] as string[],
	optional: [] as string[]
};

function requestOf(overrides: Record<string, unknown> = {}): MeetingSlotsRequest {
	return meetingSlotsSchema.parse({
		message: null,
		timeZone: PARIS,
		horizon: HORIZON,
		period: WEEK,
		people: [
			{ id: ME, name: 'Camille Bernard', self: true, busy: [] },
			{ id: ANA, name: 'Nadia Ferrand', self: false, busy: [] },
			{ id: BOB, name: 'Paul Lemaire', self: false, busy: [] }
		],
		rules: RULES,
		...overrides
	});
}

const calling = (args: Record<string, unknown>): LlmToolCall[] => [
	{
		id: 'call_1',
		type: 'function',
		function: { name: SET_MEETING_RULES, arguments: JSON.stringify(args) }
	}
];

const read = (args: Record<string, unknown>, overrides: Record<string, unknown> = {}) =>
	readRules(requestOf(overrides), calling(args));

// The request of the next sentence: what the harness answered, as Calendar sends it back
function next(request: MeetingSlotsRequest, answer: ReturnType<typeof readRules>) {
	return requestOf({ period: answer.period, rules: answer.rules, people: request.people });
}

const sorted = (days: readonly string[]): string[] => [...days].sort();
const daysOfSlots = (request: MeetingSlotsRequest, answer: ReturnType<typeof readRules>) =>
	[
		...new Set(
			findMeetingSlots(
				{
					timeZone: request.timeZone,
					period: answer.period,
					people: request.people,
					rules: answer.rules
				},
				SUNDAY
			).slots.map((slot) => slot.start.slice(0, 10))
		)
	].sort();
// Slots of 30 minutes, to see as many days as the search can give
const SHORT = { ...RULES, durationMinutes: 30 };
const everyDay = (request: MeetingSlotsRequest, answer: ReturnType<typeof readRules>): string[] => {
	const days = new Set<string>();
	for (let day = answer.period.start; day <= answer.period.end;) {
		const found = findMeetingSlots(
			{
				timeZone: request.timeZone,
				period: { start: day, end: day },
				people: request.people,
				rules: answer.rules
			},
			SUNDAY
		);
		if (found.slots.length > 0) days.add(day);
		day = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
	}
	return [...days].sort();
};

describe('onlyDays: a single day', () => {
	it('searches that day alone, and says it understood', () => {
		const answer = read({ onlyDays: [FRI] });
		expect(answer.understood).toBe(true);
		expect(answer.period).toEqual({ start: FRI, end: FRI });
	});

	it('gives slots on that day only', () => {
		const request = requestOf({ rules: SHORT });
		const answer = readRules(request, calling({ onlyDays: [WED] }));
		expect(daysOfSlots(request, answer)).toEqual([WED]);
	});

	it('drops the earlier exclusion of that day, so that the day can be searched', () => {
		const answer = read({ onlyDays: [FRI] }, { rules: { ...RULES, excludedDays: [FRI] } });
		expect(answer.rules.excludedDays).not.toContain(FRI);
		const request = requestOf({ rules: { ...SHORT, excludedDays: [FRI] } });
		expect(everyDay(request, readRules(request, calling({ onlyDays: [FRI] })))).toEqual([FRI]);
	});

	it('drops the earlier exclusion of the same day of the week in the other week as well', () => {
		const answer = read({ onlyDays: [FRI] }, { rules: { ...RULES, excludedDays: [FRI, FRI2] } });
		expect(answer.rules.excludedDays).not.toContain(FRI);
		expect(answer.rules.excludedDays).not.toContain(FRI2);
	});

	it('keeps the other rules as they were', () => {
		const answer = read(
			{ onlyDays: [FRI] },
			{ rules: { durationMinutes: 45, dayPart: 'afternoon', excludedDays: [], optional: [ANA] } }
		);
		expect(answer.rules).toMatchObject({
			durationMinutes: 45,
			dayPart: 'afternoon',
			optional: [ANA]
		});
	});

	it('takes a day of the second week', () => {
		const answer = read({ onlyDays: [THU2] });
		expect(answer.period).toEqual({ start: THU2, end: THU2 });
	});
});

describe('onlyDays: days that follow each other', () => {
	it('searches from the first to the last, whatever the order they are given in', () => {
		const answer = read({ onlyDays: [THU, TUE, WED] });
		expect(answer.understood).toBe(true);
		expect(answer.period).toEqual({ start: TUE, end: THU });
	});

	it('leaves out nothing for that: the days between are all searched', () => {
		const request = requestOf({ rules: SHORT });
		const answer = readRules(request, calling({ onlyDays: [TUE, WED, THU] }));
		expect(answer.rules.excludedDays).toEqual([]);
		expect(everyDay(request, answer)).toEqual([TUE, WED, THU]);
	});

	it('counts a Friday and the Monday after as days that follow, the weekend not being a working day', () => {
		const answer = read({ onlyDays: [FRI, MON2] });
		expect(answer.period).toEqual({ start: FRI, end: MON2 });
		expect(answer.rules.excludedDays).toEqual([]);
	});

	it('drops the earlier exclusions of the same days of the week', () => {
		const answer = read(
			{ onlyDays: [TUE, WED] },
			{ rules: { ...RULES, excludedDays: [TUE, WED, TUE2, WED2] } }
		);
		expect(answer.rules.excludedDays).not.toContain(TUE);
		expect(answer.rules.excludedDays).not.toContain(WED);
		expect(answer.rules.excludedDays).not.toContain(TUE2);
		expect(answer.rules.excludedDays).not.toContain(WED2);
	});

	it('adds the days the same sentence leaves out', () => {
		const answer = read({ onlyDays: [TUE, WED, THU], excludedDays: [WED] });
		expect(answer.period).toEqual({ start: TUE, end: THU });
		expect(answer.rules.excludedDays).toContain(WED);
	});
});

describe('onlyDays: days that do not follow each other', () => {
	// Monday, Wednesday and Friday of both weeks
	const OTHERS = [MON, WED, FRI, MON2, WED2, FRI2];

	it('leaves out, in the whole horizon, the working days of the other days of the week, and them only', () => {
		const answer = read({ onlyDays: [TUE, THU] });
		expect(answer.understood).toBe(true);
		expect(sorted(answer.rules.excludedDays)).toEqual(OTHERS);
	});

	it('keeps the period of the request when it holds every day named', () => {
		const answer = read({ onlyDays: [TUE, THU] });
		expect(answer.period).toEqual(WEEK);
	});

	it('gives slots on the days named and on no other', () => {
		const request = requestOf({ rules: SHORT });
		const answer = readRules(request, calling({ onlyDays: [TUE, THU] }));
		expect(everyDay(request, answer)).toEqual([TUE, THU]);
	});

	it('takes the days of the second week, with the period running from the first to the last', () => {
		const answer = read({ onlyDays: [TUE2, THU2] });
		expect(answer.period).toEqual({ start: TUE2, end: THU2 });
		expect(sorted(answer.rules.excludedDays)).toEqual(OTHERS);
		const request = requestOf({ rules: SHORT });
		expect(everyDay(request, answer)).toEqual([TUE2, THU2]);
	});

	it('takes days of both weeks, with the period running from the first to the last', () => {
		const answer = read({ onlyDays: [THU, TUE2] });
		expect(answer.period).toEqual({ start: THU, end: TUE2 });
	});

	it('replaces the exclusions of earlier sentences instead of adding to them', () => {
		const answer = read(
			{ onlyDays: [TUE, THU] },
			{ rules: { ...RULES, excludedDays: [TUE, THU] } }
		);
		expect(sorted(answer.rules.excludedDays)).toEqual(OTHERS);
		const request = requestOf({ rules: { ...SHORT, excludedDays: [TUE] } });
		expect(everyDay(request, readRules(request, calling({ onlyDays: [TUE, THU] })))).toEqual([
			TUE,
			THU
		]);
	});

	it('takes the period of the sentence when it gives one', () => {
		const period = { start: MON2, end: '2027-01-16' };
		const answer = read({ onlyDays: [TUE2, THU2], period });
		expect(answer.period).toEqual(period);
		expect(sorted(answer.rules.excludedDays)).toEqual(OTHERS);
		const request = requestOf({ rules: SHORT });
		expect(everyDay(request, answer)).toEqual([TUE2, THU2]);
	});

	it('adds the days the same sentence leaves out to those of the days of the week', () => {
		const answer = read({ onlyDays: [TUE, THU], excludedDays: [THU] });
		expect(sorted(answer.rules.excludedDays)).toEqual(sorted([...OTHERS, THU]));
		const request = requestOf({ rules: SHORT });
		expect(
			everyDay(request, readRules(request, calling({ onlyDays: [TUE, THU], excludedDays: [THU] })))
		).toEqual([TUE]);
	});

	it('keeps the other rules of the sentence beside the days', () => {
		const answer = read({
			onlyDays: [TUE, THU],
			durationMinutes: 30,
			dayPart: 'morning',
			optional: [BOB]
		});
		expect(answer.rules).toMatchObject({
			durationMinutes: 30,
			dayPart: 'morning',
			optional: [BOB]
		});
	});
});

describe('onlyDays: days that cannot be used', () => {
	it('ignores the days outside the horizon and what is no day, and keeps the others', () => {
		const answer = read({ onlyDays: ['2026-12-29', '2027-02-02', 'tuesday', '2027-02-30', TUE] });
		expect(answer.understood).toBe(true);
		expect(answer.period).toEqual({ start: TUE, end: TUE });
	});

	it('ignores them as well when the days left are not in a row', () => {
		const answer = read({ onlyDays: ['2027-02-02', TUE, THU] });
		expect(sorted(answer.rules.excludedDays)).toEqual([MON, WED, FRI, MON2, WED2, FRI2]);
	});

	it.each<[string, unknown]>([
		['only days outside the horizon', ['2026-12-29', '2027-02-02']],
		['only things that are no day', ['tuesday', '2027-13-01', 42, null]],
		['an empty list', []],
		['no list', 'tuesday'],
		['a list that is no list', { 0: TUE }]
	])('takes it for no rule at all with %s, and changes nothing', (_, onlyDays) => {
		const answer = read({ onlyDays });
		expect(answer.understood).toBe(false);
		expect(answer.period).toEqual(WEEK);
		expect(answer.rules).toEqual(RULES);
	});

	it('still understands a sentence whose other rules are valid when its days are not', () => {
		const answer = read({ onlyDays: ['2027-02-02'], durationMinutes: 30 });
		expect(answer.understood).toBe(true);
		expect(answer.rules.durationMinutes).toBe(30);
		expect(answer.period).toEqual(WEEK);
		expect(answer.rules.excludedDays).toEqual([]);
	});
});

describe('sentences one after the other, each read with the answer of the one before', () => {
	it('"Tuesday or Thursday", then "Friday instead", then "Tuesday or Friday instead"', () => {
		const first = requestOf({ rules: SHORT });
		const one = readRules(first, calling({ onlyDays: [TUE, THU] }));
		expect(everyDay(first, one)).toEqual([TUE, THU]);

		const second = next(first, one);
		const two = readRules(second, calling({ onlyDays: [FRI] }));
		expect(two.understood).toBe(true);
		expect(everyDay(second, two)).toEqual([FRI]);

		const third = next(second, two);
		const three = readRules(third, calling({ onlyDays: [TUE, FRI] }));
		expect(three.understood).toBe(true);
		expect(everyDay(third, three)).toEqual([TUE, FRI]);
		expect(daysOfSlots(third, three).length).toBeGreaterThan(0);
	});

	it('goes on giving slots when the days asked for come back after being left out', () => {
		const first = requestOf({ rules: SHORT });
		const one = readRules(first, calling({ onlyDays: [TUE, THU] }));
		const second = next(first, one);
		const two = readRules(second, calling({ onlyDays: [FRI] }));
		const third = next(second, two);
		const three = readRules(third, calling({ onlyDays: [TUE, THU] }));
		expect(everyDay(third, three)).toEqual([TUE, THU]);
	});

	it('"not Friday", then "not Monday either": the days to leave out add up', () => {
		const first = requestOf({ period: HORIZON, rules: SHORT });
		const one = readRules(first, calling({ excludedDays: [FRI, FRI2] }));
		expect(sorted(one.rules.excludedDays)).toEqual([FRI, FRI2]);

		const second = next(first, one);
		const two = readRules(second, calling({ excludedDays: [MON, MON2] }));
		expect(sorted(two.rules.excludedDays)).toEqual([MON, FRI, MON2, FRI2]);
		expect(everyDay(second, two)).toEqual([TUE, WED, THU, TUE2, WED2, THU2]);
	});

	it('does not take a sentence of days for one of days to leave out: "not Friday" after "Tuesday or Thursday" keeps both days', () => {
		const first = requestOf({ rules: SHORT });
		const one = readRules(first, calling({ onlyDays: [TUE, THU] }));
		const second = next(first, one);
		const two = readRules(second, calling({ excludedDays: [THU] }));
		expect(everyDay(second, two)).toEqual([TUE]);
	});
});

// A small model gives "Tuesday or Wednesday" in both weeks of the horizon: it means the weekday.
// The days outside the week the user looks at go when the same weekday is named inside it (H16).
describe('the same day of the week given in both weeks', () => {
	const WEEK2 = { start: MON2, end: '2027-01-17' };
	// Monday, Wednesday and Friday of both weeks
	const OTHERS = [MON, WED, FRI, MON2, WED2, FRI2];

	it('searches the week looked at when days that follow each other are given in both weeks', () => {
		const answer = read({ onlyDays: [TUE, WED, TUE2, WED2] });
		expect(answer.period).toEqual({ start: TUE, end: WED });
		expect(answer.rules.excludedDays).toEqual([]);
		const request = requestOf({ rules: SHORT });
		expect(everyDay(request, answer)).toEqual([TUE, WED]);
	});

	it('searches the second week when that is the week looked at', () => {
		const answer = read({ onlyDays: [TUE, WED, TUE2, WED2] }, { period: WEEK2 });
		expect(answer.period).toEqual({ start: TUE2, end: WED2 });
		const request = requestOf({ period: WEEK2, rules: SHORT });
		expect(everyDay(request, answer)).toEqual([TUE2, WED2]);
	});

	it('keeps the period looked at when separate days are given in both weeks', () => {
		const answer = read({ onlyDays: [TUE, THU, TUE2, THU2] });
		expect(answer.period).toEqual(WEEK);
		expect(sorted(answer.rules.excludedDays)).toEqual(OTHERS);
		const request = requestOf({ rules: SHORT });
		expect(everyDay(request, answer)).toEqual([TUE, THU]);
	});

	it('keeps the second week as the period when that is the one looked at', () => {
		const answer = read({ onlyDays: [TUE, THU, TUE2, THU2] }, { period: WEEK2 });
		expect(answer.period).toEqual(WEEK2);
		expect(sorted(answer.rules.excludedDays)).toEqual(OTHERS);
		const request = requestOf({ period: WEEK2, rules: SHORT });
		expect(everyDay(request, answer)).toEqual([TUE2, THU2]);
	});

	it('takes one weekday given in both weeks for that day of the week looked at', () => {
		const first = read({ onlyDays: [FRI, FRI2] });
		expect(first.period).toEqual({ start: FRI, end: FRI });
		const second = read({ onlyDays: [FRI, FRI2] }, { period: WEEK2 });
		expect(second.period).toEqual({ start: FRI2, end: FRI2 });
	});

	it('takes the whole week of a period already narrowed as the one looked at', () => {
		const narrowed = { start: FRI, end: FRI };
		const request = requestOf({ period: narrowed, rules: SHORT });
		const answer = readRules(request, calling({ onlyDays: [TUE, FRI, TUE2, FRI2] }));
		expect(answer.period).toEqual({ start: TUE, end: FRI });
		expect(sorted(answer.rules.excludedDays)).toEqual(sorted([MON, WED, THU, MON2, WED2, THU2]));
		expect(everyDay(request, answer)).toEqual([TUE, FRI]);
	});

	it('takes the period of the sentence for the week looked at when it gives one', () => {
		const answer = read({ onlyDays: [TUE, THU, TUE2, THU2], period: WEEK2 });
		expect(answer.period).toEqual(WEEK2);
		expect(sorted(answer.rules.excludedDays)).toEqual(OTHERS);
		const request = requestOf({ rules: SHORT });
		expect(everyDay(request, answer)).toEqual([TUE2, THU2]);
	});

	it('searches the days of the week of the sentence when they follow each other', () => {
		const answer = read({ onlyDays: [TUE, WED, TUE2, WED2], period: WEEK2 });
		const request = requestOf({ rules: SHORT });
		expect(everyDay(request, answer)).toEqual([TUE2, WED2]);
	});

	it('keeps two different days of the week even when one is in the other week', () => {
		const answer = read({ onlyDays: [THU, MON2] });
		expect(answer.period).toEqual({ start: THU, end: MON2 });
		expect(sorted(answer.rules.excludedDays)).toEqual(sorted([TUE, WED, FRI, TUE2, WED2, FRI2]));
		const request = requestOf({ rules: SHORT });
		expect(everyDay(request, answer)).toEqual([THU, MON2]);
	});

	it('keeps days given only in the other week', () => {
		const answer = read({ onlyDays: [TUE2, THU2] });
		expect(answer.period).toEqual({ start: TUE2, end: THU2 });
		expect(sorted(answer.rules.excludedDays)).toEqual(OTHERS);
		const request = requestOf({ rules: SHORT });
		expect(everyDay(request, answer)).toEqual([TUE2, THU2]);
	});
});

describe('what the model is offered and told about the days', () => {
	const completion: LlmCompletion = {
		content: null,
		reasoning: null,
		toolCalls: [],
		finishReason: 'stop',
		usage: null,
		durationMs: 1
	};

	async function offered(): Promise<{ system: string; tools: readonly LlmToolDefinition[] }> {
		let seen: { messages: readonly LlmMessage[]; tools: readonly LlmToolDefinition[] } | null =
			null;
		const llm: LlmClient = {
			model: 'fake',
			maxTokens: 8192,
			complete: (messages, tools) => {
				seen = { messages, tools };
				return Promise.resolve(completion);
			}
		};
		await readMeetingRules(llm, requestOf(), 'mardi ou jeudi', SUNDAY);
		if (seen === null) throw new Error('the model was not called');
		const { messages, tools } = seen as {
			messages: readonly LlmMessage[];
			tools: readonly LlmToolDefinition[];
		};
		return {
			system: messages
				.filter((m) => m.role === 'system')
				.map((m) => m.content ?? '')
				.join('\n'),
			tools
		};
	}

	it('offers onlyDays in the tool, a list of days', async () => {
		const { tools } = await offered();
		const tool = tools.find((t) => t.function.name === SET_MEETING_RULES);
		const properties = tool?.function.parameters['properties'] as Record<string, unknown>;
		expect(properties).toHaveProperty('onlyDays');
		expect(properties['onlyDays']).toMatchObject({ type: 'array', items: { type: 'string' } });
	});

	it('no longer asks the model to leave out the other days itself', async () => {
		const { system, tools } = await offered();
		const text = [system, ...tools.map((t) => t.function.description)].join(' ');
		const asked = text
			.split(/(?<=[.!?])\s+/)
			.filter((s) => /(leave out|exclude)[^.]*\b(other|remaining|rest)\b/i.test(s))
			.filter((s) => !/\b(not|never|no longer|don't|do not)\b/i.test(s));
		expect(asked).toEqual([]);
	});
});
