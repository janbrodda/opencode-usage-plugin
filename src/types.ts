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
