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
`tendnote:service-wide-hold` holds `held:<id>` while a hold is open,
`lifted:<id>` for the latest lifted hold, or `none` before any hold. The
proxy keeps ADR 0262's five-second reuse and 1.5-second read budget around
this read.

**The record stays the source.** `service-hold place` and `lift` write the row
first and then overwrite the copy from the record, including when the hold
was already open or nothing was open. A failed copy write makes the command
fail with an instruction to run it again. The recovery cron and every queue
consumer still read the row.

**Writes other than the hold command never overwrite a newer state.** With no
copy, the proxy reads the row and seeds the copy only if it is still absent.
Each recovery pass compares the copy with the row and replaces it only if it
still holds the value the pass read first. Both use one compare-and-set
script. Because each value names its hold, a place or lift that lands in
between changes the value, and the stale write is refused.

**When Redis does not answer within 500 milliseconds, the row decides.** An
unreachable Redis makes the client retry for longer than the proxy's whole
budget, which would otherwise keep a stale "not held" answer.

## Consequences

- Signed-out pages, unknown paths and probes no longer read Postgres at the
  proxy. A local production build in hosted mode served 30 such requests with
  no database transaction.
- Placing a hold took effect on the next request and lifting it within five
  seconds in that build, as before.
- During a Redis outage, the proxy reads the row every five seconds per
  instance, so the database stays awake but the hold is still enforced.
- A copy wrongly saying "not held" while the row is open is repaired by the
  next recovery pass, at most about an hour later. A copy wrongly saying
  "held" keeps the cron route behind the proxy, so only the hold command
  repairs it. That copy only exists after a command reported a failed copy
  write, which the runbook says to rerun.
- A restore to a point before a hold leaves the copy saying "held". The
  product stays held after the swap until the operator runs `service-hold
  lift`, which reports that no hold is in force and clears the copy.
- Losing the copy, for example to eviction, costs one database read per
  instance until it is seeded again.
