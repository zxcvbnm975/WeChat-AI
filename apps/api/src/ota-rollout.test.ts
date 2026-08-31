import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { selectOtaCanaryIds } from "./ota-rollout.js";

describe("OTA rollout canary selection", () => {
  it("spreads deterministic canaries across regions", () => {
    const nodes = [
      { id: "cn-a", region: "cn" },
      { id: "cn-b", region: "cn" },
      { id: "us-a", region: "us" },
      { id: "eu-a", region: "eu" },
    ];
    const first = selectOtaCanaryIds(nodes, 3);
    const second = selectOtaCanaryIds([...nodes].reverse(), 3);
    assert.deepEqual(first, second);
    assert.equal(new Set(first.map((id) => id.split("-")[0])).size, 3);
  });
});
