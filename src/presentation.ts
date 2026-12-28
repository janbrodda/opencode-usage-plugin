import { z } from "zod"
import type { Snapshot } from "./types"

const rowSchema = z.object({
  label: z.string(),
  pct: z.number(),
  projection: z.number().optional(),
  projText: z.string().optional(),
  resets: z.string().optional(),
  details: z.array(z.string()).optional(),
})

export const reportSchema = z.object({
  title: z.string(),
  rows: z.array(rowSchema).optional(),
  details: z.array(z.string()).optional(),
  raw: z.string().optional(),
  error: z.string().optional(),
})
export type UsageRow = z.infer<typeof rowSchema>
export type Report = z.infer<typeof reportSchema>

const duration = (ms: number) => {
  const minutes = Math.round(ms / 60_000)
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor(minutes % 1440 / 60)
  return `${days ? `${days}d ` : ""}${hours ? `${hours}h ` : ""}${minutes % 60}min`
}

export function projectWindow(pct: number, reset: number, window: number | undefined, now: number, timeZone: string) {
  const remaining = reset - now
  const date = new Intl.DateTimeFormat("en-GB", {
    timeZone, weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(reset)
  const resets = `Resets: ${date}${remaining > 0 ? ` (in ${duration(remaining)})` : ""}`
  if (!window || remaining <= 0) return { resets }
  const elapsed = window - remaining
  if (elapsed < window * 0.05) return { resets, projText: "projection: too early" }
  const projection = Math.round(pct * window / elapsed)
  let note = ""
  if (pct >= 100) note = " (limit reached)"
  else if (projection > 100) note = ` (limit in ~${duration((100 - pct) * elapsed / pct)})`
  return { resets, projection, projText: `~${projection}% projected at reset${note}` }
}

const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 })
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })

export function chatGptReport(snapshot: Snapshot, timeZone: string): Report {
  const { quota, summary } = snapshot
  const partial = summary.unpricedMessages > 0 || summary.missingUsageMessages > 0 || summary.pendingMessages > 0
  const estimate = !snapshot.summaryAvailable || summary.estimatedUsd === null
    ? "unavailable"
    : `${usd.format(summary.estimatedUsd)}${partial ? " (partial estimate)" : ""}`
  const details = [`Current chat (API cost estimate): ${estimate}`]
  if (quota.credits?.unlimited) details.push("Additional credits: unlimited")
  else if (quota.credits?.balance !== undefined) details.push(`Additional credits: ${number.format(quota.credits.balance)}`)
  if (quota.status === "unavailable") details.push(quota.reason || "No ChatGPT quota returned.")

  const rows = quota.windows.map(window => {
    const details: string[] = []
    if (window.used !== undefined && window.limit !== undefined) {
      if (["usd", "dollar"].includes(window.unit?.toLowerCase() || "")) {
        details.push(`Budget: ${usd.format(window.used)} / ${usd.format(window.limit)} used`)
      } else if (["credit", "credits"].includes(window.unit?.toLowerCase() || "")) {
        details.push(`Budget: ${number.format(window.used)} / ${number.format(window.limit)} credits used`)
        details.push(`Equivalent at $0.04/credit: ${usd.format(window.used * 0.04)} / ${usd.format(window.limit * 0.04)}`)
      }
    }
    const reset = window.resetAt === null ? null : window.resetAt * 1000
    return {
      label: window.label,
      pct: Math.round(window.usedPercent * 100) / 100,
      ...reset !== null && reset > 0 && reset <= 8.64e15
        ? projectWindow(window.usedPercent, reset, window.durationMs, quota.checkedAt, timeZone)
        : {},
      details,
    }
  })
  return { title: "ChatGPT / OpenAI", rows, details }
}

const bar = (pct: number, thick: boolean) => {
  const fill = Math.max(0, Math.min(20, Math.round(pct / 5)))
  return (thick ? "█" : "▄").repeat(fill) + (thick ? "░" : "▁").repeat(20 - fill)
}

export function renderReport(report: Report) {
  const rows = (report.rows || []).map(row => [
    row.label,
    `${bar(row.pct, true)}  ${row.pct}% used`,
    row.projText && `${bar(row.projection ?? 0, false)}  ${row.projText}`,
    row.resets,
    ...(row.details ?? []),
  ].filter(Boolean).join("\n"))
  const body = [report.error, report.raw?.slice(0, 4000), ...rows, report.details?.join("\n")]
    .filter(Boolean).join("\n\n")
  const fence = "`".repeat(Math.max(2, ...(body.match(/`{3,}/g) || []).map(run => run.length)) + 1)
  return `**${report.title} usage**\n\n${fence}\n${body || "No usage data returned."}\n${fence}`
}
