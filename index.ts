// Server half: a /claude-usage text command for UIs that cannot load the GUI half (e.g. the web UI).
//
// The command switches the session to a local "output model" that only returns the usage text, then
// switches back. No request reaches a real model, so it costs no plan quota.
import { Model, Plugin, Provider } from "@opencode/plugin"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { readdir, readFile, stat } from "node:fs/promises"
import { createServer } from "node:http"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const PROVIDER = "claude-usage"
const MODEL = "text"
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
const HOUR = 3600000
const DAY = 24 * HOUR

const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone
// Containers usually run in UTC; CLAUDE_USAGE_TZ overrides the zone used for display.
const displayZone = process.env.CLAUDE_USAGE_TZ || (systemZone === "UTC" ? "Europe/Berlin" : systemZone)

const run = (program: string) =>
  new Promise<string>((resolve, reject) => {
    execFile(program, ["-p", "/usage"], { timeout: 60000, windowsHide: true }, (error, stdout) =>
      error ? reject(error) : resolve(String(stdout).trim()),
    ).stdin?.end()
  })

const claudeUsage = async () => {
  try {
    return await run(process.env.OPENCODE_CLAUDE_PATH || "claude")
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error
    return run(join(homedir(), ".local", "bin", process.platform === "win32" ? "claude.exe" : "claude"))
  }
}

const zoneParts = (time: number, zone: string) =>
  Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    })
      .formatToParts(time)
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, Number(p.value)]),
  ) as Record<"year" | "month" | "day" | "hour" | "minute", number>

// Wall clock time in `zone` -> epoch ms.
const fromZone = (year: number, month: number, day: number, hour: number, minute: number, zone: string) => {
  const wall = Date.UTC(year, month, day, hour, minute)
  const offset = (time: number) => {
    const p = zoneParts(time, zone)
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(time / 60000) * 60000
  }
  return wall - offset(wall - offset(wall))
}

// "Dec 24, 9:40pm (UTC)" or "9:40pm (Europe/Berlin)" -> epoch ms, or null.
const parseReset = (text: string, now: number) => {
  const m = text.match(/(?:([A-Za-z]{3})[a-z]* (\d+)(?:,| at)? )?(\d+)(?::(\d+))?\s*(am|pm) \(([^)]+)\)/i)
  if (!m) return null
  const [, mon, day, hour, minute, half, zone] = m
  const h = (Number(hour) % 12) + (half.toLowerCase() === "pm" ? 12 : 0)
  try {
    const today = zoneParts(now, zone)
    if (!mon) {
      const time = fromZone(today.year, today.month - 1, today.day, h, Number(minute || 0), zone)
      return time < now ? time + DAY : time
    }
    const month = MONTHS.indexOf(mon.toLowerCase())
    if (month < 0) return null
    const time = fromZone(today.year, month, Number(day), h, Number(minute || 0), zone)
    return time < now - 30 * DAY ? fromZone(today.year + 1, month, Number(day), h, Number(minute || 0), zone) : time
  } catch {
    return null
  }
}

const duration = (ms: number) => {
  const m = Math.max(0, Math.round(ms / 60000))
  const d = Math.floor(m / 1440)
  const h = Math.floor((m % 1440) / 60)
  return (d ? d + "d " : "") + (h ? h + "h " : "") + (m % 60) + "min"
}

// Thick bar for the current usage, thin bar for the projection, like the popup.
const bar = (percent: number, thick = true) => {
  const n = Math.max(0, Math.min(20, Math.round(percent / 5)))
  return (thick ? "█" : "▄").repeat(n) + (thick ? "░" : "▁").repeat(20 - n)
}

const count = (x: number) => (x >= 1e6 ? (x / 1e6).toFixed(1) + "M" : x >= 1e3 ? (x / 1e3).toFixed(1) + "k" : String(x))

// Sums Claude Code's local session logs since each of the given timestamps.
const loadTokens = async (sinces: number[]) => {
  const root = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects")
  const sums = sinces.map(() => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }))
  const seen = sinces.map(() => new Set<string>())
  const min = Math.min(...sinces)
  const files = await readdir(root, { recursive: true }).catch(() => [] as string[])
  for (const file of files) {
    if (!file.endsWith(".jsonl")) continue
    const path = join(root, file)
    let data: string
    try {
      if ((await stat(path)).mtimeMs < min) continue
      data = await readFile(path, "utf8")
    } catch {
      continue
    }
    for (const line of data.split("\n")) {
      if (!line.includes("usage")) continue
      let entry: any
      try {
        entry = JSON.parse(line)
      } catch {
        continue
      }
      const usage = entry?.message?.usage
      const time = Date.parse(entry?.timestamp)
      if (!usage || !(time >= min)) continue
      const key = `${entry.message.id || ""}:${entry.requestId || ""}`
      sinces.forEach((since, i) => {
        if (time < since) return
        if (key !== ":") {
          if (seen[i].has(key)) return
          seen[i].add(key)
        }
        sums[i].input += usage.input_tokens || 0
        sums[i].output += usage.output_tokens || 0
        sums[i].cacheWrite += usage.cache_creation_input_tokens || 0
        sums[i].cacheRead += usage.cache_read_input_tokens || 0
      })
    }
  }
  return sums
}

const format = async (raw: string, now = Date.now()) => {
  const rows: { lines: string[]; start?: number }[] = []
  for (const m of raw.matchAll(/^Current (.+?): (\d+)% used\b.*?\bresets (.+)$/gm)) {
    const [, name, used, resets] = m
    const percent = Number(used)
    const session = /^session/i.test(name)
    const label = session ? "Session (5 h)" : /all models/i.test(name) ? "Week (all models)" : name.replace(/^week/i, "Week")
    const lines = [label, `${bar(percent)}  ${percent}% used`]
    const reset = parseReset(resets, now)
    let start: number | undefined
    if (reset != null) {
      const window = session ? 5 * HOUR : 7 * DAY
      const remain = reset - now
      const elapsed = window - remain
      start = reset - window
      if (elapsed < window * 0.05 || remain <= 0) lines.push(`${bar(0, false)}  projection: too early`)
      else {
        const total = Math.round((percent * window) / elapsed)
        let note = ""
        if (percent >= 100) note = " (limit reached)"
        else if (total > 100) note = ` (limit in ~${duration(((100 - percent) * elapsed) / percent)})`
        lines.push(`${bar(total, false)}  ~${total}% projected at reset${note}`)
      }
      const when = new Intl.DateTimeFormat("en-GB", {
        timeZone: displayZone,
        weekday: "short",
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }).format(reset)
      lines.push(`Resets: ${when} (in ${duration(remain)})`)
    } else lines.push(`Resets: ${resets}`)
    rows.push({ lines, start })
  }
  if (!rows.length) return "```\n" + raw + "\n```"

  const timed = rows.filter((row) => row.start != null)
  if (timed.length) {
    const tokens = await loadTokens(timed.map((row) => row.start!))
    timed.forEach((row, i) => {
      const t = tokens[i]
      row.lines.push(`Tokens: ${count(t.input + t.output)} in/out (${count(t.input)} / ${count(t.output)})`)
      row.lines.push(`Cache: ${count(t.cacheWrite)} written, ${count(t.cacheRead)} read`)
    })
  }
  return "**Claude usage**\n\n```\n" + rows.map((row) => row.lines.join("\n")).join("\n\n") + "\n```"
}

const report = async () => {
  try {
    return await format(await claudeUsage())
  } catch (error: any) {
    return `Claude usage unavailable: ${error?.message ?? error}`
  }
}

// OpenCode also asks the session's model for a title. Only the system prompt identifies that request:
// the rest of the body holds the conversation, which may quote the same words.
const isTitleRequest = (body: string) => {
  try {
    const first = JSON.parse(body).messages?.[0]
    const text = Array.isArray(first?.content) ? first.content.map((part: any) => part.text).join("") : first?.content
    return first?.role === "system" && String(text).startsWith("You name conversations")
  } catch {
    return false
  }
}

// Minimal OpenAI-compatible endpoint: every request is answered with the current usage text.
const startOutputModel = async () => {
  const server = createServer((request, response) => {
    let body = ""
    request.on("data", (chunk) => (body += chunk))
    request.on("end", async () => {
      const content = isTitleRequest(body) ? "Claude usage" : await report()
      const base = { id: "claude-usage", created: Math.floor(Date.now() / 1000), model: MODEL }
      const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
      if (!/"stream"\s*:\s*true/.test(body)) {
        response.writeHead(200, { "content-type": "application/json" })
        const message = { role: "assistant", content }
        response.end(
          JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: "stop" }], usage }),
        )
        return
      }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      const send = (choice: object, extra: object = {}) =>
        response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [choice], ...extra })}\n\n`)
      send({ index: 0, delta: { role: "assistant", content }, finish_reason: null })
      send({ index: 0, delta: {}, finish_reason: "stop" }, { usage })
      response.end("data: [DONE]\n\n")
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  server.unref()
  return server
}

export default Plugin.define({
  id: "claude-usage",
  async setup(ctx) {
    // Opt-in per machine: where the GUI half works, a second command of the same name would only get in the way.
    const folder = dirname(fileURLToPath(import.meta.url))
    if (!existsSync(join(folder, ".enable-text-command"))) return

    const server = await startOutputModel()
    const port = (server.address() as { port: number }).port
    const providerID = Provider.ID.make(PROVIDER)
    const output = { providerID, id: Model.ID.make(MODEL) }

    await ctx.provider.transform((editor) => {
      editor.add({
        info: {
          ...Provider.Info.empty(providerID),
          name: "Claude usage (local output)",
          activation: "enabled",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "local" },
        },
        models: [
          {
            ...Model.Info.default(providerID, output.id),
            name: "Claude usage (text output)",
            limit: { context: 1000000, output: 8000 },
          },
        ],
      })
    })

    await ctx.command.transform((editor) => {
      editor.add({
        name: "claude-usage",
        description: "Show your official Claude plan limits (session and week) with a projection",
        execute: async ({ sessionID, delivery }) => {
          const current = (await ctx.session.get({ sessionID }))?.model
          // A session that never had an explicit model falls back to the configured default.
          const previous =
            current && current.providerID !== providerID ? current : await (ctx.model as any).default?.()
          await ctx.session.switchModel({ sessionID, model: output })
          try {
            await ctx.session.prompt({ sessionID, text: "/claude-usage", delivery })
            await ctx.session.wait({ sessionID })
          } finally {
            const model = previous?.data ?? previous
            if (model) await ctx.session.switchModel({ sessionID, model: { providerID: model.providerID, id: model.id, variant: model.variant } })
          }
        },
      })
    })

    return () => {
      server.close()
    }
  },
})
