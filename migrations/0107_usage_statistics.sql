-- What the anonymous daily statistics count (see docs/statistics.md). Per owner, until the day is
-- published: the messages the owner wrote and the answers their assistant gave, on the usage_daily
-- row of the day, which holds the owner's tokens already. Columns rather than a new table, so that
-- a replica of the previous version, which writes the tokens alone, keeps writing during a rollout.
alter table usage_daily
	add column messages integer not null default 0,
	add column answers integer not null default 0;

-- Why the owner refused a suggestion, when their refusal decided it: kept until the purge counts
-- the suggestion and forgets it
alter table suggestions
	add column refusal_reason text check (refusal_reason in ('another_time', 'not_useful'));

-- How the suggestions the purge forgot ended, by the day they were made and without their owner:
-- a total holds no personal data, so this table has no owner policy, as usage_window_global has
-- none. The outcome is accepted, refused, refused_another_time, refused_not_useful, expired or
-- superseded.
create table suggestion_outcomes_daily (
	day date not null,
	outcome text not null,
	n integer not null default 0,
	primary key (day, outcome)
);

-- The days already published, whichever replica of the worker published them: a row is the claim
-- of its day, made in the transaction that publishes it
create table statistics_published (
	day date primary key,
	published_at timestamptz not null default now()
);
