import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LlmClient } from "./client.js";

interface CapturedCall {
  url: string;
  authorization: string | null;
  model: unknown;
}

function completion(message: Record<string, unknown>, model: string): Response {
  return new Response(
    JSON.stringify({
      id: `cmpl-${model}`,
      object: "chat.completion",
      created: 1,
      model,
      choices: [{ index: 0, message, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("LlmClient platform runtime config", () => {
  it("keeps an in-flight tool loop on one snapshot and switches the next call", async () => {
    const calls: CapturedCall[] = [];
    let client!: LlmClient;
    const fetchImpl = (async (input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(
          typeof input === "object" && input && "url" in input
            ? (input as { url: string }).url
            : input,
        ),
        authorization: headers.get("authorization"),
        model: body.model,
      });

      if (calls.length === 1) {
        client.applyPlatformConfig({
          baseURL: "https://new.example/v1",
          apiKey: "new-key",
          model: "new-model",
        });
        return completion(
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call-1",
                type: "function",
                function: { name: "get_current_time", arguments: "{}" },
              },
            ],
          },
          "old-model",
        );
      }
      return completion(
        { role: "assistant", content: calls.length === 2 ? "old done" : "new done" },
        calls.length === 2 ? "old-model" : "new-model",
      );
    }) as typeof fetch;

    client = LlmClient.forPlatform({
      baseURL: "https://old.example/v1",
      apiKey: "old-key",
      model: "old-model",
      fetchImpl,
    });

    const first = await client.chatWithUsage([{ role: "user", content: "time?" }], {
      tools: ["get_current_time"],
    });
    assert.equal(first.text, "old done");
    assert.deepEqual(
      calls.slice(0, 2).map((c) => [c.url, c.authorization, c.model]),
      [
        ["https://old.example/v1/chat/completions", "Bearer old-key", "old-model"],
        ["https://old.example/v1/chat/completions", "Bearer old-key", "old-model"],
      ],
    );

    const second = await client.chat([{ role: "user", content: "hello" }]);
    assert.equal(second, "new done");
    assert.deepEqual(
      [calls[2]!.url, calls[2]!.authorization, calls[2]!.model],
      ["https://new.example/v1/chat/completions", "Bearer new-key", "new-model"],
    );
  });

  it("does not allow a user-upstream client to become a platform client", () => {
    const client = LlmClient.forUserUpstream({
      toolsBaseUrl: "https://tools.example",
      toolsApiKey: "tools-key",
      upstream: {
        baseUrl: "https://user.example/v1",
        apiKey: "user-key",
        model: "user-model",
      },
    });
    assert.throws(
      () =>
        client.applyPlatformConfig({
          baseURL: "https://platform.example/v1",
          apiKey: "platform-key",
          model: "platform-model",
        }),
      /user-upstream/,
    );
  });
});
