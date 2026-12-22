import { z } from 'zod';

import type { Metrics } from '../metrics/metrics.js';

export type LlmRole = 'system' | 'user' | 'assistant' | 'tool';

export interface LlmToolCall {
	readonly id: string;
	readonly type: 'function';
	readonly function: { readonly name: string; readonly arguments: string };
}

export interface LlmMessage {
	readonly role: LlmRole;
	readonly content: string | null;
	readonly tool_calls?: readonly LlmToolCall[];
	readonly tool_call_id?: string;
	readonly name?: string;
}

export interface LlmToolDefinition {
	readonly type: 'function';
	readonly function: {
		readonly name: string;
		readonly description: string;
		readonly parameters: Record<string, unknown>;
	};
}

export interface LlmUsage {
	readonly promptTokens: number;
	readonly completionTokens: number;
}

export interface LlmCompletion {
	readonly content: string | null;
	readonly reasoning: string | null;
	readonly toolCalls: readonly LlmToolCall[];
	readonly finishReason: string | null;
	readonly usage: LlmUsage | null;
	// How long the call took, from the request to its answer read
	readonly durationMs: number;
}

// What one call may change from the client's defaults
export interface LlmCallOptions {
	readonly maxTokens?: number;
	// Another model of the gateway than the client's own, such as a faster one for a short check
	readonly model?: string;
	// A shorter time limit than the client's, for a call somebody waits for
	readonly timeoutMs?: number;
}

// A model as one caller uses it, made by `LlmModel.as`: a Twake gateway is told by each call it
// makes whose it is and why
export interface LlmClient {
	readonly model: string;
	// The token budget of a call that does not set its own
	readonly maxTokens: number;
	complete(
		messages: readonly LlmMessage[],
		tools: readonly LlmToolDefinition[],
		options?: LlmCallOptions
	): Promise<LlmCompletion>;
}

// Whose a model call is and why, as the Twake gateway counts it
export interface Attribution {
	// The typed identifier of the end user (`email:` and their address), or null for a call that no
	// user started and that no user's usage holds: the gateway counts it as the deployment's own
	readonly user: string | null;
	// The feature that makes the call, `harness.` and its name, as the gateway's services list it
	readonly serviceDetail: string;
	// Whether a person's action started the call, or the harness did on its own
	readonly initiator: 'user' | 'system';
	// What links the call, in the gateway's logs, to its turn, brief, suggestion or sorting
	readonly correlationId?: string | undefined;
}

// Where the calls of a model go, and how the gateway there knows the harness
export type LlmRoute =
	// APISIX's route to the AI gateway, as the harness always called it: its consumer key in the
	// `apikey` header, and no word of who a call is for, which that route does not count
	| { readonly kind: 'apisix'; readonly baseUrl: URL; readonly consumerKey: string }
	// The Twake AI gateway, at its root: the key it gave the harness as a bearer token, and each call
	// naming its user, its service detail and its initiator
	| { readonly kind: 'ai-gateway'; readonly baseUrl: URL; readonly key: string };

// A model of a gateway that is not yet anyone's. It makes no call: a call is made by a client, which
// is told whose the calls are, so that none goes out with no one named. The model is shared by
// everyone; the client of a turn, a brief or a sorting is made for that call alone.
export interface LlmModel {
	as(attribution: Attribution): LlmClient;
}

export interface LlmModelOptions {
	readonly route: LlmRoute;
	readonly model: string;
	readonly maxTokens: number;
	readonly timeoutMs: number;
	readonly fetchImpl?: typeof fetch;
	// Where every call that failed is logged, with its kind and how long it took: one line for
	// every caller, so that the calls that timed out are counted against those that answered
	readonly log?: { warn(fields: Record<string, unknown>, msg: string): void };
	// Where every call is timed, and its tokens counted
	readonly metrics?: Metrics;
}

// What went wrong with a call: it ran past timeoutMs, the gateway answered an HTTP error, the
// request never reached it, or its answer could not be read as a completion
export type LlmFailureKind = 'timeout' | 'http' | 'network' | 'answer';

export interface LlmFailure {
	readonly kind: LlmFailureKind;
	readonly durationMs: number;
	readonly status?: number;
	readonly cause?: unknown;
}

export class LlmError extends Error {
	override readonly name = 'LlmError';
	readonly kind: LlmFailureKind;
	readonly durationMs: number;
	readonly status: number | undefined;

	constructor(message: string, failure: LlmFailure) {
		super(message, failure.cause === undefined ? {} : { cause: failure.cause });
		this.kind = failure.kind;
		this.durationMs = failure.durationMs;
		this.status = failure.status;
	}
}

function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

// A fetch that failed: as the signal of the call fired, or otherwise, as told by where it failed
function kindOf(err: unknown, otherwise: LlmFailureKind): LlmFailureKind {
	return err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : otherwise;
}

const toolCallSchema = z.object({
	id: z.string(),
	type: z.literal('function'),
	function: z.object({ name: z.string(), arguments: z.string() })
});

const choiceSchema = z.object({
	message: z.object({
		content: z.string().nullable().optional(),
		reasoning_content: z.string().nullable().optional(),
		tool_calls: z.array(toolCallSchema).optional()
	}),
	finish_reason: z.string().nullable().optional()
});

// At least one choice: the first is the answer
const completionSchema = z.object({
	choices: z.tuple([choiceSchema]).rest(choiceSchema),
	usage: z.object({ prompt_tokens: z.number(), completion_tokens: z.number() }).partial().optional()
});

const THINK_BLOCK = /<think>([\s\S]*?)<\/think>\s*/g;

// Reasoning models return their deliberation either as a separate field or inline in think
// tags. Both are kept for the logs and neither reaches the caller.
export function splitReasoning(
	content: string | null,
	reasoningField: string | null
): { content: string | null; reasoning: string | null } {
	const parts: string[] = [];
	if (reasoningField !== null && reasoningField.length > 0) parts.push(reasoningField);
	let visible = content;
	if (visible !== null) {
		for (const match of visible.matchAll(THINK_BLOCK)) {
			const inner = match[1];
			if (inner !== undefined && inner.trim().length > 0) parts.push(inner.trim());
		}
		visible = visible.replace(THINK_BLOCK, '').trim();
	}
	return { content: visible, reasoning: parts.length === 0 ? null : parts.join('\n\n') };
}

export function makeLlmModel(options: LlmModelOptions): LlmModel {
	const fetchImpl = options.fetchImpl ?? fetch;
	const wire = wireOf(options.route);
	return {
		as: (attribution) => ({
			model: options.model,
			maxTokens: options.maxTokens,
			async complete(messages, tools, callOptions) {
				const named = wire.identify(attribution);
				const body = { ...requestOf(options, messages, tools, callOptions), ...named.body };
				const started = performance.now();
				const observe: Observe = (outcome, durationMs, usage = null) =>
					options.metrics?.modelCall({
						model: body.model,
						feature: attribution.serviceDetail,
						outcome,
						durationMs,
						usage
					});
				const failed = failureOf(options.log, body.model, started, observe);
				let response: Response;
				try {
					response = await fetchImpl(wire.endpoint, {
						method: 'POST',
						headers: named.headers,
						body: JSON.stringify(body),
						signal: AbortSignal.timeout(callOptions?.timeoutMs ?? options.timeoutMs)
					});
				} catch (err: unknown) {
					throw failed('model call failed', {
						kind: kindOf(err, 'network'),
						cause: err,
						message: messageOf(err)
					});
				}
				if (!response.ok) {
					throw failed(`model answered HTTP ${response.status}`, {
						kind: 'http',
						status: response.status
					});
				}
				// The call keeps its time limit until its answer is read, and a proxy in front of the model
				// may answer a page that is not JSON: a model that failed in either way is no bug
				let answer: unknown;
				try {
					answer = await response.json();
				} catch (err: unknown) {
					// A page that is not JSON is an answer that is none; a body cut short never came
					throw failed('model answer could not be read', {
						kind: err instanceof SyntaxError ? 'answer' : kindOf(err, 'network'),
						cause: err,
						message: messageOf(err)
					});
				}
				const read = readCompletion(answer, Math.round(performance.now() - started));
				if (typeof read === 'string') throw failed(read, { kind: 'answer' });
				observe('ok', read.durationMs, read.usage);
				return read;
			}
		})
	};
}

// The header by which a LiteLLM gateway reads who a call is for
const CUSTOMER_ID_HEADER = 'x-litellm-customer-id';
// What a header may carry of a user: visible ASCII, with no space and no control character
const FIT_FOR_A_HEADER = /^[\x21-\x7e]+$/;

// What a gateway is sent of a call besides what the model is asked: where to, how it knows the
// harness, and who the call is for
interface Wire {
	readonly endpoint: URL;
	readonly identify: (attribution: Attribution) => {
		readonly headers: Record<string, string>;
		// What the body adds to name the call
		readonly body: { user?: string; metadata?: { service_detail: string; initiator: string } };
	};
}

function wireOf(route: LlmRoute): Wire {
	// The chat completions are under the path the gateway is served on
	const root = ensureTrailingSlash(route.baseUrl);
	if (route.kind === 'apisix') {
		const headers = { 'content-type': 'application/json', apikey: route.consumerKey };
		return {
			endpoint: new URL('llm/v1/chat/completions', root),
			identify: () => ({ headers, body: {} })
		};
	}
	const headers = { 'content-type': 'application/json', authorization: `Bearer ${route.key}` };
	return {
		endpoint: new URL('v1/chat/completions', root),
		// The gateway checks none of it, it trusts the key
		identify: ({ user, serviceDetail, initiator, correlationId }) => {
			// The user a header can carry goes in it, and the one it cannot, in the body
			const inHeader = user !== null && FIT_FOR_A_HEADER.test(user) ? user : null;
			const correlated = correlationId !== undefined && FIT_FOR_A_HEADER.test(correlationId);
			return {
				headers: {
					...headers,
					...(inHeader === null ? {} : { [CUSTOMER_ID_HEADER]: inHeader }),
					...(correlated ? { 'x-correlation-id': correlationId } : {})
				},
				body: {
					...(user !== null && inHeader === null ? { user } : {}),
					metadata: { service_detail: serviceDetail, initiator }
				}
			};
		}
	};
}

// What the gateway is asked: the call's own model and budget over the client's, the tools only
// when there are some
function requestOf(
	options: LlmModelOptions,
	messages: readonly LlmMessage[],
	tools: readonly LlmToolDefinition[],
	callOptions: LlmCallOptions | undefined
): {
	model: string;
	messages: readonly LlmMessage[];
	max_tokens: number;
	tools?: readonly LlmToolDefinition[];
} {
	return {
		model: callOptions?.model ?? options.model,
		messages,
		max_tokens: callOptions?.maxTokens ?? options.maxTokens,
		...(tools.length > 0 ? { tools } : {})
	};
}

// A call that gave no answer, whatever went wrong between the harness and the model's reply: what
// the callers that go on without a model that failed catch, so that they fail on a bug alone.
// Logged once for every caller, with how long the call took.
type Observe = (
	outcome: 'ok' | LlmFailureKind,
	durationMs: number,
	usage?: LlmUsage | null
) => void;

function failureOf(
	log: LlmModelOptions['log'],
	model: string,
	started: number,
	observe: Observe
): (what: string, failure: Omit<LlmFailure, 'durationMs'> & { message?: string }) => LlmError {
	return (what, failure) => {
		const durationMs = Math.round(performance.now() - started);
		log?.warn(
			{ model, kind: failure.kind, status: failure.status, durationMs },
			'model call failed'
		);
		observe(failure.kind, durationMs);
		const detail = failure.message === undefined ? '' : `: ${failure.message}`;
		return new LlmError(`${what}${detail}`, { ...failure, durationMs });
	};
}

// What the gateway answered, read as a completion, or why it is none
function readCompletion(answer: unknown, durationMs: number): LlmCompletion | string {
	const parsed = completionSchema.safeParse(answer);
	if (!parsed.success) return 'model answer has an unexpected shape';
	const [choice] = parsed.data.choices;
	const { content, reasoning } = splitReasoning(
		choice.message.content ?? null,
		choice.message.reasoning_content ?? null
	);
	const usage = parsed.data.usage;
	return {
		content,
		reasoning,
		toolCalls: choice.message.tool_calls ?? [],
		finishReason: choice.finish_reason ?? null,
		usage:
			usage?.prompt_tokens === undefined || usage.completion_tokens === undefined
				? null
				: { promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens },
		durationMs
	};
}

function ensureTrailingSlash(url: URL): URL {
	return url.pathname.endsWith('/') ? url : new URL(`${url.href}/`);
}
