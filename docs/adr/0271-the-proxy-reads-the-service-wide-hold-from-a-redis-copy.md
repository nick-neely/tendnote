# ADR 0271: The proxy reads the Service-Wide Hold from a Redis copy

Status: Accepted in the December 21, 2026 follow-up to issue #775. Amends how
ADR 0262 enforces the hold at the proxy. The record, its audit, and which
requests a hold refuses are unchanged.

## Context

ADR 0262 has each proxy instance read the open `service_wide_holds` row at
most every five seconds. A new or idle instance therefore reads Postgres for
the first request it sees, and on a quiet deployment that read resumes the
suspended Neon compute, which then stays up for its five-minute autosuspend
tail.

A read-only production study of 24 hours (December 20-21) matched every
off-hour compute start to nearby requests from crawlers, SEO bots, link
checkers and vulnerability scanners, or from ordinary browser user agents
that could not be told apart from them. Those starts were 42 of 58 and about
4.6 of 6.1 awake hours. The requests were for prerendered pages, page shells
and 404 probes, so the hold lookup is the likely database reader. The matches
are timing correlations, not proof of the caller. The
[verification record](../verification/low-usage-deployment.md) holds the
measurements.

ADR 0262 rejected Edge Config because it would add a provider and a credential
to the incident path. The app's Redis already holds every Better Auth session,
so a hosted deployment cannot serve signed-in users without it.

## Decision

**The proxy reads a copy of the hold from Redis.** The key
`tendnote:service-wide-hold:<database>` holds `held:<id>` while a hold is
open, `lifted:<id>` for the latest lifted hold, or `none` before any hold,
followed by `#` and a stamp unique to each write.
`<database>` is the host, port and name of the database the copy mirrors,
without credentials or Neon's `-pooler` suffix. Preview and Production share
one Redis but not one database, so each keeps its own copy. The proxy keeps
ADR 0262's five-second reuse and 1.5-second read budget around this read.

**The record stays the source.** `service-hold place` and `lift` write the row
first and then bring the copy in line with it, including when the hold was
already open or nothing was open. A failed copy write makes the command fail
and points to `service-hold sync`, which rewrites the copy from the row and
places or lifts nothing, so the repair cannot undo another operator's newer
command. The recovery cron and every queue
consumer still read the row.

**No write overwrites a newer state.** Every writer reads the copy, then the
row, and replaces the copy only if it still holds the value read first, using
one compare-and-set script. With no copy, the proxy seeds it this way without
holding up the response: from the moment Redis has no copy, the platform keeps
the row read and the write running for up to five seconds, even when the
proxy stops waiting on a database that is still waking up. Each recovery pass repairs a drifted copy this way.
The hold command rewrites the copy even when its state already matches, and
starts over when another writer got there first. Because every write leaves a
new stamp, a write that lands in between always changes the value, and the
stale write is refused. The state alone would not be enough: holds placed from
disagreeing clocks can bring the row back to a state the copy showed before.

**When Redis does not answer within 500 milliseconds, the row decides.** An
unreachable Redis makes the client retry for longer than the proxy's whole
budget, which would otherwise keep a stale "not held" answer. A repair gives
up after five seconds, so an unresponsive Redis cannot hold up the recovery
pass.

## Consequences

- Signed-out pages, unknown paths and probes no longer read Postgres at the
  proxy, and a hold still takes effect and lifts within about five seconds.
- During a Redis outage, the proxy reads the row every five seconds per
  instance. The hold is still enforced, but the database stays awake, and
  the row read has about one second of the budget left. A new instance
  facing a suspended database may keep its "not held" start until the row
  answers, as ADR 0262 already allows.
- A copy wrongly saying "not held" while the row is open is repaired by the
  next recovery pass, at most about an hour later. A copy wrongly saying
  "held" keeps the cron route behind the proxy, so only `service-hold sync`
  repairs it. Either follows a command that reported a failed copy write or
  stopped between the row and the copy, and the runbook has the operator
  run `sync`. A lift whose copy write never landed therefore keeps the
  product offline until someone notices, where ADR 0262's proxy saw the
  lift on its next read.
- A restore, or its rollback, keeps production's connection string, so the
  copy still reflects the replaced data after the swap. The
  [restore runbook](../operations/restore.md) rewrites it with `service-hold sync`
  after each swap.
- Losing the copy, for example to eviction, costs one database read per
  instance until it is seeded again.
