# Decisions

Decisions taken on twake-harness, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-06, [Architecture] The AI gateway is a configuration switch, and APISIX stays the default

- Decision: The harness sends its model calls to the Twake AI gateway when `LLM_GATEWAY_URL` and `LLM_GATEWAY_KEY` are both set, at `{LLM_GATEWAY_URL}/v1/chat/completions` with the key as a bearer token. With neither set it calls the `llm` route of APISIX as before. One without the other, or a URL that ends in `/v1`, refuses the start.
- Decided by: agent (session on the AI quotas work), to be confirmed by the harness maintainers.
- Why: Dev must keep working until the gateway is deployed, so the move is a setting. The root URL is how Mail configures its gateway (`scribe.url`), so that the two applications set it the same way. The bearer scheme and the `/v1/chat/completions` path are those of LiteLLM; that the deployed gateway takes them is a hypothesis nobody ran.
- Scope: `src/llm/client.ts`, `src/config.ts`, the chart (`config.llmGatewayUrl`, `secretEnv.LLM_GATEWAY_KEY`), `docs/configuration.md`.

## 2026-12-06, [Architecture] No model call goes out without its owner, its feature and its initiator

- Decision: A model call is made by a client bound to an attribution (`LlmModel.as`), and a model with no attribution cannot call. The attribution is the owner's address as `email:<address>` in `x-litellm-customer-id`, or in the `user` of the body when a header cannot carry it, and in the `metadata` of the body a `service_detail` and an `initiator`: `harness.turn` for the owner, `harness.wakeup`, `harness.suggestion`, `harness.brief` and `harness.room-sort` for the system. The two calls no day counted until now, the triage of a message the owner asked about and the sorting of a channel's messages, carry their user like the others. The `llm` route of APISIX is sent none of it, and its request stays what it always was.
- Decided by: agent (session on the AI quotas work), to be confirmed by the harness maintainers.
- Why: The names are those of the quota contracts, and a type the compiler checks keeps the next call someone adds from going out anonymous.
- Scope: `src/agent/attribution.ts`, `src/llm/client.ts`, the turn, brief, suggestion and intake call sites, `docs/architecture.md`.

## 2026-12-06, [Product] What a call is counted against where the harness had to choose

- Decision: The brief an owner asks for in their turn is counted as their turn, `harness.turn` and `user`, and every other brief as `harness.brief` and `system`. A turn that an owner's yes resumes is `harness.turn` and `user`, whatever turn froze the call. The sorting of a channel's messages, one call for the one or two owners of a conversation, is counted against whoever wrote the message when they are among them, and the first of them otherwise. The organization agent, whose principal is no address, names no user, so its calls are the deployment's own usage.
- Decided by: agent (session on the AI quotas work), to be confirmed by the harness maintainers.
- Why: Admission and the day's usage already count the first two that way, and the gateway then counts what they do. One call cannot be split between two owners, and the message of the author is what started it. `email:org` does not match the pattern of a typed identifier, and the member who wrote to the organization agent is named in the text of their message, not as the principal of the turn: counting the call against them is a decision of its own.
- Scope: `src/agent/brief.ts`, `src/agent/service.ts`, `src/suggestions/intake.ts`, `src/agent/attribution.ts`.

## 2026-12-07, [Architecture] A call whose principal is no email address names no user, and the log says so

- Decision: A model call names a user only when its principal is an address, `email:` and the address passing no 320 characters, which the quota contracts take as a typed identifier. Any other principal, such as an opaque token subject, names no one: the gateway counts its calls as the deployment's own usage, which no quota refuses. The harness warns on each such call, with the principal, but for the organization agent's, which is no person's.
- Decided by: agent (session on the AI quotas work), to be confirmed by the harness maintainers.
- Why: The principal of a person is the subject of their token, and nothing in it says which address, if any, is theirs. Naming them by an address made up from it would count their usage against someone else, and naming no one hides that no quota reaches them: a deployment whose tokens carry no address would bypass its quotas without a sign, hence the warning.
- Scope: `src/agent/attribution.ts` (`callerOf`), the turn, brief, suggestion and intake call sites, `docs/architecture.md`, `docs/adr/0005-model-call-names-its-owner.md`.

## 2026-12-03, [Product] Usage statistics are anonymous totals per deployment and day

- Decision: the harness counts its usage as totals per deployment and day, published by the worker role to the `user-activity` exchange as CloudEvents, and never as events about a person: no owner, no pseudonym, no room, no text, and nothing at all about a day with fewer than 5 active owners but how many have an assistant and how many were active. It is off by default (`STATISTICS_ENABLED`).
- Decided by: Clément Guyon (option A, asked for in the Claude Code session of 2026-12-03, "go harness"), to be confirmed by the DPO of the platform before any deployment turns it on.
- Why: a stable pseudonym per user is personal data, which these totals do not need to answer how much assistants are used and how their suggestions end.
- Scope: the api and matrix roles (counting), the worker role (publication), the chart, docs/statistics.md.

## 2026-12-17, [Architecture] A client application's token holds the owner's conversation, and the harness answers its browser's preflight when told to

- Decision: `AUTH_CLIENT_AUDIENCES` names the audiences of client applications, such as Twake Mail's client id, whose tokens are accepted on `POST /v1/chat`, `GET /v1/pending-calls` and the approve and refuse of a pending call, and on no other route. The owner is still the `sub` of the token. `AUTH_ANSWER_AUDIENCES` stays as it was, on approve and refuse alone. `CORS_ALLOWED_ORIGINS` names the exact origins whose browser may call those same four routes: the harness answers their preflight itself, before the gateway's secret check, for `Authorization` and `Content-Type`, with no credentials, and nothing is sent when it is empty, by default.
- Decided by: agent (session on Twake Mail's assistant bar), to be confirmed by the harness maintainers.
- Why: A client has its own client id, so its token carries an audience the harness refused, and the owner's conversation was open to the platform's token alone. Reusing the one audience would let Mail's token reach every route; a list on four routes lets it hold the conversation and nothing else, as the answer audiences do for the yes and the no. The subject is the owner's identity everywhere in the harness (`src/principals/identity.ts`), so a client of the same OIDC provider reaches the same owner only if the provider gives one `sub` to a person across its clients: the deployment must check it. A browser sends a preflight without the gateway's secret, and the harness has no CORS of its own, hence the option: a gateway that already answers CORS leaves it empty.
- Scope: `src/app.ts`, `src/config.ts`, the chart (`config.authClientAudiences`, `config.corsAllowedOrigins`), `docs/configuration.md`, `README.md`, `tests/audience.test.ts`, `tests/cors.test.ts`.

## 2026-12-21, [Product] On an ambiguous read the assistant shows the likeliest result and asks beside it, on an ambiguous write it asks first

- Decision: When a read is ambiguous, the assistant does the most likely one, then asks with what it found beside the question, only when the answer would change the result. When a write's target or content is ambiguous, it asks before doing it. It asks one question at a time, and does not ask when the request is clear. `POST /v1/chat` carries the question apart, as `question: {text, options}`, beside the `answer` that holds what was found and the question in plain text. With `TURN_GROUNDING=on`, a question or a choice that names a task key the turn was never given is refused, and the model asks again; a person or a meeting it invents in one is not caught.
- Decided by: Clément Guyon (Claude Code session of 2026-12-21).
- Why: A read costs the owner nothing to see, and a result shown first saves them a round trip; a write cannot be taken back, so a wrong guess is worse than a question. A client such as Twake Mail needs the question and its choices as data to show them as buttons, while rooms show the `answer` alone.
- Scope: `src/agent/tools.ts` (`clarify`), `src/agent/turn.ts`, `src/app.ts`, `README.md`, `tests/clarify.test.ts`.

## 2026-12-21, [Architecture] Calendar sends the busy ranges its user may read, and the harness finds the meeting slots

- Decision: `POST /v1/meeting-slots` takes the busy ranges that Twake Calendar read with its user's own rights, with a sentence of at most 500 characters and the names shown, and answers at most three slots that overlap neither each other nor the user's own busy ranges. Its audience and its origin are those of `AUTH_CLIENT_AUDIENCES` and `CORS_ALLOWED_ORIGINS`, for this route as for the four of 2026-12-17. The harness reads no calendar and keeps nothing: no name, no sentence and no busy range is stored or logged. The model reads the sentence and the names and gives back rules, never a busy range, and the code checks each rule and ranks the slots. The call is counted as `harness.meeting-slots`, initiator `user`, and its tokens in the owner's day; a request with no sentence calls no model, passes no admission and needs no right. With a sentence the owner must hold the right to chat, as on `/v1/chat` (403 otherwise, before admission and before any model call), and the call is admitted as the owner's words. A model that answers cut short, with or without a tool call, is a 503 `model unavailable` and its tokens still count; the call has the token budget of the configuration and the 15 seconds that bound it. A meeting of more than 240 minutes, the longest stretch without the lunch break, may run over it, start included; up to 240 nothing does. A morning ends at 12:00, though a slot may run to 12:30 when no part of the day is asked (Clément Guyon). ADR 0001 stands: the organizer's assistant reads no invitee's calendar, as here the busy ranges are what the user of Calendar already sees.
- Decided by: Clément Guyon (the search goes through the harness), the shape by the agent (session on Twake Calendar's slot search), to be confirmed by the harness maintainers.
- Why: Calendar knows what its user may read, and the harness has no right to read it; sending the ranges keeps the harness with no access to any agenda. A model that never sees a range cannot leak or invent one, and code ranks the slots the same way every time.
- Scope: `src/meetings/`, `src/app.ts`, `src/agent/attribution.ts`, `src/llm/client.ts` (`timeoutMs` of a call), `docs/configuration.md`, `docs/architecture.md`, `README.md`, `CONTEXT.md`, `tests/meeting-slots.test.ts`, `tests/meeting-slots-search.test.ts`.

## 2026-12-22, [Product] The reason of a refused suggestion is kept whether or not the statistics are on

- Decision: The reason an owner gives when they refuse a suggestion is kept on its row whatever `STATISTICS_ENABLED`, and goes with the row. The probability of the sorting is kept there too. The daily statistics are unchanged: nothing is counted for them while off.
- Decided by: agent (session on the harness metrics), to be confirmed by the harness maintainers.
- Why: `harness_suggestions_closed_total` counts how suggestions end in every deployment, and without the reason a refusal for another time or as not useful would show as a plain one.
- Scope: `src/app.ts`, `src/suggestions/`, `migrations/0108_suggestion_probability.sql`, `docs/architecture.md`.

## 2026-12-23, [Architecture] The meeting writes name the meeting by its UID in the body, and write with If-Match

- Decision: `add_meeting_attendees` is `POST /contracts/v1/calendar/meetings/attendees` `{uid, attendees}` and `update_meeting` is `PATCH /contracts/v1/calendar/meetings` `{uid, …}`, rather than the `{uid}` path segments the catalog planned. Both write with the ETag of their read as `If-Match`, and refuse a meeting changed meanwhile with `409 event_changed`, a cancelled one with `meeting_cancelled` and a recurring one with `recurring_meeting`. `update_meeting` refuses new times for a meeting of whole days with `all_day_meeting`, which the user moves in Calendar rather than turning it into a meeting of hours that every attendee must answer again.
- Decided by: agent (session on the meeting contracts, asked for by Crash-- (CTO)), to be confirmed by the harness maintainers.
- Why: A UID may hold slashes, which one path segment cannot carry through the gateway, so the contracts already take it in the body or the query (`accept_invitation`, `read_calendar_event`). The DAV proxy forwards `If-Match` since 2026-10-17, which the catalog still said it dropped.
- Scope: `docs/capability-catalog.md` (Calendar contracts, open points, sources [18] and [67]).
