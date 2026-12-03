# Decisions

Decisions taken on twake-harness, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-03, [Product] Usage statistics are anonymous totals per deployment and day

- Decision: the harness counts its usage as totals per deployment and day, published by the worker role to the `user-activity` exchange as CloudEvents, and never as events about a person: no owner, no pseudonym, no room, no text, and nothing at all about a day with fewer than 5 active owners but how many have an assistant and how many were active. It is off by default (`STATISTICS_ENABLED`).
- Decided by: Clément Guyon (option A, asked for in the Claude Code session of 2026-12-03, "go harness"), to be confirmed by the DPO of the platform before any deployment turns it on.
- Why: a stable pseudonym per user is personal data, which these totals do not need to answer how much assistants are used and how their suggestions end.
- Scope: the api and matrix roles (counting), the worker role (publication), the chart, docs/statistics.md.
