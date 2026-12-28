import type { OpenCodeClient } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { LOCAL_MODEL, LOCAL_PROVIDER } from "./local-provider";

type ModelRef = { providerID: string; id: string; variant?: string };
export interface LocalJob { original: ModelRef; report: string; title: string }
export const isLocal = (model?: ModelRef) => model?.providerID === LOCAL_PROVIDER && model.id === LOCAL_MODEL;
const recoveryKey = (sessionID: string) => `local-restore/${sessionID}`;

interface ReportCommand {
  name: string;
  description: string;
  report: (sessionID: string) => Promise<string>;
}

export function localUsageCommands(ctx: Plugin.Context, getClient: () => Promise<OpenCodeClient>,
  jobs: Map<string, LocalJob>, commands: ReportCommand[]) {
  const locked = new Set<string>();
  return commands.map(({ name, description, report }) => ({
    name,
    description,
    async execute({ sessionID }: { sessionID: string }) {
      if (locked.has(sessionID)) throw new Error("A usage report is already running in this chat.");
      locked.add(sessionID);
      let switched = false;
      let recoveryWritten = false;
      let completed = false;
      let original: ModelRef | undefined;
      let ownedPromptID: string | undefined;
      try {
        const client = await getClient();
        const session = await ctx.session.get({ sessionID });
        if ((await client.session.active())[sessionID]) throw new Error("Run the usage command after the chat becomes idle.");
        if ((await client.session.inbox.list({ sessionID })).length) throw new Error("Run the usage command after pending inputs are processed.");
        if (!session.model || isLocal(session.model)) throw new Error("Select your normal chat model first.");
        original = { ...session.model };
        const text = await report(sessionID);
        // Recheck after the quota network request, before touching the model.
        if ((await client.session.active())[sessionID] || (await client.session.inbox.list({ sessionID })).length) {
          throw new Error("The chat became active. Run the usage command when it is idle.");
        }
        const current = await ctx.session.get({ sessionID });
        if (current.model?.providerID !== original.providerID || current.model.id !== original.id || current.model.variant !== original.variant) {
          throw new Error("The chat model changed during the usage query. Run the command again.");
        }
        jobs.set(sessionID, { original, report: text, title: session.title ?? "Usage" });
        const previous = await client.message.list({ sessionID, type: "assistant", limit: 1, order: "desc" });
        // Recovery stores only the model reference, never report or credentials.
        await ctx.storage.set(recoveryKey(sessionID), { sessionID, model: original });
        recoveryWritten = true;
        switched = true;
        await ctx.session.switchModel({ sessionID, model: { providerID: LOCAL_PROVIDER, id: LOCAL_MODEL } });
        ownedPromptID = (await ctx.session.prompt({ sessionID, text: `/${name}`, delivery: "queue", metadata: { localUsageReport: true } })).id;
        await client.session.wait({ sessionID }, { signal: AbortSignal.timeout(30_000) });
        const latest = (await client.message.list({ sessionID, type: "assistant", limit: 1, order: "desc" })).data[0];
        if (!latest || latest.type !== "assistant" || latest.id === previous.data[0]?.id
            || !isLocal(latest.model) || !latest.time.completed || latest.error || latest.finish !== "stop") {
          throw new Error("The local output provider did not return a complete response.");
        }
        completed = true;
      } finally {
        try {
          // A failed local prompt must not run later on the restored paid model.
          // Remove only our own pending input, never another user input.
          if (!completed && ownedPromptID) {
            const client = await getClient();
            if ((await client.session.inbox.list({ sessionID })).some(item => item.id === ownedPromptID)) {
              await client.session.inbox.cancel({ sessionID, inboxID: ownedPromptID });
            }
          }
          if (switched && original) {
            const current = await ctx.session.get({ sessionID });
            // Never overwrite a model explicitly changed by the user meanwhile.
            if (isLocal(current.model)) {
              if (!completed) await ctx.session.interrupt({ sessionID, resume: false });
              await ctx.session.switchModel({ sessionID, model: original });
            }
          }
          if (recoveryWritten) await ctx.storage.remove(recoveryKey(sessionID));
        } finally { jobs.delete(sessionID); locked.delete(sessionID); }
      }
    },
  }));
}

export async function recoverModels(ctx: Plugin.Context, client: OpenCodeClient) {
  const active = await client.session.active();
  let after: string | undefined;
  do {
    const page = await ctx.storage.scan({ prefix: "local-restore/", after, limit: 100 });
    for (const entry of page.entries) {
      const value = entry.value as { sessionID?: unknown; model?: ModelRef } | null;
      if (!value || typeof value.sessionID !== "string" || !value.model
          || typeof value.model.providerID !== "string" || typeof value.model.id !== "string" || isLocal(value.model)) continue;
      if (active[value.sessionID]) continue;
      try {
        const current = await ctx.session.get({ sessionID: value.sessionID });
        if (isLocal(current.model)) await ctx.session.switchModel({ sessionID: value.sessionID, model: value.model });
        await ctx.storage.remove(entry.key);
      } catch { /* Keep recovery record for a later reload; never switch an unknown session. */ }
    }
    after = page.next;
  } while (after);
}
