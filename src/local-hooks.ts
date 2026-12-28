import type { Plugin } from "@opencode/plugin";
import type { LocalJob } from "./local-command";
import { LOCAL_PROVIDER } from "./local-provider";

function makeLocalHooks(jobs: Map<string, LocalJob>) {
  const guard = (event: { sessionID: string; model: { providerID: string } }) => {
    if (jobs.has(event.sessionID) && event.model.providerID !== LOCAL_PROVIDER) {
      throw new Error("External model calls are blocked during a usage report.");
    }
    if (event.model.providerID === LOCAL_PROVIDER && !jobs.has(event.sessionID)) {
      throw new Error("The local output model can only be used by a usage command.");
    }
  };
  return {
    guard,
    context(event: { sessionID: string; model: { providerID: string }; system: unknown[];
      messages: unknown[]; tools: Record<string, unknown>; options: Record<string, unknown> }) {
      guard(event);
      if (event.model.providerID !== LOCAL_PROVIDER) return;
      const job = jobs.get(event.sessionID)!;
      event.system = [];
      event.messages = [{ role: "user", content: [{ type: "text", text: "/usage" }] }];
      event.tools = {};
      event.options = { usageReport: job.report };
    },
    http(event: { sessionID: string; model: { providerID: string } }) {
      if (jobs.has(event.sessionID) || event.model.providerID === LOCAL_PROVIDER) {
        throw new Error("The local output model cannot make model network requests.");
      }
    },
  };
}

export async function registerLocalHooks(ctx: Plugin.Context, jobs: Map<string, LocalJob>) {
  const hooks = makeLocalHooks(jobs);
  const registrations: { dispose(): Promise<void> }[] = [];
  try {
    registrations.push(await ctx.session.hook("context", hooks.context));
    registrations.push(await ctx.session.hook("model.request", hooks.guard));
    registrations.push(await ctx.session.hook("http.request", hooks.http));
    registrations.push(await ctx.session.hook("experimental.ws.handshake", hooks.http));
    registrations.push(await ctx.session.hook("experimental.ws.send", hooks.http));
    registrations.push(await ctx.session.hook("title", event => {
      const job = jobs.get(event.sessionID);
      if (job) event.result = job.title;
      else if (event.model.providerID === LOCAL_PROVIDER) event.result = "Usage";
    }));
    registrations.push(await ctx.session.hook("compaction", event => {
      if (jobs.has(event.sessionID) || event.model.providerID === LOCAL_PROVIDER) {
        throw new Error("Compaction is blocked during a usage report.");
      }
    }));
    return { dispose: async () => { for (const item of registrations.reverse()) await item.dispose(); } };
  } catch (error) {
    for (const item of registrations.reverse()) await item.dispose();
    throw error;
  }
}
