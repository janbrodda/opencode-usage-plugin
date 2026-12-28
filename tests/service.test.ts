import { test, mock } from "node:test";
import assert from "node:assert/strict";
import type { Plugin } from "@opencode/plugin";
import { readChatGptQuota } from "../src/service";
import { chatGptReport, renderReport } from "../src/presentation";

function integrationContext(credential: unknown = {
  type: "oauth", access: "private-token", metadata: { accountID: "private-account" },
}) {
  return {
    integration: { connection: {
      active: async () => ({ id: "connection" }),
      resolve: async () => credential,
    } },
  } as unknown as Plugin.Context;
}

test("the Business quota report uses the account budget without reading a chat", async () => {
  const fetch = mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({
    email: "private-email", spend_control: { individual_limit: { used: "50", limit: "100", used_percent: 50 } },
  })));
  try {
    const result = await readChatGptQuota(integrationContext());
    assert.equal(result.windows[0].usedPercent, 50);
    assert.ok(!JSON.stringify(result).includes("private-"));
    const report = renderReport(chatGptReport(result, "UTC"));
    assert.match(report, /Business monthly budget/);
    assert.match(report, /50 \/ 100 credits used/);
    assert.match(report, /\$2\.00 \/ \$4\.00/);
    assert.doesNotMatch(report, /projected at reset|API cost estimate/);
  } finally { fetch.mock.restore(); }
});

test("native ChatGPT token sharing never sends its token to the Codex backend", async () => {
  const fetch = mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network request"); });
  try {
    for (const native of [
      { methodID: "chatgpt-token-sharing", metadata: { clientID: "private-client" } },
      { methodID: "chatgpt-browser", metadata: { scopes: ["chatgpt.tokens.use.direct"] } },
    ]) {
      const ctx = integrationContext({ type: "oauth", access: "private-token", ...native });
      const result = await readChatGptQuota(ctx);
      assert.equal(result.reasonCode, "token-sharing-unsupported");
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
    const ctx = integrationContext({
      type: "oauth", methodID: "chatgpt-browser", access: "private-token", metadata: { accountID: "private-account" },
    });
    const result = await readChatGptQuota(ctx);
    assert.equal(result.status, "available");
    assert.equal(result.plan, "plus");
    const report = renderReport(chatGptReport(result, "UTC"));
    assert.match(report, /Codex \(5 h\)\n[█░]+  35% used\n[▄▁]+  ~58% projected at reset\nResets:/);
    assert.match(report, /Codex \(1 week\)\n[█░]+  12% used/);
    assert.equal(fetch.mock.callCount(), 1);
  } finally { fetch.mock.restore(); }
});

test("API keys do not trigger a ChatGPT subscription quota request", async () => {
  const fetch = mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network request"); });
  try {
    const result = await readChatGptQuota(integrationContext({ type: "key", key: "private-key" }));
    assert.equal(result.status, "unavailable");
    assert.equal(fetch.mock.callCount(), 0);
  } finally { fetch.mock.restore(); }
});
