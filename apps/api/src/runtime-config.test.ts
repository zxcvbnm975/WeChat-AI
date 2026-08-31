import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { K, type Db } from "@wechat-ai/db";
import {
  isCorsOriginAllowed,
  loadConfig,
  type AppConfig,
} from "./config.js";
import {
  RuntimeConfigManager,
  InvalidRuntimeSettingError,
  RuntimeSettingsBusyError,
  RuntimeSettingsSecretError,
  RuntimeSettingsUnavailableError,
  SECRET_CLEAR,
  SECRET_MASK,
} from "./runtime-config.js";
import type { RuntimeSettingKey } from "./runtime-settings-spec.js";
import {
  coerceSetting,
  SETTING_SPECS,
  SETTING_SPEC_BY_KEY,
} from "./runtime-settings-spec.js";

/**
 * Minimal in-memory stand-in for the Redis surface the manager touches:
 * one JSON doc plus the SET NX lock guarding its read-modify-write.
 */
type FakeDb = Db & {
  store: Map<string, unknown>;
  strings: Map<string, string>;
  lists: Map<string, string[]>;
  sets: Map<string, Set<string>>;
  zsets: Map<string, Map<string, number>>;
};

function fakeDb(): FakeDb {
  const store = new Map<string, unknown>();
  const strings = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const sets = new Map<string, Set<string>>();
  const zsets = new Map<string, Map<string, number>>();
  return {
    store,
    strings,
    lists,
    sets,
    zsets,
    async getJson<T>(key: string): Promise<T | null> {
      return (store.get(key) as T) ?? null;
    },
    async mgetJson<T>(keys: string[]): Promise<Array<T | null>> {
      return keys.map((key) => (store.get(key) as T) ?? null);
    },
    async setJson(key: string, value: unknown): Promise<void> {
      store.set(key, JSON.parse(JSON.stringify(value)));
    },
    async del(...keys: string[]): Promise<void> {
      for (const k of keys) {
        store.delete(k);
        strings.delete(k);
      }
    },
    redis: {
      async llen(key: string): Promise<number> {
        return lists.get(key)?.length ?? 0;
      },
      async lrange(key: string, start: number, end: number): Promise<string[]> {
        const rows = lists.get(key) ?? [];
        return rows.slice(start, end < 0 ? undefined : end + 1);
      },
      async sadd(key: string, ...members: string[]): Promise<number> {
        const set = sets.get(key) ?? new Set<string>();
        let added = 0;
        for (const member of members) {
          if (!set.has(member)) added++;
          set.add(member);
        }
        sets.set(key, set);
        return added;
      },
      async smembers(key: string): Promise<string[]> {
        return [...(sets.get(key) ?? [])];
      },
      async srem(key: string, ...members: string[]): Promise<number> {
        const set = sets.get(key);
        if (!set) return 0;
        let removed = 0;
        for (const member of members) if (set.delete(member)) removed++;
        return removed;
      },
      async zadd(key: string, score: number, member: string): Promise<number> {
        const set = zsets.get(key) ?? new Map<string, number>();
        const added = set.has(member) ? 0 : 1;
        set.set(member, Number(score));
        zsets.set(key, set);
        return added;
      },
      async zrange(key: string, start: number, end: number): Promise<string[]> {
        const rows = [...(zsets.get(key) ?? new Map<string, number>())]
          .sort((a, b) => a[1] - b[1])
          .map(([member]) => member);
        return rows.slice(start, end < 0 ? undefined : end + 1);
      },
      async zrem(key: string, ...members: string[]): Promise<number> {
        const set = zsets.get(key);
        if (!set) return 0;
        let removed = 0;
        for (const member of members) if (set.delete(member)) removed++;
        return removed;
      },
      async zremrangebyscore(key: string, min: number, max: number): Promise<number> {
        const set = zsets.get(key);
        if (!set) return 0;
        let removed = 0;
        for (const [member, score] of [...set]) {
          if (score >= Number(min) && score <= Number(max)) {
            set.delete(member);
            removed++;
          }
        }
        return removed;
      },
      multi() {
        const ops: Array<() => unknown> = [];
        const api = {
          set(key: string, value: string) {
            ops.push(() => {
              strings.set(key, value);
              store.set(key, JSON.parse(value));
              return "OK";
            });
            return api;
          },
          lpush(key: string, ...values: string[]) {
            ops.push(() => {
              const rows = lists.get(key) ?? [];
              rows.unshift(...values);
              lists.set(key, rows);
              return rows.length;
            });
            return api;
          },
          ltrim(key: string, start: number, end: number) {
            ops.push(() => {
              const rows = lists.get(key) ?? [];
              lists.set(key, rows.slice(start, end < 0 ? undefined : end + 1));
              return "OK";
            });
            return api;
          },
          async exec() {
            return ops.map((op) => [null, op()] as [null, unknown]);
          },
        };
        return api;
      },
      async set(
        key: string,
        value: string,
        _ex?: string,
        _ttl?: number,
        nx?: string,
      ): Promise<string | null> {
        if (nx === "NX" && strings.has(key)) return null;
        strings.set(key, value);
        return "OK";
      },
      async get(key: string): Promise<string | null> {
        return strings.get(key) ?? null;
      },
      async eval(
        script: string,
        _numKeys: number,
        key: string,
        owner: string,
        _ttl?: string,
      ): Promise<number> {
        if (strings.get(key) !== owner) return 0;
        if (script.includes('redis.call("del"')) {
          strings.delete(key);
        }
        // The in-memory fake does not model TTL; an owned EXPIRE succeeds.
        return 1;
      },
    },
  } as unknown as FakeDb;
}

function baseConfig(env: Record<string, string> = {}): AppConfig {
  return loadConfig({
    REDIS_URL: "redis://127.0.0.1:6379",
    LLM_PROVIDER_SECRET: "runtime-settings-test-master-key",
    ...env,
  } as NodeJS.ProcessEnv);
}

describe("runtime settings spec", () => {
  it("every spec key exists on AppConfig", () => {
    const cfg = baseConfig() as unknown as Record<string, unknown>;
    for (const spec of SETTING_SPECS) {
      assert.ok(
        spec.key in cfg,
        `${spec.key} is declared in the registry but missing from AppConfig`,
      );
    }
  });

  it("excludes bootstrap-critical config", () => {
    const forbidden = [
      "redisUrl",
      "llmProviderSecret",
      "rateLimitKeySecret",
      "originProxySecret",
      "sessionCookieName",
      "cookieSecure",
      "corsOrigins",
      "host",
      "port",
      "token",
      "adminIds",
      "repoRoot",
      "appVersion",
    ];
    for (const k of forbidden) {
      assert.ok(
        !SETTING_SPEC_BY_KEY.has(k as RuntimeSettingKey),
        `${k} must stay env-only`,
      );
    }
  });

  /**
   * Guard rail: every AppConfig field must be a deliberate decision — either
   * admin-editable or explicitly listed as env-only. Adding a new config field
   * fails this test until it is classified, which is what keeps the panel from
   * silently drifting out of date.
   */
  it("classifies every AppConfig field as editable or env-only", () => {
    const ENV_ONLY = new Set([
      // bootstrap / connection
      "redisUrl",
      "host",
      "port",
      "repoRoot",
      // vision endpoint credentials — same trust level as the platform LLM
      "visionBaseUrl",
      "visionApiKey",
      "llmAllowPrivateNetwork",
      "llmAllowInsecureHttp",
      // vision endpoint credentials — dialed directly like the platform LLM,
      // and they fall back to it when empty, so same rule applies
      "visionBaseUrl",
      "visionApiKey",
      // secrets whose rotation breaks stored data or locks admins out
      "llmProviderSecret",
      "rateLimitKeySecret",
      "originProxySecret",
      "token",
      "adminIds",
      // OTA trust roots and rollout safety rails are deployment controls.
      "otaSigningPublicKey",
      "otaRequireSignature",
      "otaRolloutCanaryCount",
      "otaRolloutBatchSize",
      "otaRolloutBakeSec",
      "otaRolloutNodeTimeoutSec",
      "otaBootStabilitySec",
      // cookie / URL surface
      "sessionCookieName",
      "cookieSecure",
      "corsOrigins",
      // derived, not directly settable
      "appVersion",
      "uploadBodyLimit",
      // Observability endpoints/tokens are deployment-level security controls.
      "metricsEnabled",
      "metricsToken",
      "otelExporterEndpoint",
      "otelMetricsEndpoint",
      "otelTracesEndpoint",
      "otelHeaders",
      "otelProtocol",
      "otelServiceName",
      "otelExportIntervalMs",
      "otelTraceSampleRate",
      // no consumer: the default persona comes from the DB is_default flag
      "defaultPersonaSlug",
    ]);
    /**
     * Consumer not written yet. Exposing one of these would give the operator
     * a control that reports success and changes nothing — the same defect we
     * removed DEFAULT_PERSONA_SLUG for. Move to SETTING_SPECS once the read
     * site lands.
     */
    const PENDING_CONSUMER = new Set([
      // declared on ChatServiceOptions, but nothing reads this.opts.visionMode
      "visionMode",
    ]);
    const cfg = baseConfig() as unknown as Record<string, unknown>;
    const unclassified = Object.keys(cfg).filter(
      (k) =>
        !ENV_ONLY.has(k) &&
        !PENDING_CONSUMER.has(k) &&
        !SETTING_SPEC_BY_KEY.has(k as RuntimeSettingKey),
    );
    assert.deepEqual(
      unclassified,
      [],
      `add these to SETTING_SPECS or to the ENV_ONLY list: ${unclassified.join(", ")}`,
    );
  });

  it("has no duplicate keys or env names", () => {
    const keys = new Set<string>();
    const envs = new Set<string>();
    for (const spec of SETTING_SPECS) {
      assert.ok(!keys.has(spec.key), `duplicate key ${spec.key}`);
      assert.ok(!envs.has(spec.env), `duplicate env ${spec.env}`);
      keys.add(spec.key);
      envs.add(spec.env);
    }
  });

  it("clamps numbers into range and parses booleans/csv", () => {
    const steps = SETTING_SPEC_BY_KEY.get("chatflowMaxSteps")!;
    assert.equal(coerceSetting(steps, 9999), 200);
    assert.equal(coerceSetting(steps, -5), 1);
    assert.equal(coerceSetting(steps, "12"), 12);
    assert.equal(coerceSetting(steps, "abc"), null);

    const bool = SETTING_SPEC_BY_KEY.get("webSearchEnabled")!;
    assert.equal(coerceSetting(bool, "true"), true);
    assert.equal(coerceSetting(bool, "0"), false);

    const csv = SETTING_SPEC_BY_KEY.get("chatflowHttpAllowlist")!;
    assert.equal(coerceSetting(csv, " a.com , ,b.com "), "a.com,b.com");
  });

  it("normalizes platform URLs and rejects unsafe or malformed values", () => {
    const llmBase = SETTING_SPEC_BY_KEY.get("llmBaseUrl")!;
    const publicBase = SETTING_SPEC_BY_KEY.get("publicBaseUrl")!;
    const model = SETTING_SPEC_BY_KEY.get("llmModel")!;

    assert.equal(
      coerceSetting(llmBase, " https://api.example.com/v1/ "),
      "https://api.example.com/v1",
    );
    assert.equal(
      coerceSetting(publicBase, "https://ai.example.com/"),
      "https://ai.example.com",
    );
    assert.equal(coerceSetting(publicBase, "https://ai.example.com/app"), null);
    assert.equal(coerceSetting(publicBase, "ftp://ai.example.com"), null);
    assert.equal(
      coerceSetting(llmBase, "https://user:pass@api.example.com/v1"),
      null,
    );
    assert.equal(coerceSetting(llmBase, "https://api.example.com/v1?q=1"), null);
    assert.equal(coerceSetting(model, "  gpt-4.1-mini  "), "gpt-4.1-mini");
    assert.equal(coerceSetting(model, "   "), null);
  });

  it("marks platform settings as restart-gated and the API key as secret", () => {
    for (const key of [
      "llmBaseUrl",
      "llmApiKey",
      "llmModel",
      "publicBaseUrl",
    ] as const) {
      const spec = SETTING_SPEC_BY_KEY.get(key)!;
      assert.equal(spec.group, "platform");
      assert.equal(spec.restart, true);
    }
    assert.equal(SETTING_SPEC_BY_KEY.get("llmApiKey")!.type, "secret");
  });
});

describe("RuntimeConfigManager", () => {
  let db: ReturnType<typeof fakeDb>;
  let cfg: AppConfig;
  let applied: Array<Set<RuntimeSettingKey>>;
  let mgr: RuntimeConfigManager;

  beforeEach(async () => {
    db = fakeDb();
    cfg = baseConfig({ WEB_SEARCH_ENABLED: "false", CHATFLOW_MAX_STEPS: "32" });
    applied = [];
    mgr = new RuntimeConfigManager(
      db,
      cfg,
      (changed) => applied.push(new Set(changed)),
      () => {},
      async () => ["93.184.216.34"],
    );
    await mgr.init();
  });

  it("starts from env with no overrides", () => {
    const v = mgr.view();
    assert.equal(v.overriddenCount, 0);
    assert.equal(cfg.chatflowMaxSteps, 32);
    assert.equal(applied.length, 0);
  });

  it("loads persisted platform settings before services are constructed", async () => {
    const bootstrapDb = fakeDb();
    bootstrapDb.store.set(K.runtimeSettings, {
      values: {
        llmBaseUrl: "https://boot.example.com/v1",
        llmApiKey: "sk-from-redis",
        llmModel: "boot-model",
        publicBaseUrl: "https://chat.example.com",
      },
      updatedAt: "2026-08-29T00:00:00.000Z",
      updatedBy: "super-admin",
    });
    const bootstrapCfg = baseConfig({ LLM_API_KEY: "" });
    const bootstrapMgr = new RuntimeConfigManager(
      bootstrapDb,
      bootstrapCfg,
      () => {},
      () => {},
    );

    await bootstrapMgr.init();
    assert.equal(bootstrapCfg.llmBaseUrl, "https://boot.example.com/v1");
    assert.equal(bootstrapCfg.llmApiKey, "sk-from-redis");
    assert.equal(bootstrapCfg.llmModel, "boot-model");
    assert.equal(bootstrapCfg.publicBaseUrl, "https://chat.example.com");
    assert.equal(
      bootstrapMgr.view().items.find((i) => i.key === "llmApiKey")!.value,
      SECRET_MASK,
    );
    const migrated = bootstrapDb.store.get(K.runtimeSettings) as {
      values: { llmApiKey: { kind: string; ciphertext: string } };
      secretStorageVersion: number;
    };
    assert.equal(migrated.secretStorageVersion, 1);
    assert.equal(migrated.values.llmApiKey.kind, "encrypted-secret");
    assert.match(migrated.values.llmApiKey.ciphertext, /^v1\./);
    assert.doesNotMatch(JSON.stringify(migrated), /sk-from-redis/);
  });

  it("mutates the live cfg object in place and reports the diff", async () => {
    const r = await mgr.patch({
      patch: { chatflowMaxSteps: 64, webSearchEnabled: true },
      actor: "tester",
    });
    assert.deepEqual(r.changed.sort(), ["chatflowMaxSteps", "webSearchEnabled"]);
    assert.equal(cfg.chatflowMaxSteps, 64);
    assert.equal(cfg.webSearchEnabled, true);
    assert.equal(applied.length, 1);
    assert.ok(applied[0]!.has("chatflowMaxSteps"));
  });

  it("assigns monotonic versions, records masked diffs, and rolls back", async () => {
    const first = await mgr.patch({
      patch: { chatflowMaxSteps: 64, toolsApiKey: "history-secret" },
      actor: "alice",
    });
    const second = await mgr.patch({
      patch: { chatflowMaxSteps: 80 },
      actor: "bob",
    });
    assert.equal(first.view.revision, 1);
    assert.equal(second.view.revision, 2);
    assert.match(second.view.digest, /^[a-f0-9]{16}$/);

    const history = await mgr.history();
    assert.deepEqual(history.map((row) => row.revision), [2, 1, 0]);
    assert.doesNotMatch(JSON.stringify(history), /history-secret/);
    const secretChange = history
      .find((row) => row.revision === 1)!
      .changes.find((change) => change.key === "toolsApiKey")!;
    assert.equal(secretChange.after, "已设置");

    const rolled = await mgr.rollback(1, "carol");
    assert.equal(rolled.view.revision, 3);
    assert.equal(cfg.chatflowMaxSteps, 64);
    assert.equal(cfg.toolsApiKey, "history-secret");
    assert.equal((await mgr.history())[0]!.action, "rollback");
  });

  it("reports API-node convergence independently of worker startup", async () => {
    mgr.start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const admin = await mgr.adminView();
    assert.equal(admin.fleet.summary.total, 1);
    assert.equal(admin.fleet.summary.synced, 1);
    assert.equal(admin.fleet.nodes[0]!.loadedRevision, 0);
    await mgr.stopAsync();
    assert.equal(db.zsets.get(K.runtimeSettingsNodes)?.size ?? 0, 0);
  });

  it("clamps out-of-range input instead of storing it", async () => {
    await mgr.patch({ patch: { chatflowMaxSteps: 100000 }, actor: "t" });
    assert.equal(cfg.chatflowMaxSteps, 200);
  });

  it("drops the override when a value is set back to the env default", async () => {
    await mgr.patch({ patch: { chatflowMaxSteps: 64 }, actor: "t" });
    assert.equal(mgr.view().overriddenCount, 1);
    await mgr.patch({ patch: { chatflowMaxSteps: 32 }, actor: "t" });
    assert.equal(mgr.view().overriddenCount, 0);
    assert.equal(cfg.chatflowMaxSteps, 32);
  });

  it("reset restores the env default", async () => {
    await mgr.patch({ patch: { chatflowMaxSteps: 64 }, actor: "t" });
    const r = await mgr.patch({ reset: ["chatflowMaxSteps"], actor: "t" });
    assert.deepEqual(r.changed, ["chatflowMaxSteps"]);
    assert.equal(cfg.chatflowMaxSteps, 32);
  });

  it("resetAll clears every override", async () => {
    await mgr.patch({
      patch: { chatflowMaxSteps: 64, memoryTopK: 33 },
      actor: "t",
    });
    await mgr.patch({ resetAll: true, actor: "t" });
    assert.equal(mgr.view().overriddenCount, 0);
    assert.equal(cfg.chatflowMaxSteps, 32);
    assert.equal(cfg.memoryTopK, 12);
  });

  it("csv settings round-trip into a string array on cfg", async () => {
    await mgr.patch({
      patch: { chatflowHttpAllowlist: "a.com, b.com" },
      actor: "t",
    });
    assert.deepEqual(cfg.chatflowHttpAllowlist, ["a.com", "b.com"]);
  });

  it("never leaks a secret and treats blank as no-change", async () => {
    await mgr.patch({ patch: { toolsApiKey: "sk-real" }, actor: "t" });
    assert.equal(cfg.toolsApiKey, "sk-real");
    const item = mgr.view().items.find((i) => i.key === "toolsApiKey")!;
    assert.equal(item.value, SECRET_MASK);

    // A blank submit must not wipe the stored key…
    await mgr.patch({ patch: { toolsApiKey: "" }, actor: "t" });
    assert.equal(cfg.toolsApiKey, "sk-real");
    // …and echoing the mask back must not become the literal value.
    await mgr.patch({ patch: { toolsApiKey: SECRET_MASK }, actor: "t" });
    assert.equal(cfg.toolsApiKey, "sk-real");
    // Explicit clear.
    await mgr.patch({ patch: { toolsApiKey: SECRET_CLEAR }, actor: "t" });
    assert.equal(cfg.toolsApiKey, "");
  });

  it("masks platform credentials in the admin view and reports a restart", async () => {
    const r = await mgr.patch({
      patch: {
        llmBaseUrl: "https://llm.example.com/v1/",
        llmApiKey: "sk-platform-real",
        llmModel: "example-chat",
      },
      actor: "super-admin",
    });
    assert.equal(cfg.llmBaseUrl, "https://llm.example.com/v1");
    assert.equal(cfg.llmApiKey, "sk-platform-real");
    assert.equal(cfg.llmModel, "example-chat");
    assert.deepEqual(
      [...r.restartRequired].sort(),
      ["llmApiKey", "llmBaseUrl", "llmModel"],
    );
    const key = r.view.items.find((i) => i.key === "llmApiKey")!;
    assert.equal(key.value, SECRET_MASK);
    assert.equal(key.envDefault, "");

    const stored = db.store.get(K.runtimeSettings) as {
      values: { llmApiKey: { kind: string; ciphertext: string } };
    };
    assert.equal(stored.values.llmApiKey.kind, "encrypted-secret");
    assert.match(stored.values.llmApiKey.ciphertext, /^v1\./);
    assert.doesNotMatch(JSON.stringify(stored), /sk-platform-real/);

    // A second node with the same master key can load the encrypted override.
    const peerCfg = baseConfig({ LLM_API_KEY: "sk-env-fallback" });
    const peer = new RuntimeConfigManager(db, peerCfg, () => {}, () => {});
    await peer.init();
    assert.equal(peerCfg.llmApiKey, "sk-platform-real");
  });

  it("refuses to persist a new secret without a valid master key", async () => {
    const localDb = fakeDb();
    const localCfg = baseConfig({ LLM_PROVIDER_SECRET: "" });
    const localMgr = new RuntimeConfigManager(
      localDb,
      localCfg,
      () => {},
      () => {},
    );
    await localMgr.init();

    await assert.rejects(
      () =>
        localMgr.patch({
          patch: { llmApiKey: "must-not-be-plaintext" },
          actor: "t",
        }),
      (err: unknown) =>
        err instanceof RuntimeSettingsSecretError &&
        err.key === "llmApiKey" &&
        err.cause === "missing",
    );
    assert.equal(localDb.store.has(K.runtimeSettings), false);
  });

  it("falls back to env when an encrypted secret cannot be decrypted", async () => {
    await mgr.patch({
      patch: { llmApiKey: "sk-encrypted-on-node-a" },
      actor: "node-a",
    });
    const peerCfg = baseConfig({
      LLM_PROVIDER_SECRET: "different-runtime-master-key",
      LLM_API_KEY: "sk-safe-env-fallback",
    });
    const peer = new RuntimeConfigManager(db, peerCfg, () => {}, () => {});
    await peer.init();

    assert.equal(peerCfg.llmApiKey, "sk-safe-env-fallback");
    const key = peer.view().items.find((i) => i.key === "llmApiKey")!;
    assert.equal(key.overridden, true);
    assert.ok(
      peer.currentWarnings().some((warning) => warning.includes("无法解密")),
    );
  });

  it("rejects an invalid platform URL without persisting it", async () => {
    await assert.rejects(
      () =>
        mgr.patch({
          patch: { publicBaseUrl: "https://example.com/not-an-origin" },
          actor: "super-admin",
        }),
      (err: unknown) =>
        err instanceof InvalidRuntimeSettingError &&
        err.key === "publicBaseUrl",
    );
    assert.equal(mgr.view().overriddenCount, 0);
    assert.equal(db.store.has("wa:settings:runtime"), false);
  });

  it("rejects a private platform LLM URL unless env explicitly allows it", async () => {
    await assert.rejects(
      () =>
        mgr.patch({
          patch: { llmBaseUrl: "https://127.0.0.1:8443/v1" },
          actor: "super-admin",
        }),
      (err: unknown) =>
        err instanceof InvalidRuntimeSettingError &&
        err.key === "llmBaseUrl" &&
        err.message.includes("内网"),
    );
    assert.equal(db.store.has(K.runtimeSettings), false);

    const privateCfg = baseConfig({ LLM_ALLOW_PRIVATE_NETWORK: "true" });
    const privateMgr = new RuntimeConfigManager(
      db,
      privateCfg,
      () => {},
      () => {},
    );
    await privateMgr.init();
    await privateMgr.patch({
      patch: { llmBaseUrl: "https://127.0.0.1:8443/v1" },
      actor: "super-admin",
    });
    assert.equal(privateCfg.llmBaseUrl, "https://127.0.0.1:8443/v1");
  });

  it("derives CORS from the effective domain without losing explicit origins", async () => {
    const localCfg = baseConfig({
      PUBLIC_BASE_URL: "https://old.example.com",
      CORS_ORIGINS: "https://extra.example.com",
    });
    const localMgr = new RuntimeConfigManager(db, localCfg, () => {}, () => {});
    await localMgr.init();
    assert.equal(isCorsOriginAllowed(localCfg, "https://old.example.com"), true);
    assert.equal(
      isCorsOriginAllowed(localCfg, "https://extra.example.com"),
      true,
    );

    await localMgr.patch({
      patch: { publicBaseUrl: "https://new.example.com/" },
      actor: "super-admin",
    });
    assert.equal(
      isCorsOriginAllowed(localCfg, "https://new.example.com"),
      true,
    );
    assert.equal(
      isCorsOriginAllowed(localCfg, "https://old.example.com"),
      false,
    );
    assert.equal(
      isCorsOriginAllowed(localCfg, "https://extra.example.com"),
      true,
    );
  });

  it("ignores unknown keys", async () => {
    const r = await mgr.patch({
      patch: { redisUrl: "redis://evil", notAKey: 1 },
      actor: "t",
    });
    assert.deepEqual(r.changed, []);
    assert.equal(cfg.redisUrl, "redis://127.0.0.1:6379");
  });

  it("picks up a peer node's write on the next refresh", async () => {
    const peerDb = db;
    const peerCfg = baseConfig({ CHATFLOW_MAX_STEPS: "32" });
    const peer = new RuntimeConfigManager(peerDb, peerCfg, () => {}, () => {});
    await peer.init();

    await mgr.patch({ patch: { chatflowMaxSteps: 77 }, actor: "node-a" });
    assert.equal(peerCfg.chatflowMaxSteps, 32, "not yet refreshed");

    const changed = await peer.refresh();
    assert.equal(changed, true);
    assert.equal(peerCfg.chatflowMaxSteps, 77);
    assert.equal(await peer.refresh(), false, "second refresh is a no-op");
  });

  it("surfaces cross-field warnings without rewriting input", async () => {
    await mgr.patch({
      patch: { leaseTtlSec: 20, leaseRenewSec: 30 },
      actor: "t",
    });
    assert.equal(cfg.leaseTtlSec, 20);
    assert.equal(cfg.leaseRenewSec, 30);
    assert.ok(
      mgr.currentWarnings().some((w) => w.includes("租约 TTL")),
      "expected a lease TTL warning",
    );
  });

  it("keeps uploadBodyLimit consistent with stickerMaxBytes", async () => {
    await mgr.patch({ patch: { stickerMaxBytes: 20 * 1024 * 1024 }, actor: "t" });
    assert.equal(cfg.uploadBodyLimit, 40 * 1024 * 1024);
  });

  it("releases the RMW lock so a second write is not blocked", async () => {
    await mgr.patch({ patch: { chatflowMaxSteps: 40 }, actor: "a" });
    assert.equal(db.strings.has("wa:settings:runtime:lock"), false);
    await mgr.patch({ patch: { memoryTopK: 20 }, actor: "b" });
    assert.equal(cfg.chatflowMaxSteps, 40);
    assert.equal(cfg.memoryTopK, 20);
  });

  it("refuses to write when another node owns the settings lock", async () => {
    db.strings.set(K.runtimeSettingsLock, "another-node-token");
    await assert.rejects(
      () => mgr.patch({ patch: { chatflowMaxSteps: 99 }, actor: "t" }),
      (err: unknown) => err instanceof RuntimeSettingsBusyError,
    );
    assert.equal(db.store.has(K.runtimeSettings), false);
    assert.equal(cfg.chatflowMaxSteps, 32);
    assert.equal(db.strings.get(K.runtimeSettingsLock), "another-node-token");
  });

  it("concurrent writes on two nodes do not lose each other's edits", async () => {
    const peerCfg = baseConfig({ CHATFLOW_MAX_STEPS: "32" });
    const peer = new RuntimeConfigManager(db, peerCfg, () => {}, () => {});
    await peer.init();

    // Both patches race against the same shared store.
    await Promise.all([
      mgr.patch({ patch: { chatflowMaxSteps: 50 }, actor: "node-a" }),
      peer.patch({ patch: { memoryTopK: 40 }, actor: "node-b" }),
    ]);

    await mgr.refresh();
    await peer.refresh();
    assert.equal(cfg.chatflowMaxSteps, 50, "node A's edit survived");
    assert.equal(cfg.memoryTopK, 40, "node B's edit survived");
    assert.equal(mgr.view().overriddenCount, 2);
  });

  it("view() payload matches what the admin page renders", () => {
    const v = mgr.view();
    const groupIds = new Set(v.groups.map((g) => g.id));
    assert.ok(v.items.length > 50, "expected a broad settings surface");
    for (const item of v.items) {
      for (const f of [
        "key",
        "env",
        "group",
        "label",
        "type",
        "value",
        "envDefault",
        "overridden",
        "restart",
      ]) {
        assert.ok(f in item, `${item.key} is missing ${f}`);
      }
      assert.ok(
        groupIds.has(item.group as never),
        `${item.key} points at unknown group ${item.group}`,
      );
      assert.ok(
        ["bool", "int", "float", "string", "csv", "secret"].includes(item.type),
        `${item.key} has unrenderable type ${item.type}`,
      );
    }
    // Every declared group must actually hold at least one row.
    for (const g of v.groups) {
      assert.ok(
        v.items.some((i) => i.group === g.id),
        `group ${g.id} would render empty`,
      );
    }
  });

  it("rejects a log level outside the allowed set", async () => {
    // A bad level would only bite on the NEXT boot (restart:true), where pino
    // throws at Fastify construction and crash-loops every node.
    const r = await mgr.patch({ patch: { logLevel: "verbose" }, actor: "t" });
    assert.deepEqual(r.changed, []);
    assert.equal(cfg.logLevel, "info");
    await mgr.patch({ patch: { logLevel: "debug" }, actor: "t" });
    assert.equal(cfg.logLevel, "debug");
  });

  it("a Redis read failure never wipes stored overrides", async () => {
    await mgr.patch({
      patch: { chatflowMaxSteps: 64, memoryTopK: 33 },
      actor: "t",
    });
    const stored = JSON.parse(
      JSON.stringify(db.store.get("wa:settings:runtime")),
    );

    // Simulate a transient Redis error on the next read.
    const realGet = db.getJson.bind(db);
    let failNext = true;
    (db as { getJson: unknown }).getJson = async (key: string) => {
      if (failNext) {
        failNext = false;
        throw new Error("ETIMEDOUT");
      }
      return realGet(key);
    };

    // refresh() must keep the last good state, not revert to .env.
    assert.equal(await mgr.refresh(), false);
    assert.equal(cfg.chatflowMaxSteps, 64);
    assert.equal(cfg.memoryTopK, 33);

    // patch() must refuse to write rather than persist an empty base.
    failNext = true;
    await assert.rejects(
      () => mgr.patch({ patch: { memoryTopK: 44 }, actor: "t" }),
      (e: unknown) => e instanceof RuntimeSettingsUnavailableError,
    );
    assert.deepEqual(db.store.get("wa:settings:runtime"), stored);
  });

  it("resetAll still works when the stored document is unreadable", async () => {
    await mgr.patch({ patch: { chatflowMaxSteps: 64 }, actor: "t" });
    const realGet = db.getJson.bind(db);
    let fail = true;
    (db as { getJson: unknown }).getJson = async (key: string) => {
      if (fail) throw new Error("bad json");
      return realGet(key);
    };
    const r = await mgr.patch({ resetAll: true, actor: "t" });
    assert.ok(r.changed.includes("chatflowMaxSteps"));
    fail = false;
    await mgr.refresh();
    assert.equal(cfg.chatflowMaxSteps, 32);
    assert.equal(mgr.view().overriddenCount, 0);
  });

  it("resetAll clears a corrupt document even with nothing loaded locally", async () => {
    // The node that boots into a corrupt doc has no overrides of its own, so
    // `changed` is empty — the write must happen anyway or recovery is a no-op.
    db.store.set("wa:settings:runtime", { values: { chatflowMaxSteps: 64 } });
    const realGet = db.getJson.bind(db);
    let fail = true;
    (db as { getJson: unknown }).getJson = async (key: string) => {
      if (fail) throw new Error("Unexpected token in JSON");
      return realGet(key);
    };
    await mgr.patch({ resetAll: true, actor: "t" });
    fail = false;
    const doc = db.store.get("wa:settings:runtime") as { values: object };
    assert.deepEqual(doc.values, {}, "corrupt doc was replaced with an empty one");
  });

  it("survives a malformed stored document", async () => {
    db.store.set("wa:settings:runtime", {
      values: { chatflowMaxSteps: "not-a-number", bogus: 1 },
      updatedAt: "x",
      updatedBy: "y",
    });
    await mgr.refresh();
    assert.equal(cfg.chatflowMaxSteps, 32);
  });
});
