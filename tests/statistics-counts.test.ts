import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { withPrincipal } from '../src/db/client.js';
import { purgeSuggestions } from '../src/suggestions/retention.js';
import { startWorkerRole, type WorkerRole } from '../src/worker/role.js';
import {
	ACTIVITY,
	activityEvent,
	HARNESS_PASSWORD,
	HARNESS_USER,
	lastUser,
	logSink,
	PREFIX,
	startActivityBroker,
	until,
	whenListening,
	type ActivityEvent
} from './helpers/activity.js';
import { startTestHarness, type TestHarness } from './helpers/app.js';
import { makeClient, type TestClient } from './helpers/client.js';
import { makeSettableClock } from './helpers/clock.js';
import { call, readCatalog, startConsentRoom, type ConsentRoom } from './helpers/consent-room.js';
import { grantConsent } from './helpers/consents.js';
import {
	brokerRefusal,
	echoScript,
	type ChatRequest,
	type ScriptedReply
} from './helpers/fake-apisix.js';
import type { TestBroker } from './helpers/rabbitmq.js';
import {
	DAY_MS,
	recordingPublisher,
	resetStatistics,
	seedUsage,
	settleSuggestions
} from './helpers/statistics.js';

interface Counted {
	day: string;
	messages: number;
	answers: number;
}

// What the harness counted of an owner, by day, the days it counted nothing on left out
async function countedOf(h: Pick<TestHarness, 'db'>, owner: string): Promise<Counted[]> {
	const rows = await withPrincipal(
		h.db,
		{ id: owner },
		(tx) => tx.sql<Counted[]>`
			select day::text as day, messages::int as messages, answers::int as answers
			from usage_daily
			where owner = ${owner} and (messages > 0 or answers > 0)
			order by day`
	);
	return rows.map((row) => ({ ...row }));
}

const STATISTICS = {
	STATISTICS_ENABLED: 'true',
	ASSISTANT_TIMEZONE: 'Europe/Paris',
	MATRIX_SERVER_NAME: 'test.local',
	ADMISSION_USER_PER_MINUTE: '100'
};

// Friday 9 October 2026, at noon in Paris
const FRIDAY_NOON = '2026-10-09T10:00:00Z';
// Past midnight in Paris, still Friday in UTC: Saturday for the deployment
const SATURDAY_NIGHT = '2026-10-09T22:30:00Z';

describe('what the harness counts of the turns of an owner', () => {
	let h: TestHarness;
	let c: TestClient;
	const clock = makeSettableClock(FRIDAY_NOON);
	beforeAll(async () => {
		h = await startTestHarness({ env: STATISTICS, clock });
		c = makeClient(h);
		h.apisix.contracts.spec = readCatalog(['mail']);
		for (const app of h.apps) expect(await app.agent.contracts.load()).toBe(1);
	});
	afterAll(async () => {
		if (h !== undefined) await h.close();
	});
	beforeEach(async () => {
		clock.set(FRIDAY_NOON);
		await resetStatistics(h.db);
		h.apisix.llm.calls.length = 0;
		h.apisix.llm.script = echoScript;
		h.apisix.contracts.calls.length = 0;
	});

	it('counts a message answered and its answer, on the day of the deployment’s zone', async () => {
		expect((await c.post('alice', '/v1/chat', { message: 'Bonjour' })).status).toBe(200);
		clock.set(SATURDAY_NIGHT);
		expect((await c.post('alice', '/v1/chat', { message: 'Encore' })).status).toBe(200);
		await expect
			.poll(() => countedOf(h, 'alice'))
			.toEqual([
				{ day: '2026-10-09', messages: 1, answers: 1 },
				{ day: '2026-10-10', messages: 1, answers: 1 }
			]);
	});

	it('counts each message of a session, one answer for each', async () => {
		const first = await c.post<{ session_id: string }>('alice', '/v1/chat', { message: 'One' });
		for (const message of ['Two', 'Three']) {
			const next = await c.post('alice', '/v1/chat', {
				session_id: first.body.session_id,
				message
			});
			expect(next.status).toBe(200);
		}
		await expect
			.poll(() => countedOf(h, 'alice'))
			.toEqual([{ day: '2026-10-09', messages: 3, answers: 3 }]);
	});

	it('counts my yes as an answer and not as a message', async () => {
		await grantConsent(h.db, 'carol', 'mail', 'read');
		let refusals = 1;
		h.apisix.contracts.handler = (req) =>
			refusals-- > 0
				? brokerRefusal('delegation_missing')
				: { status: 200, body: { found: req.path } };
		h.apisix.llm.script = (request: ChatRequest): ScriptedReply => {
			const last = request.messages.at(-1);
			if (last?.role === 'tool') return { content: 'Told.' };
			return { toolCalls: call('search_mail', { q: 'budget' }) };
		};
		const turn = await c.post<{ pending_call: { id: string } }>('carol', '/v1/chat', {
			message: 'Find the budget in my mail'
		});
		expect(turn.status).toBe(200);
		await expect
			.poll(() => countedOf(h, 'carol'))
			.toEqual([{ day: '2026-10-09', messages: 1, answers: 1 }]);
		const yes = await c.post('carol', `/v1/pending-calls/${turn.body.pending_call.id}/approve`, {});
		expect(yes.status).toBe(200);
		await expect
			.poll(() => countedOf(h, 'carol'))
			.toEqual([{ day: '2026-10-09', messages: 1, answers: 2 }]);
	});

	it('counts nothing of a turn that did not end well: failed, of a session that is not mine, of an owner who may not chat', async () => {
		h.apisix.llm.script = () => ({ failWith: 503 });
		expect((await c.post('dave', '/v1/chat', { message: 'Hello' })).status).toBe(502);
		expect(
			(await c.post('dave', '/v1/chat', { session_id: '0'.repeat(32), message: 'Hi' })).status
		).toBe(404);
		await h.db.sql.begin(async (sql) => {
			await sql`select set_config('app.principal', 'erin', true)`;
			await sql`insert into principals (id, actions) values ('erin', ${sql.json(['contracts.call'])})`;
		});
		expect((await c.post('erin', '/v1/chat', { message: 'Hello' })).status).toBe(403);
		// Counted after the turn, so that a count that came late would show
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(await countedOf(h, 'dave')).toEqual([]);
		expect(await countedOf(h, 'erin')).toEqual([]);
	});

	it('counts the exchanges of the owners and none of the organization', async () => {
		const admission = h.app.agent.admission;
		await admission.recordExchange('org', { message: true });
		await admission.recordExchange('gina', { message: true });
		await admission.recordExchange('gina', { message: false });
		expect(await countedOf(h, 'org')).toEqual([]);
		expect(await countedOf(h, 'gina')).toEqual([{ day: '2026-10-09', messages: 1, answers: 2 }]);
	});

	it('answers my message all the same when the count fails, and says so in its logs', async () => {
		const warnings = (): number => h.logLines().filter((line) => line['level'] === 40).length;
		const before = warnings();
		await h.db.sql`alter table usage_daily rename column messages to messages_gone`;
		try {
			const turn = await c.post<{ answer: string }>('alice', '/v1/chat', {
				message: 'Still there?'
			});
			expect(turn.status).toBe(200);
			expect(turn.body.answer).toBe('echo: Still there?');
		} finally {
			await h.db.sql`alter table usage_daily rename column messages_gone to messages`;
		}
		expect(warnings()).toBeGreaterThan(before);
		// Nothing of it in the line: neither the owner nor the words
		const lines = JSON.stringify(h.logLines().filter((line) => line['level'] === 40));
		expect(lines).not.toContain('Still there?');
	});
});

describe('what the harness counts of the turns of an owner over their limit', () => {
	let h: TestHarness;
	let c: TestClient;
	beforeAll(async () => {
		h = await startTestHarness({
			env: { ...STATISTICS, ADMISSION_USER_PER_MINUTE: '1' },
			clock: makeSettableClock(FRIDAY_NOON)
		});
		c = makeClient(h);
	});
	afterAll(async () => {
		if (h !== undefined) await h.close();
	});

	it('counts nothing of a message the harness is too busy to take', async () => {
		expect((await c.post('alice', '/v1/chat', { message: 'First' })).status).toBe(200);
		expect((await c.post('alice', '/v1/chat', { message: 'Second' })).status).toBe(429);
		await expect
			.poll(() => countedOf(h, 'alice'))
			.toEqual([{ day: '2026-10-09', messages: 1, answers: 1 }]);
	});
});

describe('what the harness counts when the statistics are off', () => {
	let h: TestHarness;
	let c: TestClient;
	beforeAll(async () => {
		h = await startTestHarness({ env: { ADMISSION_USER_PER_MINUTE: '100' } });
		c = makeClient(h);
	});
	afterAll(async () => {
		if (h !== undefined) await h.close();
	});

	it('counts no turn, no exchange and no outcome of a suggestion', async () => {
		h.apisix.llm.script = echoScript;
		expect((await c.post('alice', '/v1/chat', { message: 'Bonjour' })).status).toBe(200);
		await h.app.agent.admission.recordExchange('alice', { message: true });
		expect(await countedOf(h, 'alice')).toEqual([]);

		await settleSuggestions(h, '2026-10-09T10:00:00Z', { accepted: 1, expired: 1 });
		const outcomes = await h.db.sql`select * from suggestion_outcomes_daily`;
		expect(outcomes).toHaveLength(0);
	});
});

describe('what the purge counts of the suggestions it forgets', () => {
	let h: TestHarness;
	beforeAll(async () => {
		h = await startTestHarness({ env: STATISTICS });
	});
	afterAll(async () => {
		if (h !== undefined) await h.close();
	});
	beforeEach(async () => {
		await resetStatistics(h.db);
	});

	const outcomes = async (): Promise<{ day: string; outcome: string; n: number }[]> =>
		(
			await h.db.sql<{ day: string; outcome: string; n: number }[]>`
				select day::text as day, outcome, n::int as n from suggestion_outcomes_daily
				order by day, outcome`
		).map((row) => ({ ...row }));

	it('adds each to the total of the day it was made and of its outcome, without its owner', async () => {
		await settleSuggestions(h, '2026-10-09T10:00:00Z', { accepted: 2, expired: 1 });
		// Made past midnight in Paris: the next day of the deployment
		await settleSuggestions(h, '2026-10-09T22:30:00Z', { superseded: 1, refusedWithoutReason: 1 });
		const rows = await outcomes();
		expect(rows.find((r) => r.day === '2026-10-09' && r.outcome === 'accepted')?.n).toBe(2);
		expect(rows.find((r) => r.day === '2026-10-09' && r.outcome === 'expired')?.n).toBe(1);
		expect(rows.find((r) => r.day === '2026-10-10' && r.outcome === 'superseded')?.n).toBe(1);
		expect(rows.find((r) => r.day === '2026-10-10' && r.outcome === 'refused')?.n).toBe(1);
		expect(rows.reduce((total, r) => total + r.n, 0)).toBe(5);
		// Totals: no column tells whose
		const columns = await h.db.sql<{ column_name: string }[]>`
			select column_name from information_schema.columns
			where table_name = 'suggestion_outcomes_daily' order by column_name`;
		expect(columns.map((c) => c.column_name)).toEqual(['day', 'n', 'outcome']);
	});

	it('counts a suggestion once, the purge that forgets it, and not one that still waits for its owner', async () => {
		const app = h.apps[0];
		if (app === undefined) throw new Error('no api role');
		const [made] = await settleSuggestions(h, '2026-10-09T10:00:00Z', { expired: 1 });
		if (made === undefined) throw new Error('no suggestion');
		// A second suggestion, older than a day, whose call still waits for its owner
		await settleSuggestions(h, '2026-10-09T10:00:00Z', { accepted: 1 });
		const before = await outcomes();
		await withPrincipal(
			h.db,
			{ id: made.owner },
			(tx) => tx.sql`update pending_calls set status = 'open' where owner = ${made.owner}`
		);
		expect(await purgeSuggestions(h.db, app.log, DAY_MS, { timeZone: h.config.timeZone })).toBe(0);
		expect(await outcomes()).toEqual(before);
	});

	it('tells, of the refusals, the two reasons the owner gave, and the refusal that came after another answer', async () => {
		await settleSuggestions(h, '2026-10-09T10:00:00Z', {
			refusedWithoutReason: 1,
			refusedAnotherTime: 2,
			refusedNotUseful: 3,
			accepted: 1,
			// A reason that comes after another answer decides nothing
			acceptedThenRefusedNotUseful: 1
		});
		const published = recordingPublisher();
		const clock = makeSettableClock('2026-10-12T10:00:00Z');
		// Five owners were active that day, so that the day is told
		for (const owner of ['a', 'b', 'c', 'd', 'e']) {
			await seedUsage(h.db, owner, '2026-10-09', { messages: 1 });
		}
		const app = h.apps[0];
		if (app === undefined) throw new Error('no api role');
		// Read here, so that the counting cases above fail on what they check
		const { publishStatistics } = await import('../src/statistics/daily.js');
		await publishStatistics({
			config: { ...h.config, role: 'worker' },
			db: h.db,
			log: app.log,
			clock,
			publisher: published
		});
		const suggestions = published.sent.find(
			(s) =>
				s.event['data'] !== undefined &&
				JSON.stringify(s.event).includes('assistant_daily_suggestions')
		);
		expect(suggestions?.event['data']).toMatchObject({
			properties: {
				made: 8,
				accepted: 2,
				refused: 6,
				refusedAnotherTime: 2,
				refusedNotUseful: 3,
				expired: 0,
				superseded: 0
			}
		});
	});
});

describe('what the harness counts of a conversation in the room of an owner', () => {
	const ALICE = 'alice@test.local';
	const FRIDAY_MORNING = '2026-10-09T07:30:00Z';
	let broker: TestBroker;
	let r: ConsentRoom;
	let worker: WorkerRole;
	const clock = makeSettableClock(FRIDAY_MORNING);
	const logs = logSink();
	let serial = 0;

	function assignment(): ActivityEvent {
		serial += 1;
		return activityEvent({
			id: `0199b6f4-${String(serial).padStart(4, '0')}-7c3e-8a1f-6d2b4e8c9a07`,
			recipient: ALICE,
			object: {
				type: 'task',
				id: `task-${serial}`,
				key: `ROAD-${serial}`,
				title: 'Write the report'
			}
		});
	}

	beforeAll(async () => {
		broker = await startActivityBroker();
		r = await startConsentRoom(
			{
				...STATISTICS,
				ACTIVITY_ENABLED: 'true',
				ACTIVITY_AMQP_URL: broker.urlFor(HARNESS_USER, HARNESS_PASSWORD),
				RABBITMQ_PREFIX: `${PREFIX}.statistics`
			},
			{ clock }
		);
		// Told of an activity, it names it; anything else, it repeats
		r.h.apisix.llm.script = (request: ChatRequest): ScriptedReply => {
			const told = lastUser(request);
			const id = /\(id ([^)]+)\)/.exec(told)?.[1];
			return { content: id === undefined ? `Heard: ${told}` : `Told of ${id}` };
		};
		worker = await whenListening(
			await startWorkerRole({
				config: { ...r.h.config, role: 'worker' },
				db: r.h.db,
				logStream: logs.stream,
				clock,
				statisticsPublisher: recordingPublisher()
			})
		);
	}, 240_000);
	afterAll(async () => {
		if (worker !== undefined) await worker.stop();
		if (r !== undefined) await r.close();
		if (broker !== undefined) await broker.stop();
	});

	it('counts the words I write in my room, and nothing of what an activity woke', async () => {
		await r.client.sendText(r.room, 'Hello');
		await r.client.waitForMessage(r.room, r.assistantId, (text) => text === 'Heard: Hello');
		await expect
			.poll(() => countedOf(r.h, ALICE))
			.toEqual([{ day: '2026-10-09', messages: 1, answers: 1 }]);

		const event = assignment();
		await broker.publish(ACTIVITY, event.type, event, event.id);
		await r.client.waitForMessage(r.room, r.assistantId, (text) => text === `Told of ${event.id}`);
		await until('the activity noted', () =>
			[...logs.lines(), ...r.h.logLines()].some(
				(line) => line['msg'] === 'activity noted' && line['eventId'] === event.id
			)
		);
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(await countedOf(r.h, ALICE)).toEqual([{ day: '2026-10-09', messages: 1, answers: 1 }]);
	});

	it('forgets what it counted of me, and of nobody else, when I delete my assistant', async () => {
		await seedUsage(r.h.db, 'zoe@test.local', '2026-10-09', { messages: 3, answers: 3 });
		expect((await r.h.api.delete(ALICE, '/v1/assistants/me')).status).toBe(204);
		expect(await countedOf(r.h, ALICE)).toEqual([]);
		expect(await countedOf(r.h, 'zoe@test.local')).toEqual([
			{ day: '2026-10-09', messages: 3, answers: 3 }
		]);
	});
});
