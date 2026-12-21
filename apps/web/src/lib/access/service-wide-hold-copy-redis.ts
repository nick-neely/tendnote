import { databaseIdentity } from "@tendnote/db/client";
import { findCurrentServiceWideHold } from "@tendnote/db/queries/service-wide-hold";
import type Redis from "ioredis";
import { getRedis } from "@/lib/cache/redis";
import {
  createServiceHoldCopy,
  type HoldCopyStore,
  serviceHoldCopyKey,
} from "./service-wide-hold-copy";

/** Compare-and-set in one step, so no writer lands between the check and the write. */
const REPLACE_IF_UNCHANGED = `
local current = redis.call("GET", KEYS[1])
if (current == false and ARGV[1] == "") or current == ARGV[1] then
  redis.call("SET", KEYS[1], ARGV[2])
  return 1
end
return 0`;

/** The copy's store on the Redis that already holds the app's sessions. */
export function redisHoldCopyStore(
  redis: () => Pick<Redis, "get" | "set" | "eval">,
): HoldCopyStore {
  return {
    get: (key) => redis().get(key),
    async set(key, value) {
      await redis().set(key, value);
    },
    // Every copy value is non-empty, so "" stands for an absent key.
    async replace(key, expected, next) {
      return (await redis().eval(REPLACE_IF_UNCHANGED, 1, key, expected ?? "", next)) === 1;
    },
  };
}

/** The Service-Wide Hold copy the proxy, the hold command, and the recovery pass share. */
export const serviceHoldCopy = createServiceHoldCopy({
  key: serviceHoldCopyKey(databaseIdentity()),
  store: redisHoldCopyStore(getRedis),
  readRecord: findCurrentServiceWideHold,
  logger: console,
});
