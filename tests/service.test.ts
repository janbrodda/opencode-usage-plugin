import { test, mock } from "node:test";
import assert from "node:assert/strict";
import type { Plugin } from "@opencode/plugin";
import type { OpenCodeClient } from "@opencode/client";
import { readSnapshot } from "../src/service";
import { chatGptReport, renderReport } from "../src/presentation";

function fixtures(failMessages = false, credential: unknown = {
  type: "oauth", access: "private-token", metadata: { accountID: "private-account" },
}) {
  const seen: unknown[] = [];
  const ctx = {
    session: { get: async () => ({ id: "test", location: { directory: "C:\\example" } }) },
    model: { list: async () => ({ data: [] }) },
    integration: { connection: {
      active: async () => ({ id: "connection" }),
      resolve: async () => credential,
    } },
  } as unknown as Plugin.Context;
  const client = { message: { list: async (input: { limit: number; cursor?: string; order?: string }) => {
    seen.push(input);
    assert.ok(input.limit <= 200, "Stable API caps page size at 200");
    if (failMessages) throw new Error("private-transcript");
    return { data: [{ id: input.cursor ? "two" : "one", type: "assistant", content: "private-transcript",
      model: { id: "gpt-6.1-sol", providerID: "openai" }, cost: 0,
      tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } } }],
      cursor: input.cursor ? {} : { next: "second-page" } };
  } } } as unknown as OpenCodeClient;
  return { ctx, client, seen };
}

test("service reads all pages, strips content and secrets and uses real Business control", async () => {
  const fetch = mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({
    email: "private-email", spend_control: { individual_limit: { used: "50", limit: "100", used_percent: 50 } },
  })));
  try {
    const { ctx, client, seen } = fixtures();
    const result = await readSnapshot(ctx, async () => client, "test");
    assert.equal(result.summaryAvailable, true);
    assert.equal(result.summary.pricedMessages, 2);
    assert.equal(result.quota.windows[0].usedPercent, 50);
    assert.equal(seen.length, 2);
    assert.ok(!JSON.stringify(result).includes("private-"));
    const report = renderReport(chatGptReport(result, "UTC"));
    assert.match(report, /Business monthly budget/);
    assert.match(report, /50 \/ 100 credits used/);
    assert.match(report, /\$2\.00 \/ \$4\.00/);
    assert.doesNotMatch(report, /projected at reset/);
  } finally { fetch.mock.restore(); }
});

test("failed session pagination does not hide still-working quota data", async () => {
  const fetch = mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({
    spend_control: { individual_limit: { used: "50", limit: "100" } },
  })));
  try {
    const { ctx, client } = fixtures(true);
    const result = await readSnapshot(ctx, async () => client, "test");
    assert.equal(result.summaryAvailable, false);
    assert.equal(result.summary.estimatedUsd, null);
    assert.equal(result.quota.status, "available");
    assert.ok(!JSON.stringify(result).includes("private-"));
  } finally { fetch.mock.restore(); }
});

test("native ChatGPT token sharing never sends its token to the Codex backend", async () => {
  const fetch = mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network request"); });
  try {
    for (const native of [
      { methodID: "chatgpt-token-sharing", metadata: { clientID: "private-client" } },
      { methodID: "chatgpt-browser", metadata: { scopes: ["chatgpt.tokens.use.direct"] } },
    ]) {
      const { ctx, client } = fixtures(false, { type: "oauth", access: "private-token", ...native });
      const result = await readSnapshot(ctx, async () => client, "test");
      assert.equal(result.subscription, true);
      assert.equal(result.summaryAvailable, true);
      assert.equal(result.quota.reasonCode, "token-sharing-unsupported");
      assert.ok(!JSON.stringify(result).includes("private-"));
      assert.match(renderReport(chatGptReport(result, "UTC")), /https:\/\/chatgpt.com\/settings\/usage/);
    }
    assert.equal(fetch.mock.callCount(), 0);
  } finally { fetch.mock.restore(); }
});

test("legacy Plus subscription windows reach the report without Business spend control", async () => {
  const fetch = mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({
    plan_type: "plus", rate_limit: {
      primary_window: { used_percent: 35, limit_window_seconds: 18000, reset_at: Date.now() / 1000 + 7200 },
      secondary_window: { used_percent: 12, limit_window_seconds: 604800 },
    },
  })));
  try {
    const { ctx, client } = fixtures(false, {
      type: "oauth", methodID: "chatgpt-browser", access: "private-token", metadata: { accountID: "private-account" },
    });
    const result = await readSnapshot(ctx, async () => client, "test");
    assert.equal(result.quota.status, "available");
    assert.equal(result.quota.plan, "plus");
    const report = renderReport(chatGptReport(result, "UTC"));
    assert.match(report, /Codex \(5 h\)\n[█░]+  35% used\n[▄▁]+  ~58% projected at reset\nResets:/);
    assert.match(report, /Codex \(1 week\)\n[█░]+  12% used/);
    assert.equal(fetch.mock.callCount(), 1);
  } finally { fetch.mock.restore(); }
});

test("API keys do not trigger a ChatGPT subscription quota request", async () => {
  const fetch = mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network request"); });
  try {
    const { ctx, client } = fixtures(false, { type: "key", key: "private-key" });
    const result = await readSnapshot(ctx, async () => client, "test");
    assert.equal(result.subscription, false);
    assert.equal(result.quota.status, "unavailable");
    assert.equal(fetch.mock.callCount(), 0);
  } finally { fetch.mock.restore(); }
});
