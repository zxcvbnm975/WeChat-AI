import { randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { probeToolsHealth } from "@wechat-ai/llm";
import type { Db, RedisCommandHook } from "@wechat-ai/db";
import type { ActivityBus } from "./activity-stream.js";
import type { AppConfig } from "./config.js";
import type { RuntimeConfigManager, RuntimeSettingsFleetView } from "./runtime-config.js";
import type { BotWorkerManager, WorkerRuntimeStats } from "./worker.js";
import type { RateLimitEvent } from "./rate-limit.js";

type Labels = Record<string, string | number | boolean>;
type MetricType = "counter" | "gauge" | "histogram";

interface MetricSeries {
  labels: Record<string, string>;
  value: number;
  count?: number;
  sum?: number;
  bucketCounts?: number[];
}

interface MetricFamily {
  name: string;
  help: string;
  type: MetricType;
  buckets?: number[];
  series: Map<string, MetricSeries>;
}

const HTTP_BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
const REDIS_BUCKETS = [0.001, 0.003, 0.01, 0.03, 0.1, 0.3, 1, 3, 10];

function normalizeLabels(labels: Labels = {}): Record<string, string> {
  return Object.fromEntries(
    Object.entries(labels)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => [key, String(value)]),
  );
}

function seriesKey(labels: Record<string, string>): string {
  return JSON.stringify(labels);
}

function promEscape(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function promLabels(labels: Record<string, string>): string {
  const rows = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  if (!rows.length) return "";
  return `{${rows.map(([key, value]) => `${key}="${promEscape(value)}"`).join(",")}}`;
}

function finite(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

export class MetricRegistry {
  private readonly families = new Map<string, MetricFamily>();

  private family(name: string, help: string, type: MetricType, buckets?: number[]): MetricFamily {
    const existing = this.families.get(name);
    if (existing) return existing;
    const created: MetricFamily = { name, help, type, buckets, series: new Map() };
    this.families.set(name, created);
    return created;
  }

  inc(name: string, help: string, labels: Labels = {}, amount = 1): void {
    const family = this.family(name, help, "counter");
    const normalized = normalizeLabels(labels);
    const key = seriesKey(normalized);
    const row = family.series.get(key) ?? { labels: normalized, value: 0 };
    row.value += finite(amount);
    family.series.set(key, row);
  }

  set(name: string, help: string, labels: Labels = {}, value = 0): void {
    const family = this.family(name, help, "gauge");
    const normalized = normalizeLabels(labels);
    family.series.set(seriesKey(normalized), { labels: normalized, value: finite(value) });
  }

  setCounter(name: string, help: string, labels: Labels = {}, value = 0): void {
    const family = this.family(name, help, "counter");
    const normalized = normalizeLabels(labels);
    family.series.set(seriesKey(normalized), {
      labels: normalized,
      value: Math.max(0, finite(value)),
    });
  }

  observe(
    name: string,
    help: string,
    labels: Labels,
    value: number,
    buckets: number[],
  ): void {
    const family = this.family(name, help, "histogram", buckets);
    const normalized = normalizeLabels(labels);
    const key = seriesKey(normalized);
    const row = family.series.get(key) ?? {
      labels: normalized,
      value: 0,
      count: 0,
      sum: 0,
      bucketCounts: new Array(buckets.length + 1).fill(0),
    };
    const sample = Math.max(0, finite(value));
    row.count = (row.count ?? 0) + 1;
    row.sum = (row.sum ?? 0) + sample;
    const index = buckets.findIndex((bound) => sample <= bound);
    row.bucketCounts![index < 0 ? buckets.length : index]++;
    family.series.set(key, row);
  }

  renderPrometheus(): string {
    const lines: string[] = [];
    for (const family of [...this.families.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      lines.push(`# HELP ${family.name} ${family.help}`);
      lines.push(`# TYPE ${family.name} ${family.type}`);
      for (const row of family.series.values()) {
        if (family.type !== "histogram") {
          lines.push(`${family.name}${promLabels(row.labels)} ${finite(row.value)}`);
          continue;
        }
        let cumulative = 0;
        const buckets = family.buckets ?? [];
        for (let i = 0; i < buckets.length; i++) {
          cumulative += row.bucketCounts?.[i] ?? 0;
          lines.push(
            `${family.name}_bucket${promLabels({ ...row.labels, le: String(buckets[i]) })} ${cumulative}`,
          );
        }
        cumulative += row.bucketCounts?.[buckets.length] ?? 0;
        lines.push(`${family.name}_bucket${promLabels({ ...row.labels, le: "+Inf" })} ${cumulative}`);
        lines.push(`${family.name}_sum${promLabels(row.labels)} ${finite(row.sum ?? 0)}`);
        lines.push(`${family.name}_count${promLabels(row.labels)} ${row.count ?? 0}`);
      }
    }
    return `${lines.join("\n")}\n`;
  }

  otlpMetrics(startTimeUnixNano: string, timeUnixNano: string): unknown[] {
    const attributes = (labels: Record<string, string>) =>
      Object.entries(labels).map(([key, value]) => ({ key, value: { stringValue: value } }));
    const metrics: unknown[] = [];
    for (const family of this.families.values()) {
      if (family.type === "gauge") {
        metrics.push({
          name: family.name,
          description: family.help,
          gauge: {
            dataPoints: [...family.series.values()].map((row) => ({
              attributes: attributes(row.labels),
              timeUnixNano,
              asDouble: finite(row.value),
            })),
          },
        });
      } else if (family.type === "counter") {
        metrics.push({
          name: family.name,
          description: family.help,
          sum: {
            aggregationTemporality: 2,
            isMonotonic: true,
            dataPoints: [...family.series.values()].map((row) => ({
              attributes: attributes(row.labels),
              startTimeUnixNano,
              timeUnixNano,
              asDouble: finite(row.value),
            })),
          },
        });
      } else {
        metrics.push({
          name: family.name,
          description: family.help,
          histogram: {
            aggregationTemporality: 2,
            dataPoints: [...family.series.values()].map((row) => ({
              attributes: attributes(row.labels),
              startTimeUnixNano,
              timeUnixNano,
              count: String(row.count ?? 0),
              sum: finite(row.sum ?? 0),
              bucketCounts: (row.bucketCounts ?? []).map(String),
              explicitBounds: family.buckets ?? [],
            })),
          },
        });
      }
    }
    return metrics;
  }
}

export type HealthLevel = "pass" | "warn" | "fail";

export interface HealthCheckView {
  name: string;
  label: string;
  status: HealthLevel;
  latencyMs?: number;
  detail: string;
  requiredForReady: boolean;
}

export interface AlertView {
  id: string;
  severity: "warning" | "critical";
  title: string;
  detail: string;
  since: string;
}

export interface ObservabilitySnapshot {
  checkedAt: string;
  ready: boolean;
  degraded: boolean;
  checks: HealthCheckView[];
  alerts: AlertView[];
  worker: WorkerRuntimeStats;
  config: {
    revision: number;
    digest: string;
    fleet: RuntimeSettingsFleetView;
  };
  process: {
    uptimeSec: number;
    rssBytes: number;
    heapUsedBytes: number;
    eventLoopLagMs: number;
  };
  httpWindow: { requests: number; errors5xx: number; errorRate: number };
  telemetry: OtlpExportStatus;
}

interface RequestSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  name: string;
  method: string;
  route: string;
  statusCode: number;
}

interface ActiveRequest {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startNs: bigint;
  sampled: boolean;
}

export interface OtlpExportStatus {
  enabled: boolean;
  protocol: string;
  lastAttemptAt: string;
  lastSuccessAt: string;
  lastError: string;
  queuedSpans: number;
  droppedSpans: number;
}

interface ObservabilityDeps {
  db: Db;
  cfg: AppConfig;
  worker: BotWorkerManager;
  settings: RuntimeConfigManager;
  activityBus?: ActivityBus | null;
  log?: (message: string) => void;
}

function statusClass(code: number): string {
  return `${Math.max(1, Math.min(5, Math.floor(code / 100)))}xx`;
}

function safeRoute(req: FastifyRequest): string {
  const route = req.routeOptions?.url;
  if (typeof route === "string" && route) return route;
  return "unmatched";
}

function parseTraceparent(raw: string | undefined): {
  traceId: string;
  parentSpanId: string;
  sampled: boolean;
} | null {
  const match = raw?.trim().match(/^00-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})$/i);
  if (!match || /^0+$/.test(match[1]!) || /^0+$/.test(match[2]!)) return null;
  return {
    traceId: match[1]!.toLowerCase(),
    parentSpanId: match[2]!.toLowerCase(),
    sampled: (parseInt(match[3]!, 16) & 1) === 1,
  };
}

function constantTimeEqual(a: string, b: string): boolean {
  const aa = Buffer.from(a);
  const bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}

function endpoint(base: string, signal: "metrics" | "traces", specific: string): string {
  if (specific) return specific;
  if (!base) return "";
  return `${base.replace(/\/+$/, "")}/v1/${signal}`;
}

function parseOtlpHeaders(raw: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key || !value || /[\r\n]/.test(key + value)) continue;
    try {
      headers[decodeURIComponent(key)] = decodeURIComponent(value);
    } catch {
      headers[key] = value;
    }
  }
  return headers;
}

export class Observability {
  readonly metrics = new MetricRegistry();
  private readonly startedAtMs = Date.now();
  private readonly startedAtNano = `${BigInt(this.startedAtMs) * 1_000_000n}`;
  private readonly requests = new WeakMap<FastifyRequest, ActiveRequest>();
  private readonly spans: RequestSpan[] = [];
  private droppedSpans = 0;
  private inFlight = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private exportRunning = false;
  private healthInflight: Promise<ObservabilitySnapshot> | null = null;
  private healthCache: { at: number; value: ObservabilitySnapshot } | null = null;
  private readonly alertSince = new Map<string, string>();
  private readonly knownAlertIds = new Set<string>();
  private previousAlertIds = new Set<string>();
  private readonly httpBuckets = new Map<number, { total: number; errors: number }>();
  private eventLoopExpected = Date.now() + 1000;
  private eventLoopLagMs = 0;
  private readonly status: OtlpExportStatus;
  private readonly tracesEnabled: boolean;
  private readonly log: (message: string) => void;

  constructor(private readonly deps: ObservabilityDeps) {
    this.log = deps.log ?? ((message) => console.log(message));
    this.status = {
      enabled:
        Boolean(deps.cfg.otelExporterEndpoint || deps.cfg.otelMetricsEndpoint || deps.cfg.otelTracesEndpoint) &&
        deps.cfg.otelProtocol === "http/json",
      protocol: deps.cfg.otelProtocol,
      lastAttemptAt: "",
      lastSuccessAt: "",
      lastError:
        (deps.cfg.otelExporterEndpoint || deps.cfg.otelMetricsEndpoint || deps.cfg.otelTracesEndpoint) &&
        deps.cfg.otelProtocol !== "http/json"
          ? `当前轻量导出器仅支持 http/json，收到 ${deps.cfg.otelProtocol}`
          : "",
      queuedSpans: 0,
      droppedSpans: 0,
    };
    this.tracesEnabled = this.status.enabled && Boolean(
      deps.cfg.otelExporterEndpoint || deps.cfg.otelTracesEndpoint,
    );
  }

  start(): void {
    if (this.timer) return;
    const interval = Math.max(5_000, this.deps.cfg.otelExportIntervalMs);
    this.timer = setInterval(() => {
      const now = Date.now();
      this.eventLoopLagMs = Math.max(0, now - this.eventLoopExpected);
      this.eventLoopExpected = now + interval;
      void this.collect().catch(() => undefined);
      if (this.status.enabled) void this.exportOtlp();
    }, interval);
    this.eventLoopExpected = Date.now() + interval;
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.status.enabled) await this.exportOtlp().catch(() => undefined);
  }

  redisHook(): RedisCommandHook {
    return (info) => {
      const labels = { op: info.op || "unknown", result: info.ok === false ? "error" : "ok" };
      this.metrics.inc("wechat_ai_redis_commands_total", "Redis commands observed by this process", labels);
      if (typeof info.ms === "number") {
        this.metrics.observe(
          "wechat_ai_redis_command_duration_seconds",
          "Redis command duration in seconds",
          { op: info.op || "unknown" },
          info.ms / 1000,
          REDIS_BUCKETS,
        );
      }
    };
  }

  recordRateLimit(event: RateLimitEvent): void {
    this.metrics.inc(
      "wechat_ai_rate_limit_decisions_total",
      "Distributed rate limit decisions",
      {
        scope: event.scope,
        result: event.result,
        source: event.source,
      },
    );
  }

  onRequest(req: FastifyRequest): string {
    this.inFlight++;
    this.metrics.set("wechat_ai_http_inflight_requests", "HTTP requests currently in flight", {}, this.inFlight);
    const incoming = parseTraceparent(req.headers.traceparent as string | undefined);
    const traceId = incoming?.traceId ?? randomBytes(16).toString("hex");
    const spanId = randomBytes(8).toString("hex");
    const threshold = parseInt(traceId.slice(0, 8), 16) / 0xffffffff;
    const sampled = incoming ? incoming.sampled : threshold < this.deps.cfg.otelTraceSampleRate;
    this.requests.set(req, {
      traceId,
      spanId,
      parentSpanId: incoming?.parentSpanId,
      startNs: BigInt(Date.now()) * 1_000_000n,
      sampled,
    });
    return `00-${traceId}-${spanId}-${sampled ? "01" : "00"}`;
  }

  onResponse(req: FastifyRequest, statusCode: number, elapsedMs: number): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.metrics.set("wechat_ai_http_inflight_requests", "HTTP requests currently in flight", {}, this.inFlight);
    const route = safeRoute(req);
    const labels = { method: req.method, route, status_class: statusClass(statusCode) };
    this.metrics.inc("wechat_ai_http_requests_total", "Completed HTTP requests", labels);
    this.metrics.observe(
      "wechat_ai_http_request_duration_seconds",
      "HTTP request duration in seconds",
      labels,
      elapsedMs / 1000,
      HTTP_BUCKETS,
    );
    const minute = Math.floor(Date.now() / 60_000);
    const bucket = this.httpBuckets.get(minute) ?? { total: 0, errors: 0 };
    bucket.total++;
    if (statusCode >= 500) bucket.errors++;
    this.httpBuckets.set(minute, bucket);
    for (const key of this.httpBuckets.keys()) if (key < minute - 4) this.httpBuckets.delete(key);

    const active = this.requests.get(req);
    if (!this.tracesEnabled || !active || (!active.sampled && statusCode < 500)) return;
    if (this.spans.length >= 2_000) {
      this.droppedSpans++;
      this.metrics.inc("wechat_ai_otel_spans_dropped_total", "Spans dropped before OTLP export");
      return;
    }
    this.spans.push({
      traceId: active.traceId,
      spanId: active.spanId,
      parentSpanId: active.parentSpanId,
      startTimeUnixNano: String(active.startNs),
      endTimeUnixNano: String(BigInt(Date.now()) * 1_000_000n),
      name: `${req.method} ${route}`,
      method: req.method,
      route,
      statusCode,
    });
    this.status.queuedSpans = this.spans.length;
  }

  metricsAuthorized(authorization: string | undefined): boolean {
    if (!this.deps.cfg.metricsEnabled || this.deps.cfg.metricsToken.length < 16) return false;
    const match = authorization?.match(/^Bearer\s+(.+)$/i);
    return Boolean(match && constantTimeEqual(match[1]!, this.deps.cfg.metricsToken));
  }

  metricsEnabled(): boolean {
    return this.deps.cfg.metricsEnabled;
  }

  exportStatus(): OtlpExportStatus {
    return { ...this.status, queuedSpans: this.spans.length, droppedSpans: this.droppedSpans };
  }

  private httpWindow(): { requests: number; errors5xx: number; errorRate: number } {
    let requests = 0;
    let errors5xx = 0;
    const minute = Math.floor(Date.now() / 60_000);
    for (const [key, value] of this.httpBuckets) {
      if (key < minute - 4) continue;
      requests += value.total;
      errors5xx += value.errors;
    }
    return { requests, errors5xx, errorRate: requests ? errors5xx / requests : 0 };
  }

  async collect(force = false): Promise<ObservabilitySnapshot> {
    if (!force && this.healthCache && Date.now() - this.healthCache.at < 5_000) {
      return this.healthCache.value;
    }
    if (this.healthInflight) return this.healthInflight;
    this.healthInflight = this.collectFresh().finally(() => {
      this.healthInflight = null;
    });
    return this.healthInflight;
  }

  private async collectFresh(): Promise<ObservabilitySnapshot> {
    const checks: HealthCheckView[] = [];
    const started = Date.now();
    const redisStart = Date.now();
    const redisOk = await this.deps.db.ping().then(
      () => true,
      () => false,
    );
    checks.push({
      name: "redis",
      label: "Redis",
      status: redisOk ? "pass" : "fail",
      latencyMs: Date.now() - redisStart,
      detail: redisOk ? "连接正常" : "无法连接",
      requiredForReady: true,
    });

    let toolsOk = false;
    let toolsLatency = 0;
    if (this.deps.cfg.toolsBaseUrl) {
      const toolsStart = Date.now();
      toolsOk = await probeToolsHealth(this.deps.cfg.toolsBaseUrl, 4_000).then(
        (result) => result.ok,
        () => false,
      );
      toolsLatency = Date.now() - toolsStart;
      const required = this.deps.cfg.webSearchEnabled;
      checks.push({
        name: "tools",
        label: "工具网关",
        status: toolsOk ? "pass" : required ? "fail" : "warn",
        latencyMs: toolsLatency,
        detail: toolsOk ? "连接正常" : required ? "必需但不可用" : "已配置但当前不可用",
        requiredForReady: required,
      });
    } else {
      checks.push({
        name: "tools",
        label: "工具网关",
        status: this.deps.cfg.webSearchEnabled ? "fail" : "pass",
        detail: this.deps.cfg.webSearchEnabled ? "联网搜索已开启但未配置网关" : "未启用",
        requiredForReady: this.deps.cfg.webSearchEnabled,
      });
    }

    const [worker, fleet] = await Promise.all([
      this.deps.worker.getStats(),
      this.deps.settings.fleet().catch(() => ({
        nodes: [],
        summary: { total: 0, synced: 0, restartRequired: 0, lagging: 0, mismatch: 0, loadFailed: 1 },
      } satisfies RuntimeSettingsFleetView)),
    ]);
    const workerProblem = this.deps.cfg.workerEnabled && (!worker.running || Boolean(worker.startError));
    checks.push({
      name: "worker",
      label: "机器人 Worker",
      status: workerProblem ? "warn" : "pass",
      detail: !this.deps.cfg.workerEnabled
        ? "按配置关闭"
        : workerProblem
          ? worker.startError || "未运行；API 仍可服务"
          : `运行中，持有 ${worker.leasedLocal} 个机器人`,
      requiredForReady: false,
    });
    const queueRatio = worker.inboxMaxLen > 0 ? worker.inboxDepth / worker.inboxMaxLen : 0;
    checks.push({
      name: "inbox",
      label: "消息队列",
      status: queueRatio >= 0.95 ? "fail" : queueRatio >= 0.8 || worker.inboxDeadLetterDepth > 0 ? "warn" : "pass",
      detail: `积压 ${worker.inboxDepth}/${worker.inboxMaxLen}，死信 ${worker.inboxDeadLetterDepth}`,
      requiredForReady: false,
    });
    const configBad = fleet.summary.loadFailed + fleet.summary.mismatch + fleet.summary.lagging;
    checks.push({
      name: "config",
      label: "配置一致性",
      status: configBad ? "warn" : "pass",
      detail: `${fleet.summary.synced}/${fleet.summary.total} 已同步，${fleet.summary.restartRequired} 待重启`,
      requiredForReady: false,
    });
    const ready = checks.every((check) => !check.requiredForReady || check.status !== "fail");
    const httpWindow = this.httpWindow();
    const alerts = this.evaluateAlerts({ redisOk, toolsOk, worker, fleet, queueRatio, httpWindow });
    const memory = process.memoryUsage();
    const snapshot: ObservabilitySnapshot = {
      checkedAt: new Date().toISOString(),
      ready,
      degraded: checks.some((check) => check.status !== "pass") || alerts.length > 0,
      checks,
      alerts,
      worker,
      config: {
        revision: this.deps.settings.view().revision,
        digest: this.deps.settings.view().digest,
        fleet,
      },
      process: {
        uptimeSec: process.uptime(),
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        eventLoopLagMs: this.eventLoopLagMs,
      },
      httpWindow,
      telemetry: this.exportStatus(),
    };
    this.recordSnapshotMetrics(snapshot, Date.now() - started);
    this.healthCache = { at: Date.now(), value: snapshot };
    return snapshot;
  }

  private evaluateAlerts(input: {
    redisOk: boolean;
    toolsOk: boolean;
    worker: WorkerRuntimeStats;
    fleet: RuntimeSettingsFleetView;
    queueRatio: number;
    httpWindow: { requests: number; errors5xx: number; errorRate: number };
  }): AlertView[] {
    const candidates: Array<Omit<AlertView, "since"> | null> = [
      !input.redisOk
        ? { id: "redis_down", severity: "critical", title: "Redis 不可用", detail: "核心数据与会话存储无法访问" }
        : null,
      this.deps.cfg.webSearchEnabled && !input.toolsOk
        ? { id: "tools_down", severity: "critical", title: "工具网关不可用", detail: "联网搜索已启用，相关请求会失败" }
        : null,
      this.deps.cfg.workerEnabled && (!input.worker.running || Boolean(input.worker.startError))
        ? { id: "worker_down", severity: "warning", title: "机器人 Worker 未运行", detail: input.worker.startError || "API 正常，但机器人消息不会被消费" }
        : null,
      input.queueRatio >= 0.8
        ? {
            id: "inbox_backlog",
            severity: input.queueRatio >= 0.95 ? "critical" : "warning",
            title: "消息队列接近容量",
            detail: `当前 ${(input.queueRatio * 100).toFixed(1)}%（${input.worker.inboxDepth}/${input.worker.inboxMaxLen}）`,
          }
        : null,
      input.worker.inboxDeadLetterDepth > 0
        ? { id: "dead_letters", severity: "warning", title: "存在消息死信", detail: `当前 ${input.worker.inboxDeadLetterDepth} 条，请在系统页处理` }
        : null,
      input.fleet.summary.loadFailed > 0
        ? { id: "config_load_failed", severity: "critical", title: "节点配置加载失败", detail: `${input.fleet.summary.loadFailed} 个 API 节点加载失败` }
        : null,
      input.fleet.summary.lagging + input.fleet.summary.mismatch > 0
        ? { id: "config_not_converged", severity: "warning", title: "配置尚未收敛", detail: `${input.fleet.summary.lagging} 个落后，${input.fleet.summary.mismatch} 个摘要不一致` }
        : null,
      input.httpWindow.requests >= 20 && input.httpWindow.errorRate >= 0.05
        ? { id: "http_5xx_rate", severity: input.httpWindow.errorRate >= 0.2 ? "critical" : "warning", title: "HTTP 5xx 比例过高", detail: `最近 5 分钟 ${(input.httpWindow.errorRate * 100).toFixed(1)}%（${input.httpWindow.errors5xx}/${input.httpWindow.requests}）` }
        : null,
      this.eventLoopLagMs >= 1_000
        ? { id: "event_loop_lag", severity: this.eventLoopLagMs >= 5_000 ? "critical" : "warning", title: "事件循环阻塞", detail: `最近观测延迟 ${this.eventLoopLagMs}ms` }
        : null,
      this.deps.cfg.metricsEnabled && this.deps.cfg.metricsToken.length < 16
        ? { id: "metrics_token_missing", severity: "warning", title: "指标端点令牌不可用", detail: "METRICS_TOKEN 至少需要 16 个字符，端点当前会拒绝访问" }
        : null,
      this.status.lastError
        ? { id: "otel_export_failed", severity: "warning", title: "OpenTelemetry 导出失败", detail: this.status.lastError.slice(0, 300) }
        : null,
    ];
    const now = new Date().toISOString();
    const active = candidates.filter((item): item is Omit<AlertView, "since"> => Boolean(item));
    const activeIds = new Set(active.map((item) => item.id));
    for (const id of activeIds) this.knownAlertIds.add(id);
    for (const item of active) if (!this.alertSince.has(item.id)) this.alertSince.set(item.id, now);
    for (const id of this.alertSince.keys()) if (!activeIds.has(id)) this.alertSince.delete(id);
    for (const item of active) {
      if (!this.previousAlertIds.has(item.id)) {
        this.deps.activityBus?.emit(
          { type: "monitor.alert", level: item.severity === "critical" ? "error" : "warn", summary: item.title, data: { alertId: item.id, detail: item.detail } },
          { persist: true, fleet: true },
        );
      }
    }
    for (const id of this.previousAlertIds) {
      if (!activeIds.has(id)) {
        this.deps.activityBus?.emit(
          { type: "monitor.resolved", level: "info", summary: `告警已恢复：${id}`, data: { alertId: id } },
          { persist: true, fleet: true },
        );
      }
    }
    this.previousAlertIds = activeIds;
    return active.map((item) => ({ ...item, since: this.alertSince.get(item.id) ?? now }));
  }

  private recordSnapshotMetrics(snapshot: ObservabilitySnapshot, healthDurationMs: number): void {
    this.metrics.set("wechat_ai_process_uptime_seconds", "Process uptime in seconds", {}, snapshot.process.uptimeSec);
    this.metrics.set("wechat_ai_process_resident_memory_bytes", "Resident process memory in bytes", {}, snapshot.process.rssBytes);
    this.metrics.set("wechat_ai_process_heap_used_bytes", "Node.js heap used in bytes", {}, snapshot.process.heapUsedBytes);
    this.metrics.set("wechat_ai_nodejs_event_loop_lag_seconds", "Observed event loop scheduling lag", {}, snapshot.process.eventLoopLagMs / 1000);
    this.metrics.set("wechat_ai_health_ready", "Whether this API process is ready for traffic", {}, snapshot.ready ? 1 : 0);
    this.metrics.observe("wechat_ai_health_check_duration_seconds", "Full health collection duration", {}, healthDurationMs / 1000, REDIS_BUCKETS);
    for (const check of snapshot.checks) {
      this.metrics.set("wechat_ai_health_component_ok", "Health component status (1 pass, 0 warning/fail)", { component: check.name }, check.status === "pass" ? 1 : 0);
    }
    const worker = snapshot.worker;
    this.metrics.set("wechat_ai_worker_running", "Whether the local bot worker is running", {}, worker.running ? 1 : 0);
    this.metrics.set("wechat_ai_worker_leased_bots", "Bots leased by the local worker", {}, worker.leasedLocal);
    this.metrics.set("wechat_ai_worker_pollable_bots", "Fleet-wide pollable bots", {}, worker.pollable);
    this.metrics.set("wechat_ai_inbox_depth", "Durable inbound queue depth", {}, worker.inboxDepth);
    this.metrics.set("wechat_ai_inbox_capacity", "Configured durable inbound queue capacity", {}, worker.inboxMaxLen);
    this.metrics.set("wechat_ai_inbox_dead_letters", "Inbound dead-letter queue depth", {}, worker.inboxDeadLetterDepth);
    this.metrics.setCounter("wechat_ai_worker_jobs_processed_total", "Reply jobs processed by this process", {}, worker.jobsProcessed);
    this.metrics.setCounter("wechat_ai_worker_jobs_failed_total", "Reply jobs failed by this process", {}, worker.jobsFailed);
    this.metrics.set("wechat_ai_runtime_config_revision", "Runtime configuration revision loaded by this API", {}, snapshot.config.revision);
    for (const status of ["synced", "restart_required", "lagging", "mismatch", "load_failed"] as const) {
      this.metrics.set("wechat_ai_runtime_config_nodes", "API nodes by runtime configuration state", { status }, snapshot.config.fleet.nodes.filter((node) => node.status === status).length);
    }
    for (const id of this.knownAlertIds) {
      const alert = snapshot.alerts.find((item) => item.id === id);
      this.metrics.set("wechat_ai_alert_active", "Whether a built-in operational alert is active", { alert: id }, alert ? 1 : 0);
    }
    this.metrics.set("wechat_ai_http_5xx_ratio", "HTTP 5xx ratio over the rolling five-minute window", {}, snapshot.httpWindow.errorRate);
    this.metrics.set("wechat_ai_otel_exporter_up", "Whether OTLP export is healthy or disabled", {}, this.status.lastError ? 0 : 1);
  }

  async renderPrometheus(): Promise<string> {
    await this.collect();
    return this.metrics.renderPrometheus();
  }

  private resourceAttributes(): Array<{ key: string; value: { stringValue: string } }> {
    const attributes: Record<string, string> = {
      "service.name": this.deps.cfg.otelServiceName,
      "service.version": this.deps.cfg.appVersion,
      "service.instance.id": `${process.env.WORKER_ID?.trim() || "api"}:${process.pid}`,
    };
    if (this.deps.cfg.nodeRegion) attributes["cloud.region"] = this.deps.cfg.nodeRegion;
    if (this.deps.cfg.nodeLabel) attributes["service.instance.label"] = this.deps.cfg.nodeLabel;
    return Object.entries(attributes).map(([key, value]) => ({ key, value: { stringValue: value } }));
  }

  private async postOtlp(url: string, body: unknown): Promise<void> {
    if (!url) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const response = await fetch(url, {
        method: "POST",
        redirect: "error",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          ...parseOtlpHeaders(this.deps.cfg.otelHeaders),
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      await response.body?.cancel().catch(() => undefined);
    } finally {
      clearTimeout(timer);
    }
  }

  private async exportOtlp(): Promise<void> {
    if (!this.status.enabled || this.exportRunning) return;
    this.exportRunning = true;
    this.status.lastAttemptAt = new Date().toISOString();
    let pendingSpans: RequestSpan[] = [];
    try {
      await this.collect();
      const nowNano = String(BigInt(Date.now()) * 1_000_000n);
      const resource = { attributes: this.resourceAttributes() };
      const metricsUrl = endpoint(
        this.deps.cfg.otelExporterEndpoint,
        "metrics",
        this.deps.cfg.otelMetricsEndpoint,
      );
      const tracesUrl = endpoint(
        this.deps.cfg.otelExporterEndpoint,
        "traces",
        this.deps.cfg.otelTracesEndpoint,
      );
      if (tracesUrl) pendingSpans = this.spans.splice(0, 500);
      const tasks: Promise<void>[] = [];
      if (metricsUrl) {
        tasks.push(
          this.postOtlp(metricsUrl, {
            resourceMetrics: [
              {
                resource,
                scopeMetrics: [
                  {
                    scope: { name: "wechat-ai.observability", version: this.deps.cfg.appVersion },
                    metrics: this.metrics.otlpMetrics(this.startedAtNano, nowNano),
                  },
                ],
              },
            ],
          }),
        );
      }
      if (tracesUrl && pendingSpans.length) {
        tasks.push(
          this.postOtlp(tracesUrl, {
            resourceSpans: [
              {
                resource,
                scopeSpans: [
                  {
                    scope: { name: "wechat-ai.http", version: this.deps.cfg.appVersion },
                    spans: pendingSpans.map((span) => ({
                      traceId: span.traceId,
                      spanId: span.spanId,
                      ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
                      name: span.name,
                      kind: 2,
                      startTimeUnixNano: span.startTimeUnixNano,
                      endTimeUnixNano: span.endTimeUnixNano,
                      attributes: [
                        { key: "http.request.method", value: { stringValue: span.method } },
                        { key: "http.route", value: { stringValue: span.route } },
                        { key: "http.response.status_code", value: { intValue: String(span.statusCode) } },
                      ],
                      status: { code: span.statusCode >= 500 ? 2 : 1 },
                    })),
                  },
                ],
              },
            ],
          }),
        );
      }
      await Promise.all(tasks);
      this.status.lastSuccessAt = new Date().toISOString();
      this.status.lastError = "";
      this.metrics.inc("wechat_ai_otel_exports_total", "OTLP export attempts", { result: "success" });
    } catch (err) {
      if (pendingSpans.length) {
        this.spans.unshift(...pendingSpans);
        if (this.spans.length > 2_000) {
          const dropped = this.spans.splice(2_000).length;
          this.droppedSpans += dropped;
        }
      }
      this.status.lastError = err instanceof Error ? err.message : String(err);
      this.metrics.inc("wechat_ai_otel_exports_total", "OTLP export attempts", { result: "error" });
      this.log(`[otel] export failed: ${this.status.lastError}`);
    } finally {
      this.status.queuedSpans = this.spans.length;
      this.status.droppedSpans = this.droppedSpans;
      this.exportRunning = false;
    }
  }
}

export function registerObservability(app: FastifyInstance, observability: Observability): void {
  app.addHook("onRequest", async (req, reply) => {
    reply.header("traceparent", observability.onRequest(req));
  });
  app.addHook("onResponse", async (req, reply) => {
    observability.onResponse(req, reply.statusCode, reply.elapsedTime);
  });
}
