import type { RedisStore } from "./client.js";
import { nowIso } from "./client.js";
import { K } from "./keys.js";

/**
 * Seconds without a fresh heartbeat before a fleet node is treated as dead
 * and dropped from the admin list (meta TTL / online window / ghost fence).
 */
export const WORKER_STALE_SEC = 60;

/** Inbound message job (poll → queue → reply). */
export interface InboundJob {
  id: string;
  botId: string;
  peerId: string;
  contextToken: string;
  /** Empty string when media-only / non-text */
  text: string;
  /** true when user sent non-text without usable transcript */
  mediaOnly: boolean;
  enqueuedAt: string;
  /** Per bot+peer monotonic sequence, assigned atomically with XADD. */
  peerSequence?: number;
  /** AES-GCM ciphertext containing media coordinates; never plaintext in Redis. */
  sealedMediaRefs?: string;
}

export const INBOUND_CONSUMER_GROUP = "reply-workers-v1";

export interface InboundStreamDelivery<T extends InboundJob = InboundJob> {
  streamId: string;
  /** Null only when a legacy/corrupt payload could not be decoded. */
  job: T | null;
  raw: string;
  deliveries: number;
}

export interface InboundDeadLetter {
  id: string;
  sourceId: string;
  job: InboundJob | null;
  error: string;
  deliveries: number;
  failedAt: string;
}

export type ReplayInboundDeadLetterResult =
  | { ok: true; streamId: string }
  | { ok: false; reason: "not_found" | "full" | "invalid" };

export interface WorkerMeta {
  id: string;
  /** Per-process owner token; prevents an old shutdown from deleting new meta. */
  instanceToken?: string;
  hostname: string;
  pid: number;
  maxBots: number;
  botCount: number;
  startedAt: string;
  updatedAt: string;
  role: "poll" | "all";
  /** Optional ops label (NODE_LABEL), e.g. rack / role name */
  label?: string;
  /** Optional region (NODE_REGION) */
  region?: string;
  /** App / image version string when known */
  version?: string;
  /**
   * Admin load weight in percent this node believes it has (100 = default).
   * Heartbeat carries it so peers can size their own share without a second
   * Redis read; `wa:workers:weights` stays the source of truth.
   */
  weight?: number;
}

/** Process-instance identity stored in every bot lease. */
export interface WorkerLeaseIdentity {
  workerId: string;
  /** Random per process start; never reuse even when WORKER_ID is stable. */
  token: string;
}

export function encodeWorkerLeaseOwner(owner: WorkerLeaseIdentity): string {
  return JSON.stringify({ workerId: owner.workerId, token: owner.token });
}

export function decodeWorkerLeaseOwner(
  raw: string | null | undefined,
): WorkerLeaseIdentity | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<WorkerLeaseIdentity>;
    if (
      typeof value.workerId === "string" &&
      value.workerId &&
      typeof value.token === "string" &&
      value.token
    ) {
      return { workerId: value.workerId, token: value.token };
    }
  } catch {
    // Legacy leases stored only workerId. They remain visible but cannot be
    // renewed/released by a new process token and will age out naturally.
    return { workerId: raw, token: "" };
  }
  return null;
}

const CLAIM_BOT_LEASE_LUA = `
if redis.call("set", KEYS[1], ARGV[1], "EX", tonumber(ARGV[2]), "NX") then
  redis.call("sadd", KEYS[2], ARGV[3])
  return 1
end
return 0
`;

const RENEW_BOT_LEASE_LUA = `
local current = redis.call("get", KEYS[1])
if current == ARGV[1] then
  redis.call("expire", KEYS[1], tonumber(ARGV[2]))
  redis.call("sadd", KEYS[2], ARGV[3])
  return 1
end
if not current then
  redis.call("srem", KEYS[2], ARGV[3])
end
return 0
`;

const RELEASE_BOT_LEASE_LUA = `
local current = redis.call("get", KEYS[1])
if current == ARGV[1] then
  redis.call("del", KEYS[1])
  redis.call("srem", KEYS[2], ARGV[2])
  return 1
end
if not current then
  redis.call("srem", KEYS[2], ARGV[2])
end
return 0
`;

const UNREGISTER_WORKER_LUA = `
local raw = redis.call("get", KEYS[1])
if not raw then return 0 end
local ok, meta = pcall(cjson.decode, raw)
if not ok or meta["instanceToken"] ~= ARGV[2] then return 0 end
redis.call("del", KEYS[1])
redis.call("srem", KEYS[2], ARGV[1])
redis.call("del", KEYS[3])
return 1
`;

const REAP_DEAD_WORKER_LUA = `
if redis.call("exists", KEYS[1]) == 1 then return 0 end
redis.call("srem", KEYS[2], ARGV[1])
redis.call("del", KEYS[3])
return 1
`;

const REGISTER_WORKER_LUA = `
redis.call("sadd", KEYS[1], ARGV[1])
redis.call("set", KEYS[2], ARGV[2], "EX", tonumber(ARGV[3]))
return 1
`;

// ── Admin load weight (per-node share of the pollable bots) ──────────

/** Weight of a node with no admin override — the even-split baseline. */
export const DEFAULT_WORKER_WEIGHT = 100;
/** 0% = drain: claim only what no other node has room for. */
export const MIN_WORKER_WEIGHT = 0;
/** 500% = up to 5× an unweighted node's share. */
export const MAX_WORKER_WEIGHT = 500;

export interface WorkerWeight {
  workerId: string;
  /** Relative share in percent; 100 is one unweighted node's share */
  percent: number;
  updatedAt: string;
  byUserId: string | null;
  byUsername: string | null;
}

/**
 * How long a weight override outlives its node's last heartbeat before it is
 * deleted automatically.
 *
 * Must comfortably exceed a restart: an OTA apply reinstalls dependencies and
 * reboots the process, and losing the tuning on every deploy would be worse
 * than keeping a dead row around for an hour.
 */
export const DEFAULT_WORKER_WEIGHT_TTL_SEC = 3600;

/**
 * Validate an admin-supplied weight before it reaches Redis.
 *
 * Deliberately stricter than `Number()`: `Number(" ")`, `Number([])` and
 * `Number(false)` are all 0, which is the "drain this node" value — a
 * malformed request must be rejected, not silently take a node out of
 * rotation. Only a real number or a numeric string is accepted, and the
 * range is checked rather than clamped so the caller learns it was wrong.
 */
export function parseWorkerWeightInput(
  raw: unknown,
): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: false, error: "weight_required" };
  }
  let n: number;
  if (typeof raw === "number") {
    n = raw;
  } else if (typeof raw === "string" && raw.trim() !== "") {
    n = Number(raw.trim());
  } else {
    return { ok: false, error: "weight_not_a_number" };
  }
  if (!Number.isFinite(n)) return { ok: false, error: "weight_not_a_number" };
  if (n < MIN_WORKER_WEIGHT || n > MAX_WORKER_WEIGHT) {
    return { ok: false, error: "weight_out_of_range" };
  }
  return { ok: true, value: normalizeWorkerWeight(n) };
}

/** Clamp/round any admin or Redis value into the supported percent range. */
export function normalizeWorkerWeight(value: unknown): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return DEFAULT_WORKER_WEIGHT;
  return Math.min(MAX_WORKER_WEIGHT, Math.max(MIN_WORKER_WEIGHT, n));
}

/**
 * Whether any node carries a non-default weight. Workers take the cheap
 * unweighted path (no extra Redis reads per tick) when this is false.
 */
export function hasWorkerWeightOverrides(
  weights: Record<string, WorkerWeight>,
): boolean {
  for (const w of Object.values(weights)) {
    if (normalizeWorkerWeight(w.percent) !== DEFAULT_WORKER_WEIGHT) return true;
  }
  return false;
}

/** All admin weight overrides, keyed by workerId (missing = default 100%). */
export async function listWorkerWeights(
  db: RedisStore,
): Promise<Record<string, WorkerWeight>> {
  // Deliberately propagates Redis failures. An empty object means "no node is
  // weighted", which is a real instruction — returning it for a failed read
  // would silently un-drain a 0% node and un-weight the whole fleet. Callers
  // that can tolerate a gap catch this themselves.
  const raw = ((await db.redis.hgetall(K.workerWeights)) ?? {}) as Record<
    string,
    string
  >;
  const out: Record<string, WorkerWeight> = {};
  for (const [workerId, value] of Object.entries(raw)) {
    if (!value) continue;
    try {
      const parsed = JSON.parse(value) as Partial<WorkerWeight>;
      out[workerId] = {
        workerId,
        percent: normalizeWorkerWeight(parsed.percent),
        updatedAt: parsed.updatedAt || nowIso(),
        byUserId: parsed.byUserId ?? null,
        byUsername: parsed.byUsername ?? null,
      };
    } catch {
      // Tolerate a bare number written by an older build / redis-cli
      const percent = Number(value);
      if (Number.isFinite(percent)) {
        out[workerId] = {
          workerId,
          percent: normalizeWorkerWeight(percent),
          updatedAt: nowIso(),
          byUserId: null,
          byUsername: null,
        };
      }
    }
  }
  return out;
}

/**
 * Last-seen timestamps for weighted nodes (workerId → ISO).
 * Separate hash from the weights themselves — see K.workerWeightsSeen.
 */
export async function listWorkerWeightSeen(
  db: RedisStore,
): Promise<Record<string, string>> {
  // Propagates like listWorkerWeights: the GC deletes based on these
  // timestamps, so an empty result from a failed read would expire nodes early.
  const raw = ((await db.redis.hgetall(K.workerWeightsSeen)) ?? {}) as Record<
    string,
    string
  >;
  const out: Record<string, string> = {};
  for (const [id, v] of Object.entries(raw)) {
    if (v) out[id] = v;
  }
  return out;
}

/** Effective weight percent for one node (default when unset). */
export async function getWorkerWeight(
  db: RedisStore,
  workerId: string,
): Promise<number> {
  try {
    const raw = (await db.redis.hget(K.workerWeights, workerId)) as
      | string
      | null;
    if (!raw) return DEFAULT_WORKER_WEIGHT;
    try {
      const parsed = JSON.parse(raw) as Partial<WorkerWeight>;
      return normalizeWorkerWeight(parsed.percent);
    } catch {
      return normalizeWorkerWeight(raw);
    }
  } catch {
    return DEFAULT_WORKER_WEIGHT;
  }
}

/**
 * Set a node's load weight. Writing the default clears the override so the
 * hash only ever holds nodes the admin actually tuned.
 */
export async function setWorkerWeight(
  db: RedisStore,
  workerId: string,
  percent: number,
  opts?: { byUserId?: string | null; byUsername?: string | null },
): Promise<WorkerWeight | null> {
  const id = workerId.trim();
  if (!id) throw new Error("workerId required");
  const value = normalizeWorkerWeight(percent);
  if (value === DEFAULT_WORKER_WEIGHT) {
    await clearWorkerWeight(db, id);
    return null;
  }
  const now = nowIso();
  const record: WorkerWeight = {
    workerId: id,
    percent: value,
    updatedAt: now,
    byUserId: opts?.byUserId ?? null,
    byUsername: opts?.byUsername ?? null,
  };
  await db.redis
    .pipeline()
    .hset(K.workerWeights, id, JSON.stringify(record))
    // Start the expiry clock now: a weight set for a node that never comes
    // online should still age out instead of sitting there forever.
    .hset(K.workerWeightsSeen, id, now)
    .exec();
  return record;
}

/** Drop the override (node falls back to the default share). */
export async function clearWorkerWeight(
  db: RedisStore,
  workerId: string,
): Promise<boolean> {
  const res = await db.redis
    .pipeline()
    .hdel(K.workerWeights, workerId)
    .hdel(K.workerWeightsSeen, workerId)
    .exec();
  return Number(res?.[0]?.[1] ?? 0) > 0;
}

export interface WorkerWeightGcResult {
  /** Weights deleted because their node has been gone past the grace period */
  removed: string[];
  /** Weights whose `lastSeenAt` was refreshed because the node is alive */
  touched: string[];
  /** Entries still within the grace period (node gone, not expired yet) */
  pending: number;
}

/**
 * Age out weight overrides whose node has disappeared, and keep the clock
 * fresh for the ones still running.
 *
 * Liveness comes from the heartbeat meta key (`wa:worker:<id>`), not from
 * `lastSeenAt` — every build writes that key, so a node running an older
 * image mid-OTA is never mistaken for gone. `lastSeenAt` only decides how
 * long a node that is *already* absent has left.
 *
 * Fenced nodes are never expired: an admin force-offline is temporary and the
 * weight must survive until the fence is cleared.
 *
 * Idempotent (HSET/HDEL), so every node may run it concurrently.
 */
export async function gcWorkerWeights(
  db: RedisStore,
  opts?: {
    /** Seconds a weight survives after its node's last heartbeat */
    graceSec?: number;
    /** Pre-fetched weights, to save an HGETALL when the caller has them */
    weights?: Record<string, WorkerWeight>;
    now?: number;
    /** Expire every absent node immediately, ignoring the grace period */
    force?: boolean;
  },
): Promise<WorkerWeightGcResult> {
  const weights = opts?.weights ?? (await listWorkerWeights(db));
  const ids = Object.keys(weights);
  if (!ids.length) return { removed: [], touched: [], pending: 0 };

  const graceMs = Math.max(60, opts?.graceSec ?? DEFAULT_WORKER_WEIGHT_TTL_SEC) * 1000;
  const now = opts?.now ?? Date.now();

  const [liveFlags, fencedIds, seenMap] = await Promise.all([
    db.existsMany(ids.map((id) => K.workerMeta(id))),
    db.redis.smembers(K.workersFenced) as Promise<string[]>,
    listWorkerWeightSeen(db),
  ]);
  const fenced = new Set(fencedIds);

  const removed: string[] = [];
  const touched: string[] = [];
  let pending = 0;

  ids.forEach((id, i) => {
    // Fall back to when the admin set the weight: a node that has never been
    // seen since must still start its clock somewhere.
    const seen = Date.parse(seenMap[id] || weights[id]!.updatedAt);
    if (liveFlags[i]) {
      // Rewrite at most a few times per grace period, not on every pass.
      if (!Number.isFinite(seen) || now - seen > graceMs / 4) touched.push(id);
      return;
    }
    if (fenced.has(id)) return;
    if (!opts?.force && Number.isFinite(seen) && now - seen <= graceMs) {
      pending++;
      return;
    }
    removed.push(id);
  });

  if (touched.length) {
    const stamp = new Date(now).toISOString();
    const pipe = db.redis.pipeline();
    for (const id of touched) pipe.hset(K.workerWeightsSeen, id, stamp);
    await pipe.exec();
  }
  if (removed.length) {
    await db.redis
      .pipeline()
      .hdel(K.workerWeights, ...removed)
      .hdel(K.workerWeightsSeen, ...removed)
      .exec();
  }
  // Orphaned timestamps for weights that were cleared elsewhere
  const stale = Object.keys(seenMap).filter((id) => !(id in weights));
  if (stale.length) {
    await db.redis.hdel(K.workerWeightsSeen, ...stale).catch(() => 0);
  }

  return { removed, touched, pending };
}

/**
 * Delete every weight whose node is gone right now, ignoring the grace period.
 * The admin panel's "立即清理" — same liveness rule as the GC, no waiting.
 */
export async function pruneWorkerWeights(db: RedisStore): Promise<string[]> {
  const { removed } = await gcWorkerWeights(db, { force: true });
  return removed;
}

/**
 * Weighted share of `total` for one node (floored).
 * Falls back to an even split when every weight is 0 — a fleet drained to
 * nothing must still poll, otherwise every bot goes silent.
 */
export function weightedShare(
  total: number,
  weight: number,
  totalWeight: number,
  nodeCount: number,
): number {
  if (total <= 0) return 0;
  if (totalWeight > 0) {
    return Math.floor((total * Math.max(0, weight)) / totalWeight);
  }
  return nodeCount > 0 ? Math.floor(total / nodeCount) : total;
}

/** One node as seen by the planner. `maxBots <= 0` means "no local cap". */
export interface WeightedTargetNode {
  id: string;
  weight?: number;
  maxBots?: number;
}

/**
 * How many bots each node should hold: `total` split by weight, capped by each
 * node's own maxBots, with the overflow from capped nodes redistributed among
 * the rest.
 *
 * Two properties matter, and both come from computing one number instead of
 * separate claim/shed bounds:
 *
 * - **Exact**: largest-remainder rounding makes the targets sum to `total`
 *   (minus whatever no node has capacity for), so flooring never strands bots
 *   that nobody is allowed to claim.
 * - **Stable**: every node runs this over the same heartbeat data and gets the
 *   same answer (ties broken by id), so claim and shed agree. A per-side
 *   ceil/floor split would make a node claim one bot and shed it every tick.
 */
export function computeWeightedTargets(
  nodes: WeightedTargetNode[],
  total: number,
): Record<string, number> {
  const out: Record<string, number> = {};
  if (!nodes.length) return out;
  for (const n of nodes) out[n.id] = 0;

  let remaining = Math.max(0, Math.floor(total));
  if (remaining <= 0) return out;

  // Deterministic across nodes: same input order → same rounding.
  let pool = [...nodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  while (pool.length && remaining > 0) {
    const totalWeight = pool.reduce(
      (a, n) => a + normalizeWorkerWeight(n.weight ?? DEFAULT_WORKER_WEIGHT),
      0,
    );
    const rows = pool.map((n) => {
      const w = normalizeWorkerWeight(n.weight ?? DEFAULT_WORKER_WEIGHT);
      // Every weight zero → even split; going silent is worse than ignoring
      // a drain the admin applied fleet-wide.
      const exact =
        totalWeight > 0 ? (remaining * w) / totalWeight : remaining / pool.length;
      return { node: n, exact, alloc: Math.floor(exact) };
    });
    let left = remaining - rows.reduce((a, r) => a + r.alloc, 0);
    for (const r of [...rows].sort((a, b) => {
      const d = b.exact - b.alloc - (a.exact - a.alloc);
      return d !== 0 ? d : a.node.id < b.node.id ? -1 : 1;
    })) {
      if (left <= 0) break;
      r.alloc++;
      left--;
    }

    const over = rows.filter((r) => {
      const cap = Number(r.node.maxBots || 0);
      return cap > 0 && r.alloc > cap;
    });
    if (!over.length) {
      for (const r of rows) out[r.node.id] = r.alloc;
      return out;
    }
    // Pin the capped nodes and re-split what's left over the others.
    const capped = new Set<string>();
    for (const r of over) {
      const cap = Number(r.node.maxBots || 0);
      out[r.node.id] = cap;
      remaining -= cap;
      capped.add(r.node.id);
    }
    pool = pool.filter((n) => !capped.has(n.id));
    remaining = Math.max(0, remaining);
  }
  return out;
}

/** Fleet node view for admin (meta + leased bots). */
export interface FleetNodeView {
  id: string;
  hostname: string;
  pid: number;
  maxBots: number;
  botCount: number;
  startedAt: string;
  updatedAt: string;
  role: "poll" | "all";
  label?: string;
  region?: string;
  version?: string;
  /** Bot ids currently leased by this worker */
  leasedBotIds: string[];
  leasedCount: number;
  /** Whether this process is the reporting instance */
  isSelf: boolean;
  /** Heartbeat fresh within ttlSec (caller supplies) */
  online: boolean;
  /** Admin force-offline fence active */
  fenced: boolean;
  fenceReason?: string | null;
  fencedAt?: string | null;
  fencedBy?: string | null;
  /** Effective load weight percent (100 = default even share) */
  weight: number;
  /** True when an admin override exists (weight !== default is stored) */
  weightOverride: boolean;
  weightUpdatedAt?: string | null;
  weightBy?: string | null;
  /** Last heartbeat the GC recorded for this weight (drives auto-expiry) */
  weightLastSeenAt?: string | null;
  /**
   * Bots this node should hold given current weights across online nodes,
   * capped by maxBots. null when the node is offline/fenced (no share).
   */
  targetShare: number | null;
}

/**
 * Build admin fleet node list from registered worker metas + bot ownership sets.
 * Also includes fenced-but-not-registered workers so admin can clear the fence.
 */
export async function listFleetNodes(
  db: RedisStore,
  opts?: {
    selfWorkerId?: string;
    onlineWithinSec?: number;
    /** Bots to split across nodes for `targetShare` (default: leased sum) */
    totalBots?: number;
  },
): Promise<FleetNodeView[]> {
  // Metas, fences and weights are independent reads
  const [metas, fences, weights, weightSeen] = await Promise.all([
    listWorkerMetas(db),
    listWorkerFences(db),
    // Read-only admin view: a weights hiccup degrades the column rather than
    // failing the whole node list.
    listWorkerWeights(db).catch(() => ({}) as Record<string, WorkerWeight>),
    listWorkerWeightSeen(db).catch(() => ({}) as Record<string, string>),
  ]);
  const onlineWithin = Math.max(15, opts?.onlineWithinSec ?? WORKER_STALE_SEC);
  const now = Date.now();
  const fenceById = new Map(fences.map((f) => [f.workerId, f]));

  const lists = metas.length
    ? await db.smembersMany(metas.map((m) => K.workerBots(m.id)))
    : [];
  const leaseCandidates = [...new Set(lists.flat())];
  const leaseValues = leaseCandidates.length
    ? await db.mgetStrings(leaseCandidates.map((id) => K.botLease(id)))
    : [];
  const actualOwnerByBot = new Map<string, string>();
  leaseCandidates.forEach((botId, i) => {
    const owner = decodeWorkerLeaseOwner(leaseValues[i]);
    if (owner) actualOwnerByBot.set(botId, owner.workerId);
  });
  const seen = new Set<string>();
  const out: FleetNodeView[] = [];
  const staleFenceIds: string[] = [];

  metas.forEach((m, i) => {
    seen.add(m.id);
    const leasedBotIds = (lists[i] ?? []).filter(
      (botId) => actualOwnerByBot.get(botId) === m.id,
    );
    let online = true;
    try {
      const t = Date.parse(m.updatedAt);
      if (Number.isFinite(t)) {
        online = now - t <= onlineWithin * 1000;
      }
    } catch {
      online = false;
    }
    const fence = fenceById.get(m.id);
    const weight = weights[m.id];
    out.push({
      id: m.id,
      hostname: m.hostname,
      pid: m.pid,
      maxBots: m.maxBots,
      botCount: m.botCount,
      startedAt: m.startedAt,
      updatedAt: m.updatedAt,
      role: m.role,
      label: m.label,
      region: m.region,
      version: m.version,
      leasedBotIds,
      leasedCount: leasedBotIds.length,
      isSelf: Boolean(opts?.selfWorkerId && opts.selfWorkerId === m.id),
      online: fence ? false : online,
      fenced: Boolean(fence),
      fenceReason: fence?.reason ?? null,
      fencedAt: fence?.createdAt ?? null,
      fencedBy: fence?.byUsername || fence?.byUserId || null,
      weight: weight
        ? normalizeWorkerWeight(weight.percent)
        : DEFAULT_WORKER_WEIGHT,
      weightOverride: Boolean(weight),
      weightUpdatedAt: weight?.updatedAt ?? null,
      weightBy: weight?.byUsername || weight?.byUserId || null,
      weightLastSeenAt: weight
        ? (weightSeen[weight.workerId] ?? weight.updatedAt)
        : null,
      targetShare: null,
    });
  });

  // Fenced workers no longer in reg — list briefly so admin can clear;
  // drop after WORKER_STALE_SEC (no heartbeat / ghost row).
  const staleMs = onlineWithin * 1000;
  for (const fence of fences) {
    if (seen.has(fence.workerId)) continue;
    const t = Date.parse(fence.createdAt);
    const age = Number.isFinite(t) ? now - t : staleMs + 1;
    if (age > staleMs) {
      staleFenceIds.push(fence.workerId);
      continue;
    }
    const weight = weights[fence.workerId];
    out.push({
      id: fence.workerId,
      hostname: "—",
      pid: 0,
      maxBots: 0,
      botCount: 0,
      startedAt: fence.createdAt,
      updatedAt: fence.createdAt,
      role: "all",
      leasedBotIds: [],
      leasedCount: 0,
      isSelf: Boolean(opts?.selfWorkerId && opts.selfWorkerId === fence.workerId),
      online: false,
      fenced: true,
      fenceReason: fence.reason,
      fencedAt: fence.createdAt,
      fencedBy: fence.byUsername || fence.byUserId || null,
      weight: weight
        ? normalizeWorkerWeight(weight.percent)
        : DEFAULT_WORKER_WEIGHT,
      weightOverride: Boolean(weight),
      weightUpdatedAt: weight?.updatedAt ?? null,
      weightBy: weight?.byUsername || weight?.byUserId || null,
      weightLastSeenAt: weight
        ? (weightSeen[weight.workerId] ?? weight.updatedAt)
        : null,
      targetShare: null,
    });
  }

  if (staleFenceIds.length) {
    // Best-effort: clear ghost fences so the row never comes back
    await Promise.all(
      staleFenceIds.map((id) => clearWorkerFence(db, id).catch(() => false)),
    );
  }

  annotateTargetShares(out, opts?.totalBots);
  return out;
}

/**
 * Fill in `targetShare` for each node: the weighted split of `totalBots`
 * across the online, unfenced nodes, capped by each node's own maxBots.
 *
 * `totalBots` defaults to what the fleet currently holds (sum of leases), so
 * the column stays meaningful without an extra Redis read; the admin API
 * passes the pollable count, which is the number actually being divided.
 *
 * Exported and pure so the admin UI's expectations are unit-testable.
 */
export function annotateTargetShares(
  nodes: FleetNodeView[],
  totalBots?: number,
): void {
  const active = nodes.filter((n) => n.online && !n.fenced);
  for (const n of nodes) n.targetShare = null;
  if (!active.length) return;

  const total = Math.max(
    0,
    Number.isFinite(totalBots as number) && (totalBots as number) >= 0
      ? Math.floor(totalBots as number)
      : active.reduce((a, n) => a + Number(n.leasedCount || 0), 0),
  );
  // Same planner the workers run, so the column is what they actually aim for.
  const targets = computeWeightedTargets(
    active.map((n) => ({ id: n.id, weight: n.weight, maxBots: n.maxBots })),
    total,
  );
  for (const n of active) n.targetShare = targets[n.id] ?? 0;
}

export async function markBotPollable(
  db: RedisStore,
  botId: string,
): Promise<void> {
  await db.redis.sadd(K.botsPollable, botId);
  await db.redis.del(K.botPaused(botId));
}

export async function unmarkBotPollable(
  db: RedisStore,
  botId: string,
): Promise<void> {
  await db.redis.srem(K.botsPollable, botId);
}

/** Admin "stop worker" without deactivating the bot account. */
export async function pauseBotPolling(
  db: RedisStore,
  botId: string,
): Promise<void> {
  await db.redis.set(K.botPaused(botId), "1");
  await db.redis.srem(K.botsPollable, botId);
  await forceReleaseBotLease(db, botId);
}

export async function resumeBotPolling(
  db: RedisStore,
  botId: string,
): Promise<void> {
  // unpause + mark pollable in one round trip; forceReleaseBotLease also has
  // to clean the previous owner's workerBots set, so it stays a separate call
  await Promise.all([
    db.redis.pipeline().del(K.botPaused(botId)).sadd(K.botsPollable, botId).exec(),
    forceReleaseBotLease(db, botId),
  ]);
  await publishWorkerWake(db, botId);
}

export async function isBotPollingPaused(
  db: RedisStore,
  botId: string,
): Promise<boolean> {
  return (await db.redis.exists(K.botPaused(botId))) === 1;
}

export async function listPollableBotIds(db: RedisStore): Promise<string[]> {
  return (await db.redis.smembers(K.botsPollable)) as string[];
}

export async function getBotLeaseOwner(
  db: RedisStore,
  botId: string,
): Promise<string | null> {
  const raw = (await db.redis.get(K.botLease(botId))) as string | null;
  return decodeWorkerLeaseOwner(raw)?.workerId ?? null;
}

/** Map botId → workerId for all currently leased bots. */
export async function listLeasedBots(
  db: RedisStore,
): Promise<Record<string, string>> {
  const workerIds = (await db.redis.smembers(K.workersReg)) as string[];
  if (!workerIds.length) return {};
  const lists = await db.smembersMany(
    workerIds.map((id) => K.workerBots(id)),
  );
  const candidates = [...new Set(lists.flat())];
  if (!candidates.length) return {};
  const owners = await db.mgetStrings(candidates.map((id) => K.botLease(id)));
  const out: Record<string, string> = {};
  candidates.forEach((botId, i) => {
    const owner = decodeWorkerLeaseOwner(owners[i]);
    if (owner) out[botId] = owner.workerId;
  });
  return out;
}

export async function listLeasedBotIds(db: RedisStore): Promise<string[]> {
  return Object.keys(await listLeasedBots(db));
}

export async function listWorkerMetas(db: RedisStore): Promise<WorkerMeta[]> {
  const ids = (await db.redis.smembers(K.workersReg)) as string[];
  if (!ids.length) return [];
  const rows = await db.mgetJson<WorkerMeta>(
    ids.map((id) => K.workerMeta(id)),
  );
  return rows.filter((m): m is WorkerMeta => Boolean(m));
}

/**
 * Try to claim up to `slots` pollable bots for this worker (SET NX + EX).
 * Uses pipelines so hundreds of bots are a few RTTs (critical on Upstash).
 * Returns newly claimed bot ids (not ones already owned).
 */
export async function claimBotLease(
  db: RedisStore,
  owner: WorkerLeaseIdentity,
  botId: string,
  ttlSec: number,
): Promise<boolean> {
  const claimed = await db.redis.eval(
    CLAIM_BOT_LEASE_LUA,
    2,
    K.botLease(botId),
    K.workerBots(owner.workerId),
    encodeWorkerLeaseOwner(owner),
    String(Math.max(1, Math.floor(ttlSec))),
    botId,
  );
  return Number(claimed) === 1;
}

export async function claimBotLeases(
  db: RedisStore,
  owner: WorkerLeaseIdentity,
  slots: number,
  ttlSec: number,
): Promise<string[]> {
  if (slots <= 0) return [];
  const pollable = (await db.redis.smembers(K.botsPollable)) as string[];
  if (!pollable.length) return [];

  // Mild shuffle so multiple workers don't always race the same prefix
  for (let i = pollable.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = pollable[i]!;
    pollable[i] = pollable[j]!;
    pollable[j] = t;
  }

  const claimed: string[] = [];
  const encodedOwner = encodeWorkerLeaseOwner(owner);
  const workerSet = K.workerBots(owner.workerId);
  const batchSize = 80;
  let offset = 0;
  while (claimed.length < slots && offset < pollable.length) {
    const need = slots - claimed.length;
    // Over-fetch a bit: some SET NX will miss (already leased)
    const take = Math.min(batchSize, Math.max(need, Math.min(need * 2, batchSize)));
    const batch = pollable.slice(offset, offset + take);
    offset += batch.length;
    if (!batch.length) break;

    const pipe = db.redis.pipeline();
    for (const botId of batch) {
      pipe.eval(
        CLAIM_BOT_LEASE_LUA,
        2,
        K.botLease(botId),
        workerSet,
        encodedOwner,
        String(Math.max(1, Math.floor(ttlSec))),
        botId,
      );
    }
    const res = await pipe.exec();
    const got: string[] = [];
    batch.forEach((botId, i) => {
      const row = res?.[i];
      if (row && !row[0] && Number(row[1]) === 1) got.push(botId);
    });
    if (got.length) {
      const keep = got.slice(0, slots - claimed.length);
      if (keep.length) {
        claimed.push(...keep);
      }
      // Released extras we won but don't need (capacity)
      const extra = got.slice(keep.length);
      if (extra.length) {
        await releaseOwnedLeasesBatch(db, owner, extra);
      }
    }
  }
  return claimed;
}

/** Renew leases we still own; drop local ownership if stolen/expired. */
export async function renewOwnedLeases(
  db: RedisStore,
  owner: WorkerLeaseIdentity,
  botIds: string[],
  ttlSec: number,
): Promise<{ renewed: string[]; lost: string[] }> {
  const renewed: string[] = [];
  const lost: string[] = [];
  if (!botIds.length) return { renewed, lost };

  const encodedOwner = encodeWorkerLeaseOwner(owner);
  const pipe = db.redis.pipeline();
  for (const botId of botIds) {
    pipe.eval(
      RENEW_BOT_LEASE_LUA,
      2,
      K.botLease(botId),
      K.workerBots(owner.workerId),
      encodedOwner,
      String(Math.max(1, Math.floor(ttlSec))),
      botId,
    );
  }
  const rows = await pipe.exec();
  botIds.forEach((botId, i) => {
    const row = rows?.[i];
    if (row && !row[0] && Number(row[1]) === 1) {
      renewed.push(botId);
    } else {
      lost.push(botId);
    }
  });
  return { renewed, lost };
}

/**
 * Rebuild `wa:bots:pollable` for active bots that have credentials and are not paused.
 * Few RTTs even for hundreds of bots (MGET/pipeline EXISTS + SADD).
 */
export async function rebuildPollableSet(
  db: RedisStore,
  bots: Array<{ id: string; status: string }>,
  hasToken: (botId: string) => boolean,
  pausedFlags: boolean[],
): Promise<number> {
  const toMark: string[] = [];
  bots.forEach((b, i) => {
    if (b.status !== "active") return;
    if (!hasToken(b.id)) return;
    if (pausedFlags[i]) return;
    toMark.push(b.id);
  });
  if (!toMark.length) return 0;
  // SADD accepts multiple members; chunk for very large fleets
  const chunk = 500;
  for (let i = 0; i < toMark.length; i += chunk) {
    const part = toMark.slice(i, i + chunk);
    await db.redis.sadd(K.botsPollable, ...part);
  }
  return toMark.length;
}

export async function releaseBotLease(
  db: RedisStore,
  owner: WorkerLeaseIdentity,
  botId: string,
): Promise<boolean> {
  return releaseBotLeaseRaw(db, owner.workerId, encodeWorkerLeaseOwner(owner), botId);
}

async function releaseBotLeaseRaw(
  db: RedisStore,
  workerId: string,
  encodedOwner: string,
  botId: string,
): Promise<boolean> {
  const released = await db.redis.eval(
    RELEASE_BOT_LEASE_LUA,
    2,
    K.botLease(botId),
    K.workerBots(workerId),
    encodedOwner,
    botId,
  );
  return Number(released) === 1;
}

/**
 * Batch-release leases we still own (rebalance shed).
 * Only deletes lease keys when current owner == workerId.
 * Returns bot ids successfully released.
 */
export async function releaseOwnedLeasesBatch(
  db: RedisStore,
  owner: WorkerLeaseIdentity,
  botIds: string[],
): Promise<string[]> {
  if (!botIds.length) return [];
  const encodedOwner = encodeWorkerLeaseOwner(owner);
  const released: string[] = [];
  const pipe = db.redis.pipeline();
  for (const botId of botIds) {
    pipe.eval(
      RELEASE_BOT_LEASE_LUA,
      2,
      K.botLease(botId),
      K.workerBots(owner.workerId),
      encodedOwner,
      botId,
    );
  }
  const rows = await pipe.exec();
  botIds.forEach((botId, i) => {
    const row = rows?.[i];
    if (row && !row[0] && Number(row[1]) === 1) released.push(botId);
  });
  return released;
}

/**
 * How many bots this worker should shed for the configured fleet distribution.
 * Uses heartbeat botCount of online peers + localCount (more accurate for self).
 *
 * Weights (percent, 100 = default) scale each node's fair share. With every
 * node at the default this is exactly the old even split, so untuned fleets
 * keep their previous behavior.
 */
export function computeWeightedShedCount(opts: {
  localCount: number;
  /** This node's admin weight percent (default 100) */
  localWeight?: number;
  /** Online peers: leased count + their weight percent */
  peers: Array<{ count: number; weight?: number }>;
  /** Tolerate this much above fair share before shedding */
  slack?: number;
  /** Cap releases in one tick */
  maxPerTick?: number;
}): number {
  const maxPerTick = Math.max(1, opts.maxPerTick ?? 50);
  const peers = opts.peers.filter(
    (p) => Number.isFinite(p.count) && p.count >= 0,
  );
  const n = 1 + peers.length;
  if (n < 2) return 0;
  const total = opts.localCount + peers.reduce((a, p) => a + p.count, 0);
  if (total <= 0) return 0;

  const localWeight = normalizeWorkerWeight(
    opts.localWeight ?? DEFAULT_WORKER_WEIGHT,
  );
  const totalWeight =
    localWeight +
    peers.reduce(
      (a, p) => a + normalizeWorkerWeight(p.weight ?? DEFAULT_WORKER_WEIGHT),
      0,
    );

  const fair = weightedShare(total, localWeight, totalWeight, n);
  return shedAboveTarget({
    localCount: opts.localCount,
    target: fair,
    // A drained node (0%) must reach zero: the usual slack would pin it above.
    slack: totalWeight > 0 && localWeight === 0 ? 0 : opts.slack,
    maxPerTick,
  });
}

/**
 * Releases needed to bring `localCount` down to `target + slack`.
 * The single place claim and shed agree on: a node claims up to the same
 * `target + slack` it sheds back to, so neither fights the other.
 */
export function shedAboveTarget(opts: {
  localCount: number;
  target: number;
  slack?: number;
  maxPerTick?: number;
}): number {
  const slack = Math.max(0, opts.slack ?? 2);
  const maxPerTick = Math.max(1, opts.maxPerTick ?? 50);
  const targetMax = Math.max(0, opts.target) + slack;
  if (opts.localCount <= targetMax) return 0;
  return Math.min(opts.localCount - targetMax, maxPerTick);
}

/** Upper bound on what a node may hold: its planned target plus slack. */
export function claimCapForTarget(target: number, slack?: number): number {
  return Math.max(0, target) + Math.max(0, slack ?? 2);
}

/**
 * Even-split shed count (no weights) — thin wrapper kept for callers and
 * tests that predate per-node load weights.
 */
export function computeRebalanceShedCount(opts: {
  localCount: number;
  peerCounts: number[];
  slack?: number;
  maxPerTick?: number;
}): number {
  return computeWeightedShedCount({
    localCount: opts.localCount,
    peers: opts.peerCounts.map((count) => ({ count })),
    slack: opts.slack,
    maxPerTick: opts.maxPerTick,
  });
}

/** What one node should be holding, and how far it may overshoot. */
export interface NodeLoadPlan {
  /** Bots this node should hold under the current weights */
  target: number;
  /** Hard ceiling for claiming this tick (`target + slack`) */
  claimCap: number;
  /** Slack actually applied — 0 for a drained node, which must reach zero */
  slack: number;
  /** True when this node is at 0% while some peer still takes work */
  drained: boolean;
  /** Bots no online node has capacity for (fleet over-subscribed) */
  unplaceable: number;
}

/**
 * Single source of truth for one node's claim ceiling and shed floor.
 *
 * Both come from the same `computeWeightedTargets` plan, so a node never
 * claims a bot it will shed on the next tick.
 */
export function planNodeLoad(opts: {
  selfId: string;
  /** Online, unfenced nodes including self */
  nodes: WeightedTargetNode[];
  /** Bots that want polling fleet-wide */
  total: number;
  slack?: number;
}): NodeLoadPlan {
  const total = Math.max(0, Math.floor(opts.total));
  const targets = computeWeightedTargets(opts.nodes, total);
  const target = targets[opts.selfId] ?? 0;

  const selfWeight = normalizeWorkerWeight(
    opts.nodes.find((n) => n.id === opts.selfId)?.weight ??
      DEFAULT_WORKER_WEIGHT,
  );
  const totalWeight = opts.nodes.reduce(
    (a, n) => a + normalizeWorkerWeight(n.weight ?? DEFAULT_WORKER_WEIGHT),
    0,
  );
  // Only a real drain: at 0% while the fleet still has somewhere to put work.
  const drained = selfWeight === 0 && totalWeight > 0;
  const slack = drained ? 0 : Math.max(0, opts.slack ?? 2);

  const placed = Object.values(targets).reduce((a, v) => a + v, 0);
  return {
    target,
    claimCap: claimCapForTarget(target, slack),
    slack,
    drained,
    unplaceable: Math.max(0, total - placed),
  };
}

/** Drop lease regardless of owner (pause / rebind / admin restart). */
export async function forceReleaseBotLease(
  db: RedisStore,
  botId: string,
): Promise<void> {
  // GET only discovers the candidate owner. The Lua compare-and-delete is the
  // authority, so a lease acquired between these two commands is never erased.
  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = (await db.redis.get(K.botLease(botId))) as string | null;
    if (!raw) return;
    const owner = decodeWorkerLeaseOwner(raw);
    if (!owner) return;
    if (await releaseBotLeaseRaw(db, owner.workerId, raw, botId)) return;
  }
}

export async function registerWorker(
  db: RedisStore,
  meta: WorkerMeta,
  ttlSec: number,
): Promise<void> {
  // Runs on every heartbeat (~15s per node). SADD stays idempotent-but-present:
  // reapDeadWorkers / forceOfflineWorker SREM us from another process, so we
  // must keep re-asserting membership rather than doing it once at boot.
  await db.redis.eval(
    REGISTER_WORKER_LUA,
    2,
    K.workersReg,
    K.workerMeta(meta.id),
    meta.id,
    JSON.stringify(meta),
    String(Math.max(1, Math.floor(ttlSec))),
  );
}

export async function unregisterWorker(
  db: RedisStore,
  owner: WorkerLeaseIdentity,
): Promise<void> {
  const bots = (await db.redis.smembers(K.workerBots(owner.workerId))) as string[];
  if (bots.length) {
    await releaseOwnedLeasesBatch(db, owner, bots);
  }
  await db.redis.eval(
    UNREGISTER_WORKER_LUA,
    3,
    K.workerMeta(owner.workerId),
    K.workersReg,
    K.workerBots(owner.workerId),
    owner.workerId,
    owner.token,
  );
}

/** Remove a stale registry row only if no heartbeat meta exists atomically. */
export async function reapDeadWorkerRegistration(
  db: RedisStore,
  workerId: string,
): Promise<boolean> {
  const reaped = await db.redis.eval(
    REAP_DEAD_WORKER_LUA,
    3,
    K.workerMeta(workerId),
    K.workersReg,
    K.workerBots(workerId),
    workerId,
  );
  return Number(reaped) === 1;
}

async function forceReleaseWorkerLeases(
  db: RedisStore,
  workerId: string,
  botIds: string[],
): Promise<string[]> {
  if (!botIds.length) return [];
  const raws = await db.mgetStrings(botIds.map((id) => K.botLease(id)));
  const candidates = botIds.flatMap((botId, i) => {
    const raw = raws[i];
    const owner = decodeWorkerLeaseOwner(raw);
    return raw && owner?.workerId === workerId ? [{ botId, raw }] : [];
  });
  const pipe = db.redis.pipeline();
  for (const { botId, raw } of candidates) {
    pipe.eval(
      RELEASE_BOT_LEASE_LUA,
      2,
      K.botLease(botId),
      K.workerBots(workerId),
      raw,
      botId,
    );
  }
  const rows = await pipe.exec();
  return candidates.flatMap(({ botId }, i) => {
    const row = rows?.[i];
    return row && !row[0] && Number(row[1]) === 1 ? [botId] : [];
  });
}

export interface WorkerFence {
  workerId: string;
  reason: string;
  byUserId: string | null;
  byUsername: string | null;
  createdAt: string;
}

export async function getWorkerFence(
  db: RedisStore,
  workerId: string,
): Promise<WorkerFence | null> {
  return db.getJson<WorkerFence>(K.workerFence(workerId));
}

export async function isWorkerFenced(
  db: RedisStore,
  workerId: string,
): Promise<boolean> {
  return (await db.redis.exists(K.workerFence(workerId))) === 1;
}

export async function setWorkerFence(
  db: RedisStore,
  fence: WorkerFence,
  ttlSec: number = WORKER_STALE_SEC,
): Promise<void> {
  // TTL so ghost force-offline rows auto-expire (same window as heartbeat stale).
  // Admin can still clear early via clear-fence. Process rejoins after expiry.
  const ttl = Math.max(15, ttlSec);
  await db.setJson(K.workerFence(fence.workerId), fence, ttl);
  await db.redis.sadd(K.workersFenced, fence.workerId);
}

/**
 * Drop force-offline fences older than staleSec when the worker is no longer
 * registered (no heartbeat meta). Returns how many fences were cleared.
 */
export async function purgeStaleWorkerFences(
  db: RedisStore,
  staleSec: number = WORKER_STALE_SEC,
): Promise<number> {
  const fences = await listWorkerFences(db);
  if (!fences.length) return 0;
  const reg = new Set(
    (await db.redis.smembers(K.workersReg)) as string[],
  );
  const now = Date.now();
  const maxAgeMs = Math.max(15, staleSec) * 1000;
  let cleared = 0;
  for (const fence of fences) {
    if (reg.has(fence.workerId)) continue;
    const t = Date.parse(fence.createdAt);
    const age = Number.isFinite(t) ? now - t : maxAgeMs + 1;
    if (age <= maxAgeMs) continue;
    if (await clearWorkerFence(db, fence.workerId)) cleared++;
  }
  return cleared;
}

export async function clearWorkerFence(
  db: RedisStore,
  workerId: string,
): Promise<boolean> {
  const existed = (await db.redis.exists(K.workerFence(workerId))) === 1;
  await db.del(K.workerFence(workerId));
  await db.redis.srem(K.workersFenced, workerId);
  return existed;
}

export async function listFencedWorkerIds(db: RedisStore): Promise<string[]> {
  return (await db.redis.smembers(K.workersFenced)) as string[];
}

export async function listWorkerFences(
  db: RedisStore,
): Promise<WorkerFence[]> {
  const ids = await listFencedWorkerIds(db);
  if (!ids.length) return [];
  const rows = await db.mgetJson<WorkerFence>(
    ids.map((id) => K.workerFence(id)),
  );
  const out: WorkerFence[] = [];
  ids.forEach((id, i) => {
    const row = rows[i];
    if (row) out.push(row);
    else {
      // index orphan
      void db.redis.srem(K.workersFenced, id);
    }
  });
  return out;
}

/**
 * Force a fleet node offline:
 * 1) write fence so the process will not re-claim / re-register
 * 2) release all its bot leases
 * 3) remove from workers registry
 * 4) wake peers to claim
 */
export async function forceOfflineWorker(
  db: RedisStore,
  workerId: string,
  opts?: {
    reason?: string;
    byUserId?: string | null;
    byUsername?: string | null;
  },
): Promise<{ released: number; fence: WorkerFence }> {
  const id = workerId.trim();
  if (!id) throw new Error("workerId required");

  const fence: WorkerFence = {
    workerId: id,
    reason: (opts?.reason || "admin force offline").slice(0, 200),
    byUserId: opts?.byUserId ?? null,
    byUsername: opts?.byUsername ?? null,
    createdAt: nowIso(),
  };
  await setWorkerFence(db, fence);

  const bots = (await db.redis.smembers(K.workerBots(id))) as string[];
  let released = 0;
  if (bots.length) {
    const ok = await forceReleaseWorkerLeases(db, id, bots);
    released = ok.length;
  }
  // Drop any leftover ownership keys even if lease already gone
  await db.redis.del(K.workerBots(id), K.workerMeta(id));
  await db.redis.srem(K.workersReg, id);
  await publishWorkerWake(db);
  return { released, fence };
}

export async function listWorkerOwnedBots(
  db: RedisStore,
  workerId: string,
): Promise<string[]> {
  return (await db.redis.smembers(K.workerBots(workerId))) as string[];
}

export async function publishWorkerWake(
  db: RedisStore,
  botId?: string,
): Promise<void> {
  const payload = JSON.stringify({
    botId: botId ?? null,
    at: nowIso(),
  });
  try {
    await db.redis.publish(K.workerWake, payload);
  } catch {
    /* pub/sub optional on some Redis setups */
  }
}

const ENQUEUE_INBOUND_LUA = `
local maxLen = tonumber(ARGV[1])
if redis.call("XLEN", KEYS[1]) >= maxLen then
  return false
end
local job = cjson.decode(ARGV[2])
local peer = tostring(job.botId) .. string.char(31) .. tostring(job.peerId)
job.peerSequence = redis.call("HINCRBY", KEYS[2], peer, 1)
return redis.call("XADD", KEYS[1], "*", "job", cjson.encode(job))
`;

const ACK_INBOUND_LUA = `
local pending = redis.call("XPENDING", KEYS[1], ARGV[1], ARGV[2], ARGV[2], 1)
if #pending == 0 or pending[1][2] ~= ARGV[3] then
  return 0
end
local acked = redis.call("XACK", KEYS[1], ARGV[1], ARGV[2])
redis.call("XDEL", KEYS[1], ARGV[2])
redis.call("HDEL", KEYS[2], ARGV[2])
redis.call("HDEL", KEYS[3], ARGV[2])
if ARGV[4] ~= "" and tonumber(ARGV[5]) then
  local current = tonumber(redis.call("HGET", KEYS[4], ARGV[4]) or "0")
  if tonumber(ARGV[5]) > current then
    redis.call("HSET", KEYS[4], ARGV[4], ARGV[5])
  end
  local issued = tonumber(redis.call("HGET", KEYS[5], ARGV[4]) or "0")
  if tonumber(ARGV[5]) >= issued then
    redis.call("HDEL", KEYS[4], ARGV[4])
    redis.call("HDEL", KEYS[5], ARGV[4])
  end
end
return acked
`;

const DEAD_LETTER_INBOUND_LUA = `
redis.call(
  "XADD", KEYS[2], "MAXLEN", "~", ARGV[6], "*",
  "sourceId", ARGV[2],
  "job", ARGV[3],
  "error", ARGV[4],
  "deliveries", ARGV[5],
  "failedAt", ARGV[7]
)
local acked = redis.call("XACK", KEYS[1], ARGV[1], ARGV[2])
redis.call("XDEL", KEYS[1], ARGV[2])
redis.call("HDEL", KEYS[3], ARGV[2])
redis.call("HDEL", KEYS[4], ARGV[2])
if ARGV[8] ~= "" and tonumber(ARGV[9]) then
  local current = tonumber(redis.call("HGET", KEYS[5], ARGV[8]) or "0")
  if tonumber(ARGV[9]) > current then
    redis.call("HSET", KEYS[5], ARGV[8], ARGV[9])
  end
  local issued = tonumber(redis.call("HGET", KEYS[6], ARGV[8]) or "0")
  if tonumber(ARGV[9]) >= issued then
    redis.call("HDEL", KEYS[5], ARGV[8])
    redis.call("HDEL", KEYS[6], ARGV[8])
  end
end
return acked
`;

const TOUCH_INBOUND_LUA = `
local pending = redis.call("XPENDING", KEYS[1], ARGV[1], ARGV[3], ARGV[3], 1)
if #pending == 0 or pending[1][2] ~= ARGV[2] then
  return 0
end
redis.call("XCLAIM", KEYS[1], ARGV[1], ARGV[2], 0, ARGV[3], "JUSTID")
return 1
`;

const MIGRATE_LEGACY_INBOX_LUA = `
local moved = 0
local limit = tonumber(ARGV[1])
local maxLen = tonumber(ARGV[2])
while moved < limit and redis.call("XLEN", KEYS[2]) < maxLen do
  local raw = redis.call("LPOP", KEYS[1])
  if not raw then break end
  local ok, job = pcall(cjson.decode, raw)
  if ok and job.botId and job.peerId then
    local peer = tostring(job.botId) .. string.char(31) .. tostring(job.peerId)
    job.peerSequence = redis.call("HINCRBY", KEYS[3], peer, 1)
    raw = cjson.encode(job)
  end
  redis.call("XADD", KEYS[2], "*", "job", raw, "migrated", "1")
  moved = moved + 1
end
return moved
`;

const REPLAY_DEAD_LETTER_LUA = `
local entries = redis.call("XRANGE", KEYS[1], ARGV[1], ARGV[1])
if #entries == 0 then return {"not_found"} end
if redis.call("XLEN", KEYS[2]) >= tonumber(ARGV[2]) then
  return {"full"}
end
local fields = entries[1][2]
local raw = nil
for i = 1, #fields, 2 do
  if fields[i] == "job" then raw = fields[i + 1] break end
end
if not raw then return {"invalid"} end
local ok, job = pcall(cjson.decode, raw)
if not ok or not job.botId or not job.peerId then return {"invalid"} end
local peer = tostring(job.botId) .. string.char(31) .. tostring(job.peerId)
job.peerSequence = redis.call("HINCRBY", KEYS[3], peer, 1)
local streamId = redis.call("XADD", KEYS[2], "*", "job", cjson.encode(job))
redis.call("XDEL", KEYS[1], ARGV[1])
return {"ok", streamId}
`;

const PURGE_DEAD_LETTERS_LUA = `
local count = redis.call("XLEN", KEYS[1])
if count > 0 then redis.call("DEL", KEYS[1]) end
return count
`;

type StreamCommandClient = Pick<RedisStore["redis"], "call">;

function inboundPeerField(botId: string, peerId: string): string {
  return `${botId}\u001f${peerId}`;
}

function parseStreamEntries(
  value: unknown,
): Array<{ streamId: string; raw: string }> {
  if (!Array.isArray(value)) return [];
  const out: Array<{ streamId: string; raw: string }> = [];
  for (const entry of value) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
    const fields = entry[1];
    if (!Array.isArray(fields)) continue;
    let raw: string | null = null;
    for (let i = 0; i + 1 < fields.length; i += 2) {
      if (String(fields[i]) === "job") {
        raw = String(fields[i + 1]);
        break;
      }
    }
    if (raw !== null) out.push({ streamId: entry[0], raw });
  }
  return out;
}

async function attachDeliveryCounts<T extends InboundJob>(
  db: RedisStore,
  entries: Array<{ streamId: string; raw: string }>,
): Promise<Array<InboundStreamDelivery<T>>> {
  if (entries.length === 0) return [];
  const pipe = db.redis.pipeline();
  for (const entry of entries) {
    pipe.hincrby(K.inboxAttempts, entry.streamId, 1);
  }
  const counts = await pipe.exec();
  return entries.map((entry, i) => {
    let job: T | null = null;
    try {
      job = JSON.parse(entry.raw) as T;
    } catch {
      /* corrupt payload is returned for dead-lettering */
    }
    const result = counts?.[i]?.[1];
    return {
      streamId: entry.streamId,
      job,
      raw: entry.raw,
      deliveries: Math.max(1, Number(result) || 1),
    };
  });
}

/** Create the shared consumer group once; safe to call from every replica. */
export async function ensureInboundConsumerGroup(
  db: RedisStore,
  group = INBOUND_CONSUMER_GROUP,
): Promise<void> {
  try {
    await db.redis.call(
      "XGROUP",
      "CREATE",
      K.inboxStream,
      group,
      "0",
      "MKSTREAM",
    );
  } catch (err) {
    if (!String(err).includes("BUSYGROUP")) throw err;
  }
}

/** Atomic capacity check + append. ACKed entries are deleted to free capacity. */
export async function enqueueInbound(
  db: RedisStore,
  job: InboundJob,
  maxLen = 50_000,
): Promise<boolean> {
  const id = await db.redis.eval(
    ENQUEUE_INBOUND_LUA,
    2,
    K.inboxStream,
    K.inboxPeerIssued,
    String(Math.max(1, maxLen)),
    JSON.stringify(job),
  );
  return typeof id === "string" && id.length > 0;
}

/**
 * Read new Stream entries for one consumer. Use a dedicated Redis connection
 * when blockMs is non-zero so normal commands are never held behind XREADGROUP.
 */
export async function readInbound(
  db: RedisStore,
  redis: StreamCommandClient,
  consumer: string,
  opts: { group?: string; count?: number; blockMs?: number } = {},
): Promise<InboundStreamDelivery[]> {
  const group = opts.group ?? INBOUND_CONSUMER_GROUP;
  const count = Math.max(1, opts.count ?? 1);
  const blockMs = Math.max(0, opts.blockMs ?? 2_000);
  const response = await redis.call(
    "XREADGROUP",
    "GROUP",
    group,
    consumer,
    "COUNT",
    count,
    ...(blockMs > 0 ? (["BLOCK", blockMs] as const) : []),
    "STREAMS",
    K.inboxStream,
    ">",
  );
  if (!Array.isArray(response) || !Array.isArray(response[0])) return [];
  const entries = parseStreamEntries(response[0][1]);
  return attachDeliveryCounts(db, entries);
}

/** Claim jobs abandoned by a crashed/stalled consumer. Requires Redis 6.2+. */
export async function reclaimInbound(
  db: RedisStore,
  redis: StreamCommandClient,
  consumer: string,
  minIdleMs: number,
  count = 10,
  group = INBOUND_CONSUMER_GROUP,
): Promise<InboundStreamDelivery[]> {
  const response = await redis.call(
    "XAUTOCLAIM",
    K.inboxStream,
    group,
    consumer,
    Math.max(1, minIdleMs),
    "0-0",
    "COUNT",
    Math.max(1, count),
  );
  if (!Array.isArray(response)) return [];
  return attachDeliveryCounts(db, parseStreamEntries(response[1]));
}

/** ACK and delete are one Lua transaction, including retry metadata cleanup. */
export async function ackInbound(
  db: RedisStore,
  delivery: Pick<InboundStreamDelivery, "streamId" | "job">,
  consumer: string,
  group = INBOUND_CONSUMER_GROUP,
): Promise<boolean> {
  const peer = delivery.job
    ? inboundPeerField(delivery.job.botId, delivery.job.peerId)
    : "";
  const sequence = delivery.job?.peerSequence;
  const acked = await db.redis.eval(
    ACK_INBOUND_LUA,
    5,
    K.inboxStream,
    K.inboxAttempts,
    K.inboxErrors,
    K.inboxPeerCompleted,
    K.inboxPeerIssued,
    group,
    delivery.streamId,
    consumer,
    peer,
    sequence === undefined ? "" : String(sequence),
  );
  return Number(acked) === 1;
}

export async function recordInboundFailure(
  db: RedisStore,
  streamId: string,
  error: string,
): Promise<void> {
  await db.redis.hset(K.inboxErrors, streamId, error.slice(0, 1_000));
}

/**
 * Refresh one pending entry's idle clock only while `consumer` still owns it.
 * XPENDING + XCLAIM execute in one script, so a stale worker cannot steal an
 * entry back from the consumer that already recovered it.
 */
export async function touchInbound(
  db: RedisStore,
  consumer: string,
  streamId: string,
  group = INBOUND_CONSUMER_GROUP,
): Promise<boolean> {
  return (
    Number(
      await db.redis.eval(
        TOUCH_INBOUND_LUA,
        1,
        K.inboxStream,
        group,
        consumer,
        streamId,
      ),
    ) === 1
  );
}

/** Move a poison entry to a bounded DLQ, then ACK/delete it atomically. */
export async function deadLetterInbound(
  db: RedisStore,
  delivery: InboundStreamDelivery,
  error: string,
  maxLen = 5_000,
  group = INBOUND_CONSUMER_GROUP,
): Promise<boolean> {
  const acked = await db.redis.eval(
    DEAD_LETTER_INBOUND_LUA,
    6,
    K.inboxStream,
    K.inboxDeadLetter,
    K.inboxAttempts,
    K.inboxErrors,
    K.inboxPeerCompleted,
    K.inboxPeerIssued,
    group,
    delivery.streamId,
    delivery.raw,
    error.slice(0, 1_000),
    String(delivery.deliveries),
    String(Math.max(1, maxLen)),
    nowIso(),
    delivery.job
      ? inboundPeerField(delivery.job.botId, delivery.job.peerId)
      : "",
    delivery.job?.peerSequence === undefined
      ? ""
      : String(delivery.job.peerSequence),
  );
  return Number(acked) === 1;
}

function streamFields(fields: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(fields)) return out;
  for (let i = 0; i + 1 < fields.length; i += 2) {
    out[String(fields[i])] = String(fields[i + 1]);
  }
  return out;
}

/** Newest-first DLQ page. Pass the previous nextCursor to continue. */
export async function listInboundDeadLetters(
  db: RedisStore,
  opts: { limit?: number; cursor?: string } = {},
): Promise<{ items: InboundDeadLetter[]; nextCursor: string | null }> {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const end = opts.cursor ? `(${opts.cursor}` : "+";
  const rows = await db.redis.xrevrange(
    K.inboxDeadLetter,
    end,
    "-",
    "COUNT",
    limit,
  );
  const items = rows.map(([id, rawFields]) => {
    const fields = streamFields(rawFields);
    let job: InboundJob | null = null;
    try {
      job = JSON.parse(fields.job ?? "") as InboundJob;
    } catch {
      /* surface a null job so the admin can delete the corrupt entry */
    }
    return {
      id,
      sourceId: fields.sourceId ?? "",
      job,
      error: fields.error ?? "",
      deliveries: Math.max(0, Number(fields.deliveries) || 0),
      failedAt: fields.failedAt ?? "",
    };
  });
  return {
    items,
    nextCursor: rows.length === limit ? rows.at(-1)?.[0] ?? null : null,
  };
}

/** Atomically append the original job with a fresh peer sequence and remove DLQ. */
export async function replayInboundDeadLetter(
  db: RedisStore,
  deadLetterId: string,
  maxLen = 50_000,
): Promise<ReplayInboundDeadLetterResult> {
  const response = await db.redis.eval(
    REPLAY_DEAD_LETTER_LUA,
    3,
    K.inboxDeadLetter,
    K.inboxStream,
    K.inboxPeerIssued,
    deadLetterId,
    String(Math.max(1, maxLen)),
  );
  const parts = Array.isArray(response) ? response.map(String) : [];
  if (parts[0] === "ok" && parts[1]) {
    return { ok: true, streamId: parts[1] };
  }
  const reason = parts[0];
  return {
    ok: false,
    reason:
      reason === "full" || reason === "invalid" ? reason : "not_found",
  };
}

export async function deleteInboundDeadLetters(
  db: RedisStore,
  ids?: string[],
): Promise<number> {
  const unique = [...new Set((ids ?? []).map((id) => id.trim()).filter(Boolean))];
  if (ids && unique.length === 0) return 0;
  if (!ids) {
    return Number(
      await db.redis.eval(PURGE_DEAD_LETTERS_LUA, 1, K.inboxDeadLetter),
    );
  }
  return db.redis.xdel(K.inboxDeadLetter, ...unique);
}

/**
 * Mark every Pending entry owned by one shutting-down consumer old enough for
 * immediate XAUTOCLAIM. Ownership stays unchanged until a healthy node claims.
 */
export async function releaseInboundConsumer(
  db: RedisStore,
  consumer: string,
  reclaimIdleMs: number,
  group = INBOUND_CONSUMER_GROUP,
): Promise<number> {
  let pending: unknown;
  try {
    pending = await db.redis.call(
      "XPENDING",
      K.inboxStream,
      group,
      "-",
      "+",
      10_000,
      consumer,
    );
  } catch (err) {
    if (String(err).includes("NOGROUP")) return 0;
    throw err;
  }
  const ids = Array.isArray(pending)
    ? pending
        .map((entry) => (Array.isArray(entry) ? String(entry[0] ?? "") : ""))
        .filter(Boolean)
    : [];
  if (ids.length === 0) return 0;
  const claimed = await db.redis.call(
    "XCLAIM",
    K.inboxStream,
    group,
    consumer,
    0,
    ...ids,
    "IDLE",
    Math.max(1, reclaimIdleMs),
    "JUSTID",
  );
  return Array.isArray(claimed) ? claimed.length : 0;
}

/** Remove idle consumer records only after their PEL has been fully drained. */
export async function gcInboundConsumers(
  db: RedisStore,
  keepConsumer: string,
  minIdleMs: number,
  group = INBOUND_CONSUMER_GROUP,
): Promise<string[]> {
  let response: unknown;
  try {
    response = await db.redis.call(
      "XINFO",
      "CONSUMERS",
      K.inboxStream,
      group,
    );
  } catch (err) {
    if (String(err).includes("NOGROUP")) return [];
    throw err;
  }
  if (!Array.isArray(response)) return [];
  const removed: string[] = [];
  for (const raw of response) {
    const fields = streamFields(raw);
    const name = fields.name ?? "";
    if (
      !name ||
      name === keepConsumer ||
      Number(fields.pending) !== 0 ||
      Number(fields.idle) < Math.max(1, minIdleMs)
    ) {
      continue;
    }
    const dropped = await db.redis.call(
      "XGROUP",
      "DELCONSUMER",
      K.inboxStream,
      group,
      name,
    );
    if (Number(dropped) === 0) removed.push(name);
  }
  return removed;
}

/** Atomically drain a bounded batch from the old LIST into the Stream. */
export async function migrateLegacyInbound(
  db: RedisStore,
  maxLen = 50_000,
  batch = 500,
): Promise<number> {
  return Number(
    await db.redis.eval(
      MIGRATE_LEGACY_INBOX_LUA,
      3,
      K.inbox,
      K.inboxStream,
      K.inboxPeerIssued,
      String(Math.max(1, batch)),
      String(Math.max(1, maxLen)),
    ),
  );
}

/** Outstanding entries include both unclaimed and pending work. */
export async function inboxDepth(db: RedisStore): Promise<number> {
  return db.redis.xlen(K.inboxStream);
}

export async function inboundPeerCompleted(
  db: RedisStore,
  botId: string,
  peerId: string,
): Promise<number> {
  return Math.max(
    0,
    Number(
      await db.redis.hget(K.inboxPeerCompleted, inboundPeerField(botId, peerId)),
    ) || 0,
  );
}

/** Compatibility shim: requeue is now a fresh durable Stream entry. */
export async function requeueInbound(
  db: RedisStore,
  job: InboundJob,
): Promise<void> {
  const queued = await enqueueInbound(db, job, Number.MAX_SAFE_INTEGER);
  if (!queued) throw new Error("failed to requeue inbound job");
}
