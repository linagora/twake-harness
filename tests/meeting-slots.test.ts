import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { withPrincipal } from '../src/db/client.js';
import type { LlmClient, LlmCompletion } from '../src/llm/client.js';
import { readMeetingRules } from '../src/meetings/rules.js';
import { meetingSlotsSchema } from '../src/meetings/request.js';
import { startTestHarness, type TestHarness } from './helpers/app.js';
import { namedBy, type ScriptedReply } from './helpers/fake-apisix.js';

// POST /v1/meeting-slots, through the harness as a browser of Twake Calendar reaches it. The need is
// the contract of 2026-12-21: the request holds the busy ranges Calendar read with the user's own
// rights, the model reads only the sentence and the displayed names, and the code finds the slots.
//
// The fake model answers a sentence with ONE tool call named `set_meeting_rules`, whose JSON
// arguments are { durationMinutes?, dayPart?, excludedDays?, optional?, period? }, and with no tool
// call when it understands nothing. The ids in `optional` are those of the request's people.

const CALENDAR = 'twake-calendar';
const ORIGIN = 'https://calendar.example.org';
const ALICE = 'alice@test.local';
const SET_RULES = 'set_meeting_rules';

const ME = 'p-me';
const ANA = 'p-ana';
const BOB = 'p-bob';
const NAMES = ['Clémence Moreau', 'Anaïs Durand', 'Bastien Leroy'];
const SENTENCE = 'plutôt en début de semaine prochaine, ZEPHYR';
// A busy range nobody could guess: it must reach neither the model nor the logs
const BUSY_START = '2031-01-07T13:17:43+01:00';
const BUSY_END = '2031-01-07T14:17:43+01:00';

// Monday 6 January 2031 and the days after it, in Paris, far from any present the suite may have
const HORIZON = { start: '2031-01-06', end: '2031-01-17' };
const PERIOD = { start: '2031-01-06', end: '2031-01-10' };
const RULES = {
	durationMinutes: 30,
	dayPart: null,
	excludedDays: [] as string[],
	optional: [] as string[]
};

function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		message: null,
		timeZone: 'Europe/Paris',
		horizon: HORIZON,
		period: PERIOD,
		people: [
			{ id: ME, name: NAMES[0], self: true, busy: [] },
			{ id: ANA, name: NAMES[1], self: false, busy: [] },
			{ id: BOB, name: NAMES[2], self: false, busy: [{ start: BUSY_START, end: BUSY_END }] }
		],
		rules: RULES,
		...overrides
	};
}

interface Answer {
	understood: boolean;
	period: { start: string; end: string };
	rules: {
		durationMinutes: number;
		dayPart: string | null;
		excludedDays: string[];
		optional: string[];
	};
	exact: boolean;
	slots: { start: string; end: string; missing: string[] }[];
}

const utc = (answer: Answer): string[] =>
	answer.slots.map((slot) => new Date(slot.start).toISOString());

function reads(rules: Record<string, unknown>, usage?: ScriptedReply['usage']): ScriptedReply {
	return {
		toolCalls: [
			{
				id: 'rules_1',
				type: 'function',
				function: { name: SET_RULES, arguments: JSON.stringify(rules) }
			}
		],
		...(usage === undefined ? {} : { usage })
	};
}

describe('POST /v1/meeting-slots', () => {
	let h: TestHarness;
	beforeAll(async () => {
		h = await startTestHarness({
			gateway: true,
			env: {
				AUTH_CLIENT_AUDIENCES: CALENDAR,
				CORS_ALLOWED_ORIGINS: ORIGIN,
				// The strictest level: what the harness keeps for troubleshooting must not hold these texts
				LOG_LEVEL: 'debug',
				// This describe asks far more than the default 10 turns a minute as one owner
				ADMISSION_USER_PER_MINUTE: '1000'
			}
		});
	});
	afterAll(async () => {
		await h.close();
	});

	const modelCalls = () => [...h.apisix.llm.calls, ...h.apisix.llm.sorts, ...h.apisix.llm.checks];
	beforeEach(() => {
		h.apisix.llm.calls.length = 0;
		h.apisix.llm.sorts.length = 0;
		h.apisix.llm.checks.length = 0;
		h.apisix.llm.script = () => ({ content: 'Je ne comprends pas.' });
	});

	async function post(
		payload: unknown,
		token?: string | null
	): Promise<{ status: number; json: unknown }> {
		const bearer = token === undefined ? await h.issuer.mint({ sub: ALICE, aud: CALENDAR }) : token;
		const res = await h.app.inject({
			method: 'POST',
			url: '/v1/meeting-slots',
			headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` },
			payload: payload as Record<string, unknown>
		});
		return { status: res.statusCode, json: res.body.length === 0 ? null : res.json() };
	}
	async function ask(overrides: Record<string, unknown> = {}): Promise<Answer> {
		const res = await post(body(overrides));
		expect(res.status).toBe(200);
		return res.json as Answer;
	}
	const withMessage = { message: SENTENCE };

	describe('who may ask', () => {
		it('refuses a call without a token', async () => {
			expect((await post(body(), null)).status).toBe(401);
			expect(modelCalls()).toHaveLength(0);
		});

		it('refuses a token of another audience', async () => {
			const token = await h.issuer.mint({ sub: ALICE, aud: 'somebody-else' });
			expect((await post(body(), token)).status).toBe(401);
		});

		it('takes the token of a client application, and the one of the harness', async () => {
			expect((await post(body())).status).toBe(200);
			const own = await h.issuer.mint({ sub: ALICE });
			expect((await post(body(), own)).status).toBe(200);
		});

		it('lets the browser of an allowed origin read the refusal', async () => {
			const res = await h.app.inject({
				method: 'POST',
				url: '/v1/meeting-slots',
				headers: { origin: ORIGIN },
				payload: body()
			});
			expect(res.statusCode).toBe(401);
			expect(res.headers['access-control-allow-origin']).toBe(ORIGIN);
		});
	});

	describe('the request', () => {
		const days = (n: number): string => `2031-01-${String(n).padStart(2, '0')}`;
		const person = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
			id,
			name: `Name ${id}`,
			self: false,
			busy: [],
			...over
		});
		const crowd = (n: number): Record<string, unknown>[] => [
			person('self', { self: true }),
			...Array.from({ length: n - 1 }, (_, i) => person(`o${i}`))
		];
		const [self, ana, bob] = [
			{ id: ME, name: NAMES[0], self: true, busy: [] },
			{ id: ANA, name: NAMES[1], self: false, busy: [] },
			{ id: BOB, name: NAMES[2], self: false, busy: [] }
		];

		it.each<[string, Record<string, unknown>]>([
			['a message of 501 characters', { message: 'x'.repeat(501) }],
			['an empty message', { message: '' }],
			['no message field', { message: undefined }],
			['a message that is no text', { message: 42 }],
			['an unknown time zone', { timeZone: 'Mars/Olympus' }],
			['no time zone', { timeZone: undefined }],
			['a horizon of 15 days', { horizon: { start: days(6), end: days(20) } }],
			['a horizon that ends before it starts', { horizon: { start: days(10), end: days(6) } }],
			['a horizon that is no date', { horizon: { start: '6 January', end: days(17) } }],
			['a period before the horizon', { period: { start: '2031-01-05', end: days(8) } }],
			['a period after the horizon', { period: { start: days(10), end: days(18) } }],
			['a period that ends before it starts', { period: { start: days(9), end: days(7) } }],
			['one person alone', { people: [self] }],
			['21 people', { people: crowd(21) }],
			['two people with the same id', { people: [self, ana, { ...bob, id: ANA }] }],
			['two people who are the user', { people: [self, { ...ana, self: true }] }],
			['nobody who is the user', { people: [ana, bob] }],
			['a user whose agenda is not visible', { people: [{ ...self, busy: null }, ana] }],
			['an id of 65 characters', { people: [self, { ...ana, id: 'x'.repeat(65) }] }],
			['an empty id', { people: [self, { ...ana, id: '' }] }],
			['an empty name', { people: [self, { ...ana, name: '' }] }],
			['a name of 101 characters', { people: [self, { ...ana, name: 'x'.repeat(101) }] }],
			[
				'a busy range with no offset',
				{
					people: [
						self,
						{ ...ana, busy: [{ start: '2031-01-07T09:00:00', end: '2031-01-07T10:00:00+01:00' }] }
					]
				}
			],
			[
				'a busy range that is no instant',
				{ people: [self, { ...ana, busy: [{ start: 'noon', end: 'later' }] }] }
			],
			['a person with a field of its own', { people: [self, { ...ana, email: 'ana@test.local' }] }],
			['a duration of 14 minutes', { rules: { ...RULES, durationMinutes: 14 } }],
			['a duration of 481 minutes', { rules: { ...RULES, durationMinutes: 481 } }],
			['a day part that is not one', { rules: { ...RULES, dayPart: 'evening' } }],
			['an excluded day that is no date', { rules: { ...RULES, excludedDays: ['Monday'] } }],
			['an optional person nobody knows', { rules: { ...RULES, optional: ['ghost'] } }],
			['the user as optional', { rules: { ...RULES, optional: [ME] } }],
			['no rules', { rules: undefined }],
			['a rule of its own', { rules: { ...RULES, extra: true } }],
			['a field of its own', { extra: true }]
		])('refuses %s with a 400 and says nothing else', async (_, overrides) => {
			const res = await post(body(overrides));
			expect(res.status).toBe(400);
			expect(res.json).toEqual({ error: 'invalid request' });
			expect(modelCalls()).toHaveLength(0);
		});

		it('accepts an excluded day outside the horizon, and it changes nothing', async () => {
			const plain = await ask();
			const res = await post(body({ rules: { ...RULES, excludedDays: ['2030-12-25'] } }));
			expect(res.status).toBe(200);
			expect(utc(res.json as Answer)).toEqual(utc(plain));
		});

		it('refuses a body that is no object', async () => {
			expect((await post([])).status).toBe(400);
			expect((await post({})).status).toBe(400);
		});

		it('takes the limits themselves: a horizon of 14 days, 20 people, a message of 500 characters', async () => {
			const res = await post(
				body({
					horizon: { start: days(6), end: days(19) },
					people: crowd(20),
					message: 'x'.repeat(500)
				})
			);
			expect(res.status).toBe(200);
		});
	});

	describe('without a message', () => {
		it('answers with the slots of the rules received, and calls no model', async () => {
			const answer = await ask();
			expect(answer).toMatchObject({ understood: true, exact: true, period: PERIOD, rules: RULES });
			expect(utc(answer)).toEqual([
				'2031-01-06T08:00:00.000Z',
				'2031-01-06T08:30:00.000Z',
				'2031-01-06T09:00:00.000Z'
			]);
			expect(answer.slots[0]?.start).toMatch(/\+01:00$/);
			expect(modelCalls()).toHaveLength(0);
		});
	});

	describe('with a message', () => {
		it('lets the model change the duration and the part of the day, and finds the slots with them', async () => {
			h.apisix.llm.script = () => reads({ durationMinutes: 60, dayPart: 'afternoon' });
			const answer = await ask(withMessage);
			expect(answer.understood).toBe(true);
			expect(answer.rules).toEqual({ ...RULES, durationMinutes: 60, dayPart: 'afternoon' });
			expect(utc(answer)).toEqual([
				'2031-01-06T13:00:00.000Z',
				'2031-01-06T14:00:00.000Z',
				'2031-01-06T15:00:00.000Z'
			]);
		});

		it('lets the model replace the period by one inside the horizon', async () => {
			h.apisix.llm.script = () => reads({ period: { start: '2031-01-07', end: '2031-01-07' } });
			const answer = await ask(withMessage);
			expect(answer.period).toEqual({ start: '2031-01-07', end: '2031-01-07' });
			expect(utc(answer)).toEqual([
				'2031-01-07T08:00:00.000Z',
				'2031-01-07T08:30:00.000Z',
				'2031-01-07T09:00:00.000Z'
			]);
		});

		it('adds the excluded days and the optional people it reads to those received', async () => {
			h.apisix.llm.script = () => reads({ excludedDays: ['2031-01-07'], optional: [BOB] });
			const answer = await ask({
				...withMessage,
				rules: { ...RULES, excludedDays: ['2031-01-06'], optional: [ANA] }
			});
			expect([...answer.rules.excludedDays].sort()).toEqual(['2031-01-06', '2031-01-07']);
			expect([...answer.rules.optional].sort()).toEqual([ANA, BOB]);
			expect(utc(answer)[0]).toBe('2031-01-08T08:00:00.000Z');
		});

		it.each<[string, Record<string, unknown>]>([
			['an id nobody knows', { optional: ['ghost'] }],
			['the user as optional', { optional: [ME] }],
			['a day outside the horizon', { excludedDays: ['2030-12-25'] }],
			['a duration under 15 minutes', { durationMinutes: 14 }],
			['a duration over 480 minutes', { durationMinutes: 481 }],
			['a period outside the horizon', { period: { start: '2031-02-03', end: '2031-02-04' } }],
			['a reversed period', { period: { start: '2031-01-09', end: '2031-01-07' } }]
		])('ignores %s in what the model reads, and says it understood nothing', async (_, invalid) => {
			h.apisix.llm.script = () => reads(invalid);
			const answer = await ask({ ...withMessage, rules: { ...RULES, optional: [ANA] } });
			expect(answer.rules).toEqual({ ...RULES, optional: [ANA] });
			expect(answer.period).toEqual(PERIOD);
			expect(answer.understood).toBe(false);
		});

		it('says it understood nothing, keeps the rules and answers 200, when the arguments are not JSON', async () => {
			h.apisix.llm.script = () => ({
				toolCalls: [
					{
						id: 'rules_1',
						type: 'function',
						function: { name: SET_RULES, arguments: '{"durationMinutes": 60, "dayP' }
					}
				]
			});
			const answer = await ask(withMessage);
			expect(answer.understood).toBe(false);
			expect(answer.rules).toEqual(RULES);
			expect(answer.period).toEqual(PERIOD);
			expect(answer.slots).toHaveLength(3);
		});

		it('keeps what the model read well when it read something else wrongly', async () => {
			h.apisix.llm.script = () => reads({ optional: ['ghost', BOB], dayPart: 'morning' });
			const answer = await ask(withMessage);
			expect(answer.understood).toBe(true);
			expect(answer.rules).toEqual({ ...RULES, optional: [BOB], dayPart: 'morning' });
		});

		it('says it did not understand, keeps the rules and still gives slots, when the model reads no rule', async () => {
			const answer = await ask(withMessage);
			expect(answer.understood).toBe(false);
			expect(answer.rules).toEqual(RULES);
			expect(answer.period).toEqual(PERIOD);
			expect(answer.slots).toHaveLength(3);
			expect(modelCalls()).toHaveLength(1);
		});

		it('answers 503 model unavailable when the model fails', async () => {
			h.apisix.llm.script = () => ({ failWith: 500 });
			const res = await post(body(withMessage));
			expect(res.status).toBe(503);
			expect(res.json).toEqual({ error: 'model unavailable' });
		});
	});

	describe('what the model is told and what the call is counted as', () => {
		it('sends the model the names and the message, and no busy range', async () => {
			h.apisix.llm.script = () => reads({ durationMinutes: 45 });
			await ask(withMessage);
			expect(h.apisix.llm.calls).toHaveLength(1);
			const sent = JSON.stringify(h.apisix.llm.calls[0]?.request.messages);
			expect(sent).toContain(SENTENCE);
			for (const name of NAMES) expect(sent).toContain(name);
			expect(sent).not.toContain('13:17:43');
			expect(sent).not.toContain('2031-01-07T13');
			expect(sent).not.toContain(BUSY_END);
		});

		it('attributes the call to the user, as harness.meeting-slots started by them, through the gateway', async () => {
			h.apisix.llm.script = () => reads({ durationMinutes: 45 });
			await ask(withMessage);
			const calls = modelCalls();
			expect(calls).toHaveLength(1);
			expect(namedBy(calls[0] as never)).toEqual({
				user: `email:${ALICE}`,
				serviceDetail: 'harness.meeting-slots',
				initiator: 'user'
			});
			expect(calls[0]?.via).toBe('ai-gateway');
		});

		it("counts the tokens of the call in the owner's day", async () => {
			const spent = async (): Promise<number> => {
				const rows = await withPrincipal(
					h.db,
					{ id: ALICE },
					(tx) =>
						tx.sql<{ tokens: number }[]>`
						select coalesce(sum(tokens), 0)::int as tokens from usage_daily where owner = ${ALICE}`
				);
				return rows[0]?.tokens ?? 0;
			};
			const before = await spent();
			h.apisix.llm.script = () =>
				reads({ durationMinutes: 45 }, { promptTokens: 120, completionTokens: 30 });
			await ask(withMessage);
			expect((await spent()) - before).toBe(150);
		});
	});

	// Last, so that every request of the file has been made when the logs are read
	describe('what the harness keeps', () => {
		it('writes no name, no sentence and no busy range in any log line, even at the debug level', async () => {
			h.apisix.llm.script = () => reads({ durationMinutes: 45 });
			await ask(withMessage);
			await post(body({ ...withMessage, rules: { ...RULES, durationMinutes: 5 } }));
			const text = JSON.stringify(h.logLines());
			expect(text.length).toBeGreaterThan(0);
			for (const secret of [...NAMES, SENTENCE, 'ZEPHYR', '13:17:43']) {
				expect(text).not.toContain(secret);
			}
		});
	});
});

describe('POST /v1/meeting-slots under admission', () => {
	let h: TestHarness;
	beforeAll(async () => {
		h = await startTestHarness({
			gateway: true,
			env: { AUTH_CLIENT_AUDIENCES: CALENDAR, ADMISSION_USER_PER_MINUTE: '1' }
		});
	});
	afterAll(async () => {
		await h.close();
	});

	async function post(overrides: Record<string, unknown>) {
		const token = await h.issuer.mint({ sub: ALICE, aud: CALENDAR });
		const res = await h.app.inject({
			method: 'POST',
			url: '/v1/meeting-slots',
			headers: { authorization: `Bearer ${token}` },
			payload: body(overrides)
		});
		return { status: res.statusCode, json: res.json() as Record<string, unknown> };
	}

	it('answers 429 with an error when admission refuses a message, calls no model for it, and still serves a call without a message', async () => {
		h.apisix.llm.script = () => reads({ durationMinutes: 45 });
		expect((await post({ message: SENTENCE })).status).toBe(200);
		const refused = await post({ message: SENTENCE });
		expect(refused.status).toBe(429);
		expect(typeof refused.json['error']).toBe('string');
		expect(h.apisix.llm.calls).toHaveLength(1);
		expect((await post({ message: null })).status).toBe(200);
		expect(h.apisix.llm.calls).toHaveLength(1);
	});
});

// What the reviewers of 3222cdd asked for: a sentence of blanks, a model that is cut short, a user
// whose right to chat is gone, a turn that is running, and what the model is shown to read.
describe('POST /v1/meeting-slots, the review of the harness', () => {
	let h: TestHarness;
	// The present, which a test moves
	let clockNow: Date;
	const MAX_TOKENS = 3000;
	const withMessage = { message: SENTENCE };
	beforeAll(async () => {
		h = await startTestHarness({
			gateway: true,
			clock: { now: () => clockNow },
			env: {
				AUTH_CLIENT_AUDIENCES: CALENDAR,
				ADMISSION_USER_PER_MINUTE: '1000',
				LLM_MAX_TOKENS: String(MAX_TOKENS)
			}
		});
	});
	afterAll(async () => {
		await h.close();
	});
	beforeEach(() => {
		// Friday 3 January 2031 at 23:30 UTC, which is Saturday the 4th, 00:30 in Paris
		clockNow = new Date('2031-01-03T23:30:00Z');
		h.apisix.llm.calls.length = 0;
		h.apisix.llm.script = () => ({ content: 'Je ne comprends pas.' });
	});

	async function send(payload: unknown, sub = ALICE) {
		const token = await h.issuer.mint({ sub, aud: CALENDAR });
		return h.app.inject({
			method: 'POST',
			url: '/v1/meeting-slots',
			headers: { authorization: `Bearer ${token}` },
			payload: payload as Record<string, unknown>
		});
	}
	const spent = async (owner: string): Promise<number> => {
		const rows = await withPrincipal(
			h.db,
			{ id: owner },
			(tx) =>
				tx.sql<{ tokens: number }[]>`
				select coalesce(sum(tokens), 0)::int as tokens from usage_daily where owner = ${owner}`
		);
		return rows[0]?.tokens ?? 0;
	};

	describe('a sentence of blanks', () => {
		it.each([
			['spaces', '   '],
			['tabs and line breaks', ' \t\n \r\n ']
		])('is refused with a 400, as an empty one is, and calls no model: %s', async (_, message) => {
			const res = await send(body({ message }));
			expect(res.statusCode).toBe(400);
			expect(res.json()).toEqual({ error: 'invalid request' });
			expect(h.apisix.llm.calls).toHaveLength(0);
		});
	});

	describe('a busy range that ends before it starts', () => {
		it('does not spoil the search of everybody: it is ignored', async () => {
			const reversed = { start: '2031-01-06T12:00:00+01:00', end: '2031-01-06T09:00:00+01:00' };
			const res = await send(
				body({
					people: [
						{ id: ME, name: NAMES[0], self: true, busy: [] },
						{ id: ANA, name: NAMES[1], self: false, busy: [reversed] }
					]
				})
			);
			expect(res.statusCode).toBe(200);
			const answer = res.json() as Answer;
			expect(answer.exact).toBe(true);
			expect(utc(answer)[0]).toBe('2031-01-06T08:00:00.000Z');
			expect(answer.slots[0]?.missing).toEqual([]);
		});
	});

	describe('the right to chat', () => {
		let users = 0;
		// A user of its own for each test, whose right to chat has been taken away
		async function withoutChatRight(): Promise<string> {
			users += 1;
			const NOCHAT = `nochat-${users}@test.local`;
			const token = await h.issuer.mint({ sub: NOCHAT });
			const talk = () =>
				h.app.inject({
					method: 'POST',
					url: '/v1/chat',
					headers: { authorization: `Bearer ${token}` },
					payload: { message: 'bonjour' }
				});
			// The principal exists once it has asked for something that needs a right
			expect((await talk()).statusCode).toBe(200);
			await withPrincipal(
				h.db,
				{ id: NOCHAT },
				(tx) => tx.sql`update principals set actions = '[]'::jsonb where id = ${NOCHAT}`
			);
			const chat = await talk();
			expect(chat.statusCode, 'the premise: this user may not chat').toBe(403);
			// The first turn above called the model; what follows counts its own calls
			h.apisix.llm.calls.length = 0;
			return NOCHAT;
		}

		it('is required with a sentence: 403, and the model is not called', async () => {
			const NOCHAT = await withoutChatRight();
			h.apisix.llm.script = () => reads({ durationMinutes: 45 });
			// The turn that set the user up has spent its own tokens already
			const before = await spent(NOCHAT);
			const res = await send(body(withMessage), NOCHAT);
			expect(res.statusCode).toBe(403);
			expect(h.apisix.llm.calls).toHaveLength(0);
			expect(await spent(NOCHAT)).toBe(before);
		});

		it('is not required without a sentence, which calls no model', async () => {
			const NOCHAT = await withoutChatRight();
			const res = await send(body(), NOCHAT);
			expect(res.statusCode).toBe(200);
			expect((res.json() as Answer).slots).toHaveLength(3);
			expect(h.apisix.llm.calls).toHaveLength(0);
		});

		it('is still honoured for a user who has it', async () => {
			h.apisix.llm.script = () => reads({ durationMinutes: 45 });
			expect((await send(body(withMessage))).statusCode).toBe(200);
			expect(h.apisix.llm.calls).toHaveLength(1);
		});
	});

	describe('a model that is cut short', () => {
		it('is a 503 model unavailable, not a sentence that was not understood, when it ran out of tokens without a tool call', async () => {
			h.apisix.llm.script = () => ({ content: '', finishReason: 'length' });
			const res = await send(body(withMessage));
			expect(res.statusCode).toBe(503);
			expect(res.json()).toEqual({ error: 'model unavailable' });
		});

		it('is a 503 as well when it ran out of tokens in the middle of a tool call, whose arguments are cut', async () => {
			h.apisix.llm.script = () => ({
				...reads({ durationMinutes: 45 }),
				finishReason: 'length'
			});
			const res = await send(body(withMessage));
			expect(res.statusCode).toBe(503);
			expect(res.json()).toEqual({ error: 'model unavailable' });
		});

		it('still has its tokens counted in the day of the owner', async () => {
			const before = await spent(ALICE);
			h.apisix.llm.script = () => ({
				content: '',
				finishReason: 'length',
				usage: { promptTokens: 120, completionTokens: 30 }
			});
			await send(body(withMessage));
			expect((await spent(ALICE)) - before).toBe(150);
		});

		it('is given the budget of the configuration, not one of its own', async () => {
			await send(body(withMessage));
			expect(h.apisix.llm.calls).toHaveLength(1);
			expect(h.apisix.llm.calls[0]?.request.max_tokens).toBe(MAX_TOKENS);
		});
	});

	describe('a failure that is not the model is not reported as the model', () => {
		it('is no 503 model unavailable when the harness itself fails after the model answered', async () => {
			await db_failOnUsage(async () => {
				h.apisix.llm.script = () =>
					reads({ durationMinutes: 45 }, { promptTokens: 120, completionTokens: 30 });
				const res = await send(body(withMessage));
				expect(res.statusCode).toBe(500);
				expect(res.json()).not.toEqual({ error: 'model unavailable' });
			});
		});
	});
	// The usage of the day cannot be written: an error of the harness, never of the model
	async function db_failOnUsage(run: () => Promise<void>): Promise<void> {
		await h.db.sql.unsafe(
			`create or replace function test_fail_usage() returns trigger language plpgsql as $$ begin raise exception 'usage is down'; end $$`
		);
		await h.db.sql.unsafe(
			'create trigger test_fail_usage before insert or update on usage_daily for each row execute function test_fail_usage()'
		);
		try {
			await run();
		} finally {
			await h.db.sql.unsafe('drop trigger test_fail_usage on usage_daily');
			await h.db.sql.unsafe('drop function test_fail_usage()');
		}
	}

	describe('a turn of the same person that is running', () => {
		// Waits for a state the harness reaches by itself; the bound only turns a failure into an error
		async function waitUntil(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
			for (let i = 0; i < 500; i += 1) {
				if (await check()) return;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			throw new Error(`${what} did not happen within 5 s`);
		}
		const queued = async (): Promise<number> => {
			const res = await h.app.inject({ method: 'GET', url: '/metrics' });
			return Number(/^harness_turns_queued (\d+)$/m.exec(res.body)?.[1]);
		};

		it('makes the search wait, then reads the time again once the sentence is read, so that nothing is in the past', async () => {
			let release: () => void = () => undefined;
			const held = new Promise<void>((resolve) => (release = resolve));
			// Monday 6 January 2031, 09:59 in Paris: the next slot is at 10:00, then at 10:30
			clockNow = new Date('2031-01-06T09:59:00+01:00');
			const entered: string[] = [];
			h.apisix.llm.script = (request) => {
				entered.push(JSON.stringify(request.tools ?? []).includes(SET_RULES) ? 'rules' : 'turn');
				if (JSON.stringify(request.tools ?? []).includes(SET_RULES)) {
					// The model has read the sentence a few minutes later
					clockNow = new Date('2031-01-06T10:01:00+01:00');
					return reads({ durationMinutes: 30 });
				}
				return { content: 'done', hold: held };
			};
			const token = await h.issuer.mint({ sub: ALICE });
			const chat = h.app.inject({
				method: 'POST',
				url: '/v1/chat',
				headers: { authorization: `Bearer ${token}` },
				payload: { message: 'a long one' }
			});
			try {
				await waitUntil('the turn reaching the model', () => entered.length === 1);
				let settled = false;
				const search = send(body(withMessage)).then((res) => {
					settled = true;
					return res;
				});
				await waitUntil('the search waiting for the turn', async () => (await queued()) === 1);
				expect(settled, 'the search answered while the turn was running').toBe(false);
				expect(entered, 'the model was asked while the turn was running').toEqual(['turn']);

				release();
				const res = await search;
				expect(res.statusCode).toBe(200);
				expect(utc(res.json() as Answer)[0]).toBe('2031-01-06T09:30:00.000Z');
			} finally {
				release();
				expect((await chat).statusCode).toBe(200);
			}
		});
	});

	describe('what the model is shown to read', () => {
		// The days of the horizon: Monday 6 January 2031 to Friday the 17th, Paris
		const horizon = { start: '2031-01-06', end: '2031-01-17' };
		const period = { start: '2031-01-07', end: '2031-01-14' };
		const weekday = (day: string): string =>
			new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(
				new Date(`${day}T12:00:00Z`)
			);
		const days = (): string[] => {
			const list: string[] = [];
			for (let t = Date.parse(horizon.start); t <= Date.parse(horizon.end); t += 86_400_000) {
				list.push(new Date(t).toISOString().slice(0, 10));
			}
			return list;
		};

		async function readPrompt(): Promise<{ all: string; system: string }> {
			await send(body({ ...withMessage, horizon, period }));
			expect(h.apisix.llm.calls).toHaveLength(1);
			const messages = h.apisix.llm.calls[0]?.request.messages ?? [];
			return {
				all: messages.map((m) => m.content ?? '').join('\n'),
				system: messages
					.filter((m) => m.role === 'system')
					.map((m) => m.content ?? '')
					.join('\n')
			};
		}

		it("says today's date, as it is in the time zone of the search, with its day of the week", async () => {
			const { all } = await readPrompt();
			// 2031-01-04 is a Saturday in Paris, when it is still Friday the 3rd in UTC
			expect(all).toMatch(/2031-01-04[^\n\d]{0,25}saturday|saturday[^\n\d]{0,25}2031-01-04/i);
		});

		it('says the time zone', async () => {
			expect((await readPrompt()).all).toContain('Europe/Paris');
		});

		it('says the horizon, from its first day to its last', async () => {
			expect((await readPrompt()).all).toMatch(/2031-01-06[^\d]{1,30}2031-01-17/);
		});

		it('says the period searched, from its first day to its last', async () => {
			expect((await readPrompt()).all).toMatch(/2031-01-07[^\d]{1,30}2031-01-14/);
		});

		it('lists every day of the horizon with its day of the week, so that the model counts none', async () => {
			const { all } = await readPrompt();
			for (const day of days()) {
				const name = weekday(day);
				expect(all, `${day} with ${name}`).toMatch(
					new RegExp(`${day}[^\\n\\d]{0,25}${name}|${name}[^\\n\\d]{0,25}${day}`, 'i')
				);
			}
		});

		it('gives each person by id, with the name that goes with it', async () => {
			const { all } = await readPrompt();
			const ids = [ME, ANA, BOB];
			for (const [i, id] of ids.entries()) {
				const name = NAMES[i] ?? '';
				expect(all, `${id} and ${name}`).toMatch(
					new RegExp(`${id}[^\\n]{0,60}${name}|${name}[^\\n]{0,60}${id}`)
				);
			}
		});

		it('tells the model to resolve relative days from the period searched, not from today', async () => {
			const { system } = await readPrompt();
			const sentences = system.split(/(?<=[.!?])\s+/);
			expect(
				sentences.some(
					(s) =>
						/relative|next week|following week/i.test(s) &&
						/period/i.test(s) &&
						/today/i.test(s) &&
						/\b(not|never|instead of|rather than|than)\b/i.test(s)
				),
				system
			).toBe(true);
		});
	});
});

describe('the model call of the search, as the code makes it', () => {
	const request = meetingSlotsSchema.parse(body({ message: SENTENCE }));
	const completion = (over: Partial<LlmCompletion> = {}): LlmCompletion => ({
		content: null,
		reasoning: null,
		toolCalls: [],
		finishReason: 'stop',
		usage: null,
		durationMs: 1,
		...over
	});

	it('gives the model 15 seconds, no more', async () => {
		const seen: { timeoutMs?: number }[] = [];
		const llm: LlmClient = {
			model: 'fake',
			maxTokens: 8192,
			complete: (_messages, _tools, options) => {
				seen.push(options ?? {});
				return Promise.resolve(completion());
			}
		};
		await readMeetingRules(llm, request, SENTENCE, new Date('2031-01-03T12:00:00Z'));
		expect(seen).toHaveLength(1);
		expect(seen[0]?.timeoutMs).toBe(15_000);
	});

	it("lets an error that is not the model's through, as it is", async () => {
		const llm: LlmClient = {
			model: 'fake',
			maxTokens: 8192,
			complete: () => Promise.reject(new TypeError('not the model'))
		};
		await expect(
			readMeetingRules(llm, request, SENTENCE, new Date('2031-01-03T12:00:00Z'))
		).rejects.toBeInstanceOf(TypeError);
	});
});
