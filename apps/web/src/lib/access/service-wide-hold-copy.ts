import type { ServiceWideHold } from "@tendnote/db/queries/service-wide-hold";
import { withTimeout } from "./service-wide-hold-gate";

/** Where the proxy's copy of the Service-Wide Hold lives in Redis (ADR 0271). */
export const SERVICE_HOLD_COPY_KEY = "tendnote:service-wide-hold";

/** The few Redis operations the copy needs. */
export type HoldCopyStore = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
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
 * The Service-Wide Hold as the proxy reads it (ADR 0271): from a Redis copy, so
 * crawler and scanner traffic never wakes the database. The `service_wide_holds`
 * record stays the audited source: the hold command writes the copy after the
 * record, and each recovery pass repairs a copy that drifted from it.
 */
export function createServiceHoldCopy(input: {
  store: HoldCopyStore;
  readRecord: () => Promise<ServiceWideHold | null>;
  logger?: Pick<Console, "error">;
  copyReadTimeoutMs?: number;
}) {
  const { store, readRecord, logger, copyReadTimeoutMs = COPY_READ_TIMEOUT_MS } = input;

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
        copy = await withTimeout(store.get(SERVICE_HOLD_COPY_KEY), copyReadTimeoutMs);
      } catch (error) {
        logger?.error("service_wide_hold.copy_read_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return isHeldCopy(copyOf(await readRecord()));
      }
      if (copy !== null) return isHeldCopy(copy);

      const fromRecord = copyOf(await readRecord());
      await store.replace(SERVICE_HOLD_COPY_KEY, null, fromRecord).catch(() => undefined);
      return isHeldCopy(fromRecord);
    },

    /**
     * Brings a copy that drifted from the record back in line, leaving it alone
     * when a hold command changed it meanwhile.
     */
    async reconcile(): Promise<"current" | "repaired" | "superseded"> {
      const copy = await store.get(SERVICE_HOLD_COPY_KEY);
      const fromRecord = copyOf(await readRecord());
      if (copy === fromRecord) return "current";
      return (await store.replace(SERVICE_HOLD_COPY_KEY, copy, fromRecord))
        ? "repaired"
        : "superseded";
    },

    /** Writes the record's state over the copy: the hold command's last step. */
    async publish(): Promise<void> {
      await store.set(SERVICE_HOLD_COPY_KEY, copyOf(await readRecord()));
    },
  };
}
