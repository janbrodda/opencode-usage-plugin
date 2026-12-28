import { test } from "node:test";
import assert from "node:assert/strict";
import type { Plugin } from "@opencode/plugin";
import type { OpenCodeClient } from "@opencode/client";
import { localUsageCommands, recoverModels, type LocalJob } from "../src/local-command";
import { LOCAL_PROVIDER } from "../src/local-provider";

function fixtures() {
  const original = { providerID: "openai", id: "normal-fast", variant: "high" };
  let model = { ...original };
  const calls: string[] = [];
  const stored = new Map<string, unknown>();
  const state = { busy: false, pending: false, waitFails: false, userChangesModel: false, noCompletion: false };
  let ownPending = false;
  const ctx = {
    session: {
      get: async () => ({ id: "session", model, title: "Existing chat" }),
      switchModel: async (input: { model: typeof model }) => { calls.push(input.model.providerID); model = input.model; },
      prompt: async (input: { text: string }) => { calls.push(input.text); ownPending = state.noCompletion; return { id: "own-prompt" }; },
      interrupt: async () => { calls.push("interrupt"); },
    },
    storage: {
      set: async (key: string, value: unknown) => { stored.set(key, value); },
      remove: async (key: string) => { stored.delete(key); },
      scan: async () => ({ entries: [...stored].map(([key, value]) => ({ key, value })) }),
    },
  } as unknown as Plugin.Context;
  let messageReads = 0;
  const client = { message: { list: async () => ({ data: messageReads++ && !state.noCompletion ? [{
    id: "report-result", type: "assistant", model: { providerID: LOCAL_PROVIDER, id: "report" },
    time: { completed: Date.now() }, finish: "stop",
  }] : [] }) }, session: {
    active: async () => state.busy ? { session: { type: "running" } } : {},
    inbox: {
      list: async () => state.pending ? [{}] : ownPending ? [{ id: "own-prompt" }, { id: "user-input" }] : [],
      cancel: async (input: { inboxID: string }) => { calls.push(`cancel:${input.inboxID}`); ownPending = false; },
    },
    wait: async () => {
      if (state.userChangesModel) model = { providerID: "other", id: "chosen-by-user", variant: "default" };
      if (state.waitFails) throw new Error("wait failed");
    },
  } } as unknown as OpenCodeClient;
  const jobs = new Map<string, LocalJob>();
  const [command] = localUsageCommands(ctx, async () => client, jobs, [
    { name: "chatgpt-usage", description: "Show ChatGPT usage", report: async () => "Prepared report" },
  ]);
  return { ctx, client, jobs, state, calls, stored, original, getModel: () => model,
     command };
}

test("local command restores the exact previous provider, model and variant", async () => {
  const f = fixtures();
  await f.command.execute({ sessionID: "session" });
  assert.deepEqual(f.calls, [LOCAL_PROVIDER, "/chatgpt-usage", "openai"]);
  assert.deepEqual(f.getModel(), f.original);
  assert.equal(f.jobs.size, 0);
  assert.equal(f.stored.size, 0);
});
test("busy and pending chats are not modified and do not send prompts", async () => {
  for (const key of ["busy", "pending"] as const) {
    const f = fixtures(); f.state[key] = true;
    await assert.rejects(f.command.execute({ sessionID: "session" }));
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.getModel(), f.original);
  }
});
test("timeout restores the model and stops only the owned local execution", async () => {
  const f = fixtures(); f.state.waitFails = true;
  await assert.rejects(f.command.execute({ sessionID: "session" }));
  assert.deepEqual(f.calls, [LOCAL_PROVIDER, "/chatgpt-usage", "interrupt", "openai"]);
  assert.deepEqual(f.getModel(), f.original);
  assert.equal(f.jobs.size, 0);
});
test("missing local completion cannot be reported as success or replayed on a paid model", async () => {
  const f = fixtures(); f.state.noCompletion = true;
  await assert.rejects(f.command.execute({ sessionID: "session" }), /did not return a complete response/);
  assert.deepEqual(f.getModel(), f.original);
  assert.ok(f.calls.includes("cancel:own-prompt"));
  assert.ok(!f.calls.includes("cancel:user-input"));
  assert.equal(f.jobs.size, 0);
});
test("explicit user model changes are not overwritten by restoration", async () => {
  const f = fixtures(); f.state.userChangesModel = true;
  await f.command.execute({ sessionID: "session" });
  assert.equal(f.getModel().id, "chosen-by-user");
  assert.deepEqual(f.calls, [LOCAL_PROVIDER, "/chatgpt-usage"]);
});
test("crash recovery restores only an idle session still on the local model", async () => {
  const f = fixtures();
  await f.ctx.session.switchModel({ sessionID: "session", model: { providerID: LOCAL_PROVIDER, id: "report" } });
  f.stored.set("local-restore/session", { sessionID: "session", model: f.original });
  await recoverModels(f.ctx, f.client);
  assert.deepEqual(f.getModel(), f.original);
  assert.equal(f.stored.size, 0);
});
test("recovery does not touch an active session or a manually changed model", async () => {
  const f = fixtures(); f.state.busy = true;
  f.stored.set("local-restore/session", { sessionID: "session", model: f.original });
  await recoverModels(f.ctx, f.client);
  assert.deepEqual(f.calls, []);
  assert.equal(f.stored.size, 1);
  f.state.busy = false;
  await recoverModels(f.ctx, f.client);
  assert.deepEqual(f.calls, []);
  assert.equal(f.stored.size, 0);
});
