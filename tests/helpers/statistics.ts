import { insertPendingCall } from '../../src/consents/repository.js';
import { withPrincipal, type Db } from '../../src/db/client.js';
import { ensurePrincipal } from '../../src/principals/repository.js';
import type { StatisticsPublisher } from '../../src/statistics/publisher.js';
import { recordSuggestion } from '../../src/suggestions/repository.js';
import { purgeSuggestions } from '../../src/suggestions/retention.js';
import type { TestHarness } from './app.js';
import { makeClient } from './client.js';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const USER_ACTIVE = 'com.twake.assistant.user.active.v1';
export const USER_ACTIVITY = 'user-activity';

export interface SentEvent {
	readonly routingKey: string;
	readonly event: Record<string, unknown>;
	readonly messageId: string;
}

// A publisher that keeps what it was given, and fails when told to
export interface RecordingPublisher extends StatisticsPublisher {
	readonly sent: SentEvent[];
	// How long each publication takes, so that two passes overlap
	delayMs: number;
	// The next publications this many times are refused, as a broker out of reach does
	rejectNext(count: number): void;
}

export function recordingPublisher(): RecordingPublisher {
	let rejections = 0;
	const sent: SentEvent[] = [];
	const publisher: RecordingPublisher = {
		sent,
		delayMs: 0,
		rejectNext: (count) => {
			rejections = count;
		},
		publish: async (routingKey, event, messageId) => {
			if (publisher.delayMs > 0) await new Promise((r) => setTimeout(r, publisher.delayMs));
			if (rejections > 0) {
				rejections -= 1;
				throw new Error('broker out of reach');
			}
			sent.push({ routingKey, event, messageId });
		},
		close: async () => undefined
	};
	return publisher;
}

// Forgets what the statistics of an earlier test left, whatever the owner
export async function resetStatistics(db: Db): Promise<void> {
	await db.sql.unsafe(
		'truncate table principals, principal_index, usage_daily, assistants, suggestions, pending_calls, suggestion_mutes, suggestion_outcomes_daily, statistics_published, jobs cascade'
	);
}

export interface Seed {
	readonly messages: number;
	// What the assistant answered: as many as the messages unless told otherwise
	readonly answers?: number;
	readonly tokens?: number;
}

// An owner and what they did on a day, as the harness keeps it
export async function seedUsage(db: Db, owner: string, day: string, seed: Seed): Promise<void> {
	await withPrincipal(db, { id: owner }, async (tx) => {
		await ensurePrincipal(tx, { id: owner });
		await tx.sql`
			insert into usage_daily (owner, day, tokens, messages, answers)
			values (${owner}, ${day}, ${seed.tokens ?? 0}, ${seed.messages}, ${seed.answers ?? seed.messages})
			on conflict (owner, day) do update set
				messages = excluded.messages, answers = excluded.answers, tokens = excluded.tokens`;
	});
}

// The same activity of an owner on each day of a range, one message and one answer a day
export async function seedEveryDay(
	db: Db,
	owner: string,
	from: string,
	count: number
): Promise<void> {
	await withPrincipal(db, { id: owner }, async (tx) => {
		await ensurePrincipal(tx, { id: owner });
		await tx.sql`
			insert into usage_daily (owner, day, messages, answers)
			select ${owner}, (${from}::date + n), 1, 1 from generate_series(0, ${count - 1}) as n`;
	});
}

// An owner who has an assistant now, or had one, an organization too
export async function seedAssistant(db: Db, owner: string, deleted = false): Promise<void> {
	const handle = owner.replace(/[^a-z0-9]/g, '');
	await withPrincipal(db, { id: owner }, async (tx) => {
		await ensurePrincipal(tx, { id: owner });
		await tx.sql`
			insert into assistants (owner, user_id, name, deleted_at)
			values (${owner}, ${`@twake-space-assistant-${handle}:test.local`}, 'Jarvis',
				${deleted ? new Date() : null})
			on conflict (owner) do nothing`;
	});
}

export interface Settled {
	readonly accepted?: number;
	readonly refusedWithoutReason?: number;
	readonly refusedAnotherTime?: number;
	readonly refusedNotUseful?: number;
	readonly expired?: number;
	readonly superseded?: number;
	// Accepted, then refused with a reason that came too late to decide anything
	readonly acceptedThenRefusedNotUseful?: number;
}

export interface Suggested {
	readonly owner: string;
	readonly callId: string;
}

// Suggestions made at an instant, which the owners answered as told through the API, then purged
// as the worker does an hour after: each owner's own, so that none is the same person twice
export async function settleSuggestions(
	h: TestHarness,
	madeAt: string,
	settled: Settled,
	// False leaves them in the table, as a worker stopped before its purge does
	purge = true
): Promise<Suggested[]> {
	const client = makeClient(h);
	const made: Suggested[] = [];
	const plan: [string, number | undefined][] = [
		['accepted', settled.accepted],
		['refusedWithoutReason', settled.refusedWithoutReason],
		['refusedAnotherTime', settled.refusedAnotherTime],
		['refusedNotUseful', settled.refusedNotUseful],
		['expired', settled.expired],
		['superseded', settled.superseded],
		['acceptedThenRefusedNotUseful', settled.acceptedThenRefusedNotUseful]
	];
	let serial = 0;
	for (const [kind, count] of plan) {
		for (let i = 0; i < (count ?? 0); i += 1) {
			serial += 1;
			const owner = `suggested${serial}@test.local`;
			const callId = await withPrincipal(h.db, { id: owner }, async (tx) => {
				await ensurePrincipal(tx, { id: owner });
				const id = await insertPendingCall(tx, {
					owner,
					tool: 'create_meeting',
					contract: 'calendar',
					domain: 'calendar',
					level: 'write',
					reasons: ['event_turn', 'high_risk'],
					arguments: { body: { title: 'Sync', start: '2026-10-09T08:00:00Z' } },
					previewDigest: null,
					correlationId: null,
					origin: 'suggestion',
					sessionId: null,
					request: 'Create the meeting?'
				});
				await recordSuggestion(tx, owner, {
					pendingCallId: id,
					roomId: '!channel:test.local',
					startsAt: new Date('2026-10-09T08:00:00Z'),
					endsAt: new Date('2026-10-09T08:30:00Z'),
					attempt: 0
				});
				return id;
			});
			made.push({ owner, callId });
			const refusal =
				kind === 'refusedAnotherTime'
					? { reason: 'another_time' }
					: kind === 'refusedNotUseful'
						? { reason: 'not_useful' }
						: {};
			if (kind.startsWith('refused')) {
				const res = await client.post(owner, `/v1/pending-calls/${callId}/refuse`, refusal);
				if (res.status !== 200) throw new Error(`the refusal answered ${res.status}`);
			} else {
				const status = kind === 'expired' || kind === 'superseded' ? kind : 'approved';
				await withPrincipal(
					h.db,
					{ id: owner },
					(tx) =>
						tx.sql`update pending_calls set status = ${status}, arguments = null where id = ${callId}`
				);
				if (kind === 'acceptedThenRefusedNotUseful') {
					const late = await client.post(owner, `/v1/pending-calls/${callId}/refuse`, {
						reason: 'not_useful'
					});
					if (late.status !== 409) throw new Error(`the late refusal answered ${late.status}`);
				}
			}
		}
	}
	for (const { owner, callId } of made) {
		await withPrincipal(h.db, { id: owner }, async (tx) => {
			await tx.sql`update suggestions set created_at = ${madeAt}::timestamptz where pending_call_id = ${callId}`;
			await tx.sql`update pending_calls set created_at = ${madeAt}::timestamptz where id = ${callId}`;
		});
	}
	if (purge) await purgeNow(h);
	return made;
}

// The hourly purge of the worker, which counts the outcomes of what it deletes
export async function purgeNow(h: TestHarness): Promise<void> {
	const app = h.apps[0];
	if (app === undefined) throw new Error('no api role');
	await purgeSuggestions(
		h.db,
		app.log,
		DAY_MS,
		h.config.statistics === null ? undefined : { timeZone: h.config.timeZone }
	);
}
