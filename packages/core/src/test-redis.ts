import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { openDatabase, type RedisStore } from "@wechat-ai/db";

const REDIS_PING_TIMEOUT_MS = 2_500;

function redisTestsRequired(): boolean {
  return /^(?:1|true|yes|on)$/i.test(
    process.env.REQUIRE_REDIS_TESTS?.trim() ?? "",
  );
}

function redisEndpointLabel(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    return url.host || "configured endpoint";
  } catch {
    return "configured endpoint";
  }
}

async function pingWithTimeout(db: RedisStore): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      db.ping(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Redis ping timed out")),
          REDIS_PING_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Run a Redis integration test against an explicitly test-only endpoint.
 *
 * Never fall back to REDIS_URL: that variable commonly points at a developer's
 * real deployment. A normal unit-test run may skip when TEST_REDIS_URL is not
 * set, while the acceptance gate opts into a hard requirement with
 * REQUIRE_REDIS_TESTS=1.
 */
export async function withTestRedis(
  t: Pick<TestContext, "skip">,
  fn: (db: RedisStore) => Promise<void>,
): Promise<void> {
  const redisUrl = process.env.TEST_REDIS_URL?.trim();
  if (!redisUrl) {
    if (redisTestsRequired()) {
      throw new Error(
        "REQUIRE_REDIS_TESTS is enabled but TEST_REDIS_URL is not set",
      );
    }
    t.skip("TEST_REDIS_URL not set");
    return;
  }

  let db: RedisStore;
  try {
    db = openDatabase(redisUrl);
  } catch (cause) {
    throw new Error(
      `TEST_REDIS_URL is invalid (${redisEndpointLabel(redisUrl)})`,
      { cause },
    );
  }

  try {
    await pingWithTimeout(db);
  } catch (cause) {
    await db.close();
    throw new Error(
      `TEST_REDIS_URL is unreachable (${redisEndpointLabel(redisUrl)})`,
      { cause },
    );
  }

  try {
    await fn(db);
  } finally {
    await db.close();
  }
}

export function testId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

export function testSuffix(): string {
  return randomUUID().replaceAll("-", "").slice(0, 16);
}
