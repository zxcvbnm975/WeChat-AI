/**
 * Immutable Docker PID 1 / OTA boot guard.
 * This file is deliberately excluded from OTA packs; update it via a new image.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const markerFile = path.join(root, ".wa-ota-pending.json");
const apiDir = path.join(root, "apps", "api");

function readMarker() {
  try {
    const value = JSON.parse(fs.readFileSync(markerFile, "utf8"));
    return value?.schemaVersion === 1 ? value : null;
  } catch {
    return null;
  }
}

function writeMarker(value) {
  const tmp = `${markerFile}.launcher.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, markerFile);
}

function allowedPath(rel) {
  return (
    typeof rel === "string" &&
    !path.isAbsolute(rel) &&
    !rel.split(/[\\/]+/).some((part) => !part || part === "." || part === "..")
  );
}

function restore(marker, reason) {
  const backupRoot = path.resolve(root, ...String(marker.backupDir || "").split("/"));
  const allowedRoot = path.join(root, ".wa-backup") + path.sep;
  if (!backupRoot.startsWith(allowedRoot)) throw new Error("ota_backup_path_invalid");
  for (const row of marker.files || []) {
    if (!allowedPath(row.path)) throw new Error(`ota_restore_path_invalid:${row.path}`);
    const dest = path.resolve(root, ...row.path.split("/"));
    if (!dest.startsWith(root + path.sep)) throw new Error("ota_restore_escape");
    if (row.existed) {
      const backup = path.resolve(backupRoot, ...row.path.split("/"));
      if (!backup.startsWith(backupRoot + path.sep) || !fs.existsSync(backup)) {
        throw new Error(`ota_backup_missing:${row.path}`);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(backup, dest);
    } else {
      fs.rmSync(dest, { force: true });
    }
  }
  const stamp = path.join(root, ".wa-version");
  if (marker.versionStampBase64 == null) fs.rmSync(stamp, { force: true });
  else fs.writeFileSync(stamp, Buffer.from(marker.versionStampBase64, "base64"));
  fs.rmSync(markerFile, { force: true });
  fs.rmSync(backupRoot, { recursive: true, force: true });
  console.error(`[ota-guard] restored ${marker.previousVersion || "previous version"}: ${reason}`);
}

let bootMarker = readMarker();
if (bootMarker && (!bootMarker.readyToBoot || Number(bootMarker.bootAttempts || 0) >= 1)) {
  restore(bootMarker, bootMarker.readyToBoot ? "previous boot was not confirmed" : "interrupted apply");
  bootMarker = null;
} else if (bootMarker) {
  bootMarker.bootAttempts = 1;
  writeMarker(bootMarker);
  console.log(`[ota-guard] trying ${bootMarker.targetVersion}; waiting for boot confirmation`);
}

const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
  cwd: apiDir,
  env: process.env,
  stdio: "inherit",
});

let externalShutdown = false;
let forcedRollback = false;
let forceKillTimer = null;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    externalShutdown = true;
    if (!child.killed) child.kill(signal);
  });
}

const timeoutSec = Math.max(30, Number(process.env.OTA_BOOT_CONFIRM_TIMEOUT_SEC || "180") || 180);
const guardStartedAt = Date.now();
const guardTimer = bootMarker
  ? setInterval(() => {
      if (!fs.existsSync(markerFile)) {
        clearInterval(guardTimer);
        console.log(`[ota-guard] ${bootMarker.targetVersion} boot confirmed`);
        return;
      }
      const age = Date.now() - guardStartedAt;
      if (age < timeoutSec * 1000 || forcedRollback || externalShutdown) return;
      forcedRollback = true;
      console.error(`[ota-guard] boot confirmation timed out after ${timeoutSec}s`);
      child.kill("SIGTERM");
      forceKillTimer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    }, 2_000)
  : null;
guardTimer?.unref();

child.on("exit", (code, signal) => {
  if (guardTimer) clearInterval(guardTimer);
  if (forceKillTimer) clearTimeout(forceKillTimer);
  const pending = readMarker();
  if (!externalShutdown && pending && bootMarker) {
    try {
      restore(pending, forcedRollback ? "health confirmation timeout" : `app exited ${code ?? signal}`);
    } catch (err) {
      console.error("[ota-guard] rollback failed", err);
    }
  }
  process.exit(externalShutdown ? 0 : (code ?? 1));
});

child.on("error", (err) => {
  console.error("[ota-guard] failed to launch API", err);
  process.exit(1);
});
