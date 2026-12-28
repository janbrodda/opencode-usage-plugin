export interface Tokens {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

export interface UsageMessage {
  id: string;
  type: string;
  status?: string;
  model?: { providerID: string; id: string };
  time?: { created?: number; completed?: number };
  tokens?: Tokens;
  cost?: number;
}

export interface Price {
  tier?: { type: string; size: number };
  input: number;
  output: number;
  cache: { read: number; write: number };
}

export interface UsageModel {
  id: string;
  modelID: string;
  providerID: string;
  cost: Price[];
}

export interface UsageSummary {
  tokens: Tokens;
  estimatedUsd: number | null;
  recordedUsd: number;
  pricedMessages: number;
  unpricedMessages: number;
  pendingMessages: number;
  missingUsageMessages: number;
  models: string[];
  sources: string[];
}

export interface QuotaWindow {
  label: string;
  usedPercent: number;
  resetAt: number | null;
  durationMs?: number;
  used?: number;
  limit?: number;
  unit?: string;
}

export interface Quota {
  status: "available" | "unavailable";
  plan?: string;
  checkedAt: number;
  windows: QuotaWindow[];
  credits?: { balance?: number; unlimited: boolean };
  reason?: string;
  reasonCode?: "token-sharing-unsupported";
}

export interface Snapshot {
  sessionID: string;
  summaryAvailable: boolean;
  summary: UsageSummary;
  quota: Quota;
  subscription: boolean;
  checkedAt: number;
  warnings: string[];
}
