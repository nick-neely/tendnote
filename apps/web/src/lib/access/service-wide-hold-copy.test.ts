import type { ServiceWideHold } from "@tendnote/db/queries/service-wide-hold";
import { describe, expect, it } from "vitest";
import { createServiceHoldCopy, type HoldCopyStore } from "./service-wide-hold-copy";

const KEY = "tendnote:service-wide-hold:db.example.test/production";
const PLACED = new Date("2026-12-21T12:00:00.000Z");
const OPEN: ServiceWideHold = { id: "hold_2", placedAt: PLACED, liftedAt: null };
const LIFTED: ServiceWideHold = { id: "hold_1", placedAt: PLACED, liftedAt: PLACED };

function memoryStore(initial: string | null): HoldCopyStore & { value: () => string | null } {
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
  copyReadTimeoutMs?: number,
) {
  const readRecord = typeof record === "function" ? record : async () => record;
  return createServiceHoldCopy({ key: () => KEY, store, readRecord, copyReadTimeoutMs });
}

/** The operator's command lands while a reader is between its two steps. */
function commandLandsDuringRecordRead(store: HoldCopyStore, staleRecord: ServiceWideHold) {
  return async () => {
    await store.set(KEY, "held:hold_2");
    return staleRecord;
  };
}

describe("isHeld", () => {
  it("falls back to the record when there is no copy, and seeds the copy from it", async () => {
    const store = memoryStore(null);

    await expect(holdCopy(store, OPEN).isHeld()).resolves.toBe(true);
    expect(store.value()).toBe("held:hold_2");
  });

  it("never seeds over a copy the hold command wrote meanwhile", async () => {
    const store = memoryStore(null);
    const copy = holdCopy(store, commandLandsDuringRecordRead(store, LIFTED));

    await copy.isHeld();

    expect(store.value()).toBe("held:hold_2");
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

    await expect(holdCopy(store, OPEN, 5).isHeld()).resolves.toBe(true);
  }, 1_000);
});

describe("reconcile", () => {
  it("repairs a copy that drifted from the record", async () => {
    const store = memoryStore("lifted:hold_1");

    await expect(holdCopy(store, OPEN).reconcile()).resolves.toBe("repaired");
    expect(store.value()).toBe("held:hold_2");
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

    expect(store.value()).toBe("lifted:hold_2");
  });
});
