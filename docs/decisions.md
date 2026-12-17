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

## 2026-12-17, [Architecture] A client application's token holds the owner's conversation, and the harness answers its browser's preflight when told to

- Decision: `AUTH_CLIENT_AUDIENCES` names the audiences of client applications, such as Twake Mail's client id, whose tokens are accepted on `POST /v1/chat`, `GET /v1/pending-calls` and the approve and refuse of a pending call, and on no other route. The owner is still the `sub` of the token. `AUTH_ANSWER_AUDIENCES` stays as it was, on approve and refuse alone. `CORS_ALLOWED_ORIGINS` names the exact origins whose browser may call those same four routes: the harness answers their preflight itself, before the gateway's secret check, for `Authorization` and `Content-Type`, with no credentials, and nothing is sent when it is empty, by default.
- Decided by: agent (session on Twake Mail's assistant bar), to be confirmed by the harness maintainers.
- Why: A client has its own client id, so its token carries an audience the harness refused, and the owner's conversation was open to the platform's token alone. Reusing the one audience would let Mail's token reach every route; a list on four routes lets it hold the conversation and nothing else, as the answer audiences do for the yes and the no. The subject is the owner's identity everywhere in the harness (`src/principals/identity.ts`), so a client of the same OIDC provider reaches the same owner only if the provider gives one `sub` to a person across its clients: the deployment must check it. A browser sends a preflight without the gateway's secret, and the harness has no CORS of its own, hence the option: a gateway that already answers CORS leaves it empty.
- Scope: `src/app.ts`, `src/config.ts`, the chart (`config.authClientAudiences`, `config.corsAllowedOrigins`), `docs/configuration.md`, `README.md`, `tests/audience.test.ts`, `tests/cors.test.ts`.
