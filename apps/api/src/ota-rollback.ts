import fs from "node:fs";
import path from "node:path";
import { isAllowedOtaPath, normalizeOtaPath } from "@wechat-ai/db";

export const OTA_ROLLBACK_MARKER = ".wa-ota-pending.json";

export interface OtaRollbackFile {
  path: string;
  existed: boolean;
}

export interface OtaRollbackMarker {
  schemaVersion: 1;
  targetVersion: string;
  previousVersion: string;
  backupDir: string;
  createdAt: string;
  readyToBoot: boolean;
  bootAttempts: number;
  versionStampBase64: string | null;
  files: OtaRollbackFile[];
}

function markerPath(repoRoot: string): string {
  return path.join(path.resolve(repoRoot), OTA_ROLLBACK_MARKER);
}

function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

function safeVersionDir(version: string): string {
  return version.replace(/[^0-9A-Za-z._+-]/g, "_").slice(0, 64) || "unknown";
}

export function readPendingOtaRollback(repoRoot: string): OtaRollbackMarker | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath(repoRoot), "utf8"));
    return parsed?.schemaVersion === 1 ? (parsed as OtaRollbackMarker) : null;
  } catch {
    return null;
  }
}

export function prepareOtaRollback(input: {
  repoRoot: string;
  targetVersion: string;
  previousVersion: string;
  files: string[];
}): OtaRollbackMarker {
  const root = path.resolve(input.repoRoot);
  if (readPendingOtaRollback(root)) {
    throw new Error("ota_previous_boot_not_confirmed");
  }
  const backupDir = `.wa-backup/${safeVersionDir(input.targetVersion)}`;
  const backupRoot = path.join(root, ...backupDir.split("/"));
  fs.rmSync(backupRoot, { recursive: true, force: true });
  fs.mkdirSync(backupRoot, { recursive: true });

  const rows: OtaRollbackFile[] = [];
  for (const raw of input.files) {
    const rel = normalizeOtaPath(raw);
    if (!rel || !isAllowedOtaPath(rel)) throw new Error(`path_not_allowed:${raw}`);
    const dest = path.join(root, ...rel.split("/"));
    const existed = fs.existsSync(dest) && fs.statSync(dest).isFile();
    if (existed) {
      const backup = path.join(backupRoot, ...rel.split("/"));
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      fs.copyFileSync(dest, backup);
    }
    rows.push({ path: rel, existed });
  }
  let versionStampBase64: string | null = null;
  const stamp = path.join(root, ".wa-version");
  if (fs.existsSync(stamp) && fs.statSync(stamp).isFile()) {
    versionStampBase64 = fs.readFileSync(stamp).toString("base64");
  }
  const marker: OtaRollbackMarker = {
    schemaVersion: 1,
    targetVersion: input.targetVersion,
    previousVersion: input.previousVersion,
    backupDir,
    createdAt: new Date().toISOString(),
    readyToBoot: false,
    bootAttempts: 0,
    versionStampBase64,
    files: rows,
  };
  writeJsonAtomic(markerPath(root), marker);
  return marker;
}

export function markOtaRollbackReady(repoRoot: string): void {
  const marker = readPendingOtaRollback(repoRoot);
  if (!marker) throw new Error("ota_rollback_marker_missing");
  marker.readyToBoot = true;
  writeJsonAtomic(markerPath(repoRoot), marker);
}

export function restorePendingOtaRollback(repoRoot: string): boolean {
  const root = path.resolve(repoRoot);
  const marker = readPendingOtaRollback(root);
  if (!marker) return false;
  const backupRoot = path.resolve(root, ...marker.backupDir.split("/"));
  const allowedBackupRoot = path.join(root, ".wa-backup") + path.sep;
  if (!backupRoot.startsWith(allowedBackupRoot)) {
    throw new Error("ota_backup_path_invalid");
  }
  for (const row of marker.files) {
    const rel = normalizeOtaPath(row.path);
    if (!rel || !isAllowedOtaPath(rel)) throw new Error(`path_not_allowed:${row.path}`);
    const dest = path.join(root, ...rel.split("/"));
    if (row.existed) {
      const backup = path.join(backupRoot, ...rel.split("/"));
      if (!fs.existsSync(backup)) throw new Error(`ota_backup_missing:${rel}`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(backup, dest);
    } else {
      fs.rmSync(dest, { force: true });
    }
  }
  const stamp = path.join(root, ".wa-version");
  if (marker.versionStampBase64 === null) fs.rmSync(stamp, { force: true });
  else fs.writeFileSync(stamp, Buffer.from(marker.versionStampBase64, "base64"));
  fs.rmSync(markerPath(root), { force: true });
  fs.rmSync(backupRoot, { recursive: true, force: true });
  return true;
}

export function confirmPendingOtaRollback(
  repoRoot: string,
  runningVersion: string,
): boolean {
  const marker = readPendingOtaRollback(repoRoot);
  if (!marker || marker.targetVersion !== runningVersion) return false;
  const root = path.resolve(repoRoot);
  fs.rmSync(markerPath(root), { force: true });
  const backupRoot = path.resolve(root, ...marker.backupDir.split("/"));
  const allowedBackupRoot = path.join(root, ".wa-backup") + path.sep;
  if (backupRoot.startsWith(allowedBackupRoot)) {
    fs.rmSync(backupRoot, { recursive: true, force: true });
  }
  return true;
}
