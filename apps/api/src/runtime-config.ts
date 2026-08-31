import { createHash, randomUUID } from "node:crypto";
import { hostname as osHostname } from "node:os";
import {
  createOwnerToken,
  decryptSecret,
  encryptSecret,
  K,
  releaseOwnedLock,
  renewOwnedLock,
  tryAcquireOwnedLock,
  type Db,
} from "@wechat-ai/db";
import type { HostResolver } from "@wechat-ai/core";
import type { AppConfig } from "./config.js";
import {
  assertSafePlatformEndpoint,
  UnsafePlatformEndpointError,
} from "./platform-egress.js";
import {
  coerceSetting,
  configToSettingValue,
  isRuntimeSettingKey,
  SETTING_GROUPS,
  SETTING_SPEC_BY_KEY,
  SETTING_SPECS,
  settingValueToConfig,
  type RuntimeSettingKey,
  type SettingSpec,
  type SettingValue,
} from "./runtime-settings-spec.js";

/** Stored document at `wa:settings:runtime`. */
export interface EncryptedRuntimeSecret {
  kind: "encrypted-secret";
  ciphertext: string;
}

type StoredSettingValue = SettingValue | EncryptedRuntimeSecret;

export interface RuntimeSettingsDoc {
  values: Partial<Record<RuntimeSettingKey, StoredSettingValue>>;
  updatedAt: string;
  updatedBy: string;
  /** Monotonic fleet-wide configuration version. Legacy documents are v1. */
  revision?: number;
  /** SHA-256 prefix over the encrypted stored override document. */
  digest?: string;
  /** Present once every non-empty secret override uses the encrypted envelope. */
  secretStorageVersion?: 1;
}

/**
 * Per-node poll interval. Chosen over pub/sub: one GET every 5s per node is
 * negligible next to the request-path Redis traffic, and it needs no extra
 * subscriber connection. Worst-case propagation across the fleet is 5s.
 */
export const RUNTIME_SETTINGS_REFRESH_MS = 5_000;
const RUNTIME_SETTINGS_LOCK_TTL_SEC = 30;
const RUNTIME_SETTINGS_NODE_TTL_SEC = 20;
const RUNTIME_SETTINGS_HISTORY_MAX = 50;

export interface RuntimeSettingsNodeStatus {
  id: string;
  hostname: string;
  pid: number;
  label?: string;
  region?: string;
  version?: string;
  startedAt: string;
  updatedAt: string;
  loadedAt: string;
  loadedRevision: number;
  documentDigest: string;
  effectiveDigest: string;
  pendingRestart: boolean;
  pendingRestartRevision?: number;
  loadError?: string;
}

interface RuntimeSettingsHistoryRecord {
  revision: number;
  digest: string;
  updatedAt: string;
  updatedBy: string;
  action: "bootstrap" | "update" | "reset" | "rollback";
  changed: RuntimeSettingKey[];
  restartRequired: RuntimeSettingKey[];
  rolledBackFrom?: number;
  /** Encrypted snapshot; never returned directly by the admin API. */
  doc: RuntimeSettingsDoc;
  previousValues: Partial<Record<RuntimeSettingKey, StoredSettingValue>>;
}

export interface RuntimeSettingsHistoryView {
  revision: number;
  digest: string;
  updatedAt: string;
  updatedBy: string;
  action: RuntimeSettingsHistoryRecord["action"];
  rolledBackFrom?: number;
  restartRequired: RuntimeSettingKey[];
  changes: Array<{
    key: RuntimeSettingKey;
    label: string;
    before: SettingValue | string;
    after: SettingValue | string;
    restart: boolean;
  }>;
}

export interface RuntimeSettingsFleetView {
  nodes: Array<RuntimeSettingsNodeStatus & {
    status: "synced" | "restart_required" | "lagging" | "mismatch" | "load_failed";
  }>;
  summary: {
    total: number;
    synced: number;
    restartRequired: number;
    lagging: number;
    mismatch: number;
    loadFailed: number;
  };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(obj[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function digestOf(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex").slice(0, 16);
}

function revisionOf(doc: RuntimeSettingsDoc | null): number {
  if (!doc) return 0;
  const n = Number(doc.revision);
  return Number.isSafeInteger(n) && n > 0 ? n : 1;
}

function documentDigest(doc: RuntimeSettingsDoc | null): string {
  if (!doc) return digestOf({});
  return typeof doc.digest === "string" && doc.digest
    ? doc.digest
    : digestOf(doc.values ?? {});
}

/** Stored overrides could not be read; the caller must not write. */
export class RuntimeSettingsUnavailableError extends Error {
  constructor(public readonly cause: string) {
    super(`无法读取运行时配置（Redis）：${cause}`);
    this.name = "RuntimeSettingsUnavailableError";
  }
}

/** Another admin/node currently owns the settings read-modify-write lock. */
export class RuntimeSettingsBusyError extends Error {
  constructor() {
    super("运行时配置正在被其他节点修改，请稍后重试");
    this.name = "RuntimeSettingsBusyError";
  }
}

export class RuntimeSettingsRevisionNotFoundError extends Error {
  constructor(public readonly revision: number) {
    super(`找不到配置版本 v${revision}`);
    this.name = "RuntimeSettingsRevisionNotFoundError";
  }
}

/** A runtime secret cannot be encrypted/decrypted with the process master key. */
export class RuntimeSettingsSecretError extends Error {
  constructor(
    public readonly key: RuntimeSettingKey,
    public readonly cause: "missing" | "invalid" | "decrypt_failed",
  ) {
    const detail =
      cause === "missing"
        ? "LLM_PROVIDER_SECRET 未配置"
        : cause === "invalid"
          ? "LLM_PROVIDER_SECRET 长度不足（至少 8 个字符）"
          : "密文无法用当前 LLM_PROVIDER_SECRET 解密";
    super(`配置项 ${key} 的密钥不可用：${detail}`);
    this.name = "RuntimeSettingsSecretError";
  }
}

/** Placeholder returned instead of secret values. */
export const SECRET_MASK = "••••••••";
/** Typing this into a secret field clears it. */
export const SECRET_CLEAR = "-";

export interface SettingItemView {
  key: RuntimeSettingKey;
  env: string;
  group: string;
  label: string;
  type: SettingSpec["type"];
  min?: number;
  max?: number;
  step?: number;
  /** Closed set for string settings; rendered as a <select> */
  options?: readonly string[];
  restart: boolean;
  hint?: string;
  /** Effective value in use right now (secrets masked) */
  value: SettingValue;
  /** Value from the .env / process environment (secrets masked) */
  envDefault: SettingValue;
  /** True when a Redis override is in effect for this key */
  overridden: boolean;
}

export interface RuntimeSettingsView {
  groups: typeof SETTING_GROUPS;
  items: SettingItemView[];
  revision: number;
  digest: string;
  updatedAt: string;
  updatedBy: string;
  overriddenCount: number;
  refreshMs: number;
}

export interface PatchResult {
  view: RuntimeSettingsView;
  /** Keys whose stored value actually changed */
  changed: RuntimeSettingKey[];
  /** Changed keys that only take effect after a restart */
  restartRequired: RuntimeSettingKey[];
  warnings: string[];
}

/** Fan-out hook: push the new effective config into live services. */
export type ApplyRuntimeConfigFn = (
  changed: Set<RuntimeSettingKey>,
  cfg: AppConfig,
) => void;

function maskIfSecret(spec: SettingSpec, v: SettingValue): SettingValue {
  if (spec.type !== "secret") return v;
  return v ? SECRET_MASK : "";
}

function isEncryptedRuntimeSecret(
  value: unknown,
): value is EncryptedRuntimeSecret {
  if (!value || typeof value !== "object") return false;
  const envelope = value as Partial<EncryptedRuntimeSecret>;
  return (
    envelope.kind === "encrypted-secret" &&
    typeof envelope.ciphertext === "string" &&
    envelope.ciphertext.length > 0
  );
}

/** A validated critical setting was malformed; surface it as a client error. */
export class InvalidRuntimeSettingError extends Error {
  constructor(
    public readonly key: RuntimeSettingKey,
    detail?: string,
  ) {
    super(detail ? `配置项 ${key} 的值无效：${detail}` : `配置项 ${key} 的值无效`);
    this.name = "InvalidRuntimeSettingError";
  }
}

/**
 * Owns the effective AppConfig.
 *
 * `cfg` is the very object handed to `registerRoutes` and every service, so
 * mutating it in place is what makes route handlers (which read `ctx.cfg.*`
 * per request) pick up changes for free. Services that snapshot their options
 * at construction are updated through {@link ApplyRuntimeConfigFn}.
 */
export class RuntimeConfigManager {
  private readonly envDefaults: Record<RuntimeSettingKey, SettingValue>;
  private overrides: Partial<Record<RuntimeSettingKey, SettingValue>> = {};
  private updatedAt = "";
  private updatedBy = "";
  private revision = 0;
  private digest = documentDigest(null);
  private loadedAt = "";
  private lastLoadError = "";
  private bootRestartDigest = "";
  private pendingRestartRevision: number | undefined;
  private reporting = false;
  private readonly nodeStartedAt = new Date().toISOString();
  private readonly nodeId = `${
    process.env.WORKER_ID?.trim() || osHostname()
  }:api:${process.pid}:${randomUUID().slice(0, 8)}`;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Serialized last-seen doc; skips the apply pass when Redis is unchanged. */
  private lastSeen = "";
  /** Dedupes the read-failure log line across poll ticks. */
  private lastReadError = "";
  /** Secret overrides present in Redis, including ones this node cannot decrypt. */
  private storedSecretOverrideKeys = new Set<RuntimeSettingKey>();
  private unreadableSecretKeys = new Set<RuntimeSettingKey>();
  private legacyPlaintextSecretKeys = new Set<RuntimeSettingKey>();
  private log: (msg: string) => void;

  constructor(
    private db: Db,
    private cfg: AppConfig,
    private applyFn: ApplyRuntimeConfigFn,
    log?: (msg: string) => void,
    private resolvePlatformHost?: HostResolver,
  ) {
    this.log = log ?? ((m) => console.log(m));
    const defaults = {} as Record<RuntimeSettingKey, SettingValue>;
    for (const spec of SETTING_SPECS) {
      defaults[spec.key] = configToSettingValue(spec, cfg);
    }
    this.envDefaults = defaults;
  }

  /** Read Redis once and apply. Call before the HTTP server starts serving. */
  async init(): Promise<void> {
    await this.migrateLegacySecretOverrides();
    await this.refresh();
    // Everything loaded before services are constructed is the boot baseline;
    // restart-gated settings are genuinely active at this point.
    this.bootRestartDigest = this.restartDigest();
    this.pendingRestartRevision = undefined;
  }

  /** Encrypt legacy plaintext secret overrides in place before serving traffic. */
  private async migrateLegacySecretOverrides(): Promise<void> {
    const master = this.cfg.llmProviderSecret;
    if (!master || master.length < 8) return;

    const lock = await this.acquireLock();
    if (!lock) {
      this.log("[settings] secret migration deferred: settings lock unavailable");
      return;
    }
    try {
      const read = await this.readDoc();
      if (!read.ok || !read.doc) return;
      const values: Partial<Record<RuntimeSettingKey, StoredSettingValue>> = {
        ...read.doc.values,
      };
      const migrated: RuntimeSettingKey[] = [];
      for (const spec of SETTING_SPECS) {
        if (spec.type !== "secret") continue;
        const stored = values[spec.key];
        if (typeof stored !== "string" || !stored) continue;
        values[spec.key] = {
          kind: "encrypted-secret",
          ciphertext: encryptSecret(stored, master),
        };
        migrated.push(spec.key);
      }
      if (!migrated.length) return;
      if (!(await this.renewLock(lock))) {
        this.log("[settings] secret migration aborted: settings lock ownership lost");
        return;
      }
      await this.db.setJson(K.runtimeSettings, {
        ...read.doc,
        values,
        secretStorageVersion: 1,
      } satisfies RuntimeSettingsDoc);
      this.log(
        `[settings] encrypted ${migrated.length} legacy secret override(s): ${migrated.join(", ")}`,
      );
    } catch (err) {
      this.log(
        `[settings] secret migration failed; encrypted values were not overwritten: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      await this.releaseLock(lock);
    }
  }

  start(): void {
    if (this.timer) return;
    this.reporting = true;
    void this.reportNodeStatus();
    this.timer = setInterval(() => {
      void this.refresh()
        .catch((err) => {
          this.lastLoadError = err instanceof Error ? err.message : String(err);
          this.log(`[settings] refresh failed: ${this.lastLoadError}`);
        })
        .finally(() => this.reportNodeStatus());
    }, RUNTIME_SETTINGS_REFRESH_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.reporting = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * A read failure and an absent key must never be confused.
   *
   * `getJson` rejects on both a Redis transport error and malformed JSON, and
   * returns null only when the key genuinely does not exist. Collapsing the
   * two into null would make one dropped GET look like "there are no
   * overrides" — which reverts the node to .env in refresh(), and in patch()
   * would persist that emptiness over the whole fleet.
   */
  private async readDoc(): Promise<
    { ok: true; doc: RuntimeSettingsDoc | null } | { ok: false; error: string }
  > {
    try {
      const doc = await this.db.getJson<RuntimeSettingsDoc>(K.runtimeSettings);
      return { ok: true, doc };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Re-read overrides and push any diff into the live config.
   * Returns true when something changed.
   *
   * On a read failure this keeps the last good state untouched and returns
   * false — a transient Redis blip must not silently relax settings the panel
   * had tightened.
   */
  async refresh(): Promise<boolean> {
    const read = await this.readDoc();
    if (!read.ok) {
      this.lastLoadError = read.error;
      if (this.lastReadError !== read.error) {
        this.lastReadError = read.error;
        this.log(
          `[settings] read failed, keeping last known config: ${read.error}`,
        );
      }
      return false;
    }
    this.lastReadError = "";
    const doc = read.doc;
    const raw = doc ? JSON.stringify(doc) : "";
    if (raw === this.lastSeen) return false;
    this.lastSeen = raw;

    const next: Partial<Record<RuntimeSettingKey, SettingValue>> = {};
    const storedSecretOverrideKeys = new Set<RuntimeSettingKey>();
    const unreadableSecretKeys = new Set<RuntimeSettingKey>();
    const legacyPlaintextSecretKeys = new Set<RuntimeSettingKey>();
    for (const [k, v] of Object.entries(doc?.values ?? {})) {
      if (!isRuntimeSettingKey(k)) continue;
      const spec = SETTING_SPEC_BY_KEY.get(k)!;
      if (spec.type === "secret") {
        storedSecretOverrideKeys.add(k);
        if (v === "") {
          next[k] = "";
          continue;
        }
        if (isEncryptedRuntimeSecret(v)) {
          const master = this.cfg.llmProviderSecret;
          if (!master || master.length < 8) {
            unreadableSecretKeys.add(k);
            continue;
          }
          try {
            next[k] = decryptSecret(v.ciphertext, master);
          } catch {
            unreadableSecretKeys.add(k);
          }
          continue;
        }
        // Compatibility window for documents created before encrypted storage.
        // init() normally migrates these first; a contended lock can defer it.
        if (typeof v === "string") {
          const master = this.cfg.llmProviderSecret;
          if (master && master.length >= 8) {
            next[k] = v;
            legacyPlaintextSecretKeys.add(k);
          } else {
            unreadableSecretKeys.add(k);
          }
        } else {
          unreadableSecretKeys.add(k);
        }
        continue;
      }
      const coerced = coerceSetting(spec, v);
      if (coerced !== null) next[k] = coerced;
    }
    this.overrides = next;
    this.storedSecretOverrideKeys = storedSecretOverrideKeys;
    this.unreadableSecretKeys = unreadableSecretKeys;
    this.legacyPlaintextSecretKeys = legacyPlaintextSecretKeys;
    this.updatedAt = doc?.updatedAt ?? "";
    this.updatedBy = doc?.updatedBy ?? "";
    this.revision = revisionOf(doc);
    this.digest = documentDigest(doc);
    this.loadedAt = new Date().toISOString();
    this.lastLoadError = unreadableSecretKeys.size
      ? `${unreadableSecretKeys.size} 个密钥覆盖无法解密`
      : "";
    const changed = this.applyEffective();
    if (this.bootRestartDigest) {
      this.pendingRestartRevision =
        this.restartDigest() === this.bootRestartDigest
          ? undefined
          : this.revision;
    }
    if (this.reporting) await this.reportNodeStatus();
    return changed;
  }

  /** Effective value for one key: Redis override, else env default. */
  private effective(key: RuntimeSettingKey): SettingValue {
    const o = this.overrides[key];
    return o === undefined ? this.envDefaults[key] : o;
  }

  /** Write effective values into `cfg` in place; fan out the diff. */
  private applyEffective(): boolean {
    const changed = new Set<RuntimeSettingKey>();
    const bag = this.cfg as unknown as Record<string, unknown>;
    for (const spec of SETTING_SPECS) {
      const want = settingValueToConfig(spec, this.effective(spec.key));
      const have = bag[spec.key];
      const same = Array.isArray(want)
        ? Array.isArray(have) && want.join(",") === have.join(",")
        : want === have;
      if (same) continue;
      bag[spec.key] = want;
      changed.add(spec.key);
    }
    if (changed.has("stickerMaxBytes")) {
      // Kept consistent with loadConfig(); only takes effect after a restart.
      this.cfg.uploadBodyLimit = Math.max(
        12 * 1024 * 1024,
        this.cfg.stickerMaxBytes * 2,
      );
    }
    if (!changed.size) return false;
    try {
      this.applyFn(changed, this.cfg);
    } catch (err) {
      this.lastLoadError = `应用配置失败：${
        err instanceof Error ? err.message : String(err)
      }`;
      this.log(
        `[settings] apply failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    this.log(
      `[settings] applied ${changed.size} change(s): ${[...changed].join(", ")}`,
    );
    return true;
  }

  private effectiveDigest(): string {
    const values: Record<string, SettingValue> = {};
    for (const spec of SETTING_SPECS) {
      values[spec.key] = configToSettingValue(spec, this.cfg);
    }
    return digestOf(values);
  }

  private restartDigest(): string {
    const values: Record<string, SettingValue> = {};
    for (const spec of SETTING_SPECS) {
      if (spec.restart === true) {
        values[spec.key] = configToSettingValue(spec, this.cfg);
      }
    }
    return digestOf(values);
  }

  private nodeStatus(): RuntimeSettingsNodeStatus {
    const status: RuntimeSettingsNodeStatus = {
      id: this.nodeId,
      hostname: osHostname(),
      pid: process.pid,
      startedAt: this.nodeStartedAt,
      updatedAt: new Date().toISOString(),
      loadedAt: this.loadedAt,
      loadedRevision: this.revision,
      documentDigest: this.digest,
      effectiveDigest: this.effectiveDigest(),
      pendingRestart: this.pendingRestartRevision !== undefined,
    };
    const label = this.cfg.nodeLabel?.trim();
    const region = this.cfg.nodeRegion?.trim();
    const version = this.cfg.appVersion?.trim();
    if (label) status.label = label;
    if (region) status.region = region;
    if (version) status.version = version;
    if (this.pendingRestartRevision !== undefined) {
      status.pendingRestartRevision = this.pendingRestartRevision;
    }
    if (this.lastLoadError) status.loadError = this.lastLoadError.slice(0, 500);
    return status;
  }

  private async reportNodeStatus(): Promise<void> {
    if (!this.reporting) return;
    try {
      await this.db.setJson(
        K.runtimeSettingsNode(this.nodeId),
        this.nodeStatus(),
        RUNTIME_SETTINGS_NODE_TTL_SEC,
      );
      await this.db.redis.zadd(K.runtimeSettingsNodes, Date.now(), this.nodeId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (this.lastReadError !== message) {
        this.log(`[settings] node status heartbeat failed: ${message}`);
      }
    }
  }

  /** Cross-field sanity checks; advisory only, never silently rewrites input. */
  private warnings(): string[] {
    const out: string[] = [];
    const c = this.cfg;
    if (this.unreadableSecretKeys.size) {
      out.push(
        `有 ${this.unreadableSecretKeys.size} 个密钥覆盖无法解密，当前节点已回退到环境变量；请检查所有节点的 LLM_PROVIDER_SECRET 是否一致`,
      );
    }
    if (this.legacyPlaintextSecretKeys.size) {
      out.push(
        `有 ${this.legacyPlaintextSecretKeys.size} 个旧版明文密钥尚待自动迁移；请确认 Redis 写入和配置锁可用`,
      );
    }
    if (!c.llmApiKey) {
      out.push("平台大模型 API Key 未配置，平台模型对话会失败");
    }
    if (c.leaseTtlSec <= c.leaseRenewSec) {
      out.push(
        `租约 TTL(${c.leaseTtlSec}s) 必须明显大于续约间隔(${c.leaseRenewSec}s)，否则节点会在续约前丢失租约`,
      );
    }
    if (c.replyDelayMinMs > c.replyDelayMaxMs) {
      out.push("气泡间隔下限大于上限，实际发送会以上限为准");
    }
    if (c.replyDelayFirstMinMs > c.replyDelayFirstMaxMs) {
      out.push("首条延迟下限大于上限");
    }
    if (c.memoryFullInjectMax < c.memoryTopK) {
      out.push("全量注入阈值小于 Top-K，Top-K 将永远不会生效");
    }
    if (c.webSearchEnabled && !c.toolsBaseUrl) {
      out.push("已开启联网搜索但未配置工具网关地址，搜索会直接失败");
    }
    if (c.toolsBaseUrl && !c.toolsApiKey) {
      out.push("工具网关已配置但密钥为空，网关可能拒绝请求");
    }
    if (c.multiBubbleJson && c.replyFilterEnabled) {
      out.push("二次过滤开启时主模型不再直出 JSON，「模型直出气泡 JSON」将被忽略");
    }
    return out;
  }

  view(): RuntimeSettingsView {
    const items: SettingItemView[] = SETTING_SPECS.map((spec) => ({
      key: spec.key,
      env: spec.env,
      group: spec.group,
      label: spec.label,
      type: spec.type,
      min: spec.min,
      max: spec.max,
      step: spec.step,
      options: spec.options,
      restart: spec.restart === true,
      hint: spec.hint,
      value: maskIfSecret(spec, this.effective(spec.key)),
      envDefault: maskIfSecret(spec, this.envDefaults[spec.key]),
      overridden:
        this.overrides[spec.key] !== undefined ||
        this.storedSecretOverrideKeys.has(spec.key),
    }));
    return {
      groups: SETTING_GROUPS,
      items,
      revision: this.revision,
      digest: this.digest,
      updatedAt: this.updatedAt,
      updatedBy: this.updatedBy,
      overriddenCount: items.filter((i) => i.overridden).length,
      refreshMs: RUNTIME_SETTINGS_REFRESH_MS,
    };
  }

  /** Current effective warnings, for the GET payload. */
  currentWarnings(): string[] {
    return this.warnings();
  }

  private historyValue(
    key: RuntimeSettingKey,
    values: Partial<Record<RuntimeSettingKey, StoredSettingValue>>,
  ): SettingValue | string {
    const spec = SETTING_SPEC_BY_KEY.get(key)!;
    const stored = values[key];
    if (spec.type === "secret") {
      if (stored === undefined) return "默认";
      return stored === "" ? "已清空" : "已设置";
    }
    if (stored === undefined) {
      return `默认（${String(this.envDefaults[key]) || "空"}）`;
    }
    return isEncryptedRuntimeSecret(stored) ? "已设置" : stored;
  }

  private historyView(record: RuntimeSettingsHistoryRecord): RuntimeSettingsHistoryView {
    return {
      revision: record.revision,
      digest: record.digest,
      updatedAt: record.updatedAt,
      updatedBy: record.updatedBy,
      action: record.action,
      rolledBackFrom: record.rolledBackFrom,
      restartRequired: record.restartRequired,
      changes: record.changed.map((key) => ({
        key,
        label: SETTING_SPEC_BY_KEY.get(key)?.label ?? key,
        before: this.historyValue(key, record.previousValues ?? {}),
        after: this.historyValue(key, record.doc.values ?? {}),
        restart: SETTING_SPEC_BY_KEY.get(key)?.restart === true,
      })),
    };
  }

  private async historyRecords(limit = 20): Promise<RuntimeSettingsHistoryRecord[]> {
    const rows = await this.db.redis.lrange(
      K.runtimeSettingsHistory,
      0,
      Math.max(0, Math.min(limit, RUNTIME_SETTINGS_HISTORY_MAX) - 1),
    );
    const out: RuntimeSettingsHistoryRecord[] = [];
    for (const row of rows) {
      try {
        const record = JSON.parse(row) as RuntimeSettingsHistoryRecord;
        if (Number.isSafeInteger(record.revision) && record.doc?.values) out.push(record);
      } catch {
        /* skip a corrupt history row without hiding the current config */
      }
    }
    return out;
  }

  async history(limit = 20): Promise<RuntimeSettingsHistoryView[]> {
    return (await this.historyRecords(limit)).map((record) => this.historyView(record));
  }

  async fleet(): Promise<RuntimeSettingsFleetView> {
    await this.db.redis.zremrangebyscore(
      K.runtimeSettingsNodes,
      0,
      Date.now() - RUNTIME_SETTINGS_NODE_TTL_SEC * 1_000,
    );
    const ids = await this.db.redis.zrange(K.runtimeSettingsNodes, 0, -1);
    const rows = await this.db.mgetJson<RuntimeSettingsNodeStatus>(
      ids.map((id) => K.runtimeSettingsNode(id)),
    );
    const stale = ids.filter((_, index) => !rows[index]);
    if (stale.length) await this.db.redis.zrem(K.runtimeSettingsNodes, ...stale);
    const local = this.nodeStatus();
    const live = rows.filter((row): row is RuntimeSettingsNodeStatus => Boolean(row));
    if (!live.some((row) => row.id === local.id)) live.push(local);
    const expectedEffective = this.effectiveDigest();
    const nodes = live
      .map((node) => {
        let status: RuntimeSettingsFleetView["nodes"][number]["status"] = "synced";
        if (node.loadError) status = "load_failed";
        else if (node.loadedRevision < this.revision) status = "lagging";
        else if (
          node.loadedRevision !== this.revision ||
          node.documentDigest !== this.digest ||
          node.effectiveDigest !== expectedEffective
        ) status = "mismatch";
        else if (node.pendingRestart) status = "restart_required";
        return { ...node, status };
      })
      .sort((a, b) => a.id.localeCompare(b.id));
    return {
      nodes,
      summary: {
        total: nodes.length,
        synced: nodes.filter((n) => n.status === "synced").length,
        restartRequired: nodes.filter((n) => n.status === "restart_required").length,
        lagging: nodes.filter((n) => n.status === "lagging").length,
        mismatch: nodes.filter((n) => n.status === "mismatch").length,
        loadFailed: nodes.filter((n) => n.status === "load_failed").length,
      },
    };
  }

  async adminView(): Promise<RuntimeSettingsView & {
    warnings: string[];
    fleet: RuntimeSettingsFleetView;
    history: RuntimeSettingsHistoryView[];
  }> {
    const [fleet, history] = await Promise.all([this.fleet(), this.history()]);
    const warnings = this.warnings();
    if (fleet.summary.total > fleet.summary.synced) {
      warnings.push(
        `配置一致性提醒：${fleet.summary.synced}/${fleet.summary.total} 个 API 节点已完全同步；此提醒不会影响 /health/ready`,
      );
    }
    return { ...this.view(), warnings, fleet, history };
  }

  /**
   * Apply an admin patch: coerce, persist to Redis, then apply locally so the
   * editing node reflects it immediately (peers pick it up within 5s).
   *
   * `patch` values for secret fields: empty string = leave unchanged,
   * {@link SECRET_CLEAR} = clear.
   */
  async patch(input: {
    patch?: Record<string, unknown>;
    reset?: string[];
    resetAll?: boolean;
    actor: string;
  }): Promise<PatchResult> {
    // Serialize the read-modify-write fleet-wide. Without this, two admins on
    // two nodes each read the same base doc and the second SET drops the
    // first's whole edit — the merge is per-document, not per-field.
    const lock = await this.acquireLock();
    if (!lock) throw new RuntimeSettingsBusyError();
    try {
      return await this.patchLocked(input, lock);
    } finally {
      await this.releaseLock(lock);
    }
  }

  async stopAsync(): Promise<void> {
    this.stop();
    await Promise.allSettled([
      this.db.del(K.runtimeSettingsNode(this.nodeId)),
      this.db.redis.zrem(K.runtimeSettingsNodes, this.nodeId),
    ]);
  }

  /** Acquire a fleet-wide owner-token lock; callers never write without it. */
  private async acquireLock(): Promise<string | null> {
    const token = createOwnerToken(`runtime-settings:${process.pid}`);
    for (let i = 0; i < 5; i++) {
      try {
        const ok = await tryAcquireOwnedLock(
          this.db,
          K.runtimeSettingsLock,
          token,
          RUNTIME_SETTINGS_LOCK_TTL_SEC,
        );
        if (ok) return token;
      } catch {
        // A lock transport failure is not permission to perform an unlocked
        // read-modify-write. Surface busy/unavailable to the admin instead.
        return null;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    return null;
  }

  private async releaseLock(token: string): Promise<void> {
    try {
      await releaseOwnedLock(this.db, K.runtimeSettingsLock, token);
    } catch {
      /* TTL is the backstop */
    }
  }

  private async renewLock(token: string): Promise<boolean> {
    try {
      return await renewOwnedLock(
        this.db,
        K.runtimeSettingsLock,
        token,
        RUNTIME_SETTINGS_LOCK_TTL_SEC,
      );
    } catch {
      return false;
    }
  }

  private encryptRuntimeSecret(
    key: RuntimeSettingKey,
    plain: string,
  ): EncryptedRuntimeSecret {
    const master = this.cfg.llmProviderSecret;
    if (!master) throw new RuntimeSettingsSecretError(key, "missing");
    if (master.length < 8) {
      throw new RuntimeSettingsSecretError(key, "invalid");
    }
    return {
      kind: "encrypted-secret",
      ciphertext: encryptSecret(plain, master),
    };
  }

  private decryptStoredRuntimeSecret(
    key: RuntimeSettingKey,
    stored: StoredSettingValue | undefined,
  ): string | undefined {
    if (stored === undefined) return undefined;
    if (typeof stored === "string") return stored;
    if (!isEncryptedRuntimeSecret(stored)) {
      throw new RuntimeSettingsSecretError(key, "decrypt_failed");
    }
    const master = this.cfg.llmProviderSecret;
    if (!master) throw new RuntimeSettingsSecretError(key, "missing");
    if (master.length < 8) {
      throw new RuntimeSettingsSecretError(key, "invalid");
    }
    try {
      return decryptSecret(stored.ciphertext, master);
    } catch {
      throw new RuntimeSettingsSecretError(key, "decrypt_failed");
    }
  }

  private async persistVersion(input: {
    nextDoc: RuntimeSettingsDoc;
    previousDoc: RuntimeSettingsDoc | null;
    changed: RuntimeSettingKey[];
    action: RuntimeSettingsHistoryRecord["action"];
    rolledBackFrom?: number;
  }): Promise<void> {
    const nextDoc = input.nextDoc;
    const revision = revisionOf(nextDoc);
    const record: RuntimeSettingsHistoryRecord = {
      revision,
      digest: documentDigest(nextDoc),
      updatedAt: nextDoc.updatedAt,
      updatedBy: nextDoc.updatedBy,
      action: input.action,
      changed: input.changed,
      restartRequired: input.changed.filter(
        (key) => SETTING_SPEC_BY_KEY.get(key)?.restart === true,
      ),
      rolledBackFrom: input.rolledBackFrom,
      doc: nextDoc,
      previousValues: { ...(input.previousDoc?.values ?? {}) },
    };
    const emptyHistory = (await this.db.redis.llen(K.runtimeSettingsHistory)) === 0;
    const tx = this.db.redis.multi();
    if (emptyHistory) {
      const previousRevision = input.previousDoc ? revisionOf(input.previousDoc) : 0;
      const previousDoc: RuntimeSettingsDoc = input.previousDoc ?? {
        values: {},
        updatedAt: nextDoc.updatedAt,
        updatedBy: "system",
        revision: 0,
        digest: documentDigest(null),
        secretStorageVersion: 1,
      };
      const baseline: RuntimeSettingsHistoryRecord = {
        revision: previousRevision,
        digest: documentDigest(previousDoc),
        updatedAt: previousDoc.updatedAt,
        updatedBy: previousDoc.updatedBy || "system",
        action: "bootstrap",
        changed: [],
        restartRequired: [],
        doc: previousDoc,
        previousValues: {},
      };
      tx.lpush(K.runtimeSettingsHistory, JSON.stringify(baseline));
    }
    tx.set(K.runtimeSettings, JSON.stringify(nextDoc));
    tx.lpush(K.runtimeSettingsHistory, JSON.stringify(record));
    tx.ltrim(K.runtimeSettingsHistory, 0, RUNTIME_SETTINGS_HISTORY_MAX - 1);
    const result = await tx.exec();
    if (!result || result.some(([err]) => err)) {
      throw new Error("运行时配置版本与历史记录写入失败");
    }
  }

  async rollback(revision: number, actor: string): Promise<PatchResult> {
    if (!Number.isSafeInteger(revision) || revision < 0) {
      throw new RuntimeSettingsRevisionNotFoundError(revision);
    }
    const lock = await this.acquireLock();
    if (!lock) throw new RuntimeSettingsBusyError();
    try {
      const read = await this.readDoc();
      if (!read.ok) throw new RuntimeSettingsUnavailableError(read.error);
      const records = await this.historyRecords(RUNTIME_SETTINGS_HISTORY_MAX);
      const target = records.find((record) => record.revision === revision);
      if (!target) throw new RuntimeSettingsRevisionNotFoundError(revision);
      const current = read.doc;
      const currentValues = current?.values ?? {};
      const targetValues = target.doc.values ?? {};
      const changed = SETTING_SPECS.filter(
        (spec) => canonical(currentValues[spec.key]) !== canonical(targetValues[spec.key]),
      ).map((spec) => spec.key);
      if (!changed.length) {
        return {
          view: this.view(),
          changed: [],
          restartRequired: [],
          warnings: this.warnings(),
        };
      }
      if (!(await this.renewLock(lock))) throw new RuntimeSettingsBusyError();
      const nextDoc: RuntimeSettingsDoc = {
        values: { ...targetValues },
        updatedAt: new Date().toISOString(),
        updatedBy: actor || "admin",
        revision: revisionOf(current) + 1,
        digest: digestOf(targetValues),
        secretStorageVersion: 1,
      };
      await this.persistVersion({
        nextDoc,
        previousDoc: current,
        changed,
        action: "rollback",
        rolledBackFrom: revision,
      });
      this.lastSeen = "";
      await this.refresh();
      return {
        view: this.view(),
        changed,
        restartRequired: changed.filter(
          (key) => SETTING_SPEC_BY_KEY.get(key)?.restart === true,
        ),
        warnings: this.warnings(),
      };
    } finally {
      await this.releaseLock(lock);
    }
  }

  private async patchLocked(
    input: {
      patch?: Record<string, unknown>;
      reset?: string[];
      resetAll?: boolean;
      actor: string;
    },
    lockToken: string,
  ): Promise<PatchResult> {
    // Read from Redis, not local state — this node's snapshot is up to 5s old.
    const read = await this.readDoc();
    // Writing a merge derived from a failed read would persist an empty base
    // and destroy every other override fleet-wide. resetAll is the exception:
    // it discards the base by definition, so it stays available as the
    // in-product recovery path even when the stored doc is unreadable.
    if (!read.ok && !input.resetAll) {
      throw new RuntimeSettingsUnavailableError(read.error);
    }
    const doc = read.ok ? read.doc : null;
    const values: Partial<Record<RuntimeSettingKey, StoredSettingValue>> = {
      ...(doc?.values ?? {}),
    };
    const changed: RuntimeSettingKey[] = [];

    // A corrupt document must still be clearable even when `changed` comes out
    // empty (nothing readable to name), otherwise the recovery path is a no-op.
    let forceWrite = false;
    if (input.resetAll) {
      // Fall back to this node's known overrides when the stored doc could not
      // be read, so the audit record still names what was cleared.
      const known = read.ok
        ? Object.keys(values)
        : Object.keys(this.overrides);
      for (const k of known) {
        if (isRuntimeSettingKey(k)) changed.push(k);
      }
      for (const k of Object.keys(values)) {
        delete values[k as RuntimeSettingKey];
      }
      forceWrite = !read.ok;
    }

    for (const k of input.reset ?? []) {
      if (!isRuntimeSettingKey(k)) continue;
      if (values[k] !== undefined) {
        delete values[k];
        changed.push(k);
      }
    }

    for (const [k, rawValue] of Object.entries(input.patch ?? {})) {
      if (!isRuntimeSettingKey(k)) continue;
      const spec = SETTING_SPEC_BY_KEY.get(k)!;
      if (spec.type === "secret") {
        const s = typeof rawValue === "string" ? rawValue.trim() : "";
        // Never let the masked placeholder round-trip back in as a real value.
        if (!s || s === SECRET_MASK) continue;
        if (s === SECRET_CLEAR) {
          if (values[k] !== "") {
            values[k] = "";
            changed.push(k);
          }
          continue;
        }
        const current = this.decryptStoredRuntimeSecret(k, values[k]);
        if (current !== s) {
          values[k] = this.encryptRuntimeSecret(k, s);
          changed.push(k);
        }
        continue;
      }
      const coerced = coerceSetting(spec, rawValue);
      if (coerced === null) {
        if (spec.normalize) throw new InvalidRuntimeSettingError(k);
        continue;
      }
      if (k === "llmBaseUrl") {
        try {
          await assertSafePlatformEndpoint(String(coerced), {
            allowPrivateNetwork: this.cfg.llmAllowPrivateNetwork,
            allowInsecureHttp: this.cfg.llmAllowInsecureHttp,
          }, this.resolvePlatformHost);
        } catch (err) {
          if (err instanceof UnsafePlatformEndpointError) {
            throw new InvalidRuntimeSettingError(k, err.reason);
          }
          throw err;
        }
      }
      // Setting a key back to its env default drops the override entirely,
      // so a later .env change is picked up again.
      if (coerced === this.envDefaults[k]) {
        if (values[k] !== undefined) {
          delete values[k];
          changed.push(k);
        }
        continue;
      }
      if (values[k] !== coerced) {
        values[k] = coerced;
        changed.push(k);
      }
    }

    const nextRevision = (doc ? revisionOf(doc) : this.revision) + 1;
    const nextDoc: RuntimeSettingsDoc = {
      values,
      updatedAt: new Date().toISOString(),
      updatedBy: input.actor || "admin",
      revision: nextRevision,
      digest: digestOf(values),
      secretStorageVersion: 1,
    };
    if (changed.length || forceWrite) {
      if (!(await this.renewLock(lockToken))) {
        throw new RuntimeSettingsBusyError();
      }
      await this.persistVersion({
        nextDoc,
        previousDoc: doc,
        changed: [...new Set(changed)],
        action: input.resetAll ? "reset" : "update",
      });
    }
    // Force the next refresh() to re-apply even if the doc string matches.
    this.lastSeen = "";
    await this.refresh();

    const uniqueChanged = [...new Set(changed)];
    return {
      view: this.view(),
      changed: uniqueChanged,
      restartRequired: uniqueChanged.filter(
        (k) => SETTING_SPEC_BY_KEY.get(k)?.restart === true,
      ),
      warnings: this.warnings(),
    };
  }
}
