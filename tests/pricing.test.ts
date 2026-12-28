import { test } from "node:test";
import assert from "node:assert/strict";
import { referencePrice, selectPrice, tokenCost } from "../src/pricing";
import { emptyTokens, summarize, collectMessages } from "../src/summary";
import type { Tokens, UsageMessage, UsageModel } from "../src/types";

const tokens: Tokens = { input: 1000, output: 200, reasoning: 100, cache: { read: 2000, write: 0 } };
const message = (id = "one"): UsageMessage => ({ id, type: "assistant", model: { providerID: "openai", id: "gpt-6.1-sol" }, tokens });
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-10, `${a} != ${b}`);

test("official short-context price", () => {
  assert.deepEqual(referencePrice("gpt-6.1-sol", 272_000), { input: 2, output: 10, cache: { read: 0.1, write: 2.5 } });
});
test("long-context price applies strictly above 272K", () => {
  assert.deepEqual(referencePrice("gpt-6.1-sol", 272_001), { input: 4, output: 15, cache: { read: 0.2, write: 5 } });
});
test("fast and ultrafast have distinct verified API prices", () => {
  assert.equal(referencePrice("gpt-6.1-sol-fast", 100)?.output, 20);
  assert.equal(referencePrice("gpt-6.1-sol-ultrafast", 100)?.output, 60);
  assert.equal(referencePrice("gpt-6.1-sol-ultrafast", 300_000)?.output, 90);
});
test("unknown model or unsupported ultrafast is not free", () => {
  assert.equal(referencePrice("not-a-model", 0), undefined);
  assert.equal(referencePrice("gpt-6.1-terra-ultrafast", 0), undefined);
});
test("separate reasoning tokens are billed exactly once", () => {
  close(tokenCost(tokens, referencePrice("gpt-6.1-sol", 0)!), 0.0052);
});
test("cache writes have their own price, input is already uncached", () => {
  close(tokenCost({ ...emptyTokens(), input: 1000, cache: { read: 2000, write: 1000 } }, referencePrice("gpt-6.1-sol", 0)!), 0.0047);
});
test("reference pricing includes cached tokens in the long-context threshold", () => {
  const result = selectPrice(undefined, "openai", "gpt-6.1-sol", { ...emptyTokens(), input: 2000, cache: { read: 271000, write: 0 } });
  assert.equal(result?.price.input, 4);
});
test("catalog tiers follow OpenCode's strict boundary rule", () => {
  const base = { input: 1, output: 2, cache: { read: 0.1, write: 1 } };
  const model: UsageModel = { id: "custom", modelID: "custom", providerID: "vendor", cost: [base, { ...base, tier: { type: "context", size: 100 }, input: 9 }] };
  assert.equal(selectPrice(model, "vendor", "custom", { ...emptyTokens(), input: 100 })?.price.input, 1);
  assert.equal(selectPrice(model, "vendor", "custom", { ...emptyTokens(), input: 101 })?.price.input, 9);
});
test("zero or empty OAuth catalog falls back to official prices", () => {
  const model: UsageModel = { id: "gpt-6.1-sol", modelID: "gpt-6.1-sol", providerID: "openai", cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] };
  assert.equal(selectPrice(model, "openai", model.id, tokens)?.price.input, 2);
});
test("summation de-duplicates messages and ignores user text", () => {
  const result = summarize([message(), message(), { id: "user", type: "user" }], []);
  assert.equal(result.pricedMessages, 1);
  assert.equal(result.tokens.reasoning, 100);
  close(result.estimatedUsd!, 0.0052);
});
test("mixed model speeds are priced independently per call", () => {
  const fast = { ...message("fast"), model: { providerID: "openai", id: "gpt-6.1-sol-fast" } };
  close(summarize([message(), fast], []).estimatedUsd!, 0.0156);
});
test("missing prices and tokens are explicitly counted", () => {
  const result = summarize([{ ...message(), model: { providerID: "vendor", id: "unknown" } },
    { id: "pending", type: "assistant" }, { id: "completed", type: "assistant", time: { completed: 1 } },
    { id: "compacted", type: "compaction", status: "completed" }], []);
  assert.equal(result.estimatedUsd, null);
  assert.equal(result.unpricedMessages, 1);
  assert.equal(result.pendingMessages, 1);
  assert.equal(result.missingUsageMessages, 2);
});
test("compaction usage is included", () => {
  assert.equal(summarize([{ ...message(), type: "compaction", status: "completed" }], []).pricedMessages, 1);
});
test("invalid token values are not turned into a zero-cost successful estimate", () => {
  const result = summarize([{ ...message(), tokens: { ...tokens, input: Number.NaN }, time: { completed: 1 } }], []);
  assert.equal(result.estimatedUsd, null);
  assert.equal(result.missingUsageMessages, 1);
});
test("collect all pages, not only the default first page", async () => {
  const cursors: (string | undefined)[] = [];
  const result = await collectMessages(async cursor => {
    cursors.push(cursor);
    return cursor ? { data: [message("second")], cursor: {} } : { data: [message()], cursor: { next: "next" } };
  });
  assert.equal(result.length, 2);
  assert.deepEqual(cursors, [undefined, "next"]);
});
test("pagination loops fail instead of returning an incomplete estimate", async () => {
  await assert.rejects(collectMessages(async () => ({ data: [], cursor: { next: "same" } })), /did not advance/);
});
