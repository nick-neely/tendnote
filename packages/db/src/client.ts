import { AsyncLocalStorage } from "node:async_hooks";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

export type Database = ReturnType<typeof drizzlePostgres<typeof schema>>;

/**
 * Whatever a query may be issued against: the pooled database, or one open
 * transaction. Adapters that must be re-bindable to a transaction take a
 * `() => DatabaseExecutor` instead of calling {@link getDb} directly, so the
 * same code reads inside and outside a transaction.
 */
export type DatabaseExecutor = Database | Parameters<Parameters<Database["transaction"]>[0]>[0];

let db: Database | undefined;
let postgresClient: postgres.Sql | undefined;
const transactionContext = new AsyncLocalStorage<DatabaseExecutor>();
/** Work waiting for the outermost {@link withDatabaseTransaction} to commit. */
const afterCommitContext = new AsyncLocalStorage<Array<() => Promise<void>>>();

const localDatabaseUrl = "postgres://tendnote:tendnote@localhost:55432/tendnote";

function getDatabaseUrl() {
  return process.env.DATABASE_URL ?? localDatabaseUrl;
}

/**
 * Which database a connection string reaches: host, port and database name,
 * taken from a `database` parameter when present, since the driver connects
 * to that over the path's name. Credentials and other options are left out, the host is lowercased, the default
 * port 5432 is dropped, and so is the `-pooler` suffix of a Neon host. A
 * rotated password, or the pooled versus direct string from Vercel or the Neon
 * CLI, then names the same database.
 */
export function databaseIdentity(url: string = getDatabaseUrl()): string {
  const { hostname, port, pathname, searchParams } = new URL(url);
  const lower = hostname.toLowerCase();
  const host = lower.endsWith(".neon.tech") ? lower.replace(/^([^.]+)-pooler\./, "$1.") : lower;
  const database = searchParams.get("database") || pathname.slice(1);
  return `${host}${port && port !== "5432" ? `:${port}` : ""}/${database}`;
}

export function resolveDatabaseDriver(input: { configuredDriver?: string }): "postgres" {
  // Hostname heuristics are forbidden: Neon supports regular Postgres connections,
  // and choosing neon-http from the host silently disabled every lifecycle path that
  // relies on interactive transactions.
  const configured = input.configuredDriver?.trim();

  if (!configured || configured === "postgres") {
    return "postgres";
  }
  if (configured === "neon-http") {
    throw new Error(
      "DATABASE_DRIVER=neon-http does not support the transactions required by Tendnote. Use DATABASE_DRIVER=postgres or leave it unset.",
    );
  }

  throw new Error(`Unsupported DATABASE_DRIVER: ${configured}. Expected postgres.`);
}

export function hasDatabaseUrl() {
  return Boolean(getDatabaseUrl());
}

export function getDb(): Database {
  const transaction = transactionContext.getStore();
  if (transaction) {
    // Transaction executors expose the query surface used by stores. Keep the
    // root Database type here so adapters need not branch at every statement.
    return transaction as Database;
  }
  const url = getDatabaseUrl();

  if (!db) {
    resolveDatabaseDriver({
      configuredDriver: process.env.DATABASE_DRIVER,
    });
    postgresClient = postgres(url, {
      max: 5,
      prepare: false,
      connect_timeout: 10,
      idle_timeout: 20,
    });
    db = drizzlePostgres(postgresClient, { schema });
  }

  return db;
}

/** Keeps every nested store call in one commit or rollback boundary. */
export async function withDatabaseTransaction<T>(fn: () => Promise<T>): Promise<T> {
  if (transactionContext.getStore()) {
    return fn();
  }
  const afterCommit: Array<() => Promise<void>> = [];
  const result = await afterCommitContext.run(afterCommit, () =>
    getDb().transaction((tx) => transactionContext.run(tx, fn)),
  );
  for (const callback of afterCommit) {
    // Each callback owns its failure handling; one cannot undo the commit or
    // stop the others from running.
    await callback().catch(() => undefined);
  }
  return result;
}

/**
 * Run an external side effect once the rows it points at are durable.
 *
 * Inside {@link withDatabaseTransaction} it waits for the outermost commit and
 * is dropped if that rolls back; outside one every statement has already
 * committed, so it runs now. A queue message published before its row commits
 * could be delivered to a consumer that cannot see the row yet.
 */
export async function runAfterDatabaseCommit(fn: () => Promise<void>): Promise<void> {
  const pending = transactionContext.getStore() ? afterCommitContext.getStore() : undefined;
  if (pending) {
    pending.push(fn);
    return;
  }
  await fn();
}

/**
 * Run a side write so its failure can never abort the caller's transaction.
 * Inside `withDatabaseTransaction` it runs in a savepoint on the same
 * connection (no second pool connection, so no pool starvation), and a failure
 * rolls back only the savepoint; outside one it simply runs.
 */
export async function withIsolatedSideWrite<T>(fn: () => Promise<T>): Promise<T> {
  if (!transactionContext.getStore()) {
    return fn();
  }
  return getDb().transaction((savepoint) => transactionContext.run(savepoint, fn));
}

/**
 * Run a write on its own connection, outside any open transaction, so it
 * commits even if the caller's transaction later rolls back. For records of
 * something that already happened, like spend on a model call.
 */
export async function withoutDatabaseTransaction<T>(fn: () => Promise<T>): Promise<T> {
  return transactionContext.exit(fn);
}

export async function closeDb() {
  await postgresClient?.end();
  postgresClient = undefined;
  db = undefined;
}
