import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { Config } from '../src/config.js';
import { startWorkerRole } from '../src/worker/role.js';
import { logSink, until } from './helpers/activity.js';
import { startTestHarness, type TestHarness } from './helpers/app.js';
import { makeSettableClock } from './helpers/clock.js';
import { startTestBroker, type TestBroker } from './helpers/rabbitmq.js';
import {
	resetStatistics,
	seedAssistant,
	seedUsage,
	USER_ACTIVE,
	USER_ACTIVITY
} from './helpers/statistics.js';

const DAY = '2026-10-09';
// A day of Paris, over for a day and for the life of a request
const AFTER_FINAL = '2026-10-11T22:01:00Z';
const PUBLISHER = 'twake-assistant-statistics';
const PASSWORD = 'statistics-test-password';
const QUEUE = 'statistics-test';

interface Taken {
	routingKey: string;
	messageId: unknown;
	body: { id: string; data: { action: string } };
}

describe('the statistics on the broker of the platform', () => {
	let broker: TestBroker;
	let h: TestHarness;
	let config: Config;

	beforeAll(async () => {
		broker = await startTestBroker();
		// As the platform declares it, and the instance's user, who may write there and nowhere else
		await broker.channel.assertExchange(USER_ACTIVITY, 'topic', { durable: true });
		await broker.channel.assertQueue(QUEUE, { durable: true });
		await broker.channel.bindQueue(QUEUE, USER_ACTIVITY, USER_ACTIVE);
		await broker.addUser(PUBLISHER, PASSWORD, {
			configure: `^${USER_ACTIVITY}$`,
			write: `^${USER_ACTIVITY}$`,
			read: '^$'
		});
		h = await startTestHarness({
			env: {
				STATISTICS_ENABLED: 'true',
				ASSISTANT_TIMEZONE: 'Europe/Paris',
				MATRIX_SERVER_NAME: 'test.local'
			}
		});
		config = { ...h.config, role: 'worker' };
	}, 180_000);
	afterAll(async () => {
		if (h !== undefined) await h.close();
		if (broker !== undefined) await broker.stop();
	});
	beforeEach(async () => {
		await resetStatistics(h.db);
		for (let i = 0; i < 4; i += 1) await broker.channel.get(QUEUE, { noAck: true });
		for (const owner of ['a', 'b', 'c', 'd', 'e']) {
			await seedUsage(h.db, `${owner}@test.local`, DAY, { messages: 2 });
			await seedAssistant(h.db, `${owner}@test.local`);
		}
	});

	async function take(): Promise<Taken[]> {
		const taken: Taken[] = [];
		await until('both events of the day on the queue', async () => {
			for (;;) {
				const message = await broker.channel.get(QUEUE, { noAck: true });
				if (message === false) break;
				taken.push({
					routingKey: message.fields.routingKey,
					messageId: message.properties.messageId,
					body: JSON.parse(message.content.toString('utf8'))
				});
			}
			return taken.length >= 2;
		});
		return taken;
	}

	it('reaches a queue bound to the user-activity exchange, as the worker role publishes it as it starts', async () => {
		const worker = await startWorkerRole({
			config: {
				...config,
				statistics: { amqpUrl: broker.urlFor(PUBLISHER, PASSWORD) }
			},
			db: h.db,
			clock: makeSettableClock(AFTER_FINAL)
		});
		try {
			const events = await take();
			expect(events).toHaveLength(2);
			expect(events.map((e) => e.body.data.action).sort()).toEqual([
				'assistant_daily_suggestions',
				'assistant_daily_usage'
			]);
			for (const event of events) {
				expect(event.routingKey).toBe(USER_ACTIVE);
				expect(event.body).toMatchObject({
					specversion: '1.0',
					source: 'twake://assistant',
					type: USER_ACTIVE,
					data: { category: 'background', properties: { deployment: 'test.local', day: DAY } }
				});
				expect(event.messageId).toBe(event.body.id);
			}
		} finally {
			await worker.stop();
		}
	});

	it('does not stop the worker role when the broker is out of reach, and keeps the day for a later pass', async () => {
		const password = 'unreachable-broker-password';
		const logs = logSink();
		const worker = await startWorkerRole({
			config: {
				...config,
				// Nothing listens on this port
				statistics: { amqpUrl: `amqp://${PUBLISHER}:${password}@127.0.0.1:1/` }
			},
			db: h.db,
			logStream: logs.stream,
			clock: makeSettableClock(AFTER_FINAL)
		});
		try {
			await new Promise((resolve) => setTimeout(resolve, 3000));
			const health = await worker.app.inject({ method: 'GET', url: '/health' });
			expect(health.statusCode).toBe(200);
			const claimed = await h.db.sql`select * from statistics_published`;
			expect(claimed).toHaveLength(0);
			expect(JSON.stringify(logs.lines())).not.toContain(password);
		} finally {
			await expect(worker.stop()).resolves.toBeUndefined();
		}
	});
});
