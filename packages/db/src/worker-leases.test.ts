import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { K } from "./keys.js";
import type { RedisStore } from "./client.js";
import {
  claimBotLease,
  decodeWorkerLeaseOwner,
  encodeWorkerLeaseOwner,
  releaseBotLease,
  renewOwnedLeases,
  type WorkerLeaseIdentity,
} from "./worker-fleet.js";

function fakeLeaseDb() {
  const strings = new Map<string, string>();
  const sets = new Map<string, Set<string>>();

  const add = (key: string, member: string) => {
    const set = sets.get(key) ?? new Set<string>();
    set.add(member);
    sets.set(key, set);
  };
  const remove = (key: string, member: string) => sets.get(key)?.delete(member);

  const runEval = (args: unknown[]): number => {
    const [script, _keyCount, leaseKey, workerSet, expected, ttlOrBot, maybeBot] =
      args as [string, number, string, string, string, string, string?];
    const isClaim = script.includes('"NX"');
    const isRenew = script.includes('redis.call("expire"');
    const botId = maybeBot ?? ttlOrBot;
    if (isClaim) {
      if (strings.has(leaseKey)) return 0;
      strings.set(leaseKey, expected);
      add(workerSet, botId);
      return 1;
    }
    if (strings.get(leaseKey) === expected) {
      if (!isRenew) {
        strings.delete(leaseKey);
        remove(workerSet, botId);
      } else {
        add(workerSet, botId);
      }
      return 1;
    }
    if (!strings.has(leaseKey)) remove(workerSet, botId);
    return 0;
  };

  const redis = {
    async eval(...args: unknown[]) {
      return runEval(args);
    },
    pipeline() {
      const queued: unknown[][] = [];
      return {
        eval(...args: unknown[]) {
          queued.push(args);
          return this;
        },
        async exec() {
          return queued.map((args) => [null, runEval(args)]);
        },
      };
    },
  };
  return {
    db: { redis } as unknown as RedisStore,
    strings,
    sets,
  };
}

describe("worker lease instance fencing", () => {
  const oldOwner: WorkerLeaseIdentity = { workerId: "stable-worker", token: "old" };
  const newOwner: WorkerLeaseIdentity = { workerId: "stable-worker", token: "new" };

  it("encodes a process token and still reads legacy owners", () => {
    assert.deepEqual(
      decodeWorkerLeaseOwner(encodeWorkerLeaseOwner(oldOwner)),
      oldOwner,
    );
    assert.deepEqual(decodeWorkerLeaseOwner("legacy-worker"), {
      workerId: "legacy-worker",
      token: "",
    });
  });

  it("prevents an old process from renewing or releasing a successor lease", async () => {
    const f = fakeLeaseDb();
    const botId = "bot-1";
    const leaseKey = K.botLease(botId);
    const workerSet = K.workerBots(oldOwner.workerId);

    assert.equal(await claimBotLease(f.db, oldOwner, botId, 45), true);
    assert.equal(f.sets.get(workerSet)?.has(botId), true);

    // Expire the old lease, then let a restarted process with the same public
    // WORKER_ID acquire it using a different instance token.
    f.strings.delete(leaseKey);
    assert.equal(await claimBotLease(f.db, newOwner, botId, 45), true);

    const oldRenew = await renewOwnedLeases(f.db, oldOwner, [botId], 45);
    assert.deepEqual(oldRenew, { renewed: [], lost: [botId] });
    assert.equal(await releaseBotLease(f.db, oldOwner, botId), false);
    assert.equal(
      f.strings.get(leaseKey),
      encodeWorkerLeaseOwner(newOwner),
      "old cleanup must not delete the successor lease",
    );

    assert.deepEqual(await renewOwnedLeases(f.db, newOwner, [botId], 45), {
      renewed: [botId],
      lost: [],
    });
    assert.equal(await releaseBotLease(f.db, newOwner, botId), true);
    assert.equal(f.strings.has(leaseKey), false);
    assert.equal(f.sets.get(workerSet)?.has(botId), false);
  });
});
