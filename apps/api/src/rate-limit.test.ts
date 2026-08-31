import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openDatabase, type Db } from "@wechat-ai/db";
import { randomUUID } from "node:crypto";
import {
  DistributedRateLimiter,
  RateLimiter,
  resolveRateLimitClientIp,
} from "./rate-limit.js";

describe("RateLimiter", () => {
  it("allows up to max within window", () => {
    const rl = new RateLimiter(3, 60_000);
    assert.equal(rl.tryTake("a", 1000), true);
    assert.equal(rl.tryTake("a", 1001), true);
    assert.equal(rl.tryTake("a", 1002), true);
    assert.equal(rl.tryTake("a", 1003), false);
  });

  it("resets after window", () => {
    const rl = new RateLimiter(1, 1000);
    assert.equal(rl.tryTake("b", 0), true);
    assert.equal(rl.tryTake("b", 500), false);
    assert.equal(rl.tryTake("b", 1001), true);
  });

  it("still denies across many distinct keys", () => {
    const rl = new RateLimiter(2, 60_000, 128);
    for (let i = 0; i < 500; i++) rl.tryTake(`k${i}`, 1000);
    // The key we keep hitting must never be evicted out from under itself
    assert.equal(rl.tryTake("hot", 1000), true);
    assert.equal(rl.tryTake("hot", 1001), true);
    assert.equal(rl.tryTake("hot", 1002), false);
  });

  it("bounds the key map under unbounded distinct keys", () => {
    const rl = new RateLimiter(5, 60_000, 128);
    for (let i = 0; i < 100_000; i++) rl.tryTake(`ip-${i}`, 1000);
    assert.ok(
      rl.size <= 128,
      `expected bounded map, got ${rl.size}`,
    );
  });

  it("drops keys whose window went empty", () => {
    const rl = new RateLimiter(5, 1000);
    rl.tryTake("gone", 0);
    assert.equal(rl.size, 1);
    // Same key, long after the window — re-inserted with a single hit
    assert.equal(rl.tryTake("gone", 10_000), true);
    assert.equal(rl.remaining("gone", 10_000), 4);
  });
});

describe("DistributedRateLimiter", () => {
  it("uses one atomic Redis script for all identities and hashes sensitive subjects", async () => {
    let call: unknown[] = [];
    const db = {
      redis: {
        eval: async (...args: unknown[]) => {
          call = args;
          return [1, 7, 0, 45_000];
        },
      },
    } as unknown as Db;
    const limiter = new DistributedRateLimiter(db, "test-secret");
    const result = await limiter.take({
      scope: "auth_login",
      subjects: ["ip:203.0.113.4", "username:Alice"],
      limit: 10,
    });
    assert.equal(result.allowed, true);
    assert.equal(result.remaining, 7);
    assert.equal(call[1], 2);
    const serialized = JSON.stringify(call);
    assert.doesNotMatch(serialized, /203\.0\.113\.4|Alice/);
    assert.match(String(call[2]), /^wa:rl:\{distributed\}:auth_login:[a-f0-9]{64}$/);
    assert.match(String(call[3]), /^wa:rl:\{distributed\}:auth_login:[a-f0-9]{64}$/);
  });

  it("uses EVALSHA after loading the Lua script and reloads after NOSCRIPT", async () => {
    let evalCalls = 0;
    let shaCalls = 0;
    const db = {
      redis: {
        eval: async () => {
          evalCalls++;
          return [1, 1, 0, 1_000];
        },
        evalsha: async () => {
          shaCalls++;
          if (shaCalls === 1) throw new Error("NOSCRIPT No matching script");
          return [1, 1, 0, 1_000];
        },
      },
    } as unknown as Db;
    const limiter = new DistributedRateLimiter(db, "test-secret");
    const input = { scope: "cdn", subjects: ["ip:x"], limit: 2 };
    await limiter.take(input);
    await limiter.take(input);
    await limiter.take(input);
    assert.equal(evalCalls, 2);
    assert.equal(shaCalls, 2);
  });

  it("fails closed for security endpoints when Redis is unavailable", async () => {
    const db = {
      redis: { eval: async () => { throw new Error("redis down"); } },
    } as unknown as Db;
    const limiter = new DistributedRateLimiter(db, "test-secret");
    const result = await limiter.take({
      scope: "auth_login",
      subjects: ["ip:x"],
      limit: 2,
      failureMode: "closed",
    });
    assert.equal(result.allowed, false);
    assert.equal(result.source, "unavailable");
    assert.match(result.backendError || "", /redis down/);
  });

  it("uses a bounded local fallback for cacheable public traffic", async () => {
    let calls = 0;
    const db = {
      redis: { eval: async () => { calls++; throw new Error("redis down"); } },
    } as unknown as Db;
    const limiter = new DistributedRateLimiter(db, "test-secret");
    const input = {
      scope: "cdn",
      subjects: ["ip:x"],
      limit: 2,
      windowMs: 60_000,
      failureMode: "local" as const,
    };
    assert.equal((await limiter.take(input)).allowed, true);
    assert.equal((await limiter.take(input)).allowed, true);
    const denied = await limiter.take(input);
    assert.equal(denied.allowed, false);
    assert.equal(denied.source, "local_fallback");
    assert.equal(limiter.status().localFallbacks, 3);
    assert.equal(calls, 1, "the short circuit avoids repeated Redis timeouts");
    assert.ok(limiter.status().circuitOpenUntil);
  });

  it("emits bounded decision labels for metrics", async () => {
    const db = {
      redis: { eval: async () => [0, 0, 2_000, 58_000] },
    } as unknown as Db;
    const limiter = new DistributedRateLimiter(db, "test-secret");
    const events: unknown[] = [];
    limiter.setObserver((event) => events.push(event));
    await limiter.take({ scope: "Try Chat!", subjects: ["user:secret"], limit: 1 });
    assert.deepEqual(events, [
      { scope: "try_chat_", result: "limited", source: "redis" },
    ]);
  });

  it(
    "enforces one shared window across limiter instances with real Redis",
    { skip: !process.env.TEST_REDIS_URL },
    async () => {
      const db = openDatabase(process.env.TEST_REDIS_URL!);
      try {
        const subject = `integration:${randomUUID()}`;
        const one = new DistributedRateLimiter(db, "integration-secret");
        const two = new DistributedRateLimiter(db, "integration-secret");
        assert.equal(
          (await one.take({ scope: "integration", subjects: [subject], limit: 2, windowMs: 5_000 })).allowed,
          true,
        );
        assert.equal(
          (await two.take({ scope: "integration", subjects: [subject], limit: 2, windowMs: 5_000 })).allowed,
          true,
        );
        const denied = await one.take({
          scope: "integration",
          subjects: [subject],
          limit: 2,
          windowMs: 5_000,
        });
        assert.equal(denied.allowed, false);
        assert.ok(denied.retryAfterMs > 0);
      } finally {
        await db.close();
      }
    },
  );
});

describe("resolveRateLimitClientIp", () => {
  it("accepts the Worker client IP only with the configured proxy secret", () => {
    const base = {
      cfConnectingIp: "203.0.113.4",
      socketIp: "198.51.100.9",
      expectedProxySecret: "shared-secret-long",
    };
    assert.equal(
      resolveRateLimitClientIp({ ...base, proxySecretHeader: "shared-secret-long" }),
      "203.0.113.4",
    );
    assert.equal(
      resolveRateLimitClientIp({ ...base, proxySecretHeader: "forged" }),
      "198.51.100.9",
    );
  });

  it("keeps CF compatibility when no proxy secret is configured", () => {
    assert.equal(
      resolveRateLimitClientIp({
        cfConnectingIp: "203.0.113.4",
        socketIp: "198.51.100.9",
      }),
      "203.0.113.4",
    );
  });
});
