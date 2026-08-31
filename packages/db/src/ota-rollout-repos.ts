import type { RedisStore } from "./client.js";
import { K } from "./keys.js";

export type OtaRolloutPhase =
  | "canary"
  | "rolling"
  | "completed"
  | "rolling_back"
  | "rolled_back"
  | "failed"
  | "cancelled";

export type OtaRolloutNodePhase =
  | "waiting"
  | "queued"
  | "updating"
  | "verifying"
  | "healthy"
  | "failed"
  | "skipped"
  | "rollback_queued"
  | "rolling_back"
  | "rolled_back"
  | "rollback_failed";

export interface OtaRolloutNode {
  workerId: string;
  originalWorkerId?: string;
  hostname?: string | null;
  label?: string | null;
  region?: string | null;
  fromVersion: string | null;
  batch: number;
  phase: OtaRolloutNodePhase;
  updatedAt: string;
  queuedAt?: string | null;
  healthySince?: string | null;
  error?: string | null;
}

export interface OtaRollout {
  id: string;
  version: string;
  rollbackVersion: string | null;
  phase: OtaRolloutPhase;
  createdAt: string;
  createdBy?: string | null;
  createdByUsername?: string | null;
  updatedAt: string;
  completedAt?: string | null;
  currentBatch: number;
  canaryCount: number;
  batchSize: number;
  bakeSeconds: number;
  nodeTimeoutSeconds: number;
  autoRollback: boolean;
  failureReason?: string | null;
  nodes: OtaRolloutNode[];
}

export const OTA_ROLLOUT_HISTORY = 50;

export function isOtaRolloutTerminal(phase: OtaRolloutPhase): boolean {
  return ["completed", "rolled_back", "failed", "cancelled"].includes(phase);
}

export async function getOtaRollout(
  db: RedisStore,
  id: string,
): Promise<OtaRollout | null> {
  const clean = id.trim();
  return clean ? db.getJson<OtaRollout>(K.otaRollout(clean)) : null;
}

export async function getActiveOtaRollout(
  db: RedisStore,
): Promise<OtaRollout | null> {
  const id = await db.redis.get(K.otaRolloutActive);
  if (!id) return null;
  const rollout = await getOtaRollout(db, id);
  if (!rollout || isOtaRolloutTerminal(rollout.phase)) return null;
  return rollout;
}

export async function saveOtaRollout(
  db: RedisStore,
  rollout: OtaRollout,
): Promise<void> {
  rollout.updatedAt = new Date().toISOString();
  const next = { ...rollout };
  const pipe = db.redis.pipeline();
  pipe.set(K.otaRollout(next.id), JSON.stringify(next));
  pipe.zadd(K.otaRolloutHistory, Date.parse(next.createdAt) || Date.now(), next.id);
  if (isOtaRolloutTerminal(next.phase)) {
    // The coordinator lock serializes writers, so a guarded pointer read is enough.
    const active = await db.redis.get(K.otaRolloutActive);
    if (active === next.id) pipe.del(K.otaRolloutActive);
  } else {
    pipe.set(K.otaRolloutActive, next.id);
  }
  await pipe.exec();
  const card = await db.redis.zcard(K.otaRolloutHistory);
  if (card > OTA_ROLLOUT_HISTORY) {
    await db.redis.zremrangebyrank(
      K.otaRolloutHistory,
      0,
      card - OTA_ROLLOUT_HISTORY - 1,
    );
  }
}

export async function listOtaRollouts(
  db: RedisStore,
  limit = 20,
): Promise<OtaRollout[]> {
  const ids = (await db.redis.zrevrange(
    K.otaRolloutHistory,
    0,
    Math.max(0, Math.min(100, limit) - 1),
  )) as string[];
  if (!ids.length) return [];
  const rows = await db.mgetJson<OtaRollout>(ids.map((id) => K.otaRollout(id)));
  return rows.filter((row): row is OtaRollout => Boolean(row));
}

export function otaRolloutSummary(rollout: OtaRollout | null) {
  if (!rollout) return null;
  const count = (phase: OtaRolloutNodePhase) =>
    rollout.nodes.filter((node) => node.phase === phase).length;
  return {
    id: rollout.id,
    version: rollout.version,
    rollbackVersion: rollout.rollbackVersion,
    phase: rollout.phase,
    currentBatch: rollout.currentBatch,
    total: rollout.nodes.length,
    healthy: count("healthy"),
    failed: count("failed") + count("rollback_failed"),
    rolledBack: count("rolled_back"),
    waiting: count("waiting"),
    bakeSeconds: rollout.bakeSeconds,
    autoRollback: rollout.autoRollback,
    failureReason: rollout.failureReason ?? null,
    createdAt: rollout.createdAt,
    updatedAt: rollout.updatedAt,
    completedAt: rollout.completedAt ?? null,
  };
}
