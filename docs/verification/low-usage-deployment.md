# Low-usage deployment investigation

[Issue #775](https://github.com/nick-neely/tendnote/issues/775) asks whether an opt-in profile can reduce database wakes while keeping the hosted app available. The isolated Preview woke once per profile and showed a nine-second difference in awake time. The rollback generated an overdue Morning Agenda. The evidence is insufficient to justify rolling out the tested switch.

## Production baseline

The Neon operations feed showed 273 starts on the production compute over five 24-hour windows starting at 22:00 UTC. Use `created_at` for finished `start_compute` and `suspend_compute` operations on the same endpoint. Pair each start with its next suspend using records before the first window and after the last. For each interval that crosses a window boundary, count only the portion inside the window and count a start only in the window where it occurred. This yielded approximately 28.55 awake hours, or 23.8% of elapsed time. A start in the first minute of an hour is a timing match only. The hourly tasks can also run while the compute is already awake.

| Window start (UTC) | Compute starts | First minute of the hour | Other minutes | Awake time |
| --- | ---: | ---: | ---: | ---: |
| 2026-11-30 22:00 | 56 | 19 | 37 | 6 h 56 min |
| 2026-12-01 22:00 | 52 | 22 | 30 | 5 h 17 min |
| 2026-12-02 22:00 | 57 | 21 | 36 | 5 h 37 min |
| 2026-12-03 22:00 | 52 | 21 | 31 | 5 h 11 min |
| 2026-12-04 22:00 | 56 | 22 | 34 | 5 h 33 min |

One-minute production aggregates from `vercel.function_invocation.count` and `vercel.middleware_invocation.count` covered 22:42–23:11 and 23:10–23:16 UTC on December 5. These were the three Neon starts in the combined coverage. Counts refer to the bucket containing each start.

| Start window | Activity in the matching bucket | Interpretation |
| --- | --- | --- |
| Off-hour, app root | One app-root proxy request and two function invocations for the app root | The app-root request coincided with the start. The root is a product page and can read the database after the proxy. The invocations cannot establish genuine foreground use or isolate the hold lookup. |
| First minute of the hour | One web recovery invocation, one Eve dispatcher invocation, and one proxy request | Both scheduled entry points were active in the wake minute. The bucket cannot identify the first reader or the portion of awake time each added. |
| Off-hour, proxy only | One proxy invocation on an unclassified app-origin path with status 307, and no matching function invocations | The proxy is a plausible source. Request aggregates lack a direct database caller label. |

The production project returned only recent function and proxy aggregates. Vercel rejected the historical function query and the CDN request aggregate on the current plan. The measured slices do not establish separate wake counts for synthetic checks, inbound webhooks, queue callbacks, genuine foreground use, or public/static and 404 traffic. Treat the rest of the windows as unattributed. Keep account data, request paths with identifiers, raw logs, and billing figures out of the findings.

## Production follow-up, December 12, 2026

Using the same Neon method for the seven days ending at 21:00 UTC on December 12, 238 of 384 starts occurred outside the first minute of the hour. Intervals beginning with those 238 starts accounted for 25 h 2 min of the 39 h 18 min awake. Of those intervals, 174 lasted at most six minutes. A later caller can extend an interval, so its entire duration cannot be assigned to the first request.

For the 23 hours from December 11 at 23:00 UTC to December 12 at 22:00 UTC, compare each off-hour start with production web runtime log entries within five seconds on either side. Query in slices of at most three hours. No slice reached the 100-entry limit. Count each start once, collapsing repeated entries with the same method and route family. This window overlaps the seven-day sample and replaces the initial 21-hour log sample.

| Nearby logged activity | Off-hour starts |
| --- | ---: |
| App root alone (six GET, one HEAD) | 7 |
| GET /robots.txt alone | 4 |
| Apparent probes alone (two POST, one GET) | 3 |
| Other single family | 1 |
| Multiple families, including one with /robots.txt | 3 |
| No nearby log entry | 2 |

Runtime logs can omit requests. These matches establish neither caller identity nor the first database reader. The four isolated robots matches are a reason to test a narrow change. Leave homepage traffic, unknown paths and POSTs in the existing hold policy.

### Protected proxy experiment, December 12

The temporary Preview used the source at `6c0ea48a`, a separate fixture project and the fixture Neon endpoint with 300-second autosuspend. The web deployment configuration omitted cron and queue triggers. Contract tests imported a copy of the original configuration. The experiment refused to run outside Preview, hosted admission or the fixture database host. No production code or settings changed.

On that build only, a trial header selected an early response for GET and HEAD on exactly two paths. The trial proxy applied the existing region decision first. For allowed requests, it returned plain text with `Cache-Control: no-store` and a trial marker. It served `User-agent: *` and `Disallow: /` for robots and an empty 404 for the synthetic invalid path, with no body for HEAD. Neither response continued to a rewrite or product handler. All other requests followed the original hold and region checks. The shipped change differs (see below).

| Request batch, in order | GET and HEAD /robots.txt | GET and HEAD /wp-login.php | Fixture Neon starts |
| --- | --- | --- | ---: |
| Candidate | 200 | 404 | 0 |
| Original proxy | 404 | 404 | 1 |

Both batches began idle. All four candidate responses carried the trial marker. Neon remained idle with no intervening start before the original batch, after which Neon recorded one finished start and the endpoint was active. This is one comparison of two batches. It cannot isolate the second path's contribution or estimate weekly savings. A Disallow directive would also change crawler behavior, so the shipped file allows all crawling.

The hosted root, region page, unknown path, robots subpath and POST to robots returned no trial marker. Local tests with a simulated hold verified 503 and Retry-After on protected routes, the Stripe exemption, release after cache expiry, and region refusal on the two terminal paths. The two terminal responses deliberately stayed available during a hold, which narrowed the coverage specified by ADR 0262 and needed the owner's approval.

### Combined traffic study, December 11-14

Two further read-only samples used the same method and extended the coverage to 65 hours, from December 11 at 23:00 UTC to December 14 at 16:00 UTC. No query slice reached the entry limit, and no collection gap was found.

| Measure | Count |
| --- | ---: |
| Compute starts | 162 |
| Off-hour starts | 107 |
| Off-hour starts near GET /robots.txt alone | 19 |
| Off-hour starts near the app root alone | 41 |
| Off-hour starts near /wp-login.php alone | 0 |
| Off-hour starts with no nearby log entry | 14 |

These are timing correlations, not proof of the caller. The owner approved the robots.txt exception alone. [ADR 0270](../adr/0270-robots-txt-is-served-without-the-proxy.md) serves a static allow-all robots.txt that the proxy matcher skips. The app root, unknown paths and probes still read the hold.

A local production build in hosted mode, against a scratch database with a hold placed, answered GET and HEAD `/robots.txt` with `200`, the GET carrying the allow-all file. The app root, `/robots.txt/extra`, an unknown path and `/wp-login.php` returned `503` with `Retry-After`. Ten robots.txt requests recorded no database transaction, against five for one request to the app root. This shows the shipped path is database-free; it does not measure hosted wake savings.

### Client study, December 20-21

CDN request records carry the client's user agent, country and cache result, but the current plan returns only the last 24 hours. One read-only sample covered December 20 at 15:02 UTC to December 21 at 14:52 UTC. Each Neon start was matched to production requests from ten seconds before to five seconds after it, and clients were grouped by user-agent family. Request paths with identifiers and raw records stayed private.

| Starts | Count | Awake hours |
| --- | ---: | ---: |
| First minute of the hour, beside the scheduled Eve request | 16 | 1.5 |
| Off-hour | 42 | 4.6 |
| All | 58 | 6.1 |

| Nearby client in the off-hour starts | Starts |
| --- | ---: |
| One old iPhone user agent (iOS 13.2.3), a common scanner disguise | 15 |
| Search, SEO and monitoring crawlers | 13 |
| Ordinary browser user agents, not separable from disguised bots | 10 |
| Other scanners and headless browsers | 4 |

The requests were for the app root, `/sign-in`, other page shells and 404 probes such as `/env.json` and `/xmlrpc.php`, mostly served as prerendered or cached responses. The busiest client, a desktop Safari user agent, sent 125 requests in about a minute that swept configuration and API paths. robots.txt appeared only beside other requests. These are timing correlations, not proof of the caller. The proxy's hold lookup is the one database read these requests share.

[ADR 0271](../adr/0271-the-proxy-reads-the-service-wide-hold-from-a-redis-copy.md) moves that lookup to a Redis copy of the hold record. A local production build in hosted mode used a scratch database and an isolated Redis database. Thirty signed-out requests over 15 seconds to the app root, an unknown path, `/sign-in`, `/wp-login.php` and HEAD `/` recorded no database transaction above the idle baseline. A hold placed by the command refused the next request with `503`, and a lift was served again 4.5 seconds after the command. Thirty requests during a hold also counted no transaction above the idle baseline, and no app connection to the database was open afterwards. Five rounds of a place and a lift run at the same time each left the copy matching the record. With the copy deleted during a hold, the next request read the record, answered `503` and restored the copy. A server whose Redis was unreachable still refused requests during a hold, in about half a second against an awake database, by reading the record. A repair pass corrected a stale copy, and the compare-and-set refused a write whose expected value had changed. A second server sharing the Redis but using its own database, as Preview does, was requested first while the first database held an open hold and neither had a copy. It seeded its own key and kept serving, while the first server refused with `503`. This does not measure hosted wake savings.

## Candidate to compare

Keep the web recovery and alert pass hourly. The proposed Preview controls would gate the Eve dispatcher before owner resolution and skip scheduled First Value before claiming a run. Compare these controls against the current hourly web and Eve passes and daily First Value policy. The existing per-owner usage pause still reads Postgres and can dispatch deterministic work. Disabling the alert destinations would also disable the required readings. The experiment needs controls at the dispatcher and First Value call sites. [Eve dispatcher](../../apps/agent/agent/schedules/brief-dispatcher.ts) · [Operator alert pass](../../apps/web/src/lib/operator-alerts/pass.ts) · [Background pass policy](../adr/0269-prelaunch-background-passes-run-hourly.md) · [Synthetic check policy](../adr/0268-prelaunch-first-value-checks-run-daily.md)

| Work | Candidate and return to the baseline |
| --- | --- |
| Web recovery, retention and alerts | Keep the independent hourly pass, its stage isolation and limits, Stripe reconciliation, backup checks, and the existing lateness and backlog readings. In particular, a dropped Stripe event and a lost queue wake need an independent fallback. |
| Reminder and queue intake | Leave event-driven publication and signed callbacks active. The baseline can already re-arm a lost reminder wake 5–65 minutes late, and an expired alert can become stale. Hold this bound and the existing freshness rules in the comparison. Use the separate delayed-delivery qualification for the normal delivery path. [Issue #759](https://github.com/nick-neely/tendnote/issues/759) |
| Morning Agenda, Weekly Relationship Review and birthday planning | Pause new scheduled runs in the experiment. Preserve in-flight claims. Before re-enabling the dispatcher, advance each skipped recurrence to its next eligible occurrence while respecting active leases. Preserve the existing attempt budget and hold on any occurrence elected for explicit catch-up. Verify this transition in Preview because the current dispatcher can claim an overdue row using its original occurrence date. |
| Post-meeting aftercare and Action summary | Skip elapsed aftercare opportunities during the pause. Resume aftercare within its normal eligibility window and resume the Action summary for the current local date. Exercise rollover without a backlog of old deliveries. |
| First Value checks | Enter the scheduled skip path before claiming a daily run. Keep open episodes while no scheduled sample is available. Run the fixture check on demand and resume under the daily policy. The command leaves the scheduled incident state alone. [First Value policy and command](../operations/synthetic-first-value-check.md) |

Pausing Eve and synthetic work can reduce invocations or shorten an awake interval, even when the web pass still wakes Postgres at the same hour. The one observed shared wake would still have a scheduled web caller. A five-minute autosuspend tail after 24 otherwise idle hourly passes alone would occupy about two hours per day, before pass duration and other callers. That is an illustrative scenario. A measured reduction needs the candidate comparison.

### Service-Wide Hold

Since [ADR 0271](../adr/0271-the-proxy-reads-the-service-wide-hold-from-a-redis-copy.md), the proxy reads the hold from a Redis copy, so matched requests no longer read Postgres there. The local proxy experiment is about separating public/static traffic from product requests. The existing matcher exempts framework static assets, icons, the service worker, the offline page, the manifest, and, since [ADR 0270](../adr/0270-robots-txt-is-served-without-the-proxy.md), robots.txt. `/region` and unknown paths reach the hold gate. `/` is a product route. Any experiment expanding the exemptions needs an explicit list of routes that serve no product behavior, including under rewrites, and must preserve the region gate and the Stripe webhook exemption. Unknown route classification must keep new product routes covered by default. ADR 0262 currently covers matched requests even if they ultimately redirect or return 404. A coverage change needs its own approval and proof that a placed or lifted hold still takes effect promptly across instances. [Proxy](../../apps/web/src/proxy.ts) · [Hold decision](../adr/0262-the-service-wide-hold-is-a-database-record-enforced-at-the-proxy.md)

## Run the hosted comparison

1. Use a protected Vercel Preview with a clean, suspendable Neon compute, synthetic owner records, separate Redis, and fixture or test-mode integrations for queues, push, inbound capture, Stripe, the model gateway, email and operator alerts, and the Recovery Journal. Confirm the app and Eve both point at the fixture services before any write. Use a separate fixture-only operator shell for restore commands. Confirm its Neon project and source and restore branches, Recovery Journal, Redis and Stripe targets before restoring. The existing Preview configuration showed Redis and outbound provider credentials shared with Production.
2. Establish a matched baseline and candidate with the same compute configuration, regions, duration and workload. Drive both hourly routes using an isolated fixture scheduler. The web cron and Eve's generated cron are legacy Vercel Cron Jobs, which fire only on Production. Authenticate the web route with the fixture `CRON_SECRET`, take the Eve route from the fixture's generated output, and arrange protected Preview access for both. Keep generated credentials private. Verify both handlers run at the baseline tick. Verify a suspended compute before a first-open trial. Record request-to-usable-screen and sign-in times with warm and cold trials kept separate. Use the same fixture to sign in, read and write a note, and perform a manual Action in both runs. [Recovery route runbook](../background-job-delivery.md) · [Vercel Cron Jobs](https://vercel.com/docs/schedules/cron-jobs/quickstart)
3. Collect a representative read-only production window prospectively, with each bounded one-minute aggregate query inside its supported lookback. Group by known route or worker family before retaining results. Keep categories for web cron, Eve dispatcher, scheduled synthetic checks, queue delivery, webhook family, foreground, static, and unknown paths. Count synthetic checks via their content-free sample event where available. Use verified fixture requests to establish foreground activity during the Preview comparison. Record coverage, collection gaps, competing callers, and wakes with no observed caller.
4. Under both Preview configurations, exercise a committed reminder, inbound capture, signed test-mode billing intake, a deliberately lost queue wake, account and household deletion, and retention boundaries. Withhold a test-mode billing webhook, verify the next hourly pass projects the expected access state, then deliver the event and check for duplicate effects. Check journal-before-purge ordering, the seven-day Backup Window, the backup alert with fixture Neon scope and an alert sink, and a restore that re-applies deletion and fences earlier effects under Outbound Pause. Inspect each deadline, outcome, and pending durable work. Compare against the product guarantees, including the five-minute normal reminder Reliability Indicator. Run the hold matrix if testing any path exemption. [Recovery route runbook](../background-job-delivery.md) · [Restore procedure](../operations/restore.md) · [Backup Window](../adr/0250-one-backup-window-bounds-recovery-and-the-deletion-tail.md)
5. With the candidate's database, Redis and queue state still in place, restore the baseline controls. Resume the hourly Eve schedule and the daily First Value policy, and verify the next fixture-driven tick and a genuine scheduled sample. Check pending occurrences for duplicate, skipped, and overdue work. Verify previously queued reminders and callbacks finish under the existing identity, revision, and freshness rules. Use the normal held-work behavior if a Service-Wide Hold or Outbound Pause is in force.
6. Report awake minutes, wake counts, duration and coverage of the observation windows, first-open latency, and deadline results. Consider a profile for rollout only when the measured benefit warrants the loss of scheduled conveniences and the Preview passes the deadline and restore checks.

For the scheduled First Value trial, prepare a Preview-only build that supplies the fixture dependencies to `checkFirstValuePath` from inside `runOperatorAlerts`. Route the built-in marketing request to a fictional landing page through the fetch dependency and arrange authorized fixture access for app and Eve calls. Keep the daily run claim, grounded-answer claim, durable alert store, and other operator readings on the actual cron path. Use fixture auth, Stripe, and model credentials or explicit test doubles. [Operator alert pass](../../apps/web/src/lib/operator-alerts/pass.ts) · [First Value check](../../apps/web/src/lib/first-value-check.ts)

Drive the authenticated cron through the baseline, paused, and resumed states. Start with an open First Value episode for the pause trial. On an eligible paused tick, verify there is no First Value claim, outbound probe, or sample, the episode stays open, and the other alert conditions still run. After resuming, verify the next eligible tick claims and records its own fixture result through the daily policy. For the separate on-demand trial, invoke `checkFirstValuePath` with the fixture dependencies outside the idle observation window and verify the scheduled state is unchanged. [First Value policy and operator command](../operations/synthetic-first-value-check.md)

## Hosted fixture trial, December 5–6, 2026

The trial used a protected Preview in a separate Vercel project, a fresh Neon project in `aws-us-east-1` with a fixed 0.25 CU compute and five-minute autosuspend, and dedicated Redis, Stripe Sandbox and private Blob Recovery Journal resources. App and Eve shared the fixture database. The operator used a separately scoped shell and a disposable Neon restore branch. Marketing, model answers, email, push acceptance and operator notifications used fixture responses or sinks. Sign-in, notes, Actions, durable claims, Stripe test-mode reconciliation and the Recovery Journal used their hosted paths.

Vercel required an initial Production-target deployment to bootstrap the new project. That deployment served an inert static page. Both Tendnote profiles ran on Preview from one disposable build of `a2e233bf`. A Preview-only Redis switch gated the two optional stages. The isolated driver concurrently invoked the real web recovery route and a protected fixture route calling Eve's scheduler. This exercised the hosted handlers with an explicit tick and a simulated clock for First Value's daily policy. The baseline switch settings matched the existing prelaunch schedule policy.

### Scheduled compute

The driver verified Neon was idle before each tick and waited for autosuspend after each tick. The first idle boundary was established with a manual suspend after setup. Both ending boundaries used natural autosuspend. Awake time is the difference between the provider's `created_at` values for the finished start and suspend on the fixture endpoint. The driver made one matched observation per profile, with browser and provider tests outside these windows.

| Profile | Observation window (UTC, December 6) | Compute starts | Awake time |
| --- | --- | ---: | ---: |
| Baseline | 00:07:15–00:12:52 | 1 | 5 min 28 sec |
| Candidate | 00:12:53–00:18:31 | 1 | 5 min 19 sec |

Both web and Eve entry points returned 200. In the baseline, Eve ran and the scheduled First Value model double produced the planned failure. In the candidate, Eve logged a skip and scheduled First Value returned `skipped`. Web recovery, including Stripe reconciliation and the operator alert pass, ran in both. The web pass still woke the compute. A nine-second difference on one tick per profile gives insufficient evidence of material savings.

### Foreground browser checks

Fresh Chromium contexts used the same fictional owner and Preview deployment. First open measures navigation to a visible sign-in heading. Sign-in measures starting credential entry through the admitted app. The cold trials verified the database was idle immediately before navigation. Baseline used manual suspension and candidate followed natural autosuspend. A baseline locator matched two renderings of an Action after the first cold timing sample, so the baseline flow was repeated with a locator scoped to the main pane.

| Profile | Database before opening | Samples | First open | Sign-in to admitted app |
| --- | --- | ---: | ---: | ---: |
| Baseline | Idle | 2 | 0.98–3.53 sec | 2.72–4.78 sec |
| Baseline | Warm | 1 | 0.58 sec | 2.21 sec |
| Candidate | Idle | 1 | 3.10 sec | 3.84 sec |
| Candidate | Warm | 1 | 0.63 sec | 2.24 sec |

Both profiles signed in, saved and reloaded a note, and created and reloaded a manual Action. The small timing samples show that the cold paths opened successfully. They are too few to estimate a profile-specific latency change.

### First Value and rollback

The candidate tick claimed neither a scheduled run nor the paused day's grounded-answer check. The daily ledger stayed on the baseline day and the First Value episode remained open. An on-demand fixture check passed all steps and gave the expected grounded fixture answer. The ledger and episode matched before and after the on-demand check.

Returning to baseline used the same app deployment, Neon database, Redis and queue. The next eligible tick claimed a scheduled First Value check, recorded a clean fixture result and cleared the open episode. A Reminder queued before the change reached the push sink 2.09 seconds after its due time, on its original revision, with one attempt. An overdue daily schedule and an actively leased weekly schedule both stayed intact while paused. After the switch back, the weekly lease and attempt count stayed intact, while Eve generated one Morning Agenda for the missed daily date. The switch alone fails the skip-missed-occurrences requirement. The Birthday planning, Post-meeting aftercare and Action summary rollover cases were outside the concrete schedule fixtures.

In a second fixture run, the operator advanced the unleased daily row to its next eligible UTC occurrence while the dispatcher was paused. The resumed tick generated no brief for that missed date and the weekly lease stayed intact. This was a manual transition for one fixture schedule. The disposable build did not implement a general recurrence advance. The Preview finished on the baseline switches with the simulated clock removed.

### Provider and deadline checks

| Check | Baseline and candidate result |
| --- | --- |
| Committed Reminder | A Reminder saved through the hosted Action form published a delayed Vercel Queue message. The signed callback reached the push sink once, 1.82 sec after the due time in baseline and 2.25 sec in candidate. Both were within the five-minute Reliability Indicator for this fixture. |
| Lost and stale Reminder wakes | In each profile a fixture transport acknowledged a publish and deliberately dropped the pointer. The trial aged the published rows by eight minutes to put them beyond the five-minute grace. The hosted recovery pass re-armed the fresh job at revision 2, and the signed Vercel Queue callback reached the push sink once. Actual acceptance was 7 min 25 sec after the simulated baseline due time and 9 min 6 sec after the simulated candidate due time. The same pass suppressed the expired job without a push attempt. These runs exercise the fallback at one manually driven tick per profile. |
| Stripe Sandbox | The fixture subscriptions generated paid invoices. With each webhook withheld, the next fixture-driven recovery tick projected paid access. A signed late delivery and its replay returned 200 with one access profile and identical access state. Reconciliation and both receipts produced three fixture email fences under the same invoice idempotency key. The email sink accepted those attempts. Provider-side email deduplication was outside the trial. |
| Inbound capture | A signed fictional Discord interaction passed through the hosted Eve route and returned a successful capture in each profile. |
| Account and household retention | Self-service account deletion removed the intended fixture account in both profiles. The hourly pass purged an expired account and kept an account before its deadline. For dissolved household rows, it kept the 29-day row and purged the 31-day row in both profiles. |

### Restore

The restore branch forked before self-service deletion of a fictional account. With Outbound Pause enabled on the restore branch, the repository restore commands committed a journal cutover marker, replayed the deletion and applied three earlier email fences. A second replay after the candidate account deletions purged two more fixture accounts and applied 12 email fences. The source Preview continued to use its original branch. The isolated Neon history setting was seven days. Extending the fixture restore branch expiry beyond that window opened the backup alert on a candidate tick. Restoring the original expiry cleared the alert on the next tick. The replay used email fences. No export delivery was seeded for this restore.

## Local verification

The production build at `3c1f1366` ran in hosted mode on loopback with disposable Postgres and Redis. After the five-second hold cache expired, the unknown path returned 404 after one hold query and `/region` returned 200 after one hold query. The manifest and icon returned 200 with zero hold queries. Placing a fictional hold blocked a product navigation, a POST, auth, the unknown path, and authenticated cron with 503 and `Retry-After: 300`. The icon remained available. The Stripe request reached its handler without a hold query and returned the missing-fixture-configuration response. Lifting the hold let the next request past the gate after cache expiry. These are single-instance observations of the current policy.

The loopback Chromium trial rendered the sign-in page, submitted fixture credentials to Better Auth, and loaded an admitted person's page. It saved a note and read it from Logged context after a browser reload. This used a running local build and an already-awake local database.

`pnpm verify`, `pnpm db:migrate`, `pnpm test:browser`, and `pnpm test:instant` passed locally. The Chromium component contracts passed 53 tests. The Chromium Instant matrix passed 28 tests, including authoritative Action completion and reopening on desktop and mobile. The focused Vitest suites passed for the proxy, web recovery, reminders and lost wake-ups, Stripe billing intake, inbound Discord capture, account deletion and retention, backup surfaces, and restore policy. The fifteen durable Postgres First Value and schedule retry tests also passed. The provider contracts use fixture doubles.

The Preview results cover the fixture workloads above. A representative production attribution window, live device delivery qualification in #759, and verified recurrence rollover are still needed for a rollout decision. Keep #775 open.
