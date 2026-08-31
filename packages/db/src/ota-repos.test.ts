import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { describe, it } from "node:test";
import {
  buildReleaseMeta,
  computePackSha256,
  diffReleaseFiles,
  assertReleaseSignature,
  otaPublicKeyId,
  releaseSignaturePayload,
  sha256Buffer,
  verifyReleaseSignature,
} from "./ota-repos.js";

describe("ota-repos pure helpers", () => {
  it("builds meta and pack hash", () => {
    const a = {
      path: "apps/api/src/a.ts",
      sha256: "a".repeat(64),
      size: 10,
    };
    const b = {
      path: "package.json",
      sha256: "b".repeat(64),
      size: 20,
    };
    const meta = buildReleaseMeta({ version: "0.3.0", files: [b, a] });
    assert.equal(meta.version, "0.3.0");
    assert.equal(meta.fileCount, 2);
    assert.equal(meta.requiresInstall, true); // package.json
    assert.equal(meta.totalBytes, 30);
    assert.equal(meta.packSha256, computePackSha256(meta.files));
    assert.equal(meta.files[0]!.path, "apps/api/src/a.ts");
  });

  it("rejects bad paths", () => {
    assert.throws(
      () =>
        buildReleaseMeta({
          version: "1.0.0",
          files: [{ path: ".env", sha256: "c".repeat(64), size: 1 }],
        }),
      /path_not_allowed/,
    );
  });

  it("diffs local hashes", () => {
    const meta = buildReleaseMeta({
      version: "1.0.0",
      files: [
        { path: "apps/api/src/a.ts", sha256: "a".repeat(64), size: 1 },
        { path: "apps/api/src/b.ts", sha256: "b".repeat(64), size: 1 },
      ],
    });
    const local = new Map<string, string>([["apps/api/src/a.ts", "a".repeat(64)]]);
    const needed = diffReleaseFiles(meta, local);
    assert.equal(needed.length, 1);
    assert.equal(needed[0]!.path, "apps/api/src/b.ts");
  });

  it("hashes buffers", () => {
    const h = sha256Buffer(Buffer.from("hello"));
    assert.equal(h.length, 64);
    assert.equal(h, sha256Buffer(Buffer.from("hello")));
  });

  it("verifies an offline Ed25519 release signature and rejects tampering", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const unsigned = buildReleaseMeta({
      version: "1.2.3",
      files: [
        { path: "apps/api/src/index.ts", sha256: "d".repeat(64), size: 42 },
      ],
    });
    const signed = {
      ...unsigned,
      signature: {
        algorithm: "ed25519" as const,
        keyId: otaPublicKeyId(publicPem),
        value: sign(null, releaseSignaturePayload(unsigned), privateKey).toString("base64"),
      },
    };
    assert.equal(verifyReleaseSignature(signed, publicPem), true);
    assert.doesNotThrow(() =>
      assertReleaseSignature(signed, { publicKeyPem: publicPem, required: true }),
    );
    assert.equal(
      verifyReleaseSignature({ ...signed, totalBytes: signed.totalBytes + 1 }, publicPem),
      false,
    );
    assert.throws(
      () => assertReleaseSignature(unsigned, { publicKeyPem: publicPem, required: true }),
      /ota_signature_required/,
    );
  });

  it("rejects a non-Ed25519 OTA trust key", () => {
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
    assert.throws(() => otaPublicKeyId(pem), /must_be_ed25519/);
  });
});
