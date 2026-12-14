import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";
import { config } from "./proxy";

function proxyRuns(path: string): boolean {
  return unstable_doesMiddlewareMatch({ config, url: `https://app.tendnote.com${path}` });
}

describe("proxy matcher", () => {
  it.each([
    "/",
    "/today",
    "/sign-in",
    "/region",
    "/api/auth/get-session",
    "/api/stripe/webhook",
    "/api/cron/background-jobs",
    "/wp-login.php",
    "/no-such-page",
    // Only the exact crawler file skips the proxy; anything shaped like it
    // stays under the Service-Wide Hold and the Region Block.
    "/robots.txt/",
    "/robots.txt/extra",
    "/robots.txt.bak",
    "/en/robots.txt",
  ])("runs the hold and region checks for %s", (path) => {
    expect(proxyRuns(path)).toBe(true);
  });

  it.each([
    // Crawlers fetch this on their own schedule; answering it from the static
    // file keeps that traffic from waking the database for the hold lookup (#775).
    "/robots.txt",
    "/robots.txt?x=1",
    "/_next/static/chunks/app.js",
    "/favicon.ico",
    "/icons/tendnote-192.png",
    "/sw.js",
    "/offline-v2.html",
    "/manifest.webmanifest",
  ])("leaves %s to be served without the proxy", (path) => {
    expect(proxyRuns(path)).toBe(false);
  });
});
