import { randomUUID } from "node:crypto";
import type { RedisStore } from "./client.js";

/** Compare-and-expire: only the process that owns the token may renew. */
export const RENEW_OWNED_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("expire", KEYS[1], tonumber(ARGV[2]))
end
return 0
`;

/** Compare-and-delete in one Redis operation; closes the GET → DEL race. */
export const RELEASE_OWNED_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

export function createOwnerToken(scope = "lock"): string {
  return `${scope}:${randomUUID()}`;
}

export async function tryAcquireOwnedLock(
  db: RedisStore,
  key: string,
  ownerToken: string,
  ttlSec: number,
): Promise<boolean> {
  const ok = await db.redis.set(
    key,
    ownerToken,
    "EX",
    Math.max(1, Math.floor(ttlSec)),
    "NX",
  );
  return ok === "OK";
}

export async function renewOwnedLock(
  db: RedisStore,
  key: string,
  ownerToken: string,
  ttlSec: number,
): Promise<boolean> {
  const renewed = await db.redis.eval(
    RENEW_OWNED_LOCK_LUA,
    1,
    key,
    ownerToken,
    String(Math.max(1, Math.floor(ttlSec))),
  );
  return Number(renewed) === 1;
}

export async function releaseOwnedLock(
  db: RedisStore,
  key: string,
  ownerToken: string,
): Promise<boolean> {
  const released = await db.redis.eval(
    RELEASE_OWNED_LOCK_LUA,
    1,
    key,
    ownerToken,
  );
  return Number(released) === 1;
}
