import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3StreamPart, LanguageModelV3Usage } from "@ai-sdk/provider";

export const LOCAL_PROVIDER = "claude-usage-output";
export const LOCAL_MODEL = "report";

export const zeroUsage = (): LanguageModelV3Usage => ({
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
});

function report(options: LanguageModelV3CallOptions): string {
  if (options.abortSignal?.aborted) throw new Error("Local usage report cancelled.");
  const text = options.providerOptions?.[LOCAL_PROVIDER]?.usageReport;
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("No prepared usage report. Run a usage command to use this model.");
  }
  return text;
}

export function makeLocalModel(modelId: string): LanguageModelV3 {
  if (modelId !== LOCAL_MODEL) throw new Error("Unknown local usage model.");
  return {
    specificationVersion: "v3", provider: LOCAL_PROVIDER, modelId, supportedUrls: {},
    async doGenerate(options) {
      return { content: [{ type: "text", text: report(options) }], usage: zeroUsage(),
        finishReason: { unified: "stop", raw: "local-report" }, warnings: [] };
    },
    async doStream(options) {
      const text = report(options);
      return { stream: new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "usage" });
          controller.enqueue({ type: "text-delta", id: "usage", delta: text });
          controller.enqueue({ type: "text-end", id: "usage" });
          controller.enqueue({ type: "finish", usage: zeroUsage(), finishReason: { unified: "stop", raw: "local-report" } });
          controller.close();
        },
      }) };
    },
  };
}

// Standard AI SDK provider factory. Entirely in-process: no HTTP server,
// fetch implementation, account credentials, model inference or tool calls.
export function createUsageProvider() {
  return { specificationVersion: "v3", languageModel: makeLocalModel };
}
