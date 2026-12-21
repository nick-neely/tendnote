import type { ServiceWideHold } from "@tendnote/db/queries/service-wide-hold";
import { describe, expect, it, vi } from "vitest";
import {
  createServiceHoldCopy,
  type HoldCopyStore,
  SERVICE_HOLD_COPY_KEY,
} from "./service-wide-hold-copy";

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
) {
  const readRecord = vi.fn(typeof record === "function" ? record : async () => record);
  return { copy: createServiceHoldCopy({ store, readRecord }), readRecord };
}

describe("isHeld", () => {
  it("falls back to the record when there is no copy, and seeds the copy from it", async () => {
    const store = memoryStore(null);
    const { copy } = holdCopy(store, OPEN);

    await expect(copy.isHeld()).resolves.toBe(true);
    expect(store.value()).toBe("held:hold_2");
  });

  it("asks the record when Redis cannot answer, so a lost copy never opens a held product", async () => {
    const store = memoryStore("lifted:hold_1");
    store.get = async () => {
      throw new Error("connection refused");
    };
    const { copy } = holdCopy(store, OPEN);

    await expect(copy.isHeld()).resolves.toBe(true);
  });

  it("asks the record when Redis is too slow to answer", async () => {
    const store = memoryStore("lifted:hold_1");
    store.get = () => new Promise(() => undefined);
    const copy = createServiceHoldCopy({
      store,
      readRecord: async () => OPEN,
      copyReadTimeoutMs: 5,
    });

    await expect(copy.isHeld()).resolves.toBe(true);
  }, 1_000);
});

describe("reconcile", () => {
  it("repairs a copy that drifted from the record", async () => {
    const store = memoryStore("lifted:hold_1");
    const { copy } = holdCopy(store, OPEN);

    await expect(copy.reconcile()).resolves.toBe("repaired");
    expect(store.value()).toBe("held:hold_2");
  });

  it("leaves a copy the hold command changed while the pass read the record", async () => {
    const store = memoryStore("held:hold_1");
    // The pass reads the copy, then the operator lifts hold_1 and places
    // hold_2 before the pass's record read returns its older answer.
    const { copy } = holdCopy(store, async () => {
      await store.set(SERVICE_HOLD_COPY_KEY, "held:hold_2");
      return LIFTED;
    });

    await expect(copy.reconcile()).resolves.toBe("superseded");
    expect(store.value()).toBe("held:hold_2");
  });
});

describe("publish", () => {
  it("writes the record's state over whatever the copy said", async () => {
    const store = memoryStore("held:hold_2");
    const { copy } = holdCopy(store, { ...OPEN, liftedAt: PLACED });

    await copy.publish();

    expect(store.value()).toBe("lifted:hold_2");
  });
});
