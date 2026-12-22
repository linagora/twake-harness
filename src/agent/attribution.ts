import type { Attribution } from '../llm/client.js';
import { ORGANIZATION_PRINCIPAL } from '../principals/principal.js';
import type { SpendingOrigin } from './admission.js';

// What a model call is made for: what spends its owner's day, which is the origin admission already
// tells, or the sorting of the messages of a channel, which no owner asked for and no turn holds, or
// the reading of the sentence of a search for a meeting slot, which the owner's words start but no
// turn holds
export type CallOrigin = SpendingOrigin | 'room-sort' | 'meeting-slots';

// The service detail and the initiator of each origin, as the services of the AI quota contracts
// name the harness's: a turn the owner started, the wake-up of an activity, a suggestion, the
// composition of a brief, and the sorting of a channel's messages. The initiator is the person's
// where the owner's own words started the call, the system's otherwise. Every origin has its row,
// which the compiler checks: a new kind of turn cannot go out with no name.
const NAMES_OF_ORIGIN = {
	owner: { serviceDetail: 'harness.turn', initiator: 'user' },
	event: { serviceDetail: 'harness.wakeup', initiator: 'system' },
	suggestion: { serviceDetail: 'harness.suggestion', initiator: 'system' },
	brief: { serviceDetail: 'harness.brief', initiator: 'system' },
	'room-sort': { serviceDetail: 'harness.room-sort', initiator: 'system' },
	'meeting-slots': { serviceDetail: 'harness.meeting-slots', initiator: 'user' }
} as const satisfies Record<CallOrigin, Pick<Attribution, 'serviceDetail' | 'initiator'>>;

const ADDRESS = /^[^\s@]+@[^\s@]+$/;
// The longest typed identifier the contracts allow, its kind included
const MAX_IDENTIFIER_LENGTH = 320;

// The typed identifier of a principal: `email:` and their address, as their token gave it. Null for
// a principal that is no person's address, such as the organization agent's, whose usage no person
// holds.
export function emailIdentifier(principal: string): string | null {
	const identifier = `email:${principal}`;
	return ADDRESS.test(principal) && identifier.length <= MAX_IDENTIFIER_LENGTH ? identifier : null;
}

// Whose a model call is and why: the principal's address, and the names of the origin. What the
// model calls of a turn, of a brief, of a suggestion and of the sorting of a channel's messages
// say to the gateway, and what the admission of each, which asks the quota service first, will say
// as well.
export function attributionOf(principal: string, origin: CallOrigin): Attribution {
	return { user: emailIdentifier(principal), ...NAMES_OF_ORIGIN[origin] };
}

// `attributionOf` with the correlation id of what makes the call, and a warning when the call names no one though a person's principal makes it.
// The principal of a person is the subject of their token: a deployment whose tokens carry an opaque
// subject, and no address, would have every call of every owner counted as the deployment's own,
// which no quota refuses, and nothing would say so. The organization agent is no person's, and names
// no one by design.
export function callerOf(
	principal: string,
	origin: CallOrigin,
	log: { warn(fields: Record<string, unknown>, msg: string): void },
	// Optional for the tests alone: lint requires it of every call of the harness
	correlationId?: string
): Attribution {
	const attribution = attributionOf(principal, origin);
	if (attribution.user === null && principal !== ORGANIZATION_PRINCIPAL) {
		log.warn({ principal }, 'model call names no user: the principal is no email address');
	}
	return { ...attribution, correlationId };
}
