import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchQuota, parseQuota } from "../src/quota";
import { chatGptReport, renderReport } from "../src/presentation";

test("Business credit control works without rolling windows", () => {
  const result = parseQuota({ plan_type: "business", rate_limit: null, spend_control: { individual_limit: {
    limit: "8000", used: "5300", used_percent: 66, reset_at: 1793491200, unit: "credit",
  } } });
  assert.equal(result.status, "available");
  assert.equal(result.windows[0].usedPercent, 66);
  assert.equal(result.windows[0].limit, 8000);
  assert.equal(result.windows[0].resetAt, 1793491200);
});
test("Business budget projects through the reset, clamping the previous month to its last day", () => {
  const now = Date.UTC(2026, 2, 14, 12);
  const reset = Date.UTC(2026, 2, 31, 12);
  const result = parseQuota({ spend_control: { individual_limit: {
    limit: 100, used: 42, reset_at: reset / 1000,
  } } }, now);

  assert.equal(result.windows[0].durationMs, reset - Date.UTC(2026, 1, 28, 12));
  assert.match(renderReport(chatGptReport(result, "UTC")), /~93% projected at reset/);
});
test("additional credit balance is parsed without retaining private payload fields", () => {
  const result = parseQuota({ credits: { has_credits: true, unlimited: false, balance: "123.45", private: "secret" } });
  assert.equal(result.status, "available");
  assert.deepEqual(result.credits, { unlimited: false, balance: 123.45 });
  assert.ok(!JSON.stringify(result).includes("secret"));
});
test("zero and unlimited balances are valid, missing or invalid amounts are not zero", () => {
  assert.deepEqual(parseQuota({ credits: { balance: "0" } }).credits, { unlimited: false, balance: 0 });
  assert.deepEqual(parseQuota({ credits: { unlimited: true, balance: null } }).credits, { unlimited: true });
  for (const balance of [undefined, null, "", " ", "invalid", -1, Infinity, true]) {
    const result = parseQuota({ credits: { has_credits: false, unlimited: false, balance } });
    assert.equal(result.credits, undefined);
    assert.equal(result.status, "unavailable");
  }
});
test("credit percentage can be derived from known quantities", () => {
  assert.equal(parseQuota({ spend_control: { individual_limit: { used: "25", limit: "100" } } }).windows[0].usedPercent, 25);
});
test("missing and zero-length windows are unavailable, not zero percent", () => {
  for (const value of [null, {}, { rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 0 } } }]) {
    const result = parseQuota(value);
    assert.equal(result.status, "unavailable");
    assert.deepEqual(result.windows, []);
  }
});
test("a real zero-percent window remains valid", () => {
  const result = parseQuota({ rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: 1000 } } });
  assert.equal(result.windows[0].usedPercent, 0);
  assert.equal(result.windows[0].label, "Codex (5 h)");
});
test("additional model limits and weekly window are preserved", () => {
  const result = parseQuota({ additional_rate_limits: [{ limit_name: "model", rate_limit: { secondary_window: { used_percent: 50, limit_window_seconds: 604800 } } }] });
  assert.equal(result.windows[0].label, "model (1 week)");
});
test("out-of-range, whitespace and invalid numeric values are rejected", () => {
  for (const percent of [-1, 101, " ", "invalid", null]) {
    assert.equal(parseQuota({ rate_limit: { primary_window: { used_percent: percent, limit_window_seconds: 18000 } } }).status, "unavailable");
  }
});
test("quota uses a single read-only GET, exact origin and no redirects", async () => {
  let calls = 0;
  const fake = (async (url, options) => {
    calls++;
    assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
    assert.equal(options?.method, "GET");
    assert.equal(options?.redirect, "error");
    assert.equal((options?.headers as Record<string, string>).Authorization, "Bearer secret");
    return new Response(JSON.stringify({ email: "private@example.test", account_id: "private-account", rate_limit: null }));
  }) as typeof fetch;
  const result = await fetchQuota("secret", "private-account", fake);
  assert.equal(calls, 1);
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.ok(!JSON.stringify(result).includes("secret"));
});
test("HTTP errors never expose raw response contents", async () => {
  const result = await fetchQuota("secret", undefined, (async () => new Response("secret personal data", { status: 401 })) as typeof fetch);
  assert.equal(result.status, "unavailable");
  assert.match(result.reason!, /HTTP 401/);
  assert.ok(!JSON.stringify(result).includes("secret"));
});
test("network failure and malformed JSON are handled safely", async () => {
  for (const fake of [(async () => { throw new Error("Bearer secret"); }) as typeof fetch,
    (async () => new Response("<html>unexpected page</html>")) as typeof fetch]) {
    const result = await fetchQuota("secret", undefined, fake);
    assert.equal(result.status, "unavailable");
    assert.ok(!JSON.stringify(result).includes("secret"));
  }
});
