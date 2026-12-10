import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';

import { dateIn, type Clock } from '../agent/clock.js';
import type { Config } from '../config.js';
import { withPrincipal, type Db } from '../db/client.js';
import { ORGANIZATION_PRINCIPAL } from '../principals/principal.js';
import { DAY_MS } from '../suggestions/repository.js';
import { failureOf } from '../wakeups/logs.js';
import { HOUR_MS } from '../wakeups/retention.js';
import type { StatisticsPublisher } from './publisher.js';
import { readOwnerCounts, resetOwnerCounts, type OwnerCounts } from './repository.js';

export const USER_ACTIVE_TYPE = 'com.twake.assistant.user.active.v1';

// From this many active owners a day tells its details: fewer would let a total point at a person
const MIN_ACTIVE_OWNERS = 5;
// How many days a pass catches up, the latest ones, after a worker was down
const CATCH_UP_DAYS = 30;

export interface StatisticsDeps {
	readonly config: Config;
	readonly db: Db;
	readonly log: FastifyBaseLogger;
	readonly clock: Clock;
	readonly publisher: StatisticsPublisher;
}

type Properties = Record<string, string | number>;

const dayBefore = (day: string): string => dayShifted(day, -1);

function dayShifted(day: string, days: number): string {
	return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

// The median of numbers sorted ascending: the middle one, or the mean of the two middle ones
function medianOf(sorted: readonly number[]): number {
	const middle = Math.floor(sorted.length / 2);
	const high = sorted[middle] ?? 0;
	return sorted.length % 2 === 1 ? high : ((sorted[middle - 1] ?? 0) + high) / 2;
}

function event(day: string, action: string, properties: Properties, deployment: string) {
	return {
		specversion: '1.0',
		id: randomUUID(),
		source: 'twake://assistant',
		type: USER_ACTIVE_TYPE,
		// Noon UTC, so that the day reads the same in every zone
		time: `${day}T12:00:00Z`,
		data: { category: 'background', action, properties: { deployment, day, ...properties } }
	};
}

interface DayTotals {
	messages: number[];
	answers: number;
}

interface Read {
	readonly days: Map<string, DayTotals>;
	readonly assistants: number;
	// The oldest day of a suggestion an owner still holds, which the purge has not counted
	oldestSuggestion: string | null;
	// The owners who hold something to set to nothing once their days are told
	readonly counted: string[];
}

function addDays(read: Read, owner: string, counts: OwnerCounts): void {
	if (counts.days.length > 0) read.counted.push(owner);
	for (const { day, messages, answers } of counts.days) {
		const totals = read.days.get(day) ?? { messages: [], answers: 0 };
		if (messages > 0) totals.messages.push(messages);
		totals.answers += answers;
		read.days.set(day, totals);
	}
}

// What the owners hold, by day, and how many have an assistant now; the owner is read, then
// forgotten, one at a time
async function readOwners(deps: StatisticsDeps, lastDay: string): Promise<Read> {
	const { db, config } = deps;
	const rows = await db.sql<{ owner: string }[]>`select owner from principal_index order by owner`;
	const owners = rows.map((r) => r.owner).filter((owner) => owner !== ORGANIZATION_PRINCIPAL);
	const read: Read = { days: new Map(), assistants: 0, oldestSuggestion: null, counted: [] };
	let assistants = 0;
	for (const owner of owners) {
		const counts = await withPrincipal(db, { id: owner }, (tx) =>
			readOwnerCounts(tx, owner, lastDay, config.timeZone)
		);
		if (counts.hasAssistant) assistants += 1;
		const oldest = counts.oldestSuggestion;
		if (oldest !== null && (read.oldestSuggestion === null || oldest < read.oldestSuggestion)) {
			read.oldestSuggestion = oldest;
		}
		addDays(read, owner, counts);
	}
	return { ...read, assistants };
}

function usageProperties(totals: DayTotals | undefined, assistants: number): Properties {
	const messages = [...(totals?.messages ?? [])].sort((a, b) => a - b);
	const base = { assistants, activeOwners: messages.length };
	if (messages.length < MIN_ACTIVE_OWNERS) return base;
	return {
		...base,
		ownerMessages: messages.reduce((a, b) => a + b, 0),
		assistantMessages: totals?.answers ?? 0,
		medianMessages: medianOf(messages),
		owners1to5: messages.filter((n) => n <= 5).length,
		owners6to20: messages.filter((n) => n > 5 && n <= 20).length,
		owners21plus: messages.filter((n) => n > 20).length
	};
}

async function suggestionProperties(db: Db, day: string): Promise<Properties> {
	const rows = await db.sql<{ outcome: string; n: number }[]>`
		select outcome, n from suggestion_outcomes_daily where day = ${day}`;
	const n = (outcome: string): number => rows.find((r) => r.outcome === outcome)?.n ?? 0;
	const [another, notUseful] = [n('refused_another_time'), n('refused_not_useful')];
	const refused = n('refused') + another + notUseful;
	const [accepted, expired, superseded] = [n('accepted'), n('expired'), n('superseded')];
	return {
		made: accepted + refused + expired + superseded,
		accepted,
		refused,
		refusedAnotherTime: another,
		refusedNotUseful: notUseful,
		expired,
		superseded
	};
}

// Claims the day and publishes its events in one transaction: a broker that refuses rolls the claim
// back, and another pass, or another replica, tries again. False when another replica claimed it.
async function publishDay(
	deps: StatisticsDeps,
	day: string,
	deployment: string,
	usage: Properties
): Promise<boolean> {
	const { db, publisher } = deps;
	return db.sql.begin(async (sql) => {
		const claimed = await sql`
			insert into statistics_published (day) values (${day}) on conflict do nothing returning day`;
		if (claimed.length === 0) return false;
		const events = [event(day, 'assistant_daily_usage', usage, deployment)];
		if (Number(usage['activeOwners']) >= MIN_ACTIVE_OWNERS) {
			const suggestions = await suggestionProperties(db, day);
			events.push(event(day, 'assistant_daily_suggestions', suggestions, deployment));
		}
		for (const sent of events) await publisher.publish(USER_ACTIVE_TYPE, sent, sent.id);
		return true;
	});
}

// Tells each day from one to the last, oldest first, and resolves to how many it published and the
// last day that is told, by it or before: a broker that refuses, or a suggestion the purge has not
// counted yet, ends it there
async function tellDays(
	deps: StatisticsDeps,
	read: Read,
	from: string,
	lastDay: string,
	toldUpTo: string | null
): Promise<{ published: number; toldUpTo: string | null }> {
	const { config, log } = deps;
	let published = 0;
	let told = toldUpTo;
	for (let day = from; day <= lastDay; day = dayShifted(day, 1)) {
		if (read.oldestSuggestion !== null && read.oldestSuggestion <= day) {
			log.warn({ day }, 'statistics waiting for the suggestions of the day to be purged');
			break;
		}
		try {
			const usage = usageProperties(read.days.get(day), read.assistants);
			if (await publishDay(deps, day, config.matrix.serverName, usage)) published += 1;
			told = day;
		} catch (err: unknown) {
			log.warn({ day, err: failureOf(err) }, 'statistics not published');
			break;
		}
	}
	return { published, toldUpTo: told };
}

// The first day to tell: the first one the owners counted something on that no pass told, and not
// before what a pass catches up; none when they counted nothing
function firstDayToTell(read: Read, claimedUpTo: string | null, lastDay: string): string | null {
	const waiting = [...read.days.keys()].filter((day) => claimedUpTo === null || day > claimedUpTo);
	if (waiting.length === 0) return null;
	const first = waiting.reduce((a, b) => (a < b ? a : b));
	const oldest = dayShifted(lastDay, 1 - CATCH_UP_DAYS);
	return first > oldest ? first : oldest;
}

// Sets to nothing what the owners counted of the days told, once their claim is committed: a crash
// before it leaves the counts, which the next pass sets to nothing as well
async function forgetTold(deps: StatisticsDeps, read: Read, through: string): Promise<void> {
	for (const owner of read.counted) {
		await withPrincipal(deps.db, { id: owner }, (tx) => resetOwnerCounts(tx, owner, through));
	}
}

// A pass: publishes each day over that nobody can change any more and nobody told yet, oldest
// first, then sets to nothing what the owners counted of the days told. A day is over for a day
// and for the life of a request, which may still be answered, and a suggestion of it may still be
// waiting for the purge, which counts it. Resolves to how many days it published; a broker that
// refuses ends the pass there, and the next one starts again from that day.
export async function publishStatistics(deps: StatisticsDeps): Promise<number> {
	const { config, db, log, clock } = deps;
	if (config.statistics === null) return 0;
	const settleMs = Math.max(DAY_MS, config.consent.requestLifetimeMs) + DAY_MS;
	// The latest day whose midnight is over by now less that wait
	const lastDay = dayBefore(dateIn(new Date(clock.now().getTime() - settleMs), config.timeZone));
	const read = await readOwners(deps, lastDay);
	const [claimedRow] = await db.sql<{ day: string | null }[]>`
		select max(day)::text as day from statistics_published where day <= ${lastDay}`;
	const claimedUpTo = claimedRow?.day ?? null;
	const first = firstDayToTell(read, claimedUpTo, lastDay);
	const told =
		first === null
			? { published: 0, toldUpTo: claimedUpTo }
			: await tellDays(deps, read, first, lastDay, claimedUpTo);
	if (told.toldUpTo !== null) await forgetTold(deps, read, told.toldUpTo);
	if (told.published > 0) log.info({ published: told.published }, 'statistics published');
	return told.published;
}

export interface StatisticsScheduler {
	stop(): Promise<void>;
}

// A pass at once, then every hour, none while another runs. It stops by closing the publisher,
// which ends a pass held by a broker that never answers.
export function startStatisticsScheduler(deps: StatisticsDeps): StatisticsScheduler {
	if (deps.config.statistics === null) return { stop: async () => undefined };
	let running: Promise<unknown> = Promise.resolve();
	let busy = false;
	const tick = (): void => {
		if (busy) return;
		busy = true;
		running = publishStatistics(deps)
			.catch((err: unknown) => deps.log.error({ err: failureOf(err) }, 'statistics pass failed'))
			.finally(() => {
				busy = false;
			});
	};
	tick();
	const timer = setInterval(tick, HOUR_MS);
	return {
		stop: async () => {
			clearInterval(timer);
			await deps.publisher.close().catch(() => undefined);
			await running;
		}
	};
}
