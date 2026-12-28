import type { Price, Tokens, UsageModel } from "./types";

// USD / 1M tokens. Official OpenAI rate card, verified 2026-10-27.
// https://developers.openai.com/api/docs/pricing
// [short input, short output, short cache read, short 30m cache write]
const rates: Record<string, readonly [number, number, number, number]> = {
  "gpt-6-astra": [10, 50, 1, 12.5],
  "gpt-6.1-sol": [2, 10, 0.1, 2.5],
  "gpt-6.1-terra": [1, 5, 0.05, 1.25],
  "gpt-6-luna": [0.1, 0.5, 0.01, 0.125],
  "gpt-6-sol": [2, 10, 0.2, 2.5],
  "gpt-5.6-sol": [4, 20, 0.4, 5],
  "gpt-5.6-terra": [2, 12, 0.2, 2.5],
  "gpt-5.6-luna": [0.2, 1.2, 0.02, 0.25],
};

export const PRICE_SOURCE = "OpenAI API-Preisliste, Stand 27.10.2026";

export function referencePrice(modelId: string, promptTokens: number): Price | undefined {
  const speed = modelId.endsWith("-ultrafast") ? "ultrafast" : modelId.endsWith("-fast") ? "fast" : "standard";
  const base = modelId.replace(/-(ultrafast|fast)$/, "");
  const rate = rates[base];
  if (!rate) return undefined;
  if (speed === "ultrafast" && !["gpt-6-astra", "gpt-6.1-sol"].includes(base)) return undefined;
  const multiplier = speed === "ultrafast" ? 6 : speed === "fast" ? 2 : 1;
  const long = promptTokens > 272_000;
  return {
    input: rate[0] * multiplier * (long ? 2 : 1),
    output: rate[1] * multiplier * (long ? 1.5 : 1),
    cache: {
      read: rate[2] * multiplier * (long ? 2 : 1),
      write: rate[3] * multiplier * (long ? 2 : 1),
    },
  };
}

export function selectPrice(model: UsageModel | undefined, provider: string, id: string, tokens: Tokens) {
  const promptTokens = tokens.input + tokens.cache.read + tokens.cache.write;
  const tiers = model?.cost.filter((price) => !price.tier || price.tier.size < promptTokens) ?? [];
  const price = tiers.sort((a, b) => (b.tier?.size ?? 0) - (a.tier?.size ?? 0))[0];
  // ChatGPT OAuth models have no API prices, or all-zero placeholders.
  if (price && [price.input, price.output, price.cache.read, price.cache.write].every((n) => Number.isFinite(n) && n >= 0)
      && (price.input > 0 || price.output > 0 || price.cache.read > 0 || price.cache.write > 0)) {
    return { price, source: "OpenCode-Modellkatalog" };
  }
  if (provider === "openai") {
    const reference = referencePrice(id, promptTokens);
    if (reference) return { price: reference, source: PRICE_SOURCE };
  }
  return undefined;
}

export function tokenCost(tokens: Tokens, price: Price): number {
  // OpenCode 2.1.4 stores VISIBLE output and reasoning separately (both billable).
  // See packages/core/src/session/usage.ts in the installed release's source.
  // Input is already uncached; never subtract cache again.
  return (tokens.input * price.input + (tokens.output + tokens.reasoning) * price.output
    + tokens.cache.read * price.cache.read + tokens.cache.write * price.cache.write) / 1_000_000;
}
