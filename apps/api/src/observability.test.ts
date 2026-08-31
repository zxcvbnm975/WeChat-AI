import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { FastifyRequest } from "fastify";
import type { Db } from "@wechat-ai/db";
import { loadConfig } from "./config.js";
import { MetricRegistry, Observability } from "./observability.js";
import type { RuntimeConfigManager, RuntimeSettingsFleetView } from "./runtime-config.js";
import type { BotWorkerManager, WorkerRuntimeStats } from "./worker.js";

function workerStats(patch: Partial<WorkerRuntimeStats> = {}): WorkerRuntimeStats {
  return {
    workerId: "test-worker",
    startedAt: new Date(0).toISOString(),
    running: true,
    leasedLocal: 1,
    leasedFleet: 1,
    pollable: 1,
    maxBots: 10,
    atCapacity: false,
    inboxDepth: 0,
    inboxClaimedLocal: 0,
    inboxMaxLen: 100,
    inboxDeadLetterDepth: 0,
    inboxPeak: 0,
    inboxDropped: 0,
    jobsProcessed: 4,
    jobsFailed: 0,
    replyConcurrency: 2,
    peerChainsActive: 0,
    clients: 1,
    leaseTtlSec: 45,
    leaseRenewSec: 15,
    capacityHits: 0,
    lastAtCapacityAt: null,
    lastInboxDropAt: null,
    startError: null,
    scope: "local",
    ...patch,
  };
}

function syncedFleet(): RuntimeSettingsFleetView {
  return {
    nodes: [
      {
        id: "api-1",
        hostname: "host",
        pid: 1,
        startedAt: new Date(0).toISOString(),
        updatedAt: new Date().toISOString(),
        loadedAt: new Date().toISOString(),
        loadedRevision: 3,
        documentDigest: "abcd",
        effectiveDigest: "efgh",
        pendingRestart: false,
        status: "synced",
      },
    ],
    summary: {
      total: 1,
      synced: 1,
      restartRequired: 0,
      lagging: 0,
      mismatch: 0,
      loadFailed: 0,
    },
  };
}

function makeObservability(input: {
  stats?: Partial<WorkerRuntimeStats>;
  redisOk?: boolean;
  env?: Record<string, string>;
} = {}): Observability {
  const cfg = loadConfig({
    REDIS_URL: "redis://127.0.0.1:6379",
    METRICS_ENABLED: "true",
    METRICS_TOKEN: "test-metrics-token-long",
    WORKER_ENABLED: "true",
    ...input.env,
  } as NodeJS.ProcessEnv);
  const db = {
    ping: async () => {
      if (input.redisOk === false) throw new Error("redis down");
      return "PONG";
    },
  } as unknown as Db;
  const worker = {
    getStats: async () => workerStats(input.stats),
  } as unknown as BotWorkerManager;
  const fleet = syncedFleet();
  const settings = {
    fleet: async () => fleet,
    view: () => ({ revision: 3, digest: "abcd" }),
  } as unknown as RuntimeConfigManager;
  return new Observability({ db, cfg, worker, settings, log: () => {} });
}

describe("MetricRegistry", () => {
  it("renders valid Prometheus counters, gauges, histograms and a final newline", () => {
    const metrics = new MetricRegistry();
    metrics.inc("demo_total", "Demo counter", { result: 'ok"yes' }, 2);
    metrics.set("demo_gauge", "Demo gauge", {}, 3);
    metrics.observe("demo_seconds", "Demo histogram", { route: "/x" }, 0.2, [0.1, 0.5]);
    const text = metrics.renderPrometheus();
    assert.match(text, /# TYPE demo_total counter/);
    assert.match(text, /demo_total\{result="ok\\"yes"\} 2/);
    assert.match(text, /demo_seconds_bucket\{le="0.5",route="\/x"\} 1/);
    assert.match(text, /demo_seconds_bucket\{le="\+Inf",route="\/x"\} 1/);
    assert.ok(text.endsWith("\n"));
  });

  it("builds OTLP JSON metric data without leaking Prometheus syntax", () => {
    const metrics = new MetricRegistry();
    metrics.setCounter("jobs_total", "Jobs", { node: "a" }, 5);
    const rows = metrics.otlpMetrics("1000", "2000") as Array<Record<string, unknown>>;
    const sum = rows[0]!.sum as { aggregationTemporality: number; isMonotonic: boolean };
    assert.equal(sum.aggregationTemporality, 2);
    assert.equal(sum.isMonotonic, true);
  });
});

describe("Observability", () => {
  it("keeps liveness/readiness separate from non-critical degradation", async () => {
    const obs = makeObservability({
      stats: { inboxDepth: 90, inboxDeadLetterDepth: 2 },
    });
    const snapshot = await obs.collect(true);
    assert.equal(snapshot.ready, true);
    assert.equal(snapshot.degraded, true);
    assert.ok(snapshot.alerts.some((alert) => alert.id === "inbox_backlog"));
    assert.ok(snapshot.alerts.some((alert) => alert.id === "dead_letters"));
  });

  it("marks Redis failure as not ready and critical", async () => {
    const snapshot = await makeObservability({ redisOk: false }).collect(true);
    assert.equal(snapshot.ready, false);
    assert.ok(snapshot.alerts.some((alert) => alert.id === "redis_down" && alert.severity === "critical"));
  });

  it("requires a constant-time bearer token for the metrics endpoint", () => {
    const obs = makeObservability();
    assert.equal(obs.metricsAuthorized(undefined), false);
    assert.equal(obs.metricsAuthorized("Bearer wrong"), false);
    assert.equal(obs.metricsAuthorized("Bearer test-metrics-token-long"), true);
  });

  it("records bounded route templates rather than actual URL identifiers", async () => {
    const obs = makeObservability();
    const req = {
      method: "GET",
      headers: {},
      routeOptions: { url: "/api/v1/bots/:id" },
      url: "/api/v1/bots/secret-user-id?token=secret",
    } as unknown as FastifyRequest;
    const traceparent = obs.onRequest(req);
    assert.match(traceparent, /^00-[a-f0-9]{32}-[a-f0-9]{16}-0[01]$/);
    obs.onResponse(req, 200, 25);
    const text = await obs.renderPrometheus();
    assert.match(text, /route="\/api\/v1\/bots\/:id"/);
    assert.doesNotMatch(text, /secret-user-id|token=secret/);
  });

  it("continues an upstream sampled W3C trace", () => {
    const obs = makeObservability({ env: { OTEL_TRACES_SAMPLER_ARG: "0" } });
    const req = {
      method: "GET",
      headers: {
        traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
      },
      routeOptions: { url: "/health" },
    } as unknown as FastifyRequest;
    assert.match(
      obs.onRequest(req),
      /^00-0123456789abcdef0123456789abcdef-[a-f0-9]{16}-01$/,
    );
  });

  it("exports bounded distributed rate-limit decisions", async () => {
    const obs = makeObservability();
    obs.recordRateLimit({
      scope: "auth_password_login",
      result: "limited",
      source: "redis",
    });
    const text = await obs.renderPrometheus();
    assert.match(
      text,
      /wechat_ai_rate_limit_decisions_total\{result="limited",scope="auth_password_login",source="redis"\} 1/,
    );
  });
});
