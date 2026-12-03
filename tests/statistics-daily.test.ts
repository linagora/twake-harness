import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { Config } from '../src/config.js';
import { withPrincipal } from '../src/db/client.js';
import { publishStatistics } from '../src/statistics/daily.js';
import { startWorkerRole } from '../src/worker/role.js';
import { startTestHarness, type TestHarness } from './helpers/app.js';
import { makeSettableClock } from './helpers/clock.js';
import {
	DAY_MS,
	purgeNow,
	recordingPublisher,
	resetStatistics,
	seedAssistant,
	seedEveryDay,
	seedUsage,
	settleSuggestions,
	USER_ACTIVE,
	type RecordingPublisher,
	type SentEvent
} from './helpers/statistics.js';

const DEPLOYMENT = 'test.local';
// Friday 9 October 2026, a day of Paris, which ends at midnight there: 22:00 UTC
const DAY = '2026-10-09';
// Three days of Paris after it began: the day is over for a day, and a day of what a request
// that lives a day may still change
const FINAL = '2026-10-11T22:00:00Z';
const BEFORE_FINAL = '2026-10-11T21:59:00Z';
const AFTER_FINAL = '2026-10-11T22:01:00Z';

describe('the statistics the worker publishes once a day', () => {
	let h: TestHarness;
	let config: Config;
	let publisher: RecordingPublisher;
	const clock = makeSettableClock(AFTER_FINAL);

	beforeAll(async () => {
		h = await startTestHarness({
			env: {
				STATISTICS_ENABLED: 'true',
				ASSISTANT_TIMEZONE: 'Europe/Paris',
				MATRIX_SERVER_NAME: DEPLOYMENT
			}
		});
		config = { ...h.config, role: 'worker' };
	});
	afterAll(async () => {
		if (h !== undefined) await h.close();
	});
	beforeEach(async () => {
		await resetStatistics(h.db);
		publisher = recordingPublisher();
		clock.set(AFTER_FINAL);
	});

	// One pass of the worker at the instant given
	async function pass(at: string, over: Partial<Config> = {}, using = publisher): Promise<number> {
		clock.set(at);
		const app = h.apps[0];
		if (app === undefined) throw new Error('no api role');
		return publishStatistics({
			config: { ...config, ...over },
			db: h.db,
			log: app.log,
			clock,
			publisher: using
		});
	}

	// The owners of a day, each with the messages given, and an assistant
	async function owners(day: string, messages: number[]): Promise<string[]> {
		const named: string[] = [];
		for (const [i, count] of messages.entries()) {
			const owner = `owner${i}@test.local`;
			named.push(owner);
			await seedUsage(h.db, owner, day, { messages: count, answers: Math.max(0, count - 1) });
			await seedAssistant(h.db, owner);
		}
		return named;
	}

	const properties = (sent: SentEvent): Record<string, unknown> =>
		(sent.event['data'] as { properties: Record<string, unknown> }).properties;
	const named =
		(action: string): ((s: SentEvent) => boolean) =>
		(s) =>
			(s.event['data'] as { action: string }).action === action;
	const daysOf = (events: SentEvent[]): string[] => events.map((s) => String(properties(s)['day']));

	it('tells, of a day over, who used their assistant and how, as one CloudEvent with nothing personal', async () => {
		// Five who wrote 1, 5, 6, 20 and 21 times: the limits of the three groups
		await owners(DAY, [1, 5, 6, 20, 21]);
		// Two who have an assistant and wrote nothing, one whose assistant is gone, the organization
		await seedAssistant(h.db, 'idle1@test.local');
		await seedAssistant(h.db, 'idle2@test.local');
		await seedAssistant(h.db, 'gone@test.local', true);
		await seedAssistant(h.db, 'org');

		expect(await pass(AFTER_FINAL)).toBe(1);

		const usage = publisher.sent.filter(named('assistant_daily_usage'));
		expect(usage).toHaveLength(1);
		const [sent] = usage;
		if (sent === undefined) throw new Error('nothing published');
		expect(sent.routingKey).toBe(USER_ACTIVE);
		expect(sent.messageId).toBe(sent.event['id']);
		expect(sent.event).toMatchObject({
			specversion: '1.0',
			id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
			source: 'twake://assistant',
			type: USER_ACTIVE
		});
		expect(Date.parse(String(sent.event['time']))).toBe(Date.parse('2026-10-09T12:00:00Z'));
		// Nobody to name, nothing about a visit, an address or a platform
		for (const key of ['twakeactor', 'twakeactorid', 'twakeorg']) {
			expect(sent.event).not.toHaveProperty(key);
		}
		expect(sent.event['data']).toEqual({
			category: 'background',
			action: 'assistant_daily_usage',
			properties: {
				deployment: DEPLOYMENT,
				day: DAY,
				assistants: 7,
				activeOwners: 5,
				ownerMessages: 53,
				assistantMessages: 48,
				medianMessages: 6,
				owners1to5: 2,
				owners6to20: 2,
				owners21plus: 1
			}
		});
	});

	it('takes the middle of the two middle owners when their number is even, and of the one in the middle when it is odd', async () => {
		await owners(DAY, [1, 2, 3, 4, 10, 30]);
		await pass(AFTER_FINAL);
		const [even] = publisher.sent.filter(named('assistant_daily_usage'));
		expect(even && properties(even)['medianMessages']).toBe(3.5);

		await resetStatistics(h.db);
		publisher = recordingPublisher();
		await owners(DAY, [9, 1, 2, 7, 4]);
		await pass(AFTER_FINAL);
		const [odd] = publisher.sent.filter(named('assistant_daily_usage'));
		expect(odd && properties(odd)['medianMessages']).toBe(4);
	});

	it('counts as active only the owners who wrote that day, not one whose assistant answered a yes alone', async () => {
		await owners(DAY, [3, 3, 3, 3, 3]);
		await seedUsage(h.db, 'yes@test.local', DAY, { messages: 0, answers: 2 });
		await seedAssistant(h.db, 'yes@test.local');
		await pass(AFTER_FINAL);
		const [sent] = publisher.sent.filter(named('assistant_daily_usage'));
		expect(sent && properties(sent)).toMatchObject({ assistants: 6, activeOwners: 5 });
	});

	it('tells, with the usage, how the suggestions of that day ended, the refusals by their reason', async () => {
		await owners(DAY, [1, 1, 1, 1, 1]);
		await settleSuggestions(h, '2026-10-09T10:00:00Z', {
			accepted: 2,
			refusedWithoutReason: 1,
			refusedAnotherTime: 1,
			refusedNotUseful: 1,
			expired: 2,
			superseded: 1
		});
		await pass(AFTER_FINAL);
		const [sent] = publisher.sent.filter(named('assistant_daily_suggestions'));
		if (sent === undefined) throw new Error('no suggestions event');
		expect(sent.routingKey).toBe(USER_ACTIVE);
		expect(sent.messageId).toBe(sent.event['id']);
		expect(sent.event['id']).not.toBe(
			publisher.sent.find(named('assistant_daily_usage'))?.event['id']
		);
		expect(Date.parse(String(sent.event['time']))).toBe(Date.parse('2026-10-09T12:00:00Z'));
		expect(sent.event['data']).toEqual({
			category: 'background',
			action: 'assistant_daily_suggestions',
			properties: {
				deployment: DEPLOYMENT,
				day: DAY,
				made: 8,
				accepted: 2,
				refused: 3,
				refusedAnotherTime: 1,
				refusedNotUseful: 1,
				expired: 2,
				superseded: 1
			}
		});
	});

	it('tells nothing of an owner, a room, a title or a call, in the events and in what it logs', async () => {
		const names = await owners(DAY, [4, 4, 4, 4, 4]);
		const calls = await settleSuggestions(h, '2026-10-09T10:00:00Z', {
			accepted: 1,
			refusedNotUseful: 1,
			expired: 1
		});
		const logged = h.logLines().length;
		await pass(AFTER_FINAL);
		const said = JSON.stringify([publisher.sent, h.logLines().slice(logged)]);
		const secrets = [
			...names,
			...names.map((name) => name.split('@')[0] ?? name),
			...calls.flatMap((c) => [c.owner, c.callId]),
			'!channel:test.local',
			'Sync',
			'Create the meeting?'
		];
		for (const secret of secrets) expect(said).not.toContain(secret);
		expect(publisher.sent.length).toBeGreaterThan(0);
	});

	it('tells only how many have an assistant and how many were active when fewer than five were, and no suggestions', async () => {
		await owners(DAY, [3, 9, 1, 40]);
		await seedAssistant(h.db, 'idle@test.local');
		await settleSuggestions(h, '2026-10-09T10:00:00Z', { accepted: 1, expired: 1 });
		expect(await pass(AFTER_FINAL)).toBe(1);
		expect(publisher.sent).toHaveLength(1);
		expect(publisher.sent[0]?.event['data']).toEqual({
			category: 'background',
			action: 'assistant_daily_usage',
			properties: { deployment: DEPLOYMENT, day: DAY, assistants: 5, activeOwners: 4 }
		});
	});

	it('tells everything from five active owners up', async () => {
		await owners(DAY, [1, 1, 1, 1, 1]);
		await pass(AFTER_FINAL);
		expect(
			publisher.sent.map((s) => (s.event['data'] as { action: string }).action).sort()
		).toEqual(['assistant_daily_suggestions', 'assistant_daily_usage']);
	});

	it('waits until what a day holds can change no more: it is over for a day and for the life of a request', async () => {
		await owners(DAY, [1, 1, 1, 1, 1]);
		expect(await pass('2026-10-09T23:00:00Z')).toBe(0);
		expect(await pass('2026-10-10T23:00:00Z')).toBe(0);
		expect(await pass(BEFORE_FINAL)).toBe(0);
		expect(publisher.sent).toEqual([]);
		expect(await pass(AFTER_FINAL)).toBe(1);
		expect(daysOf(publisher.sent)).toEqual([DAY, DAY]);
	});

	it('waits longer when a request lives longer than a day, and no less when it lives less', async () => {
		await owners(DAY, [1, 1, 1, 1, 1]);
		const threeDays = { consent: { ...config.consent, requestLifetimeMs: 3 * DAY_MS } };
		// A day over for four days of Paris: the thirteenth at 22:00 UTC
		expect(await pass('2026-10-13T21:59:00Z', threeDays)).toBe(0);
		expect(await pass('2026-10-13T22:01:00Z', threeDays)).toBe(1);

		await resetStatistics(h.db);
		publisher = recordingPublisher();
		await owners(DAY, [1, 1, 1, 1, 1]);
		const short = { consent: { ...config.consent, requestLifetimeMs: 60_000 } };
		expect(await pass(BEFORE_FINAL, short)).toBe(0);
		expect(await pass(AFTER_FINAL, short)).toBe(1);
	});

	it('publishes a day once, whatever the passes that follow', async () => {
		await owners(DAY, [1, 1, 1, 1, 1]);
		expect(await pass(AFTER_FINAL)).toBe(1);
		expect(await pass('2026-10-12T09:00:00Z')).toBe(0);
		expect(await pass('2026-10-13T09:00:00Z')).toBe(0);
		expect(publisher.sent).toHaveLength(2);
	});

	it('publishes a day once when two passes of two replicas meet', async () => {
		await owners(DAY, [1, 1, 1, 1, 1]);
		publisher.delayMs = 100;
		const counts = await Promise.all([pass(AFTER_FINAL), pass(AFTER_FINAL)]);
		expect(counts.reduce((a, b) => a + b, 0)).toBe(1);
		expect(publisher.sent).toHaveLength(2);
		expect(await pass(AFTER_FINAL)).toBe(0);
		expect(publisher.sent).toHaveLength(2);
	});

	it('tries again at the next pass when the broker refused, and publishes the day once it is back', async () => {
		await owners(DAY, [1, 1, 1, 1, 1]);
		publisher.rejectNext(1);
		const first = await pass(AFTER_FINAL).then(
			(published) => published,
			() => 'refused'
		);
		expect([0, 'refused']).toContain(first);
		expect(publisher.sent).toEqual([]);
		expect(await pass('2026-10-12T00:30:00Z')).toBe(1);
		expect(daysOf(publisher.sent)).toEqual([DAY, DAY]);
		expect(publisher.sent.map((s) => s.event['id'])).toHaveLength(2);
	});

	it('catches up the days a worker that was down missed, oldest first, one pair of events for each', async () => {
		for (const [i, day] of ['2026-10-09', '2026-10-10', '2026-10-11'].entries()) {
			await owners(day, [i + 1, 1, 1, 1, 1]);
		}
		expect(await pass('2026-10-14T00:30:00Z')).toBe(3);
		expect(daysOf(publisher.sent.filter(named('assistant_daily_usage')))).toEqual([
			'2026-10-09',
			'2026-10-10',
			'2026-10-11'
		]);
		expect(daysOf(publisher.sent.filter(named('assistant_daily_suggestions')))).toEqual([
			'2026-10-09',
			'2026-10-10',
			'2026-10-11'
		]);
		expect(new Set(publisher.sent.map((s) => s.event['id'])).size).toBe(6);
	});

	it('catches up thirty days at most, the latest ones, and nothing before the first day that was counted', async () => {
		// Sixty days of five owners, from the ninth of October
		for (const owner of ['a', 'b', 'c', 'd', 'e']) {
			await seedEveryDay(h.db, `${owner}@test.local`, DAY, 60);
		}
		// Days before it, with tokens spent and nothing counted: the statistics were off
		for (const owner of ['a', 'b', 'c', 'd', 'e']) {
			await seedUsage(h.db, `${owner}@test.local`, '2026-10-04', {
				messages: 0,
				answers: 0,
				tokens: 500
			});
		}
		const published = await pass('2026-12-08T12:00:00Z');
		const days = daysOf(publisher.sent.filter(named('assistant_daily_usage')));
		expect(published).toBe(days.length);
		expect(days.length).toBeGreaterThan(0);
		expect(days.length).toBeLessThanOrEqual(30);
		// The latest day that is final: the fifth of December
		expect(days.at(-1)).toBe('2026-12-05');
		expect(days).toEqual([...days].sort());
		expect(days.every((day) => day >= '2026-11-05')).toBe(true);

		// Nothing comes before the first day that was counted, within the limit as well
		await resetStatistics(h.db);
		publisher = recordingPublisher();
		for (const owner of ['a', 'b', 'c', 'd', 'e']) {
			await seedUsage(h.db, `${owner}@test.local`, '2026-10-06', {
				messages: 0,
				answers: 0,
				tokens: 500
			});
			await seedUsage(h.db, `${owner}@test.local`, DAY, { messages: 2 });
		}
		await pass('2026-10-14T00:30:00Z');
		expect(daysOf(publisher.sent)).not.toContain('2026-10-06');
		expect(daysOf(publisher.sent)).toContain(DAY);
	});

	it('sets what it counted of the owners to nothing, up to the day it published, and keeps the rest', async () => {
		await owners('2026-10-08', [2, 2, 2, 2, 2]);
		await owners(DAY, [3, 3, 3, 3, 3]);
		// A day that is not over: it keeps its counts
		await owners('2026-10-10', [4, 4, 4, 4, 4]);
		for (const owner of ['owner0@test.local']) {
			await seedUsage(h.db, owner, '2026-10-08', { messages: 2, answers: 2, tokens: 777 });
		}
		await pass(AFTER_FINAL);
		const rows = await withPrincipal(
			h.db,
			{ id: 'owner0@test.local' },
			(tx) =>
				tx.sql<{ day: string; messages: number; answers: number; tokens: string }[]>`
					select day::text as day, messages::int as messages, answers::int as answers,
						tokens::text as tokens
					from usage_daily where owner = 'owner0@test.local' order by day`
		);
		expect(rows.map((r) => ({ ...r }))).toEqual([
			{ day: '2026-10-08', messages: 0, answers: 0, tokens: '777' },
			{ day: DAY, messages: 0, answers: 0, tokens: '0' },
			{ day: '2026-10-10', messages: 4, answers: 3, tokens: '0' }
		]);
	});

	it('publishes nothing, and writes nothing, while the statistics are off', async () => {
		await owners(DAY, [1, 1, 1, 1, 1]);
		expect(await pass('2026-12-08T12:00:00Z', { statistics: null })).toBe(0);
		expect(publisher.sent).toEqual([]);
		const claimed = await h.db.sql`select * from statistics_published`;
		expect(claimed).toHaveLength(0);
	});

	it('is started by the worker role, which publishes the days that are over as it starts, and nothing while off', async () => {
		await owners(DAY, [1, 1, 1, 1, 1]);
		const off = recordingPublisher();
		const stopped = await startWorkerRole({
			config: { ...config, statistics: null },
			db: h.db,
			clock: makeSettableClock(FINAL),
			statisticsPublisher: off
		});
		await new Promise((resolve) => setTimeout(resolve, 1000));
		await stopped.stop();
		expect(off.sent).toEqual([]);

		clock.set(AFTER_FINAL);
		const worker = await startWorkerRole({
			config,
			db: h.db,
			clock,
			statisticsPublisher: publisher
		});
		try {
			await expect.poll(() => publisher.sent.length, { timeout: 15_000 }).toBe(2);
		} finally {
			await worker.stop();
		}
		expect(daysOf(publisher.sent)).toEqual([DAY, DAY]);
	});

	it('keeps a day unpublished while an owner still has an unpurged suggestion of it or before, then publishes it once with that outcome', async () => {
		const before = '2026-10-08';
		await owners(before, [1, 1, 1, 1, 1]);
		await owners(DAY, [1, 1, 1, 1, 1]);
		await owners('2026-10-10', [1, 1, 1, 1, 1]);
		// The worker was stopped: an accepted suggestion of the ninth is still there
		const left = await settleSuggestions(h, '2026-10-09T10:00:00Z', { accepted: 1 }, false);
		const logged = h.logLines().length;
		const later = '2026-10-14T00:30:00Z';

		// The days before it go out; it and the days after it, which would lose it, wait
		expect(await pass(later)).toBe(1);
		expect(daysOf(publisher.sent)).toEqual([before, before]);
		const claimed = await h.db.sql<{ day: string }[]>`
			select day::text as day from statistics_published order by day`;
		expect(claimed.map((r) => r.day)).toEqual([before]);
		// One warning, which names no owner, room or call
		const warned = h
			.logLines()
			.slice(logged)
			.filter((line) => line['level'] === 40);
		expect(warned).toHaveLength(1);
		for (const secret of [
			...left.flatMap((c) => [c.owner, c.callId, c.owner.split('@')[0] ?? c.owner]),
			'!channel:test.local',
			'test.local',
			'owner0'
		]) {
			expect(JSON.stringify(warned)).not.toContain(secret);
		}
		// Still waiting at the next pass
		expect(await pass('2026-10-14T01:30:00Z')).toBe(0);

		// Once purged, the day goes out with the outcome, once
		await purgeNow(h);
		publisher.sent.length = 0;
		expect(await pass('2026-10-14T02:30:00Z')).toBeGreaterThanOrEqual(1);
		const suggestions = publisher.sent.filter(named('assistant_daily_suggestions'));
		expect(daysOf(suggestions).slice(0, 2)).toEqual([DAY, '2026-10-10']);
		expect(properties(suggestions[0] as SentEvent)).toMatchObject({
			day: DAY,
			made: 1,
			accepted: 1
		});
		expect(properties(suggestions[1] as SentEvent)).toMatchObject({ made: 0, accepted: 0 });
		const sentBefore = publisher.sent.length;
		expect(await pass('2026-10-14T03:30:00Z')).toBe(0);
		expect(publisher.sent).toHaveLength(sentBefore);
	});
});
