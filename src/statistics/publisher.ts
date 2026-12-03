import { RabbitMQClient } from '@linagora/rabbitmq-client';
import type { FastifyBaseLogger } from 'fastify';

import { timeLibraryConnections } from '../wakeups/connect-timeout.js';
import { brokerLogger } from '../wakeups/logs.js';

// The exchange of the platform the statistics go to
export const USER_ACTIVITY_EXCHANGE = 'user-activity';

// How long an event, or the closing of the connection, has to be confirmed by a broker that
// answers, before it counts as refused
const BROKER_TIMEOUT_MS = 30_000;

export interface StatisticsPublisher {
	publish(routingKey: string, event: Record<string, unknown>, messageId: string): Promise<void>;
	close(): Promise<void>;
}

// Rejects when the promise does not settle in time, so that a broker that never answers stops
// nothing
async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error('the broker did not answer in time')), ms);
	});
	try {
		return await Promise.race([promise, late]);
	} finally {
		clearTimeout(timer);
	}
}

// Publishes on the exchange of the platform, which the library declares durable and topic when it
// is not there. The connection opens at the first event, so that a day with nothing to tell opens
// none, and each event tries once: the worker's next pass tries the day again.
export function amqpStatisticsPublisher(url: string, log: FastifyBaseLogger): StatisticsPublisher {
	timeLibraryConnections();
	let client: RabbitMQClient | null = null;
	let closed = false;

	async function drop(): Promise<void> {
		const old = client;
		client = null;
		await within(old?.close() ?? Promise.resolve(), BROKER_TIMEOUT_MS).catch(() => undefined);
	}

	return {
		publish: async (routingKey, event, messageId) => {
			if (closed) throw new Error('the publisher is closed');
			if (client?.isConnected() !== true) {
				await drop();
				client = new RabbitMQClient({
					url,
					logger: brokerLogger(log),
					initMaxAttempts: 1,
					publishMaxAttempts: 1
				});
			}
			const current = client;
			try {
				await within(
					current
						.init()
						.then(() => current.publish(USER_ACTIVITY_EXCHANGE, routingKey, event, { messageId })),
					BROKER_TIMEOUT_MS
				);
			} catch (err: unknown) {
				if (client === current) await drop();
				throw err;
			}
		},
		close: async () => {
			closed = true;
			await drop();
		}
	};
}
