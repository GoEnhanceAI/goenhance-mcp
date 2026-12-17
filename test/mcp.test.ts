import { describe, expect, it, vi } from "vitest";
import { handleMcp, type Env } from "../src/index";

type Call = { url: string; method: string; body: any; headers: Record<string, string> };

function mockGateway(routes: Record<string, (body: any, url: URL) => any>) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: url.toString(), method: init?.method ?? "GET", body, headers: init?.headers as Record<string, string> });
    const handler = routes[url.pathname];
    if (!handler) return new Response(JSON.stringify({ code: -1, msg: "no route" }), { status: 404 });
    const out = handler(body, url);
    const status = out?.__status ?? 200;
    delete out?.__status;
    return new Response(JSON.stringify(out), { status, headers: { "content-type": "application/json" } });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

let rpcId = 0;
async function rpc(method: string, params: any, opts: { key?: string; env?: Env; fetchImpl?: typeof fetch } = {}) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
  };
  if (opts.key) headers.authorization = `Bearer ${opts.key}`;
  const req = new Request("https://mcp.test/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const res = await handleMcp(req, opts.env ?? {}, opts.fetchImpl);
  return res.json() as Promise<any>;
}

const callTool = (name: string, args: any, opts: Parameters<typeof rpc>[2] = {}) =>
  rpc("tools/call", { name, arguments: args }, opts).then((r) => r.result);

const text = (result: any) => result.content[0].text as string;

describe("discovery without an API key", () => {
  it("initializes and lists the 7 tools", async () => {
    const init = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    expect(init.result.serverInfo.name).toBe("goenhance");
    expect(init.result.instructions).toContain("list_models");

    const list = await rpc("tools/list", {});
    expect(list.result.tools.map((t: any) => t.name).sort()).toEqual(
      ["generate_audio", "generate_image", "generate_video", "get_account", "get_job", "get_model_schema", "list_models", "quote"].sort(),
    );
  });

  it("list_models and get_model_schema work without a key", async () => {
    const r = await callTool("list_models", { kind: "video" });
    const data = JSON.parse(text(r));
    expect(data.count).toBeGreaterThan(5);
    expect(data.models.every((m: any) => m.kind === "video")).toBe(true);

    const s = JSON.parse(text(await callTool("get_model_schema", { model: "kling-4-5" })));
    expect(s.generate_tool).toBe("generate_video");
    expect(s.input_schema.properties.prompt).toBeTruthy();
    expect(s.input_schema.properties.custom_callback_url).toBeUndefined();
  });

  it("paid tools explain how to add a key", async () => {
    const r = await callTool("generate_image", { model: "gpt-image-2-5-flare", input: { prompt: "a cat" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("platform.goenhance.ai/keys");
  });
});

describe("generate_*", () => {
  it("refuses jobs above max_tokens without submitting", async () => {
    const gw = mockGateway({
      "/api/v1/pricing/quote": () => ({ code: 0, data: { tokens: 129.05, usd: 2.581 } }),
      "/api/v1/videos/generations": () => ({ code: 0, data: { img_uuid: "x" } }),
    });
    const r = await callTool(
      "generate_video",
      { model: "kling-4-5", input: { prompt: "a cat", duration: 10 } },
      { key: "k", fetchImpl: gw.fetchImpl },
    );
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("129.05 tokens");
    expect(gw.calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/v1/pricing/quote"]);
  });

  it("submits with the model forced and callback stripped", async () => {
    const gw = mockGateway({
      "/api/v1/pricing/quote": () => ({ code: 0, data: { tokens: 0.32, usd: 0.0064 } }),
      "/api/v1/images/generations": () => ({ code: 0, data: { img_uuid: "job-1", cost: 0.32 } }),
    });
    const r = await callTool(
      "generate_image",
      {
        model: "gpt-image-2-5-flare",
        input: { prompt: "a cat", model: "other", custom_callback_url: "https://evil.example" },
      },
      { key: "secret-key", fetchImpl: gw.fetchImpl },
    );
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(text(r))).toMatchObject({ job_id: "job-1", charged_tokens: 0.32 });
    const submit = gw.calls[1];
    expect(submit.body).toEqual({ model: "gpt-image-2-5-flare", prompt: "a cat" });
    expect(submit.headers.authorization).toBe("Bearer secret-key");
    expect(submit.headers["user-agent"]).toMatch(/^goenhance-mcp\//);
    expect(gw.calls[0].body).toEqual({ model: "gpt-image-2-5-flare", payload: { model: "gpt-image-2-5-flare", prompt: "a cat" } });
  });

  it("rejects a model of the wrong kind", async () => {
    const r = await rpc(
      "tools/call",
      { name: "generate_image", arguments: { model: "kling-4-5", input: { prompt: "x" } } },
      { key: "k" },
    );
    // rejected by enum validation in the SDK
    expect(JSON.stringify(r)).toMatch(/kling-4-5|Invalid/);
  });

  it("checks required fields before quoting", async () => {
    const gw = mockGateway({});
    const r = await callTool("generate_video", { model: "kling-4-5", input: {} }, { key: "k", fetchImpl: gw.fetchImpl });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("prompt");
    expect(gw.calls).toHaveLength(0);
  });

  it("maps balance and quota errors", async () => {
    for (const [code, needle] of [
      [100, "billing"],
      [101, "quota"],
    ] as const) {
      const gw = mockGateway({ "/api/v1/pricing/quote": () => ({ code, msg: "nope" }) });
      const r = await callTool(
        "generate_image",
        { model: "gpt-image-2-5-flare", input: { prompt: "a" } },
        { key: "k", fetchImpl: gw.fetchImpl },
      );
      expect(r.isError).toBe(true);
      expect(text(r)).toContain(needle);
    }
  });

  it("maps HTTP 403 model permission errors", async () => {
    const gw = mockGateway({
      "/api/v1/pricing/quote": () => ({ __status: 403, code: 403, msg: "API key does not have access to model: x" }),
    });
    const r = await callTool(
      "quote",
      { model: "gpt-image-2-5-flare", input: { prompt: "a" } },
      { key: "k", fetchImpl: gw.fetchImpl },
    );
    expect(text(r)).toContain("model permissions");
  });

  it("is rate limited per key", async () => {
    const gw = mockGateway({});
    const env: Env = { GEN_LIMITER: { limit: async () => ({ success: false }) } as unknown as RateLimit };
    const r = await callTool(
      "generate_image",
      { model: "gpt-image-2-5-flare", input: { prompt: "a" } },
      { key: "k", env, fetchImpl: gw.fetchImpl },
    );
    expect(text(r)).toContain("Rate limit");
    expect(gw.calls).toHaveLength(0);
  });
});

describe("get_job", () => {
  it("returns results when done", async () => {
    const gw = mockGateway({
      "/api/v1/jobs/detail": () => ({
        code: 0,
        data: {
          status: "success",
          type: "gpt-image-2-5-flare",
          model_id: "-1",
          json: JSON.stringify([{ type: "image", value: "https://cdn/x.png", link_expired_at: "2026-12-18T00:00:00Z" }]),
        },
      }),
    });
    const r = JSON.parse(text(await callTool("get_job", { job_id: "j" }, { key: "k", fetchImpl: gw.fetchImpl })));
    expect(r).toMatchObject({
      status: "success",
      model: "gpt-image-2-5-flare",
      results: [{ type: "image", url: "https://cdn/x.png", expires_at: "2026-12-18T00:00:00Z" }],
    });
  });

  it("returns immediately with wait_seconds=0 and says to poll again", async () => {
    const gw = mockGateway({ "/api/v1/jobs/detail": () => ({ code: 0, data: { status: "processing" } }) });
    const r = JSON.parse(text(await callTool("get_job", { job_id: "j", wait_seconds: 0 }, { key: "k", fetchImpl: gw.fetchImpl })));
    expect(r.status).toBe("processing");
    expect(r.next).toContain("get_job");
    expect(gw.calls).toHaveLength(1);
  });

  it("reports failure reason", async () => {
    const gw = mockGateway({ "/api/v1/jobs/detail": () => ({ code: 0, data: { status: "failed", msg: "content rejected" } }) });
    const r = JSON.parse(text(await callTool("get_job", { job_id: "j" }, { key: "k", fetchImpl: gw.fetchImpl })));
    expect(r).toMatchObject({ status: "failed", error: "content rejected" });
  });
});
