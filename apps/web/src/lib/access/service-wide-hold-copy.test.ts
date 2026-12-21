import type { ServiceWideHold } from "@tendnote/db/queries/service-wide-hold";
import { describe, expect, it } from "vitest";
import { createServiceHoldCopy, type HoldCopyStore } from "./service-wide-hold-copy";

const KEY = "tendnote:service-wide-hold:db.example.test/production";
const PLACED = new Date("2026-12-21T12:00:00.000Z");
const OPEN: ServiceWideHold = { id: "hold_2", placedAt: PLACED, liftedAt: null };
const LIFTED: ServiceWideHold = { id: "hold_1", placedAt: PLACED, liftedAt: PLACED };

function memoryStore(initial: string | null): HoldCopyStore & {
  value: () => string | null;
  set: (key: string, next: string) => Promise<void>;
} {
  let value = initial;
  return {
    value: () => value,
    get: async () => value,
    set: async (_key, next) => {
      value = next;
    },
    replace: async (_key, expected, next) => {
      if (value !== expected) return false;
      value = next;
      return true;
    },
  };
}

function holdCopy(
  store: HoldCopyStore,
  record: ServiceWideHold | null | (() => Promise<ServiceWideHold | null>),
  options: {
    copyReadTimeoutMs?: number;
    copySyncTimeoutMs?: number;
    keepAlive?: (task: Promise<unknown>) => void;
  } = {},
) {
  const readRecord = typeof record === "function" ? record : async () => record;
  return createServiceHoldCopy({ key: () => KEY, store, readRecord, ...options });
}

/** The operator's command lands while a reader is between its two steps. */
function commandLandsDuringRecordRead(
  store: ReturnType<typeof memoryStore>,
  staleRecord: ServiceWideHold,
) {
  return async () => {
    await store.set(KEY, "held:hold_2");
    return staleRecord;
  };
}

describe("isHeld", () => {
  it("falls back to the record when there is no copy, and seeds the copy from it", async () => {
    const store = memoryStore(null);

    await expect(holdCopy(store, OPEN).isHeld()).resolves.toBe(true);
    expect(store.value()).toMatch(/^held:hold_2#/);
  });

  it("never seeds over a copy the hold command wrote meanwhile", async () => {
    const store = memoryStore(null);
    const copy = holdCopy(store, commandLandsDuringRecordRead(store, LIFTED));

    await copy.isHeld();

    expect(store.value()).toBe("held:hold_2");
  });

  it("answers without waiting on a stalled seed write, which the platform sees to its deadline", async () => {
    const store = memoryStore(null);
    store.replace = () => new Promise(() => undefined);
    const kept: Promise<unknown>[] = [];
    const copy = holdCopy(store, OPEN, {
      copySyncTimeoutMs: 5,
      keepAlive: (task) => kept.push(task),
    });

    await expect(copy.isHeld()).resolves.toBe(true);
    expect(kept).toHaveLength(1);
    await expect(kept[0]).resolves.toBeUndefined();
  }, 1_000);

  it("keeps the seed alive from the moment Redis misses, even if the proxy stops waiting on the record", async () => {
    const store = memoryStore(null);
    let answerRecord: (hold: ServiceWideHold) => void = () => undefined;
    const kept: Promise<unknown>[] = [];
    const copy = holdCopy(store, () => new Promise((resolve) => (answerRecord = resolve)), {
      keepAlive: (task) => kept.push(task),
    });

    void copy.isHeld();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(kept).toHaveLength(1);

    answerRecord(OPEN);
    await kept[0];
    expect(store.value()).toMatch(/^held:hold_2#/);
  });

  it("asks the record when Redis cannot answer, so a lost copy never opens a held product", async () => {
    const store = memoryStore("lifted:hold_1");
    store.get = async () => {
      throw new Error("connection refused");
    };

    await expect(holdCopy(store, OPEN).isHeld()).resolves.toBe(true);
  });

  it("asks the record when Redis is too slow to answer", async () => {
    const store = memoryStore("lifted:hold_1");
    store.get = () => new Promise(() => undefined);

    await expect(holdCopy(store, OPEN, { copyReadTimeoutMs: 5 }).isHeld()).resolves.toBe(true);
  }, 1_000);
});

describe("reconcile", () => {
  it("repairs a copy that drifted from the record", async () => {
    const store = memoryStore("lifted:hold_1");

    await expect(holdCopy(store, OPEN).reconcile()).resolves.toBe("repaired");
    expect(store.value()).toMatch(/^held:hold_2#/);
  });

  it("leaves a copy the hold command changed while the pass read the record", async () => {
    // The pass reads the copy, then the operator lifts hold_1 and places
    // hold_2 before the pass's record read returns its older answer.
    const store = memoryStore("held:hold_1");
    const copy = holdCopy(store, commandLandsDuringRecordRead(store, LIFTED));

    await expect(copy.reconcile()).resolves.toBe("superseded");
    expect(store.value()).toBe("held:hold_2");
  });
});

describe("publish", () => {
  it("writes the record's state over whatever the copy said", async () => {
    const store = memoryStore("held:hold_2");

    await holdCopy(store, { ...OPEN, liftedAt: PLACED }).publish();

    expect(store.value()).toMatch(/^lifted:hold_2#/);
  });

  it("never leaves an older command's state over a newer one's", async () => {
    // A place reads its record, then a lift of that hold commits and
    // publishes before the place's write lands.
    const store = memoryStore("none");
    let record: ServiceWideHold = OPEN;
    const copy = holdCopy(store, async () => {
      const read = record;
      if (record === OPEN) {
        record = { ...OPEN, liftedAt: PLACED };
        await store.set(KEY, "lifted:hold_2");
      }
      return read;
    });

    await copy.publish();

    expect(store.value()).toMatch(/^lifted:hold_2#/);
  });

  it("is never undone by an older command whose state the newer one's matches", async () => {
    // hold_3 was placed from a clock behind hold_1's. While the place reads
    // its record, a lift of hold_3 commits, so the record reads as hold_1
    // again, the state the copy already shows. The place's write must not
    // land over the lift.
    const store = memoryStore("lifted:hold_1");
    const lift = holdCopy(store, LIFTED);
    let liftLanded = false;
    const place = holdCopy(store, async () => {
      if (liftLanded) return LIFTED;
      liftLanded = true;
      await lift.publish();
      return { id: "hold_3", placedAt: PLACED, liftedAt: null };
    });

    await place.publish();

    await expect(lift.isHeld()).resolves.toBe(false);
  });
});

describe("reconcile deadline", () => {
  it("gives up on a Redis that never answers, so the recovery pass goes on", async () => {
    const store = memoryStore("held:hold_2");
    store.get = () => new Promise(() => undefined);

    await expect(holdCopy(store, OPEN, { copySyncTimeoutMs: 5 }).reconcile()).rejects.toThrow();
  }, 1_000);
});
