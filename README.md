# GoEnhance MCP Server

Remote [Model Context Protocol](https://modelcontextprotocol.io) server for [GoEnhance](https://www.goenhance.ai). It lets any MCP client (Claude Code, Cursor, VS Code, Codex, Windsurf, …) generate AI images, videos and audio with models such as Kling, Veo, Seedance, Nano Banana and GPT Image.

- Endpoint: `https://mcp.goenhance.ai/mcp` (Streamable HTTP)
- Auth: `Authorization: Bearer <your GoEnhance API key>`. Create a key at [platform.goenhance.ai/keys](https://platform.goenhance.ai/keys).
- Website: [goenhance.ai/mcp](https://www.goenhance.ai/mcp)
- Setup guide for each client: [docs.goenhance.ai/guides/mcp](https://docs.goenhance.ai/guides/mcp)
- Listed in the [official MCP Registry](https://registry.modelcontextprotocol.io) as `ai.goenhance/mcp`

## Quick start

Claude Code:

```bash
claude mcp add --transport http goenhance https://mcp.goenhance.ai/mcp \
  --header "Authorization: Bearer $GOENHANCE_API_KEY"
```

Any client that takes a JSON config:

```json
{
  "mcpServers": {
    "goenhance": {
      "url": "https://mcp.goenhance.ai/mcp",
      "headers": { "Authorization": "Bearer sk-..." }
    }
  }
}
```

Then ask your agent something like *"Make a 5-second video of a paper boat sailing down a rainy street, keep it under $1."*

## Tools

| Tool | What it does |
|---|---|
| `list_models` | Curated image, video and audio models with a short description and starting price |
| `get_model_schema` | The JSON Schema of a model's input |
| `quote` | Exact cost of a request before running it (free, nothing is charged) |
| `generate_image` / `generate_video` / `generate_audio` | Quote first, then submit; refused if the cost exceeds `max_tokens` |
| `get_job` | Job status and result URLs; waits up to 25 seconds per call |
| `get_account` | Token balance and concurrent-job limit |

`list_models` and `get_model_schema` work without an API key.

## Safeguards

- **Spending cap per call.** Every generate call is quoted first and refused if it costs more than `max_tokens` (default 100 tokens = $2). The agent has to raise it explicitly.
- **Per-key quota.** Give the key you use for MCP its own spending limit on the Keys page; the API enforces it.
- **Rate limits.** 10 generations and 120 other calls per minute per key.
- **No storage.** The server is stateless. Your key is forwarded to `api.goenhance.ai` on each request and never stored; jobs live in your GoEnhance account.

Pricing: 1 token = $0.02. Result URLs expire, so download what you want to keep.

## How it works

A stateless Cloudflare Worker built on the official [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk). Each request gets a fresh server and transport (JSON responses, no SSE). Authentication, billing, quotas, concurrency and moderation are enforced by the GoEnhance API; this server only turns MCP tool calls into [GoEnhance API](https://docs.goenhance.ai) requests.

The model catalog and input schemas are bundled at build time in `src/generated/models.json`, generated from `scripts/curated.json` by `scripts/build-models.mjs`. Prices shown by `list_models` are a snapshot; `quote` always returns the live price.

## Development

```bash
npm install
npm test            # unit tests against a mocked API
npm run typecheck
npm run dev         # http://localhost:8787/mcp
```

Try it with the MCP Inspector:

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --transport http \
  --header "Authorization: Bearer $GOENHANCE_API_KEY" --method tools/list
```

## Feedback

Bug reports and suggestions are welcome in [issues](https://github.com/GoEnhanceAI/goenhance-mcp/issues). For account or billing questions, email support@goenhance.ai.

## License

[MIT](LICENSE)
