# A model call names its owner, its feature and its initiator

The Twake AI gateway counts what each person spends on models, by feature, for the AI quotas. The harness called the model through the `llm` route of APISIX, which tells the gateway nothing of whose a call is: every call of the harness, for every owner, was one anonymous stream.

## Decision

- **A switch.** `LLM_GATEWAY_URL` and `LLM_GATEWAY_KEY`, both or neither, send the model calls to `{LLM_GATEWAY_URL}/v1/chat/completions` with the key as a bearer token. Neither set, the calls go to the `llm` route of APISIX exactly as before, and carry none of what follows. A deployment moves when its gateway is ready, and the chart renders the two only when they are set.
- **A model that cannot call.** `makeLlmModel` makes a model, and a model makes no call: `LlmModel.as(attribution)` makes the client of one caller, and every call of that client names it. A call site that has no caller to name cannot compile.
- **What a call names.** The owner's address as the typed identifier `email:<address>`, in the `x-litellm-customer-id` header, or in the `user` of the body when a header cannot carry it (an accent); and in the `metadata` of the body the `service_detail` and the `initiator` of the AI quota contracts. The service itself, `harness`, is the one the gateway's key carries.
- **Six origins**, one name each, in `src/agent/attribution.ts`: `harness.turn` for the owner's words, `harness.wakeup`, `harness.suggestion`, `harness.brief` and `harness.room-sort` for the system, and `harness.meeting-slots` for the sentence of a search for a meeting slot, which is the owner's words too (initiator `user`). The first four are the origins admission counts a turn by, a search for a meeting slot counting as the owner's words, and a call names the origin of the usage it adds to.

Through the gateway alone, a call also carries in `x-correlation-id` the correlation id of its turn, brief or suggestion, as the contract calls do, or the event id of the message sorted; none when a header cannot carry it.

Where the harness had to choose:

- The brief an owner asks for in a turn is their turn, as its tokens are already counted in their day, not a brief.
- A turn that an owner's yes resumes is the owner's, whatever turn froze the call, as admission counts it.
- The sorting of a channel's messages is one call for the one or two owners of a conversation. It is the usage of whoever wrote the message when they are among them, and of the first of them otherwise.
- The organization agent's principal is no address: its calls name no user, and the gateway counts them as the deployment's own usage. So are the calls of any principal that is no address, or whose typed identifier would pass 320 characters, and the log warns of each of them.

## Considered Options

- **The caller as an argument of each call**, `complete(messages, tools, { user })`. Rejected: a call site could leave it out, and an omission is an anonymous call that nothing reports. With a client made for a caller, the omission does not compile.
- **The caller read from the turn in progress**, as an ambient context. Rejected: the briefs, the suggestions and the sorting of channels run outside a turn, and would fall back on no one without saying so.
- **The attribution sent through APISIX as well.** Rejected: that route has never carried it and counts nothing, and a deployment configured with it must work as before, with the same requests.
- **One call of the sorting for each owner of a conversation.** Rejected: the model answers about the messages, not about who reads them, so a second call would pay again for the same answer.

## Consequences

- The gateway trusts what the harness says: LiteLLM authenticates none of the user, the service detail or the initiator, and whoever holds the key may name anyone. The key is a secret of the deployment, and the quota contracts name the same limit.
- A call with no user is never refused by the quotas, which count no person for it. The organization agent is such a caller by design. A person whose token subject is no address is one by misconfiguration, which the warning of the log makes visible, since the principal of a person is the subject of their token.
- The address as the token gave it is sent unchanged; the quota service compares it without regard to case.
- The route, the bearer scheme and the root address are the way the deployed gateway is expected to be called, from its documentation and from how Mail calls it: no one has yet run the harness against it.
- Admission, when it asks the quota service before a turn, can name its caller with the same function, `attributionOf`, so that the question and the calls say the same of a turn.
