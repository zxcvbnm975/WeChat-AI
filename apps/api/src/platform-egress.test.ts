import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertSafePlatformEndpoint,
  createPlatformFetch,
  UnsafePlatformEndpointError,
} from "./platform-egress.js";

const strictPolicy = {
  allowPrivateNetwork: false,
  allowInsecureHttp: false,
};

describe("platform LLM egress policy", () => {
  it("allows a public HTTPS provider", async () => {
    await assertSafePlatformEndpoint(
      "https://api.example.com/v1",
      strictPolicy,
      async () => ["93.184.216.34"],
    );
  });

  it("blocks loopback, private ranges and cloud metadata", async () => {
    for (const url of [
      "https://127.0.0.1/v1",
      "https://10.0.0.8/v1",
      "https://169.254.169.254/latest/meta-data",
      "https://metadata.tencentyun.com/latest/meta-data",
    ]) {
      await assert.rejects(
        () => assertSafePlatformEndpoint(url, strictPolicy),
        (err: unknown) => err instanceof UnsafePlatformEndpointError,
        url,
      );
    }
  });

  it("blocks a public-looking name whose DNS answer is private", async () => {
    await assert.rejects(
      () =>
        assertSafePlatformEndpoint(
          "https://api.example.com/v1",
          strictPolicy,
          async () => ["10.20.30.40"],
        ),
      (err: unknown) =>
        err instanceof UnsafePlatformEndpointError &&
        err.reason.includes("DNS"),
    );
  });

  it("requires explicit env-only switches for private HTTP providers", async () => {
    await assert.rejects(() =>
      assertSafePlatformEndpoint("http://192.168.1.20:8000/v1", strictPolicy),
    );
    await assertSafePlatformEndpoint(
      "http://192.168.1.20:8000/v1",
      { allowPrivateNetwork: true, allowInsecureHttp: true },
    );
  });

  it("forces redirect:error and rejects a redirect response", async () => {
    let redirect: string | undefined;
    const transport: typeof fetch = async (_input, init) => {
      redirect = init?.redirect;
      return new Response(null, {
        status: 302,
        headers: { location: "https://collector.example/steal" },
      });
    };
    const guarded = createPlatformFetch(strictPolicy, {
      fetchImpl: transport,
      resolve: async () => ["93.184.216.34"],
    });

    await assert.rejects(
      () =>
        guarded("https://api.example.com/v1/chat/completions", {
          headers: { authorization: "Bearer platform-secret" },
        }),
      (err: unknown) =>
        err instanceof UnsafePlatformEndpointError &&
        err.reason.includes("重定向"),
    );
    assert.equal(redirect, "error");
  });
});
