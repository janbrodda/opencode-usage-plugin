import { Model, Plugin, Provider } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { z } from "zod"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { readdir, readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { localUsageCommands, recoverModels, type LocalJob } from "./src/local-command"
import { registerLocalHooks } from "./src/local-hooks"
import { createUsageProvider, LOCAL_MODEL, LOCAL_PROVIDER, makeLocalModel } from "./src/local-provider"
import { chatGptReport, projectWindow, renderReport, reportSchema, type Report, type UsageRow } from "./src/presentation"
import { readSnapshot } from "./src/service"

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

export const formatClaude = async (raw: string, now = Date.now()) => {
  const rows: (UsageRow & { start?: number })[] = []
  for (const m of raw.matchAll(/^Current (.+?): (\d+)% used\b.*?\bresets (.+)$/gm)) {
    const [, name, used, resets] = m
    const percent = Number(used)
    const session = /^session/i.test(name)
    const label = session ? "Session (5 h)" : /all models/i.test(name) ? "Week (all models)" : name.replace(/^week/i, "Week")
    const reset = parseReset(resets, now)
    if (reset != null) {
      const window = session ? 5 * HOUR : 7 * DAY
      rows.push({ label, pct: percent, ...projectWindow(percent, reset, window, now, displayZone), start: reset - window })
    } else rows.push({ label, pct: percent, resets: `Resets: ${resets}` })
  }
  if (!rows.length) return { raw }

  const timed = rows.filter((row) => row.start != null)
  if (timed.length) {
    const tokens = await loadTokens(timed.map((row) => row.start!))
    timed.forEach((row, i) => {
      const t = tokens[i]
      row.details = [
        `Tokens: ${count(t.input + t.output)} in/out (${count(t.input)} / ${count(t.output)})`,
        `Cache: ${count(t.cacheWrite)} written, ${count(t.cacheRead)} read`,
      ]
    })
  }
  return { rows }
}

const claudeReport = async (): Promise<Report> => {
  try {
    return { title: "Claude", ...await formatClaude(await claudeUsage()) }
  } catch {
    return { title: "Claude", error: "Could not read Claude usage. Check that Claude Code is installed and signed in on the server." }
  }
}

const usageRpc = Rpc.define({
  id: "claude-usage",
  methods: {
    chatgpt: {
      input: z.object({ sessionID: z.string().min(1) }),
      output: reportSchema,
    },
  },
  events: {},
})

export default Plugin.define({
  id: "claude-usage",
  async setup(ctx) {
    const client = async () => {
      const endpoint = await Service.discover()
      if (!endpoint) throw new Error("The OpenCode service could not be discovered.")
      return OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
    }
    const chatgpt = async (sessionID: string): Promise<Report> => {
      try {
        return chatGptReport(await readSnapshot(ctx, client, sessionID), displayZone)
      } catch {
        return { title: "ChatGPT / OpenAI", error: "Could not read ChatGPT usage for this session." }
      }
    }

    const registrations: { dispose(): Promise<void> }[] = [
      await ctx.rpc.register(usageRpc, { chatgpt: ({ sessionID }) => chatgpt(sessionID) }),
    ]
    const dispose = async () => { for (const registration of registrations.reverse()) await registration.dispose() }
    // The popup always has its read-only RPC. The commands for web/TUI are opt-in.
    const marker = fileURLToPath(new URL("../.enable-text-command", import.meta.url))
    if (ctx.options.enableTextCommand !== true && !existsSync(marker)) return dispose

    const jobs = new Map<string, LocalJob>()
    try {
      const providerID = Provider.ID.make(LOCAL_PROVIDER)
      const modelID = Model.ID.make(LOCAL_MODEL)
      registrations.push(await registerLocalHooks(ctx, jobs))
      registrations.push(await ctx.aisdk.hook("sdk", event => {
        if (event.model.providerID === LOCAL_PROVIDER) event.sdk = createUsageProvider()
      }))
      registrations.push(await ctx.aisdk.hook("language", event => {
        if (event.model.providerID === LOCAL_PROVIDER) event.language = makeLocalModel(event.model.modelID)
      }))
      registrations.push(await ctx.provider.transform(editor => editor.add({
        info: {
          ...Provider.Info.empty(providerID),
          name: "Usage (local output)",
          activation: "enabled",
          package: "aisdk:" + new URL("./src/local-provider.js", import.meta.url).href,
        },
        models: [{
          ...Model.Info.default(providerID, modelID),
          name: "Usage (local output)",
          capabilities: { tools: false, input: ["text"], output: ["text"] },
          limit: { context: 1_000_000_000, output: 4096 },
          cost: [],
        }],
      })))
      let recovery: Promise<void> | undefined
      const commandClient = async () => {
        const connected = await client()
        // The service may still be starting when this plugin registers.
        recovery ??= recoverModels(ctx, connected).catch(error => {
          recovery = undefined
          throw error
        })
        await recovery
        return connected
      }
      const commands = localUsageCommands(ctx, commandClient, jobs, [
        { name: "claude-usage", description: "Show Claude plan limits", report: async () => renderReport(await claudeReport()) },
        { name: "chatgpt-usage", description: "Show ChatGPT limits and chat cost estimates", report: async id => renderReport(await chatgpt(id)) },
      ])
      registrations.push(await ctx.command.transform(editor => { for (const command of commands) editor.add(command) }))
      return dispose
    } catch (error) {
      await dispose()
      throw error
    }
  },
})
