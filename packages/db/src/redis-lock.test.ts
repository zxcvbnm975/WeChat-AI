import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { RedisStore } from "./client.js";
import {
  RELEASE_OWNED_LOCK_LUA,
  RENEW_OWNED_LOCK_LUA,
  releaseOwnedLock,
  renewOwnedLock,
  tryAcquireOwnedLock,
} from "./redis-lock.js";

function fakeLockDb() {
  const values = new Map<string, string>();
  let evalCalls = 0;
  const redis = {
    async set(
      key: string,
      value: string,
      _ex: string,
      _ttl: number,
      nx: string,
    ) {
      if (nx === "NX" && values.has(key)) return null;
      values.set(key, value);
      return "OK";
    },
    async eval(script: string, _keys: number, key: string, token: string) {
      evalCalls++;
      if (values.get(key) !== token) return 0;
      if (script === RELEASE_OWNED_LOCK_LUA) values.delete(key);
      if (script !== RELEASE_OWNED_LOCK_LUA && script !== RENEW_OWNED_LOCK_LUA) {
        throw new Error("unexpected script");
      }
      return 1;
    },
  };
  return {
    db: { redis } as unknown as RedisStore,
    values,
    evalCalls: () => evalCalls,
  };
}

describe("atomic owner-token locks", () => {
  it("only the current owner can renew or release", async () => {
    const f = fakeLockDb();
    assert.equal(await tryAcquireOwnedLock(f.db, "lock", "old", 10), true);
    assert.equal(await tryAcquireOwnedLock(f.db, "lock", "new", 10), false);
    assert.equal(await renewOwnedLock(f.db, "lock", "old", 10), true);

    // Simulate expiry followed by acquisition by a successor between the old
    // process's last command and its delayed cleanup callback.
    f.values.set("lock", "new");
    assert.equal(await renewOwnedLock(f.db, "lock", "old", 10), false);
    assert.equal(await releaseOwnedLock(f.db, "lock", "old"), false);
    assert.equal(f.values.get("lock"), "new");
    assert.equal(await releaseOwnedLock(f.db, "lock", "new"), true);
    assert.equal(f.values.has("lock"), false);
  });

  it("uses one Lua operation rather than a GET followed by DEL/EXPIRE", async () => {
    const f = fakeLockDb();
    f.values.set("lock", "owner");
    await renewOwnedLock(f.db, "lock", "owner", 10);
    await releaseOwnedLock(f.db, "lock", "owner");
    assert.equal(f.evalCalls(), 2);
  });
});
