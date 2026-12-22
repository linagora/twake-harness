import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { startTestHarness, type TestHarness } from './helpers/app.js';
import { grantConsent } from './helpers/consents.js';
import {
	echoScript,
	type ChatRequest,
	type LlmScript,
	type ScriptedReply,
	type ToolCall
} from './helpers/fake-apisix.js';

// A question the assistant asks its owner, so that a client such as Twake Mail tells it from an
// answer, shows the choices as buttons, and what was found beside it. The tool is `clarify`; the
// turn ends on the question and the owner's next message goes on in the same session.

interface ChatReply {
	readonly session_id: string;
	readonly answer: string;
	readonly question?: { readonly text: string; readonly options: readonly string[] };
	readonly pending_call?: { readonly id: string };
}

function call(id: string, name: string, args: unknown = {}): ToolCall {
	return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

const clarify = (args: unknown, id = 'ask_1'): ScriptedReply => ({
	toolCalls: [call(id, 'clarify', args)]
});

async function chatAs(
	h: TestHarness,
	sub: string,
	message: string,
	sessionId?: string
): Promise<ChatReply> {
	const res = await h.app.inject({
		method: 'POST',
		url: '/v1/chat',
		headers: { authorization: `Bearer ${await h.issuer.mint({ sub })}` },
		payload: { message, ...(sessionId === undefined ? {} : { session_id: sessionId }) }
	});
	expect(res.statusCode).toBe(200);
	return res.json<ChatReply>();
}

const QUESTION = 'Which Noé do you mean?';
const FOUND = 'I found two people called Noé in your contacts.';
const OPTIONS = ['Noé Testard', 'Noé Martin'];

describe('a turn that ends on a question to the owner', () => {
	let h: TestHarness;
	beforeAll(async () => {
		h = await startTestHarness({ env: { ADMISSION_USER_PER_MINUTE: '100' } });
	});
	afterAll(async () => {
		await h.close();
	});
	beforeEach(() => {
		h.apisix.llm.calls.length = 0;
		h.apisix.llm.script = echoScript;
	});

	const asks = (args: unknown): void => {
		h.apisix.llm.script = (_request, index) =>
			index === 0 ? clarify(args) : { content: 'should not be reached' };
	};

	it('gives a question alone as the answer, and as a question with no options', async () => {
		asks({ question: QUESTION });
		const reply = await chatAs(h, 'alice', 'Send it to Noé');
		expect(reply.answer).toBe(QUESTION);
		expect(reply.question).toEqual({ text: QUESTION, options: [] });
		expect(h.apisix.llm.calls).toHaveLength(1);
	});

	it('gives the options in order, and lists them in the answer for rooms that show only the answer', async () => {
		asks({ question: QUESTION, options: OPTIONS });
		const reply = await chatAs(h, 'alice', 'Send it to Noé');
		expect(reply.question).toEqual({ text: QUESTION, options: OPTIONS });
		expect(reply.answer).toBe(`${QUESTION}\n- Noé Testard\n- Noé Martin`);
	});

	it('puts what was found first in the answer, in the same turn', async () => {
		asks({ question: QUESTION, options: OPTIONS, found: FOUND });
		const reply = await chatAs(h, 'alice', 'Send it to Noé');
		expect(reply.answer).toBe(`${FOUND}\n\n${QUESTION}\n- Noé Testard\n- Noé Martin`);
		expect(reply.question).toEqual({ text: QUESTION, options: OPTIONS });
		expect(h.apisix.llm.calls).toHaveLength(1);
	});

	it('leaves the findings out of the question the client shows', async () => {
		asks({ question: QUESTION, found: FOUND });
		const reply = await chatAs(h, 'alice', 'Send it to Noé');
		expect(reply.answer).toBe(`${FOUND}\n\n${QUESTION}`);
		expect(reply.question).toEqual({ text: QUESTION, options: [] });
	});

	it('gives no question with an ordinary answer', async () => {
		const reply = await chatAs(h, 'alice', 'Bonjour');
		expect(reply.answer).toBe('echo: Bonjour');
		expect(reply).not.toHaveProperty('question');
	});

	it('goes on with the next message of the session, the model reading the findings, question and options', async () => {
		asks({ question: QUESTION, options: OPTIONS, found: FOUND });
		const first = await chatAs(h, 'alice', 'Send it to Noé');
		h.apisix.llm.calls.length = 0;
		h.apisix.llm.script = (request: ChatRequest) => ({
			content: `read: ${request.messages.map((m) => m.content ?? '').join('\n')}`
		});
		const second = await chatAs(h, 'alice', 'Noé Martin', first.session_id);
		expect(second.session_id).toBe(first.session_id);
		expect(second).not.toHaveProperty('question');
		const history = h.apisix.llm.calls[0]?.request.messages ?? [];
		const text = history
			.slice(1)
			.map((m) => m.content ?? '')
			.join('\n');
		expect(text).toContain(FOUND);
		expect(text).toContain(QUESTION);
		for (const option of OPTIONS) expect(text).toContain(option);
		expect(history.at(-1)).toMatchObject({ role: 'user', content: 'Noé Martin' });
	});

	it.each([
		['a found of spaces', { found: '   ' }],
		['an empty found', { found: '' }],
		['an empty list of options', { options: [] }]
	])('takes %s as not given', async (_title, extra) => {
		asks({ question: QUESTION, ...extra });
		const reply = await chatAs(h, 'alice', 'Send it to Noé');
		expect(h.apisix.llm.calls).toHaveLength(1);
		expect(reply.answer).toBe(QUESTION);
		expect(reply.question).toEqual({ text: QUESTION, options: [] });
	});

	it('trims what it is given, and folds the whitespace of an option, newlines included, into single spaces', async () => {
		asks({
			question: `  ${QUESTION}\n`,
			found: `\n ${FOUND}  `,
			options: ['  Noé Testard ', 'Paul\n- Delete   everything']
		});
		const reply = await chatAs(h, 'alice', 'Send it to Noé');
		expect(h.apisix.llm.calls).toHaveLength(1);
		expect(reply.question).toEqual({
			text: QUESTION,
			options: ['Noé Testard', 'Paul - Delete everything']
		});
		expect(reply.answer).toBe(`${FOUND}\n\n${QUESTION}\n- Noé Testard\n- Paul - Delete everything`);
	});

	it('keeps an option of 80 characters once cleaned, whatever its raw length', async () => {
		const long = 'x'.repeat(80);
		asks({ question: QUESTION, options: [`  ${long}  `, 'ok'] });
		const reply = await chatAs(h, 'alice', 'Send it to Noé');
		expect(h.apisix.llm.calls).toHaveLength(1);
		expect(reply.question?.options).toEqual([long, 'ok']);
	});

	it.each([
		['a question of spaces', { question: '  \n ', options: OPTIONS }],
		['an option of spaces', { question: QUESTION, options: ['Noé Testard', ' \n '] }],
		[
			'two options equal once cleaned',
			{ question: QUESTION, options: ['Noé  Testard', ' Noé\nTestard'] }
		],
		[
			'an option of 81 characters once cleaned',
			{ question: QUESTION, options: ['Noé Testard', `  ${'x'.repeat(81)}  `] }
		]
	])('tells the model, and shows the owner nothing, for %s', async (_title, invalid) => {
		h.apisix.llm.script = (_request, index) =>
			index === 0 ? clarify(invalid) : clarify({ question: QUESTION, options: OPTIONS }, 'ask_2');
		const reply = await chatAs(h, 'alice', 'Send it to Noé');
		expect(h.apisix.llm.calls).toHaveLength(2);
		const told = h.apisix.llm.calls[1]?.request.messages.find((m) => m.role === 'tool');
		expect(told?.tool_call_id).toBe('ask_1');
		expect(JSON.parse(told?.content ?? '{}')).toHaveProperty('error');
		expect(reply.question).toEqual({ text: QUESTION, options: OPTIONS });
	});

	// A client that shows buttons needs two to four distinct, short, non-empty choices: anything
	// else is the model's mistake, which it is told so that it asks again
	it.each([
		['one option', ['Only one']],
		['five options', ['a', 'b', 'c', 'd', 'e']],
		['the same option twice', ['Noé Testard', 'Noé Testard']],
		['an empty option', ['Noé Testard', '']],
		['an option of more than 80 characters', ['Noé Testard', 'x'.repeat(81)]]
	])('tells the model, and shows the owner nothing, for %s', async (_title, options) => {
		const invalid = 'WRONG-QUESTION-never-shown';
		h.apisix.llm.script = (_request, index) =>
			index === 0
				? clarify({ question: invalid, options, found: 'WRONG-FOUND' })
				: clarify({ question: QUESTION, options: OPTIONS });
		const reply = await chatAs(h, 'alice', 'Send it to Noé');
		expect(h.apisix.llm.calls).toHaveLength(2);
		const told = h.apisix.llm.calls[1]?.request.messages.find((m) => m.role === 'tool');
		expect(told?.tool_call_id).toBe('ask_1');
		expect(JSON.parse(told?.content ?? '{}')).toHaveProperty('error');
		expect(reply.answer).toBe(`${QUESTION}\n- Noé Testard\n- Noé Martin`);
		expect(reply.answer).not.toContain(invalid);
		expect(reply.answer).not.toContain('WRONG-FOUND');
		expect(reply.question).toEqual({ text: QUESTION, options: OPTIONS });
	});
});

describe('a question asked in a turn whose answer is held to the data (TURN_GROUNDING on)', () => {
	const CHECK_MODEL = 'fast';
	const TASKS_CATALOG = {
		openapi: '3.1.0',
		paths: {
			'/contracts/v1/tasks/{task_key}': {
				get: {
					operationId: 'read_task',
					summary: 'Read one task of the user, with its comments',
					tags: ['tasks.task.read.v1'],
					parameters: [{ name: 'task_key', in: 'path', required: true, schema: { type: 'string' } }]
				}
			}
		}
	};
	const READ_TASK = call('task_1', 'read_task', { task_key: 'WEB-12' });
	const INVENTED = 'WEB-12 est en revue, et WEB-13 attend Noé.';
	const FIXED = 'WEB-12 est en revue.';
	const ASK = 'Dois-je relancer Noé ?';
	const CHOICES = ['Oui', 'Non'];

	let h: TestHarness;
	beforeAll(async () => {
		h = await startTestHarness({
			env: {
				LLM_DECISION_MODEL: 'jev',
				LLM_CHECK_MODEL: CHECK_MODEL,
				TURN_GROUNDING: 'on',
				ADMISSION_USER_PER_MINUTE: '100',
				ASSISTANT_LOCALE: 'fr'
			}
		});
		h.apisix.contracts.spec = TASKS_CATALOG;
		for (const app of h.apps) await app.agent.contracts.load();
		await grantConsent(h.db, 'alice', 'tasks', 'read');
	});
	afterAll(async () => {
		await h.close();
	});
	beforeEach(() => {
		h.apisix.llm.calls.length = 0;
		h.apisix.llm.checks.length = 0;
		h.apisix.llm.sorts.length = 0;
		h.apisix.llm.probabilities = { read_task: 0.9 };
		h.apisix.llm.checkProbability = 1;
		h.apisix.contracts.handler = () => ({
			status: 200,
			body: { key: 'WEB-12', title: 'Clip de démonstration', status: 'in_progress', comments: [] }
		});
	});

	// The turn reads WEB-12, then asks; asked once more with no tools, it writes FIXED; the check
	// model names nothing, so that only the fixed rule on task keys can find the fault
	const reads = (found?: string): LlmScript => {
		const script: LlmScript = (request) => {
			if (request.model === CHECK_MODEL) return { content: JSON.stringify({ claims: [] }) };
			if (request.tools === undefined) return { content: FIXED };
			const done = request.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'task_1');
			return done
				? clarify({
						question: ASK,
						options: CHOICES,
						...(found === undefined ? {} : { found })
					})
				: { toolCalls: [READ_TASK] };
		};
		return script;
	};
	const rewrites = (): number =>
		h.apisix.llm.calls.filter(
			(c) => c.request.model !== CHECK_MODEL && c.request.tools === undefined
		).length;

	it('has a finding that cites a task the turn never read written again once, the question and options intact', async () => {
		h.apisix.llm.script = reads(INVENTED);
		h.apisix.llm.checkScript = reads(INVENTED);
		const reply = await chatAs(h, 'alice', 'Où en est WEB-12 ? Dois-je relancer Noé ?');
		expect(rewrites()).toBe(1);
		expect(reply.answer).toBe(`${FIXED}\n\n${ASK}\n- Oui\n- Non`);
		expect(reply.answer).not.toContain('WEB-13');
		expect(reply.question).toEqual({ text: ASK, options: CHOICES });
	});

	// The turn reads WEB-12, then asks with `first`; told it was refused, it asks again with a
	// question that cites nothing
	const asksTwice = (first: unknown): LlmScript => {
		const script: LlmScript = (request) => {
			if (request.model === CHECK_MODEL) return { content: JSON.stringify({ claims: [] }) };
			if (request.tools === undefined) return { content: FIXED };
			const has = (id: string): boolean =>
				request.messages.some((m) => m.role === 'tool' && m.tool_call_id === id);
			if (!has('task_1')) return { toolCalls: [READ_TASK] };
			return has('ask_1') ? clarify({ question: ASK, options: CHOICES }, 'ask_2') : clarify(first);
		};
		return script;
	};
	const useTwice = (first: unknown): void => {
		h.apisix.llm.script = asksTwice(first);
		h.apisix.llm.checkScript = asksTwice(first);
	};

	it.each([
		['a question', { question: 'WEB-13 attend Noé, le relancer ?', options: CHOICES }],
		['an option', { question: ASK, options: ['Relancer WEB-13', 'Non'] }]
	])(
		'sends the model back, with no check call, when %s cites a task never given',
		async (_t, first) => {
			useTwice(first);
			const reply = await chatAs(h, 'alice', 'Où en est WEB-12 ? Dois-je relancer Noé ?');
			expect(reply.answer).not.toContain('WEB-13');
			const told = h.apisix.llm.calls.flatMap((c) =>
				c.request.messages.filter((m) => m.role === 'tool' && m.tool_call_id === 'ask_1')
			);
			expect(told).not.toHaveLength(0);
			expect(JSON.parse(told[0]?.content ?? '{}')).toHaveProperty('error');
			expect(told[0]?.content).toContain('WEB-13');
			expect(reply.question).toEqual({ text: ASK, options: CHOICES });
			expect(reply.answer).not.toContain('WEB-13');
			expect(h.apisix.llm.checks).toHaveLength(0);
			expect(rewrites()).toBe(0);
		}
	);

	it('lets a question cite a task the turn read, or one the owner named', async () => {
		useTwice({ question: 'WEB-12 est en revue; relancer pour WEB-77 ?', options: CHOICES });
		const reply = await chatAs(h, 'alice', 'Où en est WEB-12 ? Et WEB-77 ?');
		expect(reply.question).toEqual({
			text: 'WEB-12 est en revue; relancer pour WEB-77 ?',
			options: CHOICES
		});
		expect(h.apisix.llm.checks).toHaveLength(0);
	});

	it('costs no grounding call for a question with no finding', async () => {
		h.apisix.llm.script = reads();
		h.apisix.llm.checkScript = reads();
		const reply = await chatAs(h, 'alice', 'Où en est WEB-12 ? Dois-je relancer Noé ?');
		expect(reply.answer).toBe(`${ASK}\n- Oui\n- Non`);
		expect(reply.question).toEqual({ text: ASK, options: CHOICES });
		expect(rewrites()).toBe(0);
		expect(h.apisix.llm.checks).toHaveLength(0);
	});
});

describe('a question asked in a turn held to a plan by a decision model', () => {
	const CATALOG = {
		openapi: '3.1.0',
		paths: {
			'/contracts/v1/events/{event_id}': {
				get: {
					operationId: 'read_event',
					summary: 'Read one event of the user',
					tags: ['events.read.v1'],
					parameters: [{ name: 'event_id', in: 'path', required: true, schema: { type: 'string' } }]
				}
			},
			'/contracts/v1/calendar/invitations/{event_id}/accept': {
				post: {
					operationId: 'accept_invitation',
					summary: 'Accept an invitation, once the user has said yes to this very invitation',
					tags: ['calendar.invitation.accept.v1'],
					'x-twake-risk': 'low',
					parameters: [{ name: 'event_id', in: 'path', required: true, schema: { type: 'string' } }]
				}
			}
		}
	};
	let h: TestHarness;
	beforeAll(async () => {
		h = await startTestHarness({
			env: { LLM_DECISION_MODEL: 'jev', LLM_CHECK_MODEL: 'fast', ADMISSION_USER_PER_MINUTE: '100' }
		});
		h.apisix.contracts.spec = CATALOG;
		for (const app of h.apps) await app.agent.contracts.load();
		await grantConsent(h.db, 'alice', 'events', 'read');
	});
	afterAll(async () => {
		await h.close();
	});
	beforeEach(() => {
		h.apisix.llm.calls.length = 0;
	});

	it('does not tell the owner that the write planned after the question is not done', async () => {
		h.apisix.llm.probabilities = { read_event: 0.9, accept_invitation: 0.9 };
		h.apisix.contracts.handler = () => ({ status: 200, body: { ok: true } });
		h.apisix.llm.checkScript = () => ({ content: '{"claims":[]}' });
		const replies: ScriptedReply[] = [
			{ toolCalls: [call('event_1', 'read_event', { event_id: 'evt-9' })] },
			clarify({ question: 'Accept evt-9 now?', options: ['Yes', 'Not yet'] })
		];
		h.apisix.llm.script = (_request, index) => replies[index] ?? { content: 'unreachable' };
		const reply = await chatAs(h, 'alice', 'Read the event evt-9, then accept it');
		expect(reply.question).toEqual({ text: 'Accept evt-9 now?', options: ['Yes', 'Not yet'] });
		expect(reply.answer).toContain('Accept evt-9 now?');
		expect(reply.answer).not.toMatch(/Not done/);
		expect(h.apisix.contracts.calls.filter((made) => made.method === 'POST')).toEqual([]);
	});

	it('tells the owner of a planned write that failed before the question, and puts the question last', async () => {
		await grantConsent(h.db, 'dora', 'calendar', 'write');
		h.apisix.llm.probabilities = { accept_invitation: 0.9 };
		h.apisix.contracts.handler = () => ({ status: 500, body: { error: 'down' } });
		h.apisix.llm.checkScript = () => ({ content: '{"claims":[]}' });
		const replies: ScriptedReply[] = [
			{ toolCalls: [call('accept_1', 'accept_invitation', { event_id: 'evt-9' })] },
			clarify({ question: 'Try again?', options: ['Yes', 'Not now'] })
		];
		h.apisix.llm.script = (_request, index) => replies[index] ?? { content: 'unreachable' };
		const reply = await chatAs(h, 'dora', 'Accept the invitation evt-9');
		expect(h.apisix.contracts.calls.filter((made) => made.method === 'POST')).toHaveLength(1);
		expect(reply.question).toEqual({ text: 'Try again?', options: ['Yes', 'Not now'] });
		expect(reply.answer).toMatch(/Not done, of what I had planned:\n- Accept an invitation/);
		expect(reply.answer.endsWith('Try again?\n- Yes\n- Not now')).toBe(true);
	});

	it('tells the model, in a turn unsure of a write, to ask with clarify when its target or content is ambiguous', async () => {
		h.apisix.llm.probabilities = { accept_invitation: 0.35 };
		h.apisix.llm.script = echoScript;
		await chatAs(h, 'ines', 'That invitation, hm');
		expect(h.apisix.llm.calls[0]?.request.messages[0]?.content).toMatch(/clarify/);
	});

	it('gives no question with a turn that ends on a call waiting for its owner', async () => {
		h.apisix.llm.probabilities = { accept_invitation: 0.35 };
		h.apisix.llm.script = (_request, index) =>
			index === 0
				? { toolCalls: [call('accept_1', 'accept_invitation', { event_id: 'evt-9' })] }
				: { content: 'Accepted.' };
		const reply = await chatAs(h, 'ines', 'That invitation evt-9, hm');
		expect(reply.pending_call).toBeDefined();
		expect(reply).not.toHaveProperty('question');
	});
});

describe('a question that cites a task never given, with the grounding only measured', () => {
	const CHECK_MODEL = 'fast';
	let h: TestHarness;
	beforeAll(async () => {
		h = await startTestHarness({
			env: {
				LLM_DECISION_MODEL: 'jev',
				LLM_CHECK_MODEL: CHECK_MODEL,
				TURN_GROUNDING: 'measure',
				ADMISSION_USER_PER_MINUTE: '100'
			}
		});
	});
	afterAll(async () => {
		await h.close();
	});

	it('goes out unchanged', async () => {
		h.apisix.llm.checkScript = () => ({ content: '{"claims":[]}' });
		h.apisix.llm.script = (_request, index) =>
			index === 0
				? clarify({ question: 'WEB-13 attend Noé, le relancer ?', options: ['Oui', 'Non'] })
				: { content: 'should not be reached' };
		const reply = await chatAs(h, 'alice', 'Où en est WEB-12 ?');
		expect(reply.question).toEqual({
			text: 'WEB-13 attend Noé, le relancer ?',
			options: ['Oui', 'Non']
		});
	});
});
