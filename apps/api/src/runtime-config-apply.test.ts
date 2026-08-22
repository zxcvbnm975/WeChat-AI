import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "./config.js";
import {
  applyRuntimeConfigToServices,
  type RuntimeConfigTargets,
} from "./runtime-config-apply.js";
import type { RuntimeSettingKey } from "./runtime-settings-spec.js";

interface PlatformCall {
  baseURL: string;
  apiKey: string;
  model: string;
}

function targetsWithCalls(
  platformCalls: PlatformCall[],
  visionCalls: PlatformCall[],
): RuntimeConfigTargets {
  return {
    platformLlm: {
      applyPlatformConfig(value: PlatformCall) {
        platformCalls.push(value);
      },
    },
    visionLlm: {
      applyPlatformConfig(value: PlatformCall) {
        visionCalls.push(value);
      },
    },
  } as unknown as RuntimeConfigTargets;
}

describe("applyRuntimeConfigToServices platform LLM", () => {
  it("fans every platform change out to the main and fallback vision clients", () => {
    const cfg = loadConfig({
      LLM_BASE_URL: "https://platform.example/v1",
      LLM_API_KEY: "platform-key",
      LLM_MODEL: "platform-model",
    } as NodeJS.ProcessEnv);
    const platformCalls: PlatformCall[] = [];
    const visionCalls: PlatformCall[] = [];

    applyRuntimeConfigToServices(
      new Set<RuntimeSettingKey>(["llmApiKey"]),
      cfg,
      targetsWithCalls(platformCalls, visionCalls),
    );

    assert.deepEqual(platformCalls, [
      {
        baseURL: "https://platform.example/v1",
        apiKey: "platform-key",
        model: "platform-model",
      },
    ]);
    assert.deepEqual(visionCalls, platformCalls);
  });

  it("preserves independent vision provider overrides", () => {
    const cfg = loadConfig({
      LLM_BASE_URL: "https://platform.example/v1",
      LLM_API_KEY: "platform-key",
      LLM_MODEL: "platform-model",
      VISION_BASE_URL: "https://vision.example/v1",
      VISION_API_KEY: "vision-key",
      VISION_MODEL: "vision-model",
    } as NodeJS.ProcessEnv);
    const platformCalls: PlatformCall[] = [];
    const visionCalls: PlatformCall[] = [];

    applyRuntimeConfigToServices(
      new Set<RuntimeSettingKey>(["llmModel"]),
      cfg,
      targetsWithCalls(platformCalls, visionCalls),
    );

    assert.deepEqual(visionCalls, [
      {
        baseURL: "https://vision.example/v1",
        apiKey: "vision-key",
        model: "vision-model",
      },
    ]);
  });

  it("allows installations without a vision client", () => {
    const cfg = loadConfig({ LLM_API_KEY: "new-key" } as NodeJS.ProcessEnv);
    const platformCalls: PlatformCall[] = [];
    const targets = targetsWithCalls(platformCalls, []);
    targets.visionLlm = null;

    assert.doesNotThrow(() =>
      applyRuntimeConfigToServices(
        new Set<RuntimeSettingKey>(["llmApiKey"]),
        cfg,
        targets,
      ),
    );
    assert.equal(platformCalls.length, 1);
  });
});
