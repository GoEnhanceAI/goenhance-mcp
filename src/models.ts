import bundle from "./generated/models.json";

export type Kind = "image" | "video" | "audio";

export interface PricingTier {
  configuration: string;
  tokens: string;
  usd: string;
}

export interface ModelInfo {
  id: string;
  kind: Kind;
  name: string;
  provider: string;
  category: string;
  summary: string;
  capabilities: string[];
  price: string;
  pricing: PricingTier[];
  docsUrl: string;
  endpoint: string;
  schema: Record<string, any>;
}

export const MODELS: ModelInfo[] = (bundle as { models: ModelInfo[] }).models;
export const MODELS_BY_ID = new Map(MODELS.map((m) => [m.id, m]));
export const MODELS_GENERATED_AT: string = (bundle as { generatedAt: string }).generatedAt;

export function modelIdsOf(kind: Kind): string[] {
  return MODELS.filter((m) => m.kind === kind).map((m) => m.id);
}
