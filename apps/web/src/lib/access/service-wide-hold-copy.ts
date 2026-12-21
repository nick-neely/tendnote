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
 * The copy names the hold it reflects, `held:<id>` or `lifted:<id>`, or `none`
 * before any hold. A writer that read the record before a newer place or lift
 * therefore expects a value that has since changed, and its write is refused
 * instead of overwriting the newer state.
 */
function copyOf(hold: ServiceWideHold | null): string {
  if (!hold) return "none";
  return `${hold.liftedAt ? "lifted" : "held"}:${hold.id}`;
}

const isHeldCopy = (copy: string) => copy.startsWith("held:");

/**
 * How long the proxy waits on Redis before asking the record instead. An
 * unreachable Redis makes ioredis retry for longer than the proxy's whole
 * read budget, which would otherwise keep a stale "not held" answer.
 */
const COPY_READ_TIMEOUT_MS = 500;

/**
 * How long a repair may wait on Redis. A connection that stays open without
 * answering would otherwise hold up the recovery pass or the hold command.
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
  copyReadTimeoutMs?: number;
  copySyncTimeoutMs?: number;
}) {
  const {
    key,
    store,
    readRecord,
    logger,
    copyReadTimeoutMs = COPY_READ_TIMEOUT_MS,
    copySyncTimeoutMs = COPY_SYNC_TIMEOUT_MS,
  } = input;
  const logFailure = (event: string) => (error: unknown) => {
    logger?.error(event, { error: error instanceof Error ? error.message : String(error) });
  };

  /**
   * Brings a copy that drifted from the record back in line, leaving it alone
   * when another writer changed it meanwhile.
   */
  function reconcile(): Promise<"current" | "repaired" | "superseded"> {
    return withTimeout(
      (async () => {
        const copy = await store.get(key());
        const fromRecord = copyOf(await readRecord());
        if (copy === fromRecord) return "current" as const;
        return (await store.replace(key(), copy, fromRecord)) ? "repaired" : "superseded";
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
        return isHeldCopy(copyOf(await readRecord()));
      }
      if (copy !== null) return isHeldCopy(copy);

      const fromRecord = copyOf(await readRecord());
      // Not awaited: a stalled write must not spend the proxy's read budget.
      // If it is lost, the next request seeds the copy again.
      void store
        .replace(key(), null, fromRecord)
        .catch(logFailure("service_wide_hold.copy_seed_failed"));
      return isHeldCopy(fromRecord);
    },

    reconcile,

    /**
     * The hold command's last step: brings the copy in line with the record,
     * starting over whenever another writer changed it first, so an older
     * command's write can never land over a newer one's.
     */
    async publish(): Promise<void> {
      for (let attempt = 0; attempt < PUBLISH_ATTEMPTS; attempt++) {
        if ((await reconcile()) !== "superseded") return;
      }
      throw new Error("The copy kept changing under other writers.");
    },
  };
}
