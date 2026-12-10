import { describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';

const base = {
	DATABASE_URL: 'postgres://x@localhost/x',
	AUTH_JWKS_URL: 'https://example.test/jwks',
	AUTH_ISSUER: 'https://example.test/',
	AUTH_AUDIENCE: 'twake-harness',
	APISIX_BASE_URL: 'http://apisix.test',
	APISIX_CONSUMER_KEY: 'k'
};
const BROKER = 'amqps://stats:s3cret-password@broker.test:5671/';
const ROLES = {
	api: { ...base, HARNESS_ROLE: 'api' },
	worker: { ...base, HARNESS_ROLE: 'worker', MATRIX_SERVER_NAME: 'test.local' },
	matrix: {
		...base,
		HARNESS_ROLE: 'matrix',
		MATRIX_SERVER_NAME: 'test.local',
		MATRIX_HS_TOKEN: 'hs'
	}
} as const;

describe('the settings of the usage statistics', () => {
	it('are off unless the deployment turns them on, whatever the role', () => {
		for (const env of Object.values(ROLES)) {
			expect(loadConfig(env).statistics).toBeNull();
			expect(loadConfig({ ...env, STATISTICS_ENABLED: 'false' }).statistics).toBeNull();
		}
	});

	it('say nothing of a broker address they do not use', () => {
		// Off, the address is never read: a wrong one stops no start
		expect(
			loadConfig({ ...ROLES.worker, STATISTICS_AMQP_URL: 'not an address' }).statistics
		).toBeNull();
	});

	it('are read by every role, and only the worker needs the broker', () => {
		expect(loadConfig({ ...ROLES.api, STATISTICS_ENABLED: 'true' }).statistics).not.toBeNull();
		expect(loadConfig({ ...ROLES.matrix, STATISTICS_ENABLED: 'true' }).statistics).not.toBeNull();
		expect(
			loadConfig({ ...ROLES.worker, STATISTICS_ENABLED: 'true', STATISTICS_AMQP_URL: BROKER })
				.statistics
		).toEqual({ amqpUrl: BROKER });
	});

	it('refuse, at startup, a worker with no broker to publish to, without ever printing its address', () => {
		for (const address of [undefined, '', 'not an address', 'http://stats:s3cret-password@host/']) {
			const env = {
				...ROLES.worker,
				STATISTICS_ENABLED: 'true',
				...(address === undefined ? {} : { STATISTICS_AMQP_URL: address })
			};
			expect(() => loadConfig(env)).toThrow(/^invalid configuration: .*STATISTICS_AMQP_URL/);
			let message = '';
			try {
				loadConfig(env);
			} catch (err: unknown) {
				message = String(err);
			}
			expect(message).not.toContain('s3cret-password');
		}
	});

	it('refuse a worker that does not know the deployment it counts for', () => {
		expect(() =>
			loadConfig({
				...ROLES.worker,
				MATRIX_SERVER_NAME: '',
				STATISTICS_ENABLED: 'true',
				STATISTICS_AMQP_URL: BROKER
			})
		).toThrow(/^invalid configuration: .*MATRIX_SERVER_NAME/);
	});

	it('take the deployment from its server name, never from a setting of their own', () => {
		const config = loadConfig({
			...ROLES.worker,
			STATISTICS_ENABLED: 'true',
			STATISTICS_AMQP_URL: BROKER,
			STATISTICS_DEPLOYMENT: 'elsewhere.test'
		});
		expect(config.matrix.serverName).toBe('test.local');
		expect(config.statistics).toEqual({ amqpUrl: BROKER });
		expect(JSON.stringify(config)).not.toContain('elsewhere.test');
	});

	it('accept true or false only', () => {
		expect(() => loadConfig({ ...ROLES.api, STATISTICS_ENABLED: 'yes' })).toThrow(
			/STATISTICS_ENABLED/
		);
	});
});
