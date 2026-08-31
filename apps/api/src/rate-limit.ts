import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { Db } from "@wechat-ai/db";

/**
 * Simple sliding-window rate limiter (in-memory, per process).
 *
 * Keys are attacker-influenced (client IP on the public /cdn/s route, username
 * on login), so the map is bounded. Evicting a bucket is always safe in this
 * direction: the key simply gets a fresh window, it can never turn an allow
 * into a deny.
 */

export class RateLimiter {
  private hits = new Map<string, number[]>();
  private readonly maxKeys: number;

  constructor(
    private max: number,
    private windowMs: number,
    maxKeys = 20_000,
  ) {
    this.maxKeys = Math.max(64, maxKeys);
  }

  /**
   * Runtime settings reload. Existing buckets are kept: raising the cap frees
   * callers immediately, lowering it applies from the next request onward.
   */
  setLimits(max: number, windowMs = this.windowMs): void {
    this.max = Math.max(1, max);
    this.windowMs = Math.max(1_000, windowMs);
  }

  /** Drop timestamps that fell out of the window, in place (no re-allocation). */
  private prune(list: number[], cutoff: number): number[] {
    let i = 0;
    while (i < list.length && list[i]! <= cutoff) i++;
    if (i > 0) list.splice(0, i);
    return list;
  }

  private evictIfFull(): void {
    if (this.hits.size < this.maxKeys) return;
    // Drop the oldest ~10% by insertion order
    const n = Math.ceil(this.maxKeys * 0.1);
    let i = 0;
    for (const k of this.hits.keys()) {
      this.hits.delete(k);
      if (++i >= n) break;
    }
  }

  /** Returns true if the key is allowed; records a hit when allowed. */
  tryTake(key: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const existing = this.hits.get(key);
    const prev = existing ? this.prune(existing, cutoff) : [];
    if (prev.length >= this.max) {
      // `prev` is the same array instance already in the map
      return false;
    }
    if (!prev.length) {
      // Window went empty — forget the key so idle callers stop occupying it,
      // then re-insert at the tail so eviction order stays LRU-ish.
      this.hits.delete(key);
      this.evictIfFull();
    }
    prev.push(now);
    this.hits.set(key, prev);
    return true;
  }

  remaining(key: string, now = Date.now()): number {
    const cutoff = now - this.windowMs;
    const existing = this.hits.get(key);
    const prev = existing ? this.prune(existing, cutoff) : [];
    return Math.max(0, this.max - prev.length);
  }

  /** Tracked key count — for tests / diagnostics. */
  get size(): number {
    return this.hits.size;
  }
}

export type RateLimitFailureMode = "closed" | "local";
export type RateLimitDecisionSource =
  | "redis"
  | "local_fallback"
  | "disabled"
  | "unavailable";

export interface DistributedRateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterMs: number;
  resetAfterMs: number;
  source: RateLimitDecisionSource;
  backendError?: string;
}

export interface DistributedRateLimitInput {
  /** Bounded policy label, for example auth_login or try_chat. */
  scope: string;
  /** One or more independent identities; all must have capacity. */
  subjects: string[];
  limit: number;
  windowMs?: number;
  /** Security endpoints use closed; cacheable public assets may use local. */
  failureMode?: RateLimitFailureMode;
}

export interface RateLimitEvent {
  scope: string;
  result: "allowed" | "limited" | "error";
  source: RateLimitDecisionSource;
}

export interface DistributedRateLimiterStatus {
  backend: "redis_lua_sliding_window";
  backendHealthy: boolean;
  redisDecisions: number;
  localFallbacks: number;
  denied: number;
  errors: number;
  lastErrorAt: string | null;
  lastError: string | null;
  lastSuccessAt: string | null;
  circuitOpenUntil: string | null;
}

type RateLimitObserver = (event: RateLimitEvent) => void;

/**
 * Exact sliding window shared by every API/Worker replica.
 *
 * Multiple subjects are checked all-or-none in one Lua invocation. This is
 * important for password login: an IP bucket must not be consumed when the
 * username bucket is already full (or vice versa).
 */
const DISTRIBUTED_SLIDING_WINDOW_LUA = `
local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local request_id = ARGV[3]
local clock = redis.call("TIME")
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local cutoff = now - window
local allowed = 1
local remaining = limit
local retry_after = 0
local reset_after = 0

for i, key in ipairs(KEYS) do
  redis.call("ZREMRANGEBYSCORE", key, "-inf", cutoff)
  local count = redis.call("ZCARD", key)
  remaining = math.min(remaining, math.max(0, limit - count))
  if count >= limit then
    allowed = 0
    local oldest = redis.call("ZRANGE", key, 0, 0, "WITHSCORES")
    if oldest[2] then
      retry_after = math.max(retry_after, math.max(1, tonumber(oldest[2]) + window - now))
    else
      retry_after = math.max(retry_after, window)
    end
  end
end

if allowed == 1 then
  remaining = limit
  for i, key in ipairs(KEYS) do
    redis.call("ZADD", key, now, request_id .. ":" .. i)
    redis.call("PEXPIRE", key, window + 1000)
    local count = redis.call("ZCARD", key)
    remaining = math.min(remaining, math.max(0, limit - count))
    local oldest = redis.call("ZRANGE", key, 0, 0, "WITHSCORES")
    if oldest[2] then
      reset_after = math.max(reset_after, math.max(1, tonumber(oldest[2]) + window - now))
    end
  end
else
  for i, key in ipairs(KEYS) do
    if redis.call("EXISTS", key) == 1 then
      redis.call("PEXPIRE", key, window + 1000)
    end
  end
end

return {allowed, remaining, retry_after, reset_after}
`;
const DISTRIBUTED_SLIDING_WINDOW_SHA = createHash("sha1")
  .update(DISTRIBUTED_SLIDING_WINDOW_LUA)
  .digest("hex");

function safeScope(raw: string): string {
  const value = raw.trim().toLowerCase().replace(/[^a-z0-9:_-]+/g, "_");
  return value.slice(0, 64) || "default";
}

function finiteInt(value: number, fallback: number, min: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.floor(value)) : fallback;
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

function sameSecret(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Resolve an IP bucket identity without ever trusting X-Forwarded-For. */
export function resolveRateLimitClientIp(input: {
  cfConnectingIp?: string;
  proxySecretHeader?: string;
  socketIp?: string;
  expectedProxySecret?: string;
}): string {
  const socketIp = input.socketIp?.trim() || "unknown";
  const cfIp = input.cfConnectingIp?.trim();
  if (!cfIp) return socketIp;
  const expected = input.expectedProxySecret?.trim() || "";
  // Compatibility for existing CF deployments. Production multi-origin
  // installs should configure the secret on both Worker and API.
  if (!expected) return cfIp;
  return sameSecret(input.proxySecretHeader || "", expected) ? cfIp : socketIp;
}

export class DistributedRateLimiter {
  private readonly localFallbacks = new Map<string, RateLimiter>();
  private scriptLoaded = false;
  private circuitOpenUntilMs = 0;
  private observer: RateLimitObserver | null = null;
  private stats: DistributedRateLimiterStatus = {
    backend: "redis_lua_sliding_window",
    backendHealthy: true,
    redisDecisions: 0,
    localFallbacks: 0,
    denied: 0,
    errors: 0,
    lastErrorAt: null,
    lastError: null,
    lastSuccessAt: null,
    circuitOpenUntil: null,
  };

  constructor(
    private readonly db: Pick<Db, "redis">,
    private readonly keySecret: string,
  ) {}

  setObserver(observer: RateLimitObserver | null): void {
    this.observer = observer;
  }

  status(): DistributedRateLimiterStatus {
    return {
      ...this.stats,
      circuitOpenUntil:
        this.circuitOpenUntilMs > Date.now()
          ? new Date(this.circuitOpenUntilMs).toISOString()
          : null,
    };
  }

  private note(event: RateLimitEvent): void {
    try {
      this.observer?.(event);
    } catch {
      // Monitoring must never affect an allow/deny decision.
    }
  }

  private redisKey(scope: string, subject: string): string {
    const digest = createHmac("sha256", this.keySecret || "wechat-ai-rate-limit")
      .update(scope)
      .update("\0")
      .update(subject)
      .digest("hex");
    // Shared hash tag keeps multi-subject checks valid on Redis Cluster too.
    return `wa:rl:{distributed}:${scope}:${digest}`;
  }

  private localTake(
    scope: string,
    keys: string[],
    limit: number,
    windowMs: number,
  ): DistributedRateLimitDecision {
    const policyKey = scope;
    let fallback = this.localFallbacks.get(policyKey);
    if (!fallback) {
      fallback = new RateLimiter(limit, windowMs);
      this.localFallbacks.set(policyKey, fallback);
    } else {
      fallback.setLimits(limit, windowMs);
    }
    const now = Date.now();
    const allowed = keys.every((key) => fallback!.remaining(key, now) > 0);
    if (allowed) for (const key of keys) fallback.tryTake(key, now);
    const remaining = Math.min(...keys.map((key) => fallback!.remaining(key, now)));
    return {
      allowed,
      limit,
      remaining,
      retryAfterMs: allowed ? 0 : Math.max(1_000, windowMs),
      resetAfterMs: windowMs,
      source: "local_fallback",
    };
  }

  private degradedDecision(
    scope: string,
    keys: string[],
    limit: number,
    windowMs: number,
    failureMode: RateLimitFailureMode,
    message: string,
  ): DistributedRateLimitDecision {
    if (failureMode === "local") {
      const decision = this.localTake(scope, keys, limit, windowMs);
      this.stats.localFallbacks++;
      if (!decision.allowed) this.stats.denied++;
      this.note({
        scope,
        result: decision.allowed ? "allowed" : "limited",
        source: decision.source,
      });
      return { ...decision, backendError: message };
    }
    this.note({ scope, result: "error", source: "unavailable" });
    return {
      allowed: false,
      limit,
      remaining: 0,
      retryAfterMs: 1_000,
      resetAfterMs: 1_000,
      source: "unavailable",
      backendError: message,
    };
  }

  async take(input: DistributedRateLimitInput): Promise<DistributedRateLimitDecision> {
    const scope = safeScope(input.scope);
    const limit = finiteInt(input.limit, 1, 1);
    const windowMs = finiteInt(input.windowMs ?? 60_000, 60_000, 1_000);
    const subjects = [...new Set(input.subjects.map(String).filter(Boolean))].slice(0, 4);
    if (!subjects.length) subjects.push("global");
    const keys = subjects.map((subject) => this.redisKey(scope, subject));
    const args = [String(limit), String(windowMs), randomUUID()];
    const failureMode = input.failureMode ?? "closed";
    if (Date.now() < this.circuitOpenUntilMs) {
      return this.degradedDecision(
        scope,
        keys,
        limit,
        windowMs,
        failureMode,
        this.stats.lastError || "rate limit Redis circuit is open",
      );
    }

    try {
      let raw: Array<number | string>;
      if (!this.scriptLoaded) {
        raw = (await this.db.redis.eval(
          DISTRIBUTED_SLIDING_WINDOW_LUA,
          keys.length,
          ...keys,
          ...args,
        )) as Array<number | string>;
        this.scriptLoaded = true;
      } else {
        try {
          raw = (await this.db.redis.evalsha(
            DISTRIBUTED_SLIDING_WINDOW_SHA,
            keys.length,
            ...keys,
            ...args,
          )) as Array<number | string>;
        } catch (err) {
          if (!/NOSCRIPT/i.test(errorText(err))) throw err;
          raw = (await this.db.redis.eval(
            DISTRIBUTED_SLIDING_WINDOW_LUA,
            keys.length,
            ...keys,
            ...args,
          )) as Array<number | string>;
          this.scriptLoaded = true;
        }
      }
      const decision: DistributedRateLimitDecision = {
        allowed: Number(raw?.[0] ?? 0) === 1,
        limit,
        remaining: Math.max(0, Number(raw?.[1] ?? 0)),
        retryAfterMs: Math.max(0, Number(raw?.[2] ?? 0)),
        resetAfterMs: Math.max(0, Number(raw?.[3] ?? 0)),
        source: "redis",
      };
      this.stats.backendHealthy = true;
      this.stats.lastSuccessAt = new Date().toISOString();
      this.circuitOpenUntilMs = 0;
      this.stats.redisDecisions++;
      if (!decision.allowed) this.stats.denied++;
      this.note({
        scope,
        result: decision.allowed ? "allowed" : "limited",
        source: decision.source,
      });
      return decision;
    } catch (err) {
      const message = errorText(err);
      this.stats.backendHealthy = false;
      this.stats.errors++;
      this.stats.lastErrorAt = new Date().toISOString();
      this.stats.lastError = message;
      this.circuitOpenUntilMs = Date.now() + 2_000;
      return this.degradedDecision(
        scope,
        keys,
        limit,
        windowMs,
        failureMode,
        message,
      );
    }
  }
}
