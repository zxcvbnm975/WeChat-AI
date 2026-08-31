/**
 * Source acceptance gate for local development and CI.
 *
 * It does not call WeChat or a real LLM, but it intentionally requires a
 * disposable Redis database so the Redis integration tests cannot silently
 * skip. Never fall back to REDIS_URL: that variable commonly points at the
 * production database through the repository's .env file.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultRedisUrl = "redis://127.0.0.1:6379/15";
const acceptRedisUrl = (
  process.env.ACCEPT_REDIS_URL || defaultRedisUrl
).trim();

function enabled(value) {
  return value === "1" || value?.toLowerCase() === "true";
}

function fail(message) {
  console.error(`\nACCEPTANCE CONFIG ERROR: ${message}`);
  process.exit(2);
}

function parseAcceptanceRedisUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail("ACCEPT_REDIS_URL must be a valid redis:// or rediss:// URL");
  }
  if (url.protocol !== "redis:" && url.protocol !== "rediss:") {
    fail("ACCEPT_REDIS_URL must use redis:// or rediss://");
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const loopback =
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "::1";
  if (!loopback && !enabled(process.env.ACCEPT_ALLOW_REMOTE_REDIS)) {
    fail(
      "remote Redis is blocked by default. Use a disposable database and set " +
        "ACCEPT_ALLOW_REMOTE_REDIS=1 only when that remote database is dedicated to acceptance",
    );
  }
  return { url, loopback };
}

function maskedRedisUrl(url) {
  const copy = new URL(url);
  if (copy.password) copy.password = "***";
  return copy.toString();
}

const parsedRedis = parseAcceptanceRedisUrl(acceptRedisUrl);
const acceptanceEnv = {
  ...process.env,
  ACCEPT_REDIS_URL: acceptRedisUrl,
  REDIS_URL: acceptRedisUrl,
  TEST_REDIS_URL: acceptRedisUrl,
  REQUIRE_REDIS_TESTS: "1",
  NODE_ENV: "test",
  WRANGLER_SEND_METRICS: "false",
};

function run(label, cmd, args, env = acceptanceEnv) {
  console.log(`\n=== ${label} ===`);
  console.log(`> ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, {
    cwd: root,
    env,
    encoding: "utf8",
    shell: true,
    stdio: "inherit",
  });
  if (r.error) {
    console.error(`FAILED to start ${cmd}: ${r.error.message}`);
    process.exit(1);
  }
  if (r.status !== 0) {
    const detail = r.signal ? `signal ${r.signal}` : `exit ${r.status}`;
    console.error(`FAILED: ${cmd} ${args.join(" ")} (${detail})`);
    process.exit(r.status ?? 1);
  }
}

console.log("=== WeChat-AI source acceptance ===");
console.log("root:", root);
console.log("redis:", maskedRedisUrl(parsedRedis.url));
console.log(
  parsedRedis.loopback
    ? "redis safety: loopback database (acceptance never runs FLUSHDB)"
    : "redis safety: remote database explicitly allowed; it must be disposable",
);

run("TypeScript typecheck", "pnpm", ["typecheck"]);
run("Workspace build", "pnpm", ["build"]);
// Seed first: this doubles as a hard Redis preflight before tests. The tests
// must not downgrade a missing Redis dependency to a skipped green result.
run("Redis seed and connection preflight", "pnpm", ["db:seed"]);
run("Workspace tests (Redis required)", "pnpm", ["test"]);

// structural checks
const required = [
  ".github/workflows/ci.yml",
  "apps/api/public/admin.html",
  "apps/api/public/chatflow.html",
  "apps/api/src/runtime-config.ts",
  "docs/runbook.md",
  "docs/e2e-checklist.md",
  "docs/admin-api.md",
  "docs/ai-gateway.md",
  "docs/chatflow.md",
  "docs/adr/0001-ilink-direct.md",
  "packages/ilink/src/client.ts",
  "packages/core/src/chat-service.ts",
  "packages/core/src/chatflow/engine.ts",
  "packages/db/src/worker-fleet.ts",
  "packages/db/src/llm-provider-repos.ts",
  "huggingface/wechat-ai-tools/app.py",
  "huggingface/wechat-ai-tools/Dockerfile",
  "huggingface/wechat-ai-tools/tests/test_security.py",
  "cloudflare-worker/src/index.ts",
  "cloudflare-worker/wrangler.toml",
];
console.log("\n=== Required source files ===");
for (const rel of required) {
  const p = path.join(root, rel);
  if (!fs.existsSync(p)) {
    console.error("MISSING file:", rel);
    process.exit(1);
  }
  console.log("  ✓ file", rel);
}

console.log("\n=== SOURCE ACCEPTANCE: PASS ===");
console.log("Real-device E2E still needs: pnpm ilink:login + a real LLM key");
console.log("See docs/e2e-checklist.md");
