import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startTestHarness, type TestHarness } from './helpers/app.js';

const MAIL = 'https://mail.example.org';

async function preflight(
	h: TestHarness,
	url: string,
	origin: string,
	method = 'POST'
): Promise<{ status: number; headers: Record<string, unknown> }> {
	const res = await h.app.inject({
		method: 'OPTIONS',
		url,
		headers: {
			origin,
			'access-control-request-method': method,
			'access-control-request-headers': 'authorization,content-type'
		}
	});
	return { status: res.statusCode, headers: res.headers };
}

describe('the origins of client applications', () => {
	let h: TestHarness;
	beforeAll(async () => {
		h = await startTestHarness({
			env: {
				AUTH_CLIENT_AUDIENCES: 'twake-mail',
				CORS_ALLOWED_ORIGINS: `${MAIL}, https://other.example.org`
			}
		});
	});
	afterAll(async () => {
		await h.close();
	});

	it('answers the preflight of an allowed origin on the conversation routes, without credentials', async () => {
		expect(h.config.corsAllowedOrigins).toEqual([MAIL, 'https://other.example.org']);
		for (const [url, method] of [
			['/v1/chat', 'POST'],
			['/v1/pending-calls', 'GET'],
			['/v1/pending-calls/00000000-0000-4000-8000-000000000000/approve', 'POST'],
			['/v1/pending-calls/00000000-0000-4000-8000-000000000000/refuse', 'POST']
		] as const) {
			const { status, headers } = await preflight(h, url, MAIL, method);
			expect(status).toBe(204);
			expect(headers['access-control-allow-origin']).toBe(MAIL);
			expect(headers['access-control-allow-methods']).toContain(method);
			expect(headers['access-control-allow-headers']).toBe('Authorization, Content-Type');
			expect(headers['access-control-allow-credentials']).toBeUndefined();
			expect(headers['vary']).toContain('Origin');
		}
	});

	it('answers the preflight of an allowed origin on the meeting slots route, without credentials, and of no other origin', async () => {
		const { status, headers } = await preflight(h, '/v1/meeting-slots', MAIL);
		expect(status).toBe(204);
		expect(headers['access-control-allow-origin']).toBe(MAIL);
		expect(headers['access-control-allow-methods']).toContain('POST');
		expect(headers['access-control-allow-headers']).toBe('Authorization, Content-Type');
		expect(headers['access-control-allow-credentials']).toBeUndefined();
		expect(headers['vary']).toContain('Origin');
		const other = await preflight(h, '/v1/meeting-slots', 'https://evil.example.org');
		expect(other.headers['access-control-allow-origin']).toBeUndefined();
	});

	it('answers no preflight of another origin, nor on another route', async () => {
		const other = await preflight(h, '/v1/chat', 'https://evil.example.org');
		expect(other.headers['access-control-allow-origin']).toBeUndefined();
		for (const url of ['/v1/me', '/v1/skills', '/v1/tool']) {
			const { headers } = await preflight(h, url, MAIL);
			expect(headers['access-control-allow-origin']).toBeUndefined();
		}
	});

	it('lets the browser read the answer of an allowed origin on these routes only', async () => {
		const token = await h.issuer.mint({ sub: 'alice@test.local', aud: 'twake-mail' });
		const headers = { authorization: `Bearer ${token}`, origin: MAIL };
		const ok = await h.app.inject({ method: 'GET', url: '/v1/pending-calls', headers });
		expect(ok.headers['access-control-allow-origin']).toBe(MAIL);
		const me = await h.app.inject({ method: 'GET', url: '/v1/me', headers });
		expect(me.headers['access-control-allow-origin']).toBeUndefined();
		const refused = await h.app.inject({
			method: 'POST',
			url: '/v1/chat',
			headers: { origin: MAIL }
		});
		expect(refused.statusCode).toBe(401);
		expect(refused.headers['access-control-allow-origin']).toBe(MAIL);
		const slots = await h.app.inject({
			method: 'POST',
			url: '/v1/meeting-slots',
			headers: { origin: MAIL }
		});
		expect(slots.statusCode).toBe(401);
		expect(slots.headers['access-control-allow-origin']).toBe(MAIL);
	});
});

describe('without allowed origins', () => {
	it('answers no origin', async () => {
		const h = await startTestHarness();
		try {
			expect(h.config.corsAllowedOrigins).toEqual([]);
			const { headers } = await preflight(h, '/v1/chat', MAIL);
			expect(headers['access-control-allow-origin']).toBeUndefined();
		} finally {
			await h.close();
		}
	});
});
