import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { GoEnhanceClient, VERSION } from "./goenhance";
import { MODELS, MODELS_GENERATED_AT } from "./models";
import { registerTools } from "./tools";

export interface Env {
  GOENHANCE_API_BASE?: string;
  /** Submit tools: calls per key per minute */
  GEN_LIMITER?: RateLimit;
  /** Other keyed tools (including get_job polling) */
  CALL_LIMITER?: RateLimit;
  /** Glama connector ownership claim token (public value) */
  GLAMA_CLAIM?: string;
}

const INSTRUCTIONS = `GoEnhance generates images, videos and audio with many AI models.
Typical flow: list_models -> get_model_schema -> (quote) -> generate_image / generate_video / generate_audio -> get_job until success.
Generation is paid in GoEnhance tokens (1 token = $0.02) from the user's account. Jobs above max_tokens are refused without charge; ask the user before raising it.
Inputs must be public URLs. Result URLs expire after 24 hours.`;

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id",
  "access-control-expose-headers": "mcp-session-id, mcp-protocol-version",
  "access-control-max-age": "86400",
};

function withCors(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
  return out;
}

function bearer(request: Request): string | null {
  const h = request.headers.get("authorization");
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  const key = (m ? m[1] : h).trim();
  return key || null;
}

/** Rate-limit by a hash of the key, so the plaintext key is never kept. */
async function keyHash(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return [...new Uint8Array(digest).slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function infoPage(): Response {
  const body = {
    name: "GoEnhance MCP server",
    version: VERSION,
    endpoint: "/mcp",
    transport: "Streamable HTTP (stateless)",
    auth: "Authorization: Bearer <GoEnhance API key> — get one at https://platform.goenhance.ai/keys",
    docs: "https://docs.goenhance.ai/guides/mcp",
    models: MODELS.length,
    models_updated_at: MODELS_GENERATED_AT,
  };
  return new Response(JSON.stringify(body, null, 2), { headers: { "content-type": "application/json" } });
}

export async function handleMcp(request: Request, env: Env, fetchImpl?: typeof fetch): Promise<Response> {
  const apiKey = bearer(request);
  const hash = apiKey ? await keyHash(apiKey) : null;
  const client = apiKey
    ? new GoEnhanceClient(env.GOENHANCE_API_BASE || "https://api.goenhance.ai", apiKey, fetchImpl)
    : null;

  const server = new McpServer({ name: "goenhance", title: "GoEnhance", version: VERSION }, { instructions: INSTRUCTIONS });
  registerTools(server, {
    client,
    async allow(kind) {
      const limiter = kind === "generate" ? env.GEN_LIMITER : env.CALL_LIMITER;
      if (!limiter || !hash) return true;
      const { success } = await limiter.limit({ key: `${kind}:${hash}` });
      return success;
    },
  });

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    // Stateless: one server/transport per request, released once the response is built
    void server.close();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp/.well-known/glama.json" && env.GLAMA_CLAIM) {
      return withCors(Response.json({ $schema: "https://glama.ai/mcp/schemas/connector.json", claim: env.GLAMA_CLAIM }));
    }
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    if (url.pathname === "/mcp" || url.pathname === "/mcp/") {
      if (request.method !== "POST") {
        // Stateless server: no GET SSE stream, so return 405 per the spec
        return withCors(
          new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }), {
            status: 405,
            headers: { "content-type": "application/json", allow: "POST" },
          }),
        );
      }
      return withCors(await handleMcp(request, env));
    }
    if (url.pathname === "/" || url.pathname === "/health") return withCors(infoPage());
    return withCors(new Response("Not found", { status: 404 }));
  },
} satisfies ExportedHandler<Env>;
