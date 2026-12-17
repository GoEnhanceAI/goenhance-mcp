import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { GatewayError, GoEnhanceClient } from "./goenhance";
import { Kind, MODELS, MODELS_BY_ID, modelIdsOf } from "./models";

/** 1 token = $0.02. Default per-call cap is 100 tokens ($2); the caller must raise it explicitly. */
export const DEFAULT_MAX_TOKENS = 100;
export const MAX_WAIT_SECONDS = 25;
const POLL_INTERVAL_MS = 3_000;
const TOKEN_USD = 0.02;

export interface ToolContext {
  /** null without an API key: catalog tools still work, the rest ask for a key. */
  client: GoEnhanceClient | null;
  /** Returns false when rate limited. kind=generate for submits, call for other keyed calls. */
  allow(kind: "generate" | "call"): Promise<boolean>;
  sleep?(ms: number): Promise<void>;
}

const json = (value: unknown): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
});

const fail = (message: string, extra?: Record<string, unknown>): CallToolResult => ({
  isError: true,
  content: [{ type: "text", text: extra ? `${message}\n${JSON.stringify(extra, null, 2)}` : message }],
});

const NO_KEY =
  "No GoEnhance API key was provided. Create one at https://platform.goenhance.ai/keys and configure this MCP server with the header `Authorization: Bearer <your key>`.";

const RATE_LIMITED = "Rate limit reached for this API key on the MCP server. Wait about a minute before calling again.";

async function guarded(
  ctx: ToolContext,
  kind: "generate" | "call",
  fn: (client: GoEnhanceClient) => Promise<CallToolResult>,
): Promise<CallToolResult> {
  if (!ctx.client) return fail(NO_KEY);
  if (!(await ctx.allow(kind))) return fail(RATE_LIMITED);
  try {
    return await fn(ctx.client);
  } catch (e) {
    if (e instanceof GatewayError) return fail(e.message);
    throw e;
  }
}

/** Drop fields agents should not send over MCP, and force `model` to match the argument. */
function buildPayload(model: string, input: Record<string, unknown>): Record<string, unknown> {
  const { custom_callback_url: _cb, model: _m, ...rest } = input ?? {};
  return { model, ...rest };
}

function checkModel(model: string, kind?: Kind): string | null {
  const info = MODELS_BY_ID.get(model);
  if (!info) {
    return `Unknown or unsupported model "${model}". Call list_models to see the models available through this MCP server.`;
  }
  if (kind && info.kind !== kind) {
    return `"${model}" is a ${info.kind} model. Use generate_${info.kind} instead.`;
  }
  return null;
}

/** Basic required-field check against the schema to avoid a wasted quote; the gateway does full validation. */
function missingRequired(model: string, payload: Record<string, unknown>): string[] {
  const required: string[] = MODELS_BY_ID.get(model)?.schema?.required ?? [];
  return required.filter((k) => payload[k] === undefined || payload[k] === null || payload[k] === "");
}

interface QuoteData {
  tokens: number;
  baseTokens?: number;
  discountRate?: number;
  usd: number;
  keyQuota?: unknown;
}

function parseResults(raw: unknown): Array<Record<string, unknown>> {
  let list: unknown = raw;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list.map((r: any) => {
    const out: Record<string, unknown> = { type: r?.type };
    if (typeof r?.value === "string") out.url = r.value;
    else if (r?.value !== undefined) out.value = r.value;
    if (r?.link_expired_at) out.expires_at = r.link_expired_at;
    return out;
  });
}

const modelInput = z.string().describe("Model id from list_models, e.g. \"gpt-image-2-5-flare\".");
const payloadInput = z
  .record(z.string(), z.any())
  .describe(
    "Model parameters as a JSON object, exactly as described by get_model_schema for this model (e.g. prompt, image_url, aspect_ratio, duration, resolution). Do not include `model` or `custom_callback_url`.",
  );

export function registerTools(server: McpServer, ctx: ToolContext): void {
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  server.registerTool(
    "list_models",
    {
      title: "List GoEnhance models",
      description:
        "List the image, video and audio generation models available through GoEnhance, with a short description and starting price. Call this first to pick a model, then call get_model_schema for its parameters. Prices: 1 token = $0.02.",
      inputSchema: {
        kind: z.enum(["image", "video", "audio"]).optional().describe("Only list models of this kind."),
        query: z.string().optional().describe("Case-insensitive filter on id, name, provider or description."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ kind, query }) => {
      const q = query?.toLowerCase().trim();
      const models = MODELS.filter((m) => !kind || m.kind === kind)
        .filter(
          (m) =>
            !q ||
            [m.id, m.name, m.provider, m.summary, ...m.capabilities].some((s) => s.toLowerCase().includes(q)),
        )
        .map((m) => ({
          id: m.id,
          name: m.name,
          kind: m.kind,
          provider: m.provider,
          description: m.summary,
          capabilities: m.capabilities,
          price: m.price,
        }));
      return json({ count: models.length, models });
    },
  );

  server.registerTool(
    "get_model_schema",
    {
      title: "Get model parameters",
      description:
        "Get the full input JSON Schema and price table of one model. Use it to build the `input` object for quote and generate_image / generate_video / generate_audio.",
      inputSchema: { model: modelInput },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ model }) => {
      const err = checkModel(model);
      if (err) return fail(err);
      const m = MODELS_BY_ID.get(model)!;
      return json({
        id: m.id,
        name: m.name,
        kind: m.kind,
        generate_tool: `generate_${m.kind}`,
        description: m.summary,
        pricing: m.pricing,
        docs: m.docsUrl,
        input_schema: m.schema,
      });
    },
  );

  server.registerTool(
    "quote",
    {
      title: "Quote a generation",
      description:
        "Get the exact token cost of a generation before running it. Free: nothing is charged or queued. Also returns this API key's remaining quota, if one is set. 1 token = $0.02.",
      inputSchema: { model: modelInput, input: payloadInput },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ model, input }) => {
      const err = checkModel(model);
      if (err) return fail(err);
      const payload = buildPayload(model, input);
      return guarded(ctx, "call", async (client) => {
        const q = await client.ok<QuoteData>("POST", "/api/v1/pricing/quote", { model, payload });
        return json({ model, tokens: q.tokens, usd: q.usd, discount_rate: q.discountRate, key_quota: q.keyQuota ?? null });
      });
    },
  );

  for (const kind of ["image", "video", "audio"] as const) {
    const ids = modelIdsOf(kind);
    const timing =
      kind === "video"
        ? "Videos usually take 1-5 minutes."
        : kind === "image"
          ? "Images usually take 10-60 seconds."
          : "Audio usually takes 10 seconds to 3 minutes.";
    server.registerTool(
      `generate_${kind}`,
      {
        title: `Generate ${kind}`,
        description:
          `Start a paid ${kind} generation job on GoEnhance and return its job_id immediately. ${timing} ` +
          "Then call get_job with the job_id until status is success or failed. " +
          `The cost is checked first: if it is above max_tokens (default ${DEFAULT_MAX_TOKENS} tokens = $${(DEFAULT_MAX_TOKENS * TOKEN_USD).toFixed(2)}), nothing is charged and the quote is returned; ` +
          "ask the user before raising max_tokens. Tokens of failed jobs are refunded automatically. " +
          "Input images, videos and audio must be public URLs. " +
          `Models: ${ids.join(", ")}.`,
        inputSchema: {
          model: z.enum(ids as [string, ...string[]]).describe(`One of the ${kind} models from list_models.`),
          input: payloadInput,
          max_tokens: z
            .number()
            .positive()
            .optional()
            .describe(
              `Refuse to run if the job would cost more than this many tokens (1 token = $0.02). Default ${DEFAULT_MAX_TOKENS}.`,
            ),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      async ({ model, input, max_tokens }) => {
        const err = checkModel(model, kind);
        if (err) return fail(err);
        const payload = buildPayload(model, input);
        const missing = missingRequired(model, payload);
        if (missing.length) {
          return fail(`Missing required input field(s) for ${model}: ${missing.join(", ")}. See get_model_schema.`);
        }
        const limit = max_tokens ?? DEFAULT_MAX_TOKENS;
        return guarded(ctx, "generate", async (client) => {
          const q = await client.ok<QuoteData>("POST", "/api/v1/pricing/quote", { model, payload });
          if (q.tokens > limit) {
            return fail(
              `Not started: this job would cost ${q.tokens} tokens ($${q.usd}), above max_tokens = ${limit}. Nothing was charged. Confirm the cost with the user, then call again with a higher max_tokens, or lower the resolution / duration.`,
              { model, tokens: q.tokens, usd: q.usd },
            );
          }
          const endpoint = MODELS_BY_ID.get(model)!.endpoint;
          // Submits pass moderation and can take ~30s; a timeout may still have created the job, so the error says to check before retrying
          const data = await client.ok<{ img_uuid: string; cost?: number }>("POST", endpoint, payload, 55_000);
          return json({
            job_id: data.img_uuid,
            model,
            status: "submitted",
            charged_tokens: data.cost ?? q.tokens,
            next: `Call get_job with job_id "${data.img_uuid}" to wait for the result.`,
          });
        });
      },
    );
  }

  server.registerTool(
    "get_job",
    {
      title: "Get job status",
      description:
        `Get the status and result URLs of a generation job. Waits up to wait_seconds (default 20, max ${MAX_WAIT_SECONDS}) for the job to finish before returning. ` +
        "If status is still pending or processing, call get_job again. Result URLs expire 24 hours after the job finishes: download them if they need to be kept.",
      inputSchema: {
        job_id: z.string().min(1).describe("The job_id returned by a generate_* tool (the API calls it img_uuid)."),
        wait_seconds: z.number().min(0).max(MAX_WAIT_SECONDS).optional().describe("How long to wait for completion. 0 = return immediately."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ job_id, wait_seconds }) =>
      guarded(ctx, "call", async (client) => {
        const deadline = Date.now() + (wait_seconds ?? 20) * 1000;
        const path = `/api/v1/jobs/detail?img_uuid=${encodeURIComponent(job_id)}`;
        let d: any;
        for (;;) {
          d = await client.ok("GET", path);
          if (d?.status === "success" || d?.status === "failed") break;
          if (Date.now() + POLL_INTERVAL_MS > deadline) break;
          await sleep(POLL_INTERVAL_MS);
        }
        const done = d?.status === "success" || d?.status === "failed";
        const out: Record<string, unknown> = {
          job_id,
          status: d?.status ?? "unknown",
          model: d?.model_id && d.model_id !== "-1" ? d.model_id : d?.type,
          started_at: d?.start_time ?? null,
          finished_at: d?.end_time ?? null,
        };
        if (d?.status === "success") out.results = parseResults(d.json);
        if (d?.status === "failed") {
          out.error = d?.msg || "Generation failed.";
          out.note = "Tokens for failed jobs are refunded automatically.";
        }
        if (!done) out.next = "Still running. Call get_job again with the same job_id.";
        return json(out);
      }),
  );

  server.registerTool(
    "get_account",
    {
      title: "Get account balance",
      description:
        "Get the GoEnhance account's token balance (1 token = $0.02), the limit of unfinished jobs, and where to top up.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      guarded(ctx, "call", async (client) => {
        const t = await client.ok<{ count: number; queueLimit?: number }>("GET", "/api/v1/user/tokens");
        return json({
          balance_tokens: t.count,
          balance_usd: Math.round(t.count * TOKEN_USD * 100) / 100,
          max_unfinished_jobs: t.queueLimit ?? null,
          top_up: "https://platform.goenhance.ai/billing",
          key_quota_hint: "Per-key spending quotas are shown by the quote tool and set at https://platform.goenhance.ai/keys",
        });
      }),
  );
}
