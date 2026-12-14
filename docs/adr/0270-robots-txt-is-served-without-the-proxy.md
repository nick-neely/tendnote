# ADR 0270: robots.txt is served without the proxy

Status: Accepted in the December 14, 2026 follow-up to issue #775. Narrows
the proxy coverage set by ADR 0262 by one static file.

## Context

The proxy reads the Service-Wide Hold (ADR 0262) for every request it
matches, so a request from a sleeping deployment resumes the suspended Neon
compute, which then stays up for its five-minute autosuspend tail. The app
had no robots.txt: crawler fetches of `/robots.txt` passed the proxy, read the
hold, and ended in a 404.

A read-only production study over 65 hours (December 11-14) matched 19 of 107
off-hour compute starts to nearby GET `/robots.txt` requests and no other
logged activity. The matches are timing correlations, not proof of the caller.
A protected Preview comparison answered both `/robots.txt` and a probe path
before the hold lookup and left an idle fixture database asleep, while the
original proxy woke it; that batch cannot separate the two paths. A local
production build with a hold placed then served the shipped robots.txt ten
times with no database transaction. The
[verification record](../verification/low-usage-deployment.md) holds the
measurements.

## Decision

**The proxy matcher excludes exactly `/robots.txt`.** The file is a static
`app/robots.txt`, served from the build output with no proxy, hold lookup or
region decision. Only the exact path is excluded: `/robots.txt/...`, other
paths ending in `robots.txt`, unknown paths and the homepage still run the
hold and the Region Block.

**The file allows all crawling.** In normal operation a 404 robots.txt
already tells crawlers that everything is allowed, so `User-agent: *` with
`Allow: /` keeps their behavior unchanged. Restricting crawlers is a separate
product decision.

## Consequences

- Crawler fetches of robots.txt no longer resume the database.
- robots.txt stays available during a Service-Wide Hold and in blocked
  regions, like the icons, manifest and service worker the matcher already
  excludes. It holds no product data and runs no product code.
- During a hold, crawlers now get the allow-all file instead of a `503`,
  which RFC 9309 treats as a reason to stop crawling the whole site. They
  keep fetching pages, and each gets the hold's `503` with `Retry-After` and
  a `noindex` page, so a hold costs some crawler requests but exposes
  nothing.
- Homepage, unknown-path and probe traffic still read the hold. Exempting any
  of them needs its own decision.
