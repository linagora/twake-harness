import type { FastifyBaseLogger } from 'fastify';

import { withPrincipal, type Db, type Tx } from '../db/client.js';
import { HOUR_MS } from '../wakeups/retention.js';
import { DAY_MS } from './repository.js';

// Forgets, in the transaction given under the owner's principal, the suggestions made them that
// nothing reads any more, and the mutes of theirs that ended. A suggestion stays a day, which the
// caps count, or the lifetime of a request when longer, and as long as its call waits for the
// owner, as a refusal reads it. With the statistics on, each suggestion forgotten is added, in the
// same transaction, to the total of the day it was made and of its outcome, which names no owner.
// Resolves to how many rows went.
export async function purgeSuggestionsOf(
	tx: Tx,
	owner: string,
	lifetimeMs: number,
	statistics?: { readonly timeZone: string }
): Promise<number> {
	const keptMs = Math.max(DAY_MS, lifetimeMs);
	const gone = await tx.sql<{ day: string; outcome: string | null }[]>`
		delete from suggestions s
		where s.owner = ${owner}
			and s.created_at < now() - make_interval(secs => ${keptMs / 1000})
			and not exists (
				select 1 from pending_calls p
				where p.owner = ${owner} and p.id = s.pending_call_id and p.status = 'open')
		returning (s.created_at at time zone ${statistics?.timeZone ?? 'UTC'}::text)::date::text as day,
			-- How it ended, from the status of its call and, for a refusal, the reason its owner gave
			(select case p.status
				when 'approved' then 'accepted'
				when 'refused' then coalesce('refused_' || s.refusal_reason, 'refused')
				when 'expired' then 'expired'
				when 'superseded' then 'superseded' end
				from pending_calls p where p.owner = s.owner and p.id = s.pending_call_id) as outcome`;
	if (statistics !== undefined) await addOutcomes(tx, gone);
	const mutes = await tx.sql`
		delete from suggestion_mutes where owner = ${owner} and until is not null and until <= now()`;
	return gone.length + mutes.count;
}

async function addOutcomes(
	tx: Tx,
	gone: readonly { day: string; outcome: string | null }[]
): Promise<void> {
	const totals = new Map<string, { day: string; outcome: string; n: number }>();
	for (const { day, outcome } of gone) {
		if (outcome === null) continue;
		const total = totals.get(`${day} ${outcome}`) ?? { day, outcome, n: 0 };
		total.n += 1;
		totals.set(`${day} ${outcome}`, total);
	}
	for (const { day, outcome, n } of totals.values()) {
		await tx.sql`
			insert into suggestion_outcomes_daily (day, outcome, n) values (${day}, ${outcome}, ${n})
			on conflict (day, outcome) do update set n = suggestion_outcomes_daily.n + excluded.n`;
	}
}

// A pass of the worker role over every owner, each owner's rows touched under their own principal,
// whether the suggestions are on or not: what they kept from a time they were on goes too. Resolves
// to how many rows went.
export async function purgeSuggestions(
	db: Db,
	log: FastifyBaseLogger,
	lifetimeMs: number,
	statistics?: { readonly timeZone: string }
): Promise<number> {
	const owners = (
		await db.sql<{ owner: string }[]>`select owner from principal_index order by owner`
	).map((r) => r.owner);
	let purged = 0;
	for (const owner of owners) {
		try {
			purged += await withPrincipal(db, { id: owner }, (tx) =>
				purgeSuggestionsOf(tx, owner, lifetimeMs, statistics)
			);
		} catch (err: unknown) {
			log.error({ owner, err }, 'suggestion purge of an owner failed');
		}
	}
	if (purged > 0) log.info({ purged }, 'suggestions purged');
	return purged;
}

export interface SuggestionPurgeScheduler {
	stop(): void;
}

// A purge at once, then every hour
export function startSuggestionPurgeScheduler(
	db: Db,
	log: FastifyBaseLogger,
	lifetimeMs: number,
	statistics?: { readonly timeZone: string }
): SuggestionPurgeScheduler {
	const tick = (): void => {
		void purgeSuggestions(db, log, lifetimeMs, statistics).catch((err: unknown) =>
			log.error({ err }, 'suggestion purge failed')
		);
	};
	tick();
	const timer = setInterval(tick, HOUR_MS);
	return {
		stop: () => {
			clearInterval(timer);
		}
	};
}
