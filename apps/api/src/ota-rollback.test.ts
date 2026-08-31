import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  confirmPendingOtaRollback,
  markOtaRollbackReady,
  prepareOtaRollback,
  readPendingOtaRollback,
  restorePendingOtaRollback,
} from "./ota-rollback.js";

describe("OTA local rollback", () => {
  it("restores replaced and newly-created files plus the version stamp", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wa-ota-rb-"));
    try {
      const oldFile = path.join(root, "apps", "api", "src", "index.ts");
      const newFile = path.join(root, "apps", "api", "src", "new.ts");
      fs.mkdirSync(path.dirname(oldFile), { recursive: true });
      fs.writeFileSync(oldFile, "old");
      fs.writeFileSync(path.join(root, ".wa-version"), "1.0.0\n");
      prepareOtaRollback({
        repoRoot: root,
        targetVersion: "2.0.0",
        previousVersion: "1.0.0",
        files: ["apps/api/src/index.ts", "apps/api/src/new.ts"],
      });
      fs.writeFileSync(oldFile, "new");
      fs.writeFileSync(newFile, "created");
      fs.writeFileSync(path.join(root, ".wa-version"), "2.0.0\n");
      markOtaRollbackReady(root);

      assert.equal(restorePendingOtaRollback(root), true);
      assert.equal(fs.readFileSync(oldFile, "utf8"), "old");
      assert.equal(fs.existsSync(newFile), false);
      assert.equal(fs.readFileSync(path.join(root, ".wa-version"), "utf8"), "1.0.0\n");
      assert.equal(readPendingOtaRollback(root), null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("cleans the backup only after the matching version confirms boot", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wa-ota-confirm-"));
    try {
      const file = path.join(root, "apps", "api", "src", "index.ts");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "old");
      prepareOtaRollback({
        repoRoot: root,
        targetVersion: "2.0.0",
        previousVersion: "1.0.0",
        files: ["apps/api/src/index.ts"],
      });
      markOtaRollbackReady(root);
      assert.equal(confirmPendingOtaRollback(root, "1.0.0"), false);
      assert.ok(readPendingOtaRollback(root));
      assert.equal(confirmPendingOtaRollback(root, "2.0.0"), true);
      assert.equal(readPendingOtaRollback(root), null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
