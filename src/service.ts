import type { Plugin } from "@opencode/plugin";
import { fetchQuota } from "./quota";
import type { Quota } from "./types";

export async function readChatGptQuota(ctx: Plugin.Context): Promise<Quota> {
  try {
    const connection = await ctx.integration.connection.active("openai");
    const credential = connection ? await ctx.integration.connection.resolve(connection) : undefined;
    if (credential?.type !== "oauth") {
      return { status: "unavailable", checkedAt: Date.now(), windows: [], reason: "No active ChatGPT subscription sign-in." };
    }
    // The native token-sharing grant is for api.openai.com/v1. The legacy
    // Codex backend does not accept it.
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
}
