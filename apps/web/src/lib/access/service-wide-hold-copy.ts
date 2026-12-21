import type { ServiceWideHold } from "@tendnote/db/queries/service-wide-hold";
import { withTimeout } from "./service-wide-hold-gate";

/**
 * Where the proxy's copy of one database's hold record lives in Redis (ADR
 * 0271). Preview and Production share a Redis but not a database, so the key
 * names the database the copy mirrors.
 */
export function serviceHoldCopyKey(database: string): string {
  return `tendnote:service-wide-hold:${database}`;
}

/** The few Redis operations the copy needs. */
export type HoldCopyStore = {
  get(key: string): Promise<string | null>;
  /** Writes `next` only while the key still holds `expected` (`null`: absent). Returns whether it wrote. */
  replace(key: string, expected: string | null, next: string): Promise<boolean>;
};

/**
 * The state a copy reflects: `held:<id>` or `lifted:<id>`, or `none` before
 * any hold.
 */
function stateOf(hold: ServiceWideHold | null): string {
  if (!hold) return "none";
  return `${hold.liftedAt ? "lifted" : "held"}:${hold.id}`;
}

/**
 * Every write stamps the state, so no two writes leave the same value. A
 * writer that read the copy before another write therefore always has its
 * own refused. The state alone is not enough: holds placed from disagreeing
 * clocks can bring the record back to a state the copy showed before, and a
 * place delayed past a lift would then land over it.
 */
const stamped = (state: string) => `${state}#${crypto.randomUUID()}`;

const stateIn = (copy: string) => copy.split("#", 1)[0];

const isHeldCopy = (copy: string) => copy.startsWith("held:");

/**
 * How long the proxy waits on Redis before asking the record instead. An
 * unreachable Redis makes ioredis retry for longer than the proxy's whole
 * read budget, which would otherwise keep a stale "not held" answer.
 */
const COPY_READ_TIMEOUT_MS = 500;

/**
 * How long a copy write may wait on Redis. A connection that stays open
 * without answering would otherwise hold up the recovery pass or the hold
 * command, or keep the proxy's invocation alive after its response.
 */
const COPY_SYNC_TIMEOUT_MS = 5_000;

/** How often the hold command retries when another writer changed the copy first. */
const PUBLISH_ATTEMPTS = 5;

/**
 * The Service-Wide Hold as the proxy reads it (ADR 0271): from a Redis copy, so
 * crawler and scanner traffic never wakes the database. The `service_wide_holds`
 * record stays the audited source: the hold command writes the copy after the
 * record, and each recovery pass repairs a copy that drifted from it.
 */
export function createServiceHoldCopy(input: {
  /**
   * Named on first use, not at load: the proxy module loads on every
   * deployment, and a self-hosted one never reads the hold.
   */
  key: () => string;
  store: HoldCopyStore;
  readRecord: () => Promise<ServiceWideHold | null>;
  logger?: Pick<Console, "error">;
  /** Keeps the proxy's seed write running after the response (the platform's `waitUntil`). */
  keepAlive?: (task: Promise<unknown>) => void;
  copyReadTimeoutMs?: number;
  copySyncTimeoutMs?: number;
}) {
  const {
    key,
    store,
    readRecord,
    logger,
    keepAlive = () => undefined,
    copyReadTimeoutMs = COPY_READ_TIMEOUT_MS,
    copySyncTimeoutMs = COPY_SYNC_TIMEOUT_MS,
  } = input;
  const logFailure = (event: string) => (error: unknown) => {
    logger?.error(event, { error: error instanceof Error ? error.message : String(error) });
  };

  /**
   * Writes the record's state over the copy, unless another writer changed
   * the copy meanwhile. `rewrite` writes even when the state already matches.
   */
  function sync(rewrite: boolean): Promise<"current" | "repaired" | "superseded"> {
    return withTimeout(
      (async () => {
        const copy = await store.get(key());
        const fromRecord = stateOf(await readRecord());
        if (!rewrite && copy !== null && stateIn(copy) === fromRecord) return "current" as const;
        return (await store.replace(key(), copy, stamped(fromRecord))) ? "repaired" : "superseded";
      })(),
      copySyncTimeoutMs,
    );
  }

  return {
    /**
     * Whether a hold is in force, from the copy. With no copy yet, or when
     * Redis cannot answer in time, the record decides, so a lost copy never
     * lets the product through during a hold. A missing copy is seeded from
     * that read.
     */
    async isHeld(): Promise<boolean> {
      let copy: string | null;
      try {
        copy = await withTimeout(store.get(key()), copyReadTimeoutMs);
      } catch (error) {
        logFailure("service_wide_hold.copy_read_failed")(error);
        return isHeldCopy(stateOf(await readRecord()));
      }
      if (copy !== null) return isHeldCopy(copy);

      const fromRecord = readRecord().then(stateOf);
      // Kept alive from the miss, not awaited: the proxy may stop waiting on a
      // database that is waking up, and the seed must still land so the next
      // request does not wake it again. If it is lost, the next miss seeds.
      keepAlive(
        withTimeout(
          fromRecord.then((state) => store.replace(key(), null, stamped(state))),
          copySyncTimeoutMs,
        ).then(() => undefined, logFailure("service_wide_hold.copy_seed_failed")),
      );
      return isHeldCopy(await fromRecord);
    },

    /** The recovery pass: repairs a copy that drifted from the record. */
    reconcile: () => sync(false),

    /**
     * The hold command's last step: rewrites the copy from the record,
     * starting over whenever another writer changed it first. The rewrite
     * changes the copy even when its state already matches, so an older
     * command's pending write is refused rather than landing over this one.
     */
    async publish(): Promise<void> {
      for (let attempt = 0; attempt < PUBLISH_ATTEMPTS; attempt++) {
        if ((await sync(true)) !== "superseded") return;
      }
      throw new Error("The copy kept changing under other writers.");
    },
  };
}
