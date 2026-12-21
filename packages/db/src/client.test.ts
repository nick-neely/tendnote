import { describe, expect, it } from "vitest";
import { databaseIdentity, resolveDatabaseDriver } from "./client";

describe("production database driver selection", () => {
  it("uses the transaction-capable Postgres driver for Neon URLs by default", () => {
    expect(resolveDatabaseDriver({})).toBe("postgres");
  });

  it("rejects the transaction-incompatible Neon HTTP driver", () => {
    expect(() =>
      resolveDatabaseDriver({
        configuredDriver: "neon-http",
      }),
    ).toThrow(/does not support the transactions required by Tendnote/);
  });

  it("rejects unknown driver values instead of silently changing behavior", () => {
    expect(() =>
      resolveDatabaseDriver({
        configuredDriver: "surprise-driver",
      }),
    ).toThrow(/Unsupported DATABASE_DRIVER/);
  });
});

describe("databaseIdentity", () => {
  it.each([
    ["postgres://app@ep-quiet-1.us-east-1.aws.neon.tech/neondb?sslmode=require"],
    ["postgres://other@ep-quiet-1-pooler.us-east-1.aws.neon.tech/neondb"],
    ["postgresql://app@EP-Quiet-1.us-east-1.aws.neon.tech:5432/neondb"],
    // The driver connects to a `database` parameter over the path's name.
    ["postgres://app@ep-quiet-1.us-east-1.aws.neon.tech/postgres?database=neondb"],
  ])("names the same database for %s", (url) => {
    expect(databaseIdentity(url)).toBe("ep-quiet-1.us-east-1.aws.neon.tech/neondb");
  });

  it("tells databases apart by host, port and name", () => {
    expect(databaseIdentity("postgres://u:p@localhost:55432/tendnote")).toBe(
      "localhost:55432/tendnote",
    );
    expect(databaseIdentity("postgres://u:p@localhost:55432/tendnote_preview")).toBe(
      "localhost:55432/tendnote_preview",
    );
    // Only Neon's pooled endpoints share a database with their direct host.
    expect(databaseIdentity("postgres://u:p@db-pooler.example.test/app")).toBe(
      "db-pooler.example.test/app",
    );
  });
});
