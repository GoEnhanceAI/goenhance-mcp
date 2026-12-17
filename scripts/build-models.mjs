#!/usr/bin/env node
// Builds src/generated/models.json: catalog info + request JSON Schema for the curated models.
//   Catalog: platform.goenhance.ai/api/open-api/models (price, description, docs link)
//   Schemas: the API reference OpenAPI files api-reference/**/openapi-*.json (matched by model.enum)
// Usage: DOCS_DIR=/path/to/api-docs node scripts/build-models.mjs
import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const docsDir = process.env.DOCS_DIR;
if (!docsDir) {
  console.error("Set DOCS_DIR=<path to the API docs checkout (main branch)>");
  process.exit(1);
}
const catalogUrl = process.env.CATALOG_URL ?? "https://platform.goenhance.ai/api/open-api/models";
const curated = JSON.parse(readFileSync(join(root, "scripts/curated.json"), "utf8"));

const ENDPOINT = {
  image: "/api/v1/images/generations",
  video: "/api/v1/videos/generations",
  audio: "/api/v1/audio/generations",
};

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/^openapi-.*\.json$/.test(name)) out.push(p);
  }
  return out;
}

// model id -> { endpoint, schema }
const schemas = new Map();
for (const file of walk(join(docsDir, "api-reference"))) {
  const spec = JSON.parse(readFileSync(file, "utf8"));
  for (const [path, ops] of Object.entries(spec.paths ?? {})) {
    const schema = ops.post?.requestBody?.content?.["application/json"]?.schema;
    const ids = schema?.properties?.model?.enum;
    if (!Array.isArray(ids)) continue;
    for (const id of ids) schemas.set(id, { endpoint: path, schema, file });
  }
}

const res = await fetch(catalogUrl, { headers: { "user-agent": "goenhance-mcp-build/1.0" } });
if (!res.ok) throw new Error(`catalog HTTP ${res.status}`);
const catalog = new Map((await res.json()).data.map((m) => [m.id, m]));

const models = [];
const problems = [];
for (const kind of ["image", "video", "audio"]) {
  for (const id of curated[kind]) {
    const c = catalog.get(id);
    const s = schemas.get(id);
    if (!c) problems.push(`${id}: not in the live model catalog`);
    if (!s) problems.push(`${id}: no schema found in docs`);
    if (!c || !s) continue;
    if (s.endpoint !== ENDPOINT[kind]) problems.push(`${id}: docs endpoint ${s.endpoint} does not match ${kind}`);
    if (c.status !== "live") problems.push(`${id}: catalog status ${c.status}`);

    const schema = structuredClone(s.schema);
    delete schema.properties.custom_callback_url;
    delete schema.example;
    if (Array.isArray(schema.required)) schema.required = schema.required.filter((k) => k !== "custom_callback_url");

    models.push({
      id,
      kind,
      name: c.name,
      provider: c.provider,
      category: c.category,
      summary: c.description,
      capabilities: c.capabilities,
      price: c.price,
      pricing: c.pricing,
      docsUrl: c.docsUrl,
      endpoint: ENDPOINT[kind],
      schema,
    });
  }
}

if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
const out = join(root, "src/generated/models.json");
writeFileSync(out, JSON.stringify({ generatedAt: new Date().toISOString(), models }, null, 2) + "\n");
console.log(`wrote ${models.length} models -> ${out}`);
