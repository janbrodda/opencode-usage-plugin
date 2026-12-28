import type { Quota, QuotaWindow } from "./types";

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
const number = (value: unknown): number | undefined => {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  if (typeof value === "string" && value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

function monthlyDuration(resetAt: number | undefined): number | undefined {
  if (resetAt === undefined || resetAt <= 0) return undefined;
  const reset = new Date(resetAt * 1000);
  if (!Number.isFinite(reset.getTime())) return undefined;

  // Infer one calendar month from the provider's reset, in UTC. Clamp
  // month-end dates rather than letting Date roll into the next month.
  const start = new Date(reset);
  start.setUTCDate(0);
  start.setUTCDate(Math.min(reset.getUTCDate(), start.getUTCDate()));
  return reset.getTime() - start.getTime();
}

export function parseQuota(raw: unknown, now = Date.now()): Quota {
  const data = record(raw);
  const windows: QuotaWindow[] = [];
  // Codex CreditStatusDetails: balance is a decimal string, not a USD amount.
  // Missing balances (even has_credits=false) must not become an invented zero.
  const rawCredits = record(data.credits);
  const balance = number(rawCredits.balance);
  const credits = rawCredits.unlimited === true ? { unlimited: true }
    : balance !== undefined && balance >= 0 ? { unlimited: false, balance } : undefined;
  const spend = record(record(data.spend_control).individual_limit);
  const used = number(spend.used);
  const limit = number(spend.limit);
  const percent = number(spend.used_percent) ?? (used !== undefined && limit && limit > 0 ? used / limit * 100 : undefined);
  if (percent !== undefined && percent >= 0 && percent <= 100 && limit !== undefined && limit > 0) {
    const resetAt = number(spend.reset_at);
    windows.push({ label: "Business monthly budget", usedPercent: percent, used, limit,
      unit: typeof spend.unit === "string" ? spend.unit : "credit",
      resetAt: resetAt ?? null, durationMs: monthlyDuration(resetAt) });
  }
  const addWindows = (rawLimit: unknown, prefix: string) => {
    const limits = record(rawLimit);
    for (const [key, fallback] of [["primary_window", "primary"], ["secondary_window", "secondary"]]) {
      const window = record(limits[key]);
      const percent = number(window.used_percent);
      const seconds = number(window.limit_window_seconds);
      // Missing/zero windows must NOT masquerade as 0% usage.
      if (percent === undefined || percent < 0 || percent > 100 || !seconds || seconds <= 0) continue;
      const duration = seconds === 604800 ? "1 week" : seconds % 604800 === 0 ? `${seconds / 604800} weeks`
        : seconds % 3600 === 0 ? `${seconds / 3600} h` : fallback;
      windows.push({ label: `${prefix} (${duration})`, usedPercent: percent, resetAt: number(window.reset_at) ?? null,
        durationMs: seconds * 1000 });
    }
  };
  addWindows(data.rate_limit, "Codex");
  if (Array.isArray(data.additional_rate_limits)) {
    for (const extra of data.additional_rate_limits) {
      const value = record(extra);
      addWindows(value.rate_limit, typeof value.limit_name === "string" ? value.limit_name : "Additional limit");
    }
  }
  const available = windows.length > 0 || credits !== undefined;
  return { status: available ? "available" : "unavailable", checkedAt: now,
    plan: typeof data.plan_type === "string" ? data.plan_type : undefined, windows,
    ...(credits ? { credits } : {}),
    ...(available ? {} : { reason: "The service did not return quota data." }) };
}

export async function fetchQuota(access: string, accountId?: string, fetcher: typeof fetch = fetch): Promise<Quota> {
  try {
    const headers: Record<string, string> = { Authorization: `Bearer ${access}`, Accept: "application/json", "User-Agent": "codex-cli" };
    if (accountId) headers["ChatGPT-Account-Id"] = accountId;
    const response = await fetcher("https://chatgpt.com/backend-api/wham/usage", {
      method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return { status: "unavailable", checkedAt: Date.now(), windows: [], reason: response.status === 401
      ? "The quota service did not accept this sign-in (HTTP 401). Model access can still work."
      : `Quota request failed (HTTP ${response.status}).` };
    return parseQuota(await response.json());
  } catch {
    // Never return tokens, account IDs, raw responses or exceptions to the GUI.
    return { status: "unavailable", checkedAt: Date.now(), windows: [], reason: "The quota service was unreachable or returned invalid data." };
  }
}
