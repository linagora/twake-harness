import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startTestHarness, type TestHarness } from './helpers/app.js';

// No call has this id: a token let through gets a 404, one refused a 401
const UNKNOWN_CALL = '/v1/pending-calls/00000000-0000-4000-8000-000000000000';

async function statusOf(
	h: TestHarness,
	aud: string,
	method: 'GET' | 'POST',
	url: string
): Promise<number> {
	const token = await h.issuer.mint({ sub: 'alice@test.local', aud });
	const res = await h.app.inject({
		method,
		url,
		headers: { authorization: `Bearer ${token}` },
		...(method === 'POST' ? { payload: {} } : {})
	});
	return res.statusCode;
}

describe('the audiences that answer a call', () => {
	let h: TestHarness;
	beforeAll(async () => {
		h = await startTestHarness({ env: { AUTH_ANSWER_AUDIENCES: 'twakespace, other-buttons' } });
	});
	afterAll(async () => {
		await h.close();
	});

	it('lets a token of one of them say yes or no to a call, and nothing else', async () => {
		expect(h.config.auth.answerAudiences).toEqual(['twakespace', 'other-buttons']);
		expect(await statusOf(h, 'twakespace', 'POST', `${UNKNOWN_CALL}/approve`)).toBe(404);
		expect(await statusOf(h, 'other-buttons', 'POST', `${UNKNOWN_CALL}/refuse`)).toBe(404);
		expect(await statusOf(h, 'twakespace', 'GET', '/v1/me')).toBe(401);
		expect(await statusOf(h, 'twakespace', 'GET', '/v1/pending-calls')).toBe(401);
		expect(await statusOf(h, 'twakespace', 'POST', '/v1/chat')).toBe(401);
	});

	it('still takes the harness audience everywhere, and no other audience anywhere', async () => {
		expect(await statusOf(h, h.issuer.audience, 'GET', '/v1/me')).toBe(200);
		expect(await statusOf(h, h.issuer.audience, 'POST', `${UNKNOWN_CALL}/approve`)).toBe(404);
		expect(await statusOf(h, 'somebody-else', 'POST', `${UNKNOWN_CALL}/approve`)).toBe(401);
		expect(await statusOf(h, 'somebody-else', 'GET', '/v1/me')).toBe(401);
	});
});

describe('without audiences to answer a call', () => {
	let h: TestHarness;
	beforeAll(async () => {
		h = await startTestHarness();
	});
	afterAll(async () => {
		await h.close();
	});

	it('takes the harness audience alone, on the yes and the no too', async () => {
		expect(h.config.auth.answerAudiences).toEqual([]);
		expect(await statusOf(h, 'twakespace', 'POST', `${UNKNOWN_CALL}/approve`)).toBe(401);
		expect(await statusOf(h, 'twakespace', 'POST', `${UNKNOWN_CALL}/refuse`)).toBe(401);
		expect(await statusOf(h, h.issuer.audience, 'POST', `${UNKNOWN_CALL}/refuse`)).toBe(404);
	});
});

describe('the audiences of client applications', () => {
	let h: TestHarness;
	beforeAll(async () => {
		h = await startTestHarness({
			env: {
				AUTH_CLIENT_AUDIENCES: 'twake-mail, other-client',
				AUTH_ANSWER_AUDIENCES: 'twakespace'
			}
		});
	});
	afterAll(async () => {
		await h.close();
	});

	it("lets a token of one of them hold the owner's conversation, and nothing else", async () => {
		expect(h.config.auth.clientAudiences).toEqual(['twake-mail', 'other-client']);
		expect(await statusOf(h, 'twake-mail', 'POST', '/v1/chat')).toBe(400);
		expect(await statusOf(h, 'other-client', 'GET', '/v1/pending-calls')).toBe(200);
		expect(await statusOf(h, 'twake-mail', 'POST', `${UNKNOWN_CALL}/approve`)).toBe(404);
		expect(await statusOf(h, 'twake-mail', 'POST', `${UNKNOWN_CALL}/refuse`)).toBe(404);
		for (const url of [
			'/v1/me',
			'/v1/skills',
			'/v1/memory',
			'/v1/suggestions/settings',
			'/v1/consents',
			'/v1/assistants/me'
		]) {
			expect(await statusOf(h, 'twake-mail', 'GET', url)).toBe(401);
		}
		expect(await statusOf(h, 'twake-mail', 'POST', '/v1/tool')).toBe(401);
		expect(
			await statusOf(h, 'twake-mail', 'POST', '/v1/provisioning/assistants/a@b.c/recover')
		).toBe(401);
	});

	it('lets a token of a client application ask for meeting slots, which an answer audience or a stranger may not', async () => {
		// No body: a token let through gets a 400, one refused a 401
		expect(await statusOf(h, 'twake-mail', 'POST', '/v1/meeting-slots')).toBe(400);
		expect(await statusOf(h, 'other-client', 'POST', '/v1/meeting-slots')).toBe(400);
		expect(await statusOf(h, h.issuer.audience, 'POST', '/v1/meeting-slots')).toBe(400);
		expect(await statusOf(h, 'twakespace', 'POST', '/v1/meeting-slots')).toBe(401);
		expect(await statusOf(h, 'somebody-else', 'POST', '/v1/meeting-slots')).toBe(401);
	});

	it('keeps the answer audiences to the answer routes, and takes the harness audience everywhere', async () => {
		expect(await statusOf(h, 'twakespace', 'POST', `${UNKNOWN_CALL}/approve`)).toBe(404);
		expect(await statusOf(h, 'twakespace', 'POST', '/v1/chat')).toBe(401);
		expect(await statusOf(h, 'somebody-else', 'POST', '/v1/chat')).toBe(401);
		expect(await statusOf(h, h.issuer.audience, 'GET', '/v1/me')).toBe(200);
	});

	it('keeps the principal the subject of the token, as for the harness audience', async () => {
		const token = await h.issuer.mint({ sub: 'alice@test.local', aud: 'twake-mail' });
		const res = await h.app.inject({
			method: 'GET',
			url: '/v1/pending-calls',
			headers: { authorization: `Bearer ${token}` }
		});
		expect(res.json()).toEqual({ pending_calls: [] });
	});
});

describe('without audiences of client applications', () => {
	it('is empty by default', async () => {
		const h = await startTestHarness();
		try {
			expect(h.config.auth.clientAudiences).toEqual([]);
			expect(await statusOf(h, 'twake-mail', 'POST', '/v1/chat')).toBe(401);
			expect(await statusOf(h, 'twake-mail', 'POST', '/v1/meeting-slots')).toBe(401);
		} finally {
			await h.close();
		}
	});
});
