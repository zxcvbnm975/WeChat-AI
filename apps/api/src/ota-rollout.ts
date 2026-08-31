import { createHash, randomUUID } from "node:crypto";
import {
  K,
  createOwnerToken,
  enqueueWorkerUpdate,
  getActiveOtaRollout,
  getOtaRollout,
  getReleaseMeta,
  getWorkerUpdateStatuses,
  isOtaRolloutTerminal,
  listOtaRollouts,
  listReleaseVersions,
  otaRolloutSummary,
  publishWorkerWake,
  releaseOwnedLock,
  saveOtaRollout,
  tryAcquireOwnedLock,
  type Db,
  type FleetNodeView,
  type OtaRollout,
  type OtaRolloutNode,
} from "@wechat-ai/db";
import type { BotWorkerManager } from "./worker.js";

export class OtaRolloutBusyError extends Error {
  constructor(message = "ota_rollout_busy") {
    super(message);
    this.name = "OtaRolloutBusyError";
  }
}

export interface CreateOtaRolloutInput {
  version: string;
  rollbackVersion?: string | null;
  canaryCount?: number;
  batchSize?: number;
  bakeSeconds?: number;
  nodeTimeoutSeconds?: number;
  autoRollback?: boolean;
  force?: boolean;
  actorId?: string | null;
  actorUsername?: string | null;
}

interface OtaRolloutDefaults {
  canaryCount: number;
  batchSize: number;
  bakeSeconds: number;
  nodeTimeoutSeconds: number;
}

function stableNodeHash(node: Pick<FleetNodeView, "id" | "region">): string {
  return createHash("sha256")
    .update(`${node.region || "default"}\0${node.id}`)
    .digest("hex");
}

/** Deterministic canaries, round-robin across regions before filling repeats. */
export function selectOtaCanaryIds(
  nodes: Array<Pick<FleetNodeView, "id" | "region">>,
  count: number,
): string[] {
  const wanted = Math.max(0, Math.min(nodes.length, Math.floor(count)));
  const groups = new Map<string, Array<Pick<FleetNodeView, "id" | "region">>>();
  for (const node of nodes) {
    const key = node.region?.trim() || "default";
    const list = groups.get(key) ?? [];
    list.push(node);
    groups.set(key, list);
  }
  const regions = [...groups.keys()].sort();
  for (const list of groups.values()) {
    list.sort((a, b) => stableNodeHash(a).localeCompare(stableNodeHash(b)));
  }
  const out: string[] = [];
  while (out.length < wanted) {
    let advanced = false;
    for (const region of regions) {
      const node = groups.get(region)?.shift();
      if (!node) continue;
      out.push(node.id);
      advanced = true;
      if (out.length >= wanted) break;
    }
    if (!advanced) break;
  }
  return out;
}

export class OtaRolloutManager {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: Db,
    private readonly worker: BotWorkerManager,
    private readonly defaults: OtaRolloutDefaults,
    private readonly log: (message: string) => void = console.log,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch((err) => {
      this.log(`[ota-rollout] tick failed: ${err instanceof Error ? err.message : String(err)}`);
    }), 5_000);
    this.timer.unref?.();
    void this.tick().catch(() => undefined);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  getCurrent(): Promise<OtaRollout | null> {
    return getActiveOtaRollout(this.db);
  }

  list(limit = 20): Promise<OtaRollout[]> {
    return listOtaRollouts(this.db, limit);
  }

  async create(input: CreateOtaRolloutInput): Promise<OtaRollout> {
    return this.withLock(async () => {
      const active = await getActiveOtaRollout(this.db);
      if (active) throw new OtaRolloutBusyError(`ota_rollout_active:${active.id}`);
      const release = await getReleaseMeta(this.db, input.version.trim());
      if (!release) throw new Error("release_not_found");
      const fleet = await this.worker.listFleetNodes();
      const targets = fleet.filter(
        (node) =>
          node.online &&
          !node.fenced &&
          (input.force || (node.version || "") !== release.version),
      );
      if (!targets.length) throw new Error("no_outdated_online_nodes");

      const autoRollback = input.autoRollback !== false;
      const rollbackVersion = await this.resolveRollbackVersion(
        release.version,
        input.rollbackVersion,
        targets,
      );
      if (autoRollback && !rollbackVersion) {
        throw new Error("ota_rollback_release_not_found");
      }

      const now = new Date().toISOString();
      const canaryCount = Math.max(
        1,
        Math.min(targets.length, Math.floor(input.canaryCount ?? this.defaults.canaryCount)),
      );
      const batchSize = Math.max(1, Math.floor(input.batchSize ?? this.defaults.batchSize));
      const canaryIds = new Set(selectOtaCanaryIds(targets, canaryCount));
      const canaries = targets.filter((node) => canaryIds.has(node.id));
      const rest = targets
        .filter((node) => !canaryIds.has(node.id))
        .sort((a, b) => stableNodeHash(a).localeCompare(stableNodeHash(b)));
      const ordered = [...canaries, ...rest];
      const nodes: OtaRolloutNode[] = ordered.map((node, index) => ({
        workerId: node.id,
        originalWorkerId: node.id,
        hostname: node.hostname,
        label: node.label ?? null,
        region: node.region ?? null,
        fromVersion: node.version ?? null,
        batch: index < canaryCount ? 0 : 1 + Math.floor((index - canaryCount) / batchSize),
        phase: index < canaryCount ? "queued" : "waiting",
        queuedAt: index < canaryCount ? now : null,
        updatedAt: now,
        error: null,
      }));
      const rollout: OtaRollout = {
        id: `ota_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
        version: release.version,
        rollbackVersion,
        phase: "canary",
        createdAt: now,
        createdBy: input.actorId ?? null,
        createdByUsername: input.actorUsername ?? null,
        updatedAt: now,
        completedAt: null,
        currentBatch: 0,
        canaryCount,
        batchSize,
        bakeSeconds: Math.max(5, Math.floor(input.bakeSeconds ?? this.defaults.bakeSeconds)),
        nodeTimeoutSeconds: Math.max(
          60,
          Math.floor(input.nodeTimeoutSeconds ?? this.defaults.nodeTimeoutSeconds),
        ),
        autoRollback,
        failureReason: null,
        nodes,
      };
      await saveOtaRollout(this.db, rollout);
      await this.enqueueBatch(rollout, 0);
      await saveOtaRollout(this.db, rollout);
      await publishWorkerWake(this.db).catch(() => undefined);
      this.log(
        `[ota-rollout] ${rollout.id} canary ${canaryCount}/${nodes.length} → ${rollout.version}`,
      );
      return rollout;
    });
  }

  async abort(id: string, rollback = true): Promise<OtaRollout> {
    return this.withLock(async () => {
      const rollout = await getOtaRollout(this.db, id);
      if (!rollout) throw new Error("ota_rollout_not_found");
      if (isOtaRolloutTerminal(rollout.phase)) return rollout;
      if (rollback && rollout.rollbackVersion) {
        await this.beginRollback(rollout, "aborted_by_admin", true);
      } else {
        const now = new Date().toISOString();
        rollout.phase = "cancelled";
        rollout.failureReason = "aborted_by_admin";
        rollout.completedAt = now;
        for (const node of rollout.nodes) {
          if (node.phase === "waiting") node.phase = "skipped";
          node.updatedAt = now;
        }
      }
      await saveOtaRollout(this.db, rollout);
      return rollout;
    });
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const token = createOwnerToken("ota-rollout");
    if (!(await tryAcquireOwnedLock(this.db, K.otaRolloutLock, token, 30))) {
      throw new OtaRolloutBusyError();
    }
    try {
      return await fn();
    } finally {
      await releaseOwnedLock(this.db, K.otaRolloutLock, token).catch(() => false);
    }
  }

  private async resolveRollbackVersion(
    target: string,
    requested: string | null | undefined,
    nodes: FleetNodeView[],
  ): Promise<string | null> {
    const exact = requested?.trim();
    if (exact) {
      if (exact === target || !(await getReleaseMeta(this.db, exact))) {
        throw new Error("ota_rollback_release_not_found");
      }
      return exact;
    }
    const counts = new Map<string, number>();
    for (const node of nodes) {
      const version = node.version?.trim();
      if (version && version !== target) counts.set(version, (counts.get(version) ?? 0) + 1);
    }
    const deployed = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    for (const [version] of deployed) {
      if (await getReleaseMeta(this.db, version)) return version;
    }
    const versions = await listReleaseVersions(this.db, 20);
    return versions.find((row) => row.version !== target)?.version ?? null;
  }

  private async enqueueBatch(rollout: OtaRollout, batch: number): Promise<void> {
    const now = new Date().toISOString();
    for (const node of rollout.nodes.filter((item) => item.batch === batch)) {
      try {
        await enqueueWorkerUpdate(this.db, node.workerId, {
          version: rollout.version,
          requestedAt: now,
          requestedBy: rollout.createdBy ?? null,
          requestedByUsername: rollout.createdByUsername ?? null,
          rolloutId: rollout.id,
        });
        node.phase = "queued";
        node.queuedAt = now;
        node.updatedAt = now;
        node.error = null;
      } catch (err) {
        node.phase = "failed";
        node.updatedAt = now;
        node.error = err instanceof Error ? err.message : String(err);
      }
    }
  }

  private async beginRollback(
    rollout: OtaRollout,
    reason: string,
    force = false,
  ): Promise<void> {
    const now = new Date().toISOString();
    rollout.failureReason = reason;
    if ((!rollout.autoRollback && !force) || !rollout.rollbackVersion) {
      rollout.phase = "failed";
      rollout.completedAt = now;
      return;
    }
    rollout.phase = "rolling_back";
    for (const node of rollout.nodes) {
      if (node.phase === "waiting") {
        node.phase = "skipped";
        node.updatedAt = now;
        continue;
      }
      if (node.phase === "skipped" || node.phase === "rolled_back") continue;
      try {
        await enqueueWorkerUpdate(this.db, node.workerId, {
          version: rollout.rollbackVersion,
          requestedAt: now,
          requestedBy: rollout.createdBy ?? null,
          requestedByUsername: rollout.createdByUsername ?? null,
          rolloutId: rollout.id,
          rollback: true,
        });
        node.phase = "rollback_queued";
        node.queuedAt = now;
        node.updatedAt = now;
      } catch (err) {
        node.phase = "rollback_failed";
        node.error = err instanceof Error ? err.message : String(err);
        node.updatedAt = now;
      }
    }
    await publishWorkerWake(this.db).catch(() => undefined);
    this.log(`[ota-rollout] ${rollout.id} rollback → ${rollout.rollbackVersion}: ${reason}`);
  }

  private async tick(): Promise<void> {
    await this.withLock(async () => {
      const rollout = await getActiveOtaRollout(this.db);
      if (!rollout) return;
      const [fleet, statusMap] = await Promise.all([
        this.worker.listFleetNodes(),
        getWorkerUpdateStatuses(
          this.db,
          [...new Set(rollout.nodes.flatMap((node) => [
            node.workerId,
            node.originalWorkerId || node.workerId,
          ]))],
        ),
      ]);
      const fleetMap = new Map(fleet.map((node) => [node.id, node]));
      const claimedWorkerIds = new Set(rollout.nodes.map((node) => node.workerId));
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();

      if (rollout.phase === "rolling_back") {
        for (const node of rollout.nodes) {
          if (!["rollback_queued", "rolling_back"].includes(node.phase)) continue;
          const fleetNode = this.resolveFleetNode(
            node,
            fleet,
            fleetMap,
            claimedWorkerIds,
          );
          const status =
            statusMap.get(node.workerId) ??
            statusMap.get(node.originalWorkerId || node.workerId);
          if (fleetNode?.online && fleetNode.version === rollout.rollbackVersion) {
            node.phase = "rolled_back";
            node.error = null;
            node.updatedAt = now;
            continue;
          }
          if (status?.version === rollout.rollbackVersion && status.phase === "failed") {
            node.phase = "rollback_failed";
            node.error = status.error || "rollback_failed";
            node.updatedAt = now;
            continue;
          }
          node.phase = "rolling_back";
          const queuedMs = Date.parse(node.queuedAt || rollout.updatedAt);
          if (nowMs - queuedMs > rollout.nodeTimeoutSeconds * 1000) {
            node.phase = "rollback_failed";
            node.error = "rollback_timeout";
            node.updatedAt = now;
          } else if (
            fleetNode?.online &&
            fleetNode.version === rollout.version &&
            (!status || status.version !== rollout.rollbackVersion || status.phase === "done")
          ) {
            // The target apply may have cleared a rollback job queued while it
            // was still in flight. Re-enqueue once the target heartbeat is back.
            await enqueueWorkerUpdate(this.db, node.workerId, {
              version: rollout.rollbackVersion!,
              requestedAt: now,
              rolloutId: rollout.id,
              rollback: true,
            }).catch(() => undefined);
          }
        }
        const active = rollout.nodes.some((node) =>
          ["rollback_queued", "rolling_back"].includes(node.phase),
        );
        if (!active) {
          const failed = rollout.nodes.some((node) => node.phase === "rollback_failed");
          rollout.phase = failed ? "failed" : "rolled_back";
          rollout.completedAt = now;
        }
        await saveOtaRollout(this.db, rollout);
        return;
      }

      const current = rollout.nodes.filter((node) => node.batch === rollout.currentBatch);
      for (const node of current) {
        if (["healthy", "failed"].includes(node.phase)) continue;
        const fleetNode = this.resolveFleetNode(
          node,
          fleet,
          fleetMap,
          claimedWorkerIds,
        );
        const status =
          statusMap.get(node.workerId) ??
          statusMap.get(node.originalWorkerId || node.workerId);
        if (status?.version === rollout.version && status.phase === "failed") {
          node.phase = "failed";
          node.error = status.error || "update_failed";
          node.updatedAt = now;
          continue;
        }
        if (
          fleetNode?.online &&
          fleetNode.version === rollout.version &&
          ((status?.version === rollout.version && status.phase === "done") ||
            node.workerId !== (node.originalWorkerId || node.workerId))
        ) {
          if (!node.healthySince) node.healthySince = now;
          const healthyMs = Date.parse(node.healthySince);
          node.phase = nowMs - healthyMs >= rollout.bakeSeconds * 1000 ? "healthy" : "verifying";
          node.error = null;
          node.updatedAt = now;
          continue;
        }
        if (
          node.phase === "queued" &&
          (!status || status.version !== rollout.version)
        ) {
          // Covers an API crash after durable rollout creation but before the
          // first job write. Re-enqueue is idempotent and keeps the same timeout.
          await enqueueWorkerUpdate(this.db, node.workerId, {
            version: rollout.version,
            requestedAt: node.queuedAt || now,
            rolloutId: rollout.id,
          }).catch(() => undefined);
        }
        node.phase = status?.version === rollout.version ? "updating" : node.phase;
        const queuedMs = Date.parse(node.queuedAt || rollout.updatedAt);
        if (nowMs - queuedMs > rollout.nodeTimeoutSeconds * 1000) {
          node.phase = "failed";
          node.error = "update_timeout";
          node.updatedAt = now;
        }
      }

      const failedNode = current.find((node) => node.phase === "failed");
      if (failedNode) {
        await this.beginRollback(
          rollout,
          `${failedNode.workerId}:${failedNode.error || "update_failed"}`,
        );
        await saveOtaRollout(this.db, rollout);
        return;
      }
      if (current.length && current.every((node) => node.phase === "healthy")) {
        const nextBatch = rollout.currentBatch + 1;
        if (rollout.nodes.some((node) => node.batch === nextBatch)) {
          rollout.currentBatch = nextBatch;
          rollout.phase = "rolling";
          await this.enqueueBatch(rollout, nextBatch);
          await publishWorkerWake(this.db).catch(() => undefined);
          this.log(`[ota-rollout] ${rollout.id} advancing to batch ${nextBatch}`);
        } else {
          rollout.phase = "completed";
          rollout.completedAt = now;
          this.log(`[ota-rollout] ${rollout.id} completed → ${rollout.version}`);
        }
      }
      await saveOtaRollout(this.db, rollout);
    }).catch((err) => {
      if (!(err instanceof OtaRolloutBusyError)) throw err;
    });
  }

  /**
   * Default legacy worker ids contain pid/random data and change on restart.
   * Rebind a rollout row to the only fresh heartbeat from the same host/labels.
   * A fixed WORKER_ID remains the recommended unambiguous production setup.
   */
  private resolveFleetNode(
    node: OtaRolloutNode,
    fleet: FleetNodeView[],
    byId: Map<string, FleetNodeView>,
    claimedIds: Set<string>,
  ): FleetNodeView | undefined {
    const exact = byId.get(node.workerId);
    if (exact?.online) return exact;
    if (!node.hostname) return exact;
    const candidates = fleet.filter(
      (candidate) =>
        candidate.online &&
        candidate.id !== node.workerId &&
        !claimedIds.has(candidate.id) &&
        candidate.hostname === node.hostname &&
        (node.label == null || (candidate.label ?? null) === node.label) &&
        (node.region == null || (candidate.region ?? null) === node.region),
    );
    if (candidates.length !== 1) return exact;
    const replacement = candidates[0]!;
    claimedIds.delete(node.workerId);
    node.workerId = replacement.id;
    claimedIds.add(replacement.id);
    node.updatedAt = new Date().toISOString();
    this.log(
      `[ota-rollout] rebound ${node.originalWorkerId || "node"} → ${replacement.id} after restart`,
    );
    return replacement;
  }
}

export { otaRolloutSummary };
