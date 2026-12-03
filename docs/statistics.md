# Statistics

How much the assistants are used, told as anonymous totals per deployment and day. The harness publishes no figure about a person, and sets the counters it keeps per owner to 0 once their day is told.

They are off by default: without `STATISTICS_ENABLED`, nothing is counted, no connection to the broker opens and no event goes out. Before a deployment turns them on, its DPO gives an opinion, as these totals are counted whether or not an owner agreed to the analytics of Twake Chat, and the instance's RabbitMQ user gets its rights on the `user-activity` exchange.

## What is counted

Per owner and day, on their `usage_daily` row, with the zone of `ASSISTANT_TIMEZONE`, as the tokens are:

- `messages`: the owner's own messages whose turn ended well, in the chat API or in their room;
- `answers`: the turns that ended well, of one of those messages or resumed by the owner's yes. A yes is an answer, not a message.

A turn an activity, a suggestion or a brief started counts for nothing, nor does one that was busy, failed, lost, missing or refused, nor any turn of the organization. The count is made at one place, the end of `runOwnerTurn`; a count that fails is logged at `warn` and never fails the turn. Deleting an assistant sets its owner's two counters to 0.

When the hourly purge forgets a suggestion, the same transaction adds 1 to the totals, with no owner, of the day it was made and of its outcome: `accepted`, `refused` (with the reason the owner gave, `another_time` or `not_useful`, when their refusal decided it), `expired` or `superseded`. A second try at another time is a suggestion of its own. These totals are in `suggestion_outcomes_daily`.

## When a day goes out

The worker role runs a pass as it starts, then every hour. A day goes out once it can change no more: when it has been over for `max(a day, CONSENT_REQUEST_LIFETIME_MS)` plus one more day, so that a request still open on it has been answered or has expired and the purge has counted its suggestions. A day is never published while an owner still holds a suggestion made on it or before; the pass says so in one `warn` line and tries again at the next.

A day goes out once whatever the number of worker replicas: the replica that publishes it first claims it in `statistics_published`, in the transaction that publishes, so that a broker that refuses rolls the claim back and the next pass tries again. A worker that was down catches up the days it missed, 30 at most. A pass starts from the first day with a message or an answer that no pass told, and goes on to the last day that can change no more: a day without any goes out with zeros when it follows such a day in the same pass, and not at all otherwise. Once a day is told, the owners' counters of that day and the days before are set to 0. Turning the statistics off stops the passes: counters not told yet stay until they are turned on again or the assistant is deleted.

The connection to the broker opens only when there is a day to publish, and closes when the role stops. A broker out of reach, or one that never answers, never stops the role nor blocks its stop. The exchange is declared durable and of the topic type if it is not there.

## The events

Two CloudEvents a day, on the `user-activity` exchange, with the routing key `com.twake.assistant.user.active.v1` which is also their `type`. `source` is `twake://assistant`, `time` the day at 12:00 UTC, `id` a random UUID (also the AMQP message id). There is no `twakeactor`, `twakeactorid` nor `twakeorg`, and no visit, address or platform. `data.category` is `background`; `data.properties` are flat numbers, and `deployment` (the `MATRIX_SERVER_NAME`) and `day` (`YYYY-MM-DD`).

`data.action` is `assistant_daily_usage`, with `assistants` (owners with an assistant now, the organization left out), `activeOwners` (owners with a message that day), `ownerMessages`, `assistantMessages`, `medianMessages` (of the active owners; the mean of the two in the middle when their number is even), and `owners1to5`, `owners6to20` and `owners21plus`, the active owners by how many messages they wrote.

`data.action` is `assistant_daily_suggestions`, with `made` (the sum of the four outcomes), `accepted`, `refused` (which includes the next two), `refusedAnotherTime`, `refusedNotUseful`, `expired` and `superseded`.

With fewer than 5 active owners on the day, the usage event carries `assistants`, `activeOwners`, `deployment` and `day` only, and the suggestions event is not sent: a total over so few people could point at one.

## What never leaves

An owner, an e-mail, a room, a message, a title, a call id: none is in an event, nor in a log line of this feature, errors included, and the AMQP URL is never logged. The two tables of totals hold no personal data and have no retention of their own; they grow by a few rows a day.

## Known ceilings

- A call the owner accepted that then waits for them again ends `superseded`, and is counted so, not as `accepted`.
- A crash between the publication of a day and the commit of its claim sends that day twice, with other ids. So does a broker that takes the usage event and refuses the suggestions event: the next pass sends both.
