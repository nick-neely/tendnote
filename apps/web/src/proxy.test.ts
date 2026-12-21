import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { config, proxy } from "./proxy";

const { redis, holdRecord, originalDatabaseUrl } = vi.hoisted(() => {
  // Set before the proxy module loads, since it names its copy at load time.
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgres://app:secret@db.example.test/production";
  return {
    originalDatabaseUrl,
    redis: { get: vi.fn(async (_key: string): Promise<string | null> => null), eval: vi.fn() },
    holdRecord: {
      findCurrentServiceWideHold: vi.fn(async () => null),
      isServiceWideHoldActive: vi.fn(async () => false),
    },
  };
});
vi.mock("@/lib/cache/redis", () => ({ getRedis: () => redis }));
vi.mock("@tendnote/db/queries/service-wide-hold", () => holdRecord);
afterAll(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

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
  ])("matches the proxy for %s", (path) => {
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
  ])("skips the proxy for %s", (path) => {
    expect(proxyRuns(path)).toBe(false);
  });
});

describe("proxy hold lookup", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("answers from the Redis copy of the hold, never waking the database (#775)", async () => {
    vi.stubEnv("TENDNOTE_ADMISSION_MODE", "hosted");
    redis.get.mockResolvedValue("held:hold_1");

    const response = await proxy(new NextRequest("https://app.tendnote.com/"));

    expect(response?.status).toBe(503);
    // Keyed by the database it mirrors, so a Preview sharing this Redis with
    // its own database never reads or seeds Production's copy.
    expect(redis.get).toHaveBeenCalledWith("tendnote:service-wide-hold:db.example.test/production");
    expect(holdRecord.findCurrentServiceWideHold).not.toHaveBeenCalled();
    expect(holdRecord.isServiceWideHoldActive).not.toHaveBeenCalled();
  });
});
