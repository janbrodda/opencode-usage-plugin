import type { Plugin } from "@opencode/plugin";
import type { OpenCodeClient } from "@opencode/client";
import { fetchQuota } from "./quota";
import { collectMessages, summarize } from "./summary";
import type { Snapshot, Quota, UsageSummary } from "./types";

export async function readSnapshot(ctx: Plugin.Context, getClient: () => Promise<OpenCodeClient>, sessionID: string): Promise<Snapshot> {
  const session = await ctx.session.get({ sessionID });
  const warnings: string[] = [];
  let subscription = false;
  const quotaPromise = (async (): Promise<Quota> => {
    try {
      const connection = await ctx.integration.connection.active("openai");
      const credential = connection ? await ctx.integration.connection.resolve(connection) : undefined;
      if (credential?.type !== "oauth") return { status: "unavailable", checkedAt: Date.now(), windows: [], reason: "No active ChatGPT subscription sign-in." };
      subscription = true;
      // Native ChatGPT token sharing targets api.openai.com/v1, not the
      // legacy Codex backend. A wham request with this token returns 401 even
      // while inference works. Do not probe endpoints or switch credentials.
      if (credential.methodID === "chatgpt-token-sharing"
          || (Array.isArray(credential.metadata?.scopes)
            && credential.metadata.scopes.includes("chatgpt.tokens.use.direct"))) {
        return { status: "unavailable", checkedAt: Date.now(), windows: [],
          reasonCode: "token-sharing-unsupported",
          reason: "ChatGPT Token Sharing does not provide numerical quotas here. See https://chatgpt.com/settings/usage" };
      }
      const account = credential.metadata?.accountID ?? credential.metadata?.accountId;
      return await fetchQuota(credential.access, typeof account === "string" ? account : undefined);
    } catch {
      return { status: "unavailable", checkedAt: Date.now(), windows: [], reason: "Could not read the active OpenAI connection." };
    }
  })();
  let summary: UsageSummary;
  let summaryAvailable = true;
  try {
    const client = await getClient();
    const [messages, models] = await Promise.all([
      collectMessages(async (cursor) => {
        const page = await client.message.list({ sessionID, limit: 200, ...(cursor ? { cursor } : { order: "asc" }) },
          { signal: AbortSignal.timeout(30_000) });
        // Strip all text, tool arguments, model replies, metadata and file content immediately.
        return { cursor: page.cursor, data: page.data.map((message) => ({
          id: message.id, type: message.type, time: message.time,
          ...("status" in message ? { status: message.status } : {}),
          ...("model" in message ? { model: message.model } : {}),
          ...("tokens" in message ? { tokens: message.tokens } : {}),
          ...("cost" in message ? { cost: message.cost } : {}),
        })) };
      }),
      ctx.model.list({ location: session.location }),
    ]);
    summary = summarize(messages, models.data);
  } catch {
    // Never show a partly paginated transcript as a complete estimate.
    summary = summarize([], []);
    summaryAvailable = false;
    warnings.push("Chatverbrauch nicht verfügbar: Nachrichten oder Modellpreise konnten nicht vollständig gelesen werden.");
  }
  const quota = await quotaPromise;
  return { sessionID, summaryAvailable, summary, quota, subscription, checkedAt: Date.now(), warnings };
}
