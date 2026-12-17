// Thin client for the GoEnhance API gateway (api.goenhance.ai).
// No auth or billing logic here: the user's API key is forwarded as-is; quota, balance, concurrency and moderation are enforced by the gateway.

export const VERSION = "0.1.2";

/** Identifies this server to the gateway. */
export const USER_AGENT = `goenhance-mcp/${VERSION}`;

export interface GatewayResult<T = any> {
  httpStatus: number;
  code: number;
  msg: string;
  data?: T;
}

export class GatewayError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly code: number | undefined,
    readonly gatewayMsg: string | undefined,
  ) {
    super(message);
  }
}

export class GoEnhanceClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    // Wrapped on purpose: calling a stored reference to global fetch in Workers throws "Illegal invocation"
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  async request<T = any>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    timeoutMs = 30_000,
  ): Promise<GatewayResult<T>> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      "user-agent": USER_AGENT,
      "x-goenhance-client": "mcp",
      accept: "application/json",
    };
    if (body !== undefined) headers["content-type"] = "application/json";

    let res: Response;
    try {
      res = await this.fetchImpl(new URL(path, this.baseUrl).toString(), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e: any) {
      const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
      throw new GatewayError(
        timedOut
          ? `GoEnhance API did not respond within ${Math.round(timeoutMs / 1000)}s. If this was a generate call, check get_account / your dashboard before retrying, the job may have been created.`
          : `Could not reach the GoEnhance API: ${e?.message ?? e}`,
        0,
        undefined,
        undefined,
      );
    }

    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new GatewayError(
        `GoEnhance API returned a non-JSON response (HTTP ${res.status}).`,
        res.status,
        undefined,
        text.slice(0, 200),
      );
    }
    // Some endpoints return the body as a JSON string
    if (typeof json === "string") {
      try {
        json = JSON.parse(json);
      } catch {
        /* keep string */
      }
    }
    return {
      httpStatus: res.status,
      code: typeof json?.code === "number" ? json.code : res.ok ? 0 : -1,
      msg: String(json?.msg ?? ""),
      data: json?.data,
    };
  }

  /** Gateway convention: success is HTTP 200 with code 0; anything else throws an actionable error. */
  async ok<T = any>(method: "GET" | "POST", path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    const r = await this.request<T>(method, path, body, timeoutMs);
    if (r.httpStatus >= 200 && r.httpStatus < 300 && r.code === 0) return r.data as T;
    throw new GatewayError(explainGatewayError(r), r.httpStatus, r.code, r.msg);
  }
}

export function explainGatewayError(r: Pick<GatewayResult, "httpStatus" | "code" | "msg">): string {
  const raw = r.msg ? ` (GoEnhance: ${r.msg})` : "";
  if (r.httpStatus === 401 || r.code === 401) {
    return `The API key was rejected${raw}. Create or copy a key at https://platform.goenhance.ai/keys and put it in the Authorization header of this MCP server.`;
  }
  if (r.httpStatus === 403 || r.code === 403) {
    return `This API key is not allowed to use that model${raw}. Edit the key's model permissions at https://platform.goenhance.ai/keys, or use another model.`;
  }
  if (r.code === 100) {
    return `Not enough tokens in the GoEnhance account${raw}. Top up at https://platform.goenhance.ai/billing, then retry.`;
  }
  if (r.code === 101) {
    return `This API key has used up its spending quota${raw}. Raise or reset the key's quota at https://platform.goenhance.ai/keys, or wait for the quota period to reset.`;
  }
  if (r.httpStatus === 429) {
    return `Too many requests${raw}. Wait a minute before retrying.`;
  }
  if (r.httpStatus >= 500) {
    return `GoEnhance API error (HTTP ${r.httpStatus})${raw}. Retry later.`;
  }
  return `GoEnhance API rejected the request${raw || ` (code ${r.code})`}. Check the input against get_model_schema.`;
}
