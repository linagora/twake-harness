import { z } from 'zod';

import { daysFrom, findTimeZone, isCalendarDay } from '../agent/clock.js';

const MAX_HORIZON_DAYS = 14;

const day = z.string().refine(isCalendarDay);

// An instant as Calendar writes it, its offset included: one without is read in the server's zone
const instant = z
	.string()
	.refine((value) => !Number.isNaN(Date.parse(value)) && /T.*(Z|[+-]\d{2}:\d{2})$/i.test(value));

export const daysSchema = z
	.strictObject({ start: day, end: day })
	.refine(({ start, end }) => start <= end);

const person = z.strictObject({
	id: z.string().min(1).max(64),
	name: z.string().min(1).max(100),
	self: z.boolean(),
	busy: z.array(z.strictObject({ start: instant, end: instant })).nullable()
});

const rules = z.strictObject({
	durationMinutes: z.number().int().min(15).max(480),
	dayPart: z.enum(['morning', 'afternoon']).nullable(),
	excludedDays: z.array(day),
	optional: z.array(z.string())
});

// The request of POST /v1/meeting-slots: the busy ranges Calendar read with its user's own rights,
// and what the harness may read of the rest, a sentence and the names shown
export const meetingSlotsSchema = z
	.strictObject({
		message: z.string().trim().min(1).max(500).nullable(),
		timeZone: z
			.string()
			.refine((zone) => findTimeZone(zone) !== null)
			.transform((zone) => findTimeZone(zone) ?? zone),
		horizon: daysSchema.refine(({ start, end }) => daysFrom(start, end) < MAX_HORIZON_DAYS),
		period: daysSchema,
		people: z.array(person).min(2).max(20),
		rules
	})
	.superRefine((request, ctx) => {
		const { horizon, period, people } = request;
		const ids = people.map(({ id }) => id);
		const self = people.filter((p) => p.self);
		const known = people.filter((p) => !p.self).map(({ id }) => id);
		const problems = [
			period.start < horizon.start || period.end > horizon.end,
			new Set(ids).size !== ids.length,
			self.length !== 1 || self[0]?.busy === null,
			request.rules.optional.some((id) => !known.includes(id))
		];
		if (problems.some(Boolean)) ctx.addIssue({ code: 'custom', message: 'invalid request' });
	});

export type MeetingSlotsRequest = z.infer<typeof meetingSlotsSchema>;
