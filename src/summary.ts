import { selectPrice, tokenCost } from "./pricing";
import type { Tokens, UsageMessage, UsageModel, UsageSummary } from "./types";
import { LOCAL_PROVIDER } from "./local-provider";

export const emptyTokens = (): Tokens => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });

export function validTokens(tokens: Tokens) {
  return [tokens.input, tokens.output, tokens.reasoning, tokens.cache.read, tokens.cache.write]
    .every((value) => Number.isFinite(value) && value >= 0);
}

export function summarize(messages: readonly UsageMessage[], models: readonly UsageModel[]): UsageSummary {
  const result: UsageSummary = {
    tokens: emptyTokens(), estimatedUsd: null, recordedUsd: 0,
    pricedMessages: 0, unpricedMessages: 0, pendingMessages: 0, missingUsageMessages: 0,
    models: [], sources: [],
  };
  let estimate = 0;
  const seen = new Set<string>();
  for (const message of messages) {
    if (seen.has(message.id) || !["assistant", "compaction"].includes(message.type)) continue;
    seen.add(message.id);
    if (message.model && [LOCAL_PROVIDER, "local-usage", "claude-usage"].includes(message.model.providerID)) continue;
    if (Number.isFinite(message.cost) && message.cost! >= 0) result.recordedUsd += message.cost!;
    if (!message.tokens || !validTokens(message.tokens)) {
      if (message.time?.completed || message.status === "completed" || message.status === "failed") result.missingUsageMessages++;
      else result.pendingMessages++;
      continue;
    }
    const tokens = message.tokens;
    result.tokens.input += tokens.input;
    result.tokens.output += tokens.output;
    result.tokens.reasoning += tokens.reasoning;
    result.tokens.cache.read += tokens.cache.read;
    result.tokens.cache.write += tokens.cache.write;
    if (!message.model) { result.unpricedMessages++; continue; }
    const { providerID, id } = message.model;
    const model = models.find((item) => item.providerID === providerID && item.id === id);
    const selected = selectPrice(model, providerID, id, tokens);
    result.models.push(`${providerID}/${id}`);
    if (selected) {
      estimate += tokenCost(tokens, selected.price);
      result.pricedMessages++;
      result.sources.push(selected.source);
    } else result.unpricedMessages++;
  }
  result.models = [...new Set(result.models)];
  result.sources = [...new Set(result.sources)];
  if (result.pricedMessages > 0) result.estimatedUsd = estimate;
  return result;
}

export interface MessagePage { data: readonly UsageMessage[]; cursor: { next?: string | null } }

export async function collectMessages(load: (cursor?: string) => Promise<MessagePage>) {
  const messages: UsageMessage[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await load(cursor);
    messages.push(...page.data);
    cursor = page.cursor.next ?? undefined;
    if (cursor && seen.has(cursor)) throw new Error("Message pagination did not advance.");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return messages;
}
