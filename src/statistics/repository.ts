import type { Tx } from '../db/client.js';

// What one owner holds that the statistics of a day add up: the messages they wrote and the answers
// their assistant gave, per day not published yet, whether they have an assistant now, and the first
// day of a suggestion made them that the purge has not forgotten
export interface OwnerCounts {
	readonly days: readonly {
		readonly day: string;
		readonly messages: number;
		readonly answers: number;
	}[];
	readonly hasAssistant: boolean;
	readonly oldestSuggestion: string | null;
}

// Read in the transaction given under the owner's principal, up to the last day that may be told
export async function readOwnerCounts(
	tx: Tx,
	owner: string,
	lastDay: string,
	timeZone: string
): Promise<OwnerCounts> {
	const days = await tx.sql<{ day: string; messages: number; answers: number }[]>`
		select day::text as day, messages, answers from usage_daily
		where owner = ${owner} and day <= ${lastDay} and (messages > 0 or answers > 0)`;
	const assistant = await tx.sql`
		select 1 from assistants where owner = ${owner} and deleted_at is null`;
	const suggestion = await tx.sql<{ day: string | null }[]>`
		select min((created_at at time zone ${timeZone}::text)::date)::text as day
		from suggestions where owner = ${owner}`;
	return {
		days: days.map((row) => ({ ...row })),
		hasAssistant: assistant.length > 0,
		oldestSuggestion: suggestion[0]?.day ?? null
	};
}

// Sets to nothing what an owner's days up to this one counted: told, or too old to be told
export async function resetOwnerCounts(tx: Tx, owner: string, upToDay: string): Promise<void> {
	await tx.sql`
		update usage_daily set messages = 0, answers = 0
		where owner = ${owner} and day <= ${upToDay} and (messages > 0 or answers > 0)`;
}
