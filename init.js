"use strict"
// Claude uses the local CLI; the ChatGPT section comes from the read-only server RPC.
const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

module.exports = plugin.defineWindow((ctx) => {
  const Process = ctx.GetService("Process")
  const Toast = ctx.GetService("Toast")
  const Dialog = ctx.GetService("Dialog")
  const System = ctx.GetService("System")
  const App = ctx.GetService("App")
  const Server = ctx.GetService("Server")

  // ---- Token helper (runs in Node): sums Claude Code's local session logs since given timestamps -------------------
  const TOKEN_JS = [
    "const fs=require('fs'),os=require('os'),path=require('path');",
    "const root=path.join(process.env.CLAUDE_CONFIG_DIR||path.join(os.homedir(),'.claude'),'projects');",
    "const sinces=process.argv[1].split(',').map(Number);",
    "const res=sinces.map(()=>({input:0,output:0,cacheWrite:0,cacheRead:0}));",
    "const seen=sinces.map(()=>new Set());",
    "const min=Math.min.apply(null,sinces);",
    "const walk=(d)=>{let es;try{es=fs.readdirSync(d,{withFileTypes:true})}catch(e){return[]}",
    "let o=[];for(const e of es){const p=path.join(d,e.name);",
    "if(e.isDirectory())o=o.concat(walk(p));",
    "else if(e.name.endsWith('.jsonl')){try{if(fs.statSync(p).mtimeMs>=min)o.push(p)}catch(e2){}}}return o};",
    "const NL=String.fromCharCode(10);",
    "for(const f of walk(root)){let data;try{data=fs.readFileSync(f,'utf8')}catch(e){continue}",
    "for(const line of data.split(NL)){if(line.indexOf('usage')<0)continue;let o;try{o=JSON.parse(line)}catch(e){continue}",
    "const u=o&&o.message&&o.message.usage;const ts=o&&Date.parse(o.timestamp);if(!u||!(ts>=min))continue;",
    "const key=(o.message.id||'')+':'+(o.requestId||'');",
    "sinces.forEach((s,i)=>{if(ts<s)return;if(key!==':'){if(seen[i].has(key))return;seen[i].add(key)}",
    "res[i].input+=u.input_tokens||0;res[i].output+=u.output_tokens||0;",
    "res[i].cacheWrite+=u.cache_creation_input_tokens||0;res[i].cacheRead+=u.cache_read_input_tokens||0})}}",
    "console.log(JSON.stringify(res));",
  ].join("")

  // ---- Small helpers --------------------------------------------------------------------------------------------
  const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
  const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
  const pad2 = (x) => (x < 10 ? "0" : "") + x

  // Civil date <-> days since 1970-01-01 (no Date parsing needed).
  const daysFromCivil = (y, m, d) => {
    y -= m <= 2 ? 1 : 0
    const era = Math.floor(y / 400)
    const yoe = y - era * 400
    const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1
    const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy
    return era * 146097 + doe - 719468
  }
  const civilFromDays = (z) => {
    z += 719468
    const era = Math.floor(z / 146097)
    const doe = z - era * 146097
    const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365)
    const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100))
    const mp = Math.floor((5 * doy + 2) / 153)
    const d = doy - Math.floor((153 * mp + 2) / 5) + 1
    const m = mp + (mp < 10 ? 3 : -9)
    return { y: yoe + era * 400 + (m <= 2 ? 1 : 0), m: m, d: d }
  }
  const localParts = (utcMs) => {
    const local = utcMs + System.UtcOffset(utcMs) * 1000
    const days = Math.floor(local / 86400000)
    const rem = local - days * 86400000
    const c = civilFromDays(days)
    return { y: c.y, m: c.m, d: c.d, h: Math.floor(rem / 3600000), min: Math.floor((rem % 3600000) / 60000), wd: (((days + 4) % 7) + 7) % 7 }
  }
  const localToUtc = (y, m, d, h, min) => {
    const local = daysFromCivil(y, m, d) * 86400000 + h * 3600000 + min * 60000
    let utc = local - System.UtcOffset(local) * 1000
    utc = local - System.UtcOffset(utc) * 1000
    return utc
  }

  const n = (x) => (x >= 1e6 ? (x / 1e6).toFixed(1) + "M" : x >= 1e3 ? (x / 1e3).toFixed(1) + "k" : String(x))
  const left = (ms) => {
    const m = Math.max(0, Math.round(ms / 60000))
    const d = Math.floor(m / 1440)
    const h = Math.floor((m % 1440) / 60)
    return (d ? d + "d " : "") + (h ? h + "h " : "") + (m % 60) + "min"
  }

  // "Dec 13, 1am" / "Dec 14, 3:30pm" -> epoch ms (local time zone), or null.
  const parseReset = (s) => {
    const m = s.match(/([A-Za-z]{3})\w* (\d+)(?:, )?(\d+)(?::(\d+))?\s*(am|pm)/i)
    if (!m) return null
    const month = MONTHS.indexOf(m[1].toLowerCase()) + 1
    if (month < 1) return null
    let h = Number(m[3]) % 12
    if (/pm/i.test(m[5])) h += 12
    const now = System.Now()
    const year = localParts(now).y
    let t = localToUtc(year, month, Number(m[2]), h, Number(m[4] || 0))
    if (t < now - 30 * 86400000) t = localToUtc(year + 1, month, Number(m[2]), h, Number(m[4] || 0))
    return t
  }

  // ---- Data ----------------------------------------------------------------------------------------------------
  const runClaude = async () => {
    const spec = { args: ["-p", "/usage"], timeout: 60 }
    let res = await Process.RunAsync(Object.assign({ program: "claude" }, spec))
    if (!String(res.stdout || "").trim() && res.error) {
      // "claude" is not on this app's PATH: try the native installer location.
      const home = await Process.RunAsync({ program: "cmd", args: ["/c", "echo %USERPROFILE%"], timeout: 10 })
      const dir = String(home.stdout || "").trim()
      if (dir) res = await Process.RunAsync(Object.assign({ program: dir + "\\.local\\bin\\claude.exe" }, spec))
    }
    return res
  }

  const loadTokens = async (sinces) => {
    try {
      const res = await Process.RunAsync({ program: "node", args: ["-e", TOKEN_JS, sinces.join(",")], timeout: 60 })
      if (!res.ok) return null
      return JSON.parse(String(res.stdout).trim())
    } catch (e) {
      return null
    }
  }

  const collect = async () => {
    const res = await runClaude()
    const raw = String(res.stdout || "").trim()
    if (!raw) return { error: res.error || String(res.stderr || "").trim() || "No output from claude. Is Claude Code installed and logged in?" }

    const re = /^Current (.+?): (\d+)% used\b[^\n]*?\bresets (.+?) \(/gm
    const now = System.Now()
    const rows = []
    let m
    while ((m = re.exec(raw))) {
      const name = m[1]
      const pct = Number(m[2])
      const reset = parseReset(m[3])
      const isSession = /^session/i.test(name)
      const row = {
        label: isSession ? "Session (5 h)" : /all models/i.test(name) ? "Week (all models)" : name.replace(/^week/i, "Week"),
        pct: pct,
      }
      if (reset != null) {
        const win = isSession ? 5 * 3600e3 : 7 * 86400e3
        const remain = reset - now
        const elapsed = win - remain
        if (elapsed < win * 0.05 || remain <= 0) {
          row.projection = null
          row.projText = "projection: too early"
        } else {
          const rate = pct / elapsed
          const proj = Math.round(rate * win)
          row.projection = proj
          row.projText = "~" + proj + "% projected at reset"
          if (proj > 100 && pct < 100) row.projText += " (limit in ~" + left((100 - pct) / rate) + ")"
          else if (pct >= 100) row.projText += " (limit reached)"
        }
        const p = localParts(reset)
        row.resets = "Resets: " + WEEKDAYS[p.wd] + " " + pad2(p.d) + "/" + pad2(p.m) + ", " + pad2(p.h) + ":" + pad2(p.min) + " (in " + left(reset - now) + ")"
        row.start = reset - win
      }
      rows.push(row)
    }
    if (!rows.length) return { raw: raw }

    const withStart = rows.filter((r) => r.start != null)
    if (withStart.length) {
      const toks = await loadTokens(withStart.map((r) => r.start))
      if (toks && toks.length === withStart.length) {
        withStart.forEach((r, i) => {
          const t = toks[i]
          r.details = [
            "Tokens: " + n(t.input + t.output) + " in/out (" + n(t.input) + " / " + n(t.output) + ")",
            "Cache: " + n(t.cacheWrite) + " written, " + n(t.cacheRead) + " read",
          ]
        })
      }
    }
    return { rows: rows }
  }

  const collectChatGPT = async () => {
    const title = "ChatGPT / OpenAI"
    const route = App.Route()
    if (!route.sessionId) return { title, error: "Open a chat to view its OpenAI cost estimate and subscription usage." }
    const result = await Server.RpcAsync("claude-usage", "chatgpt", { sessionID: route.sessionId }, {
      server: route.server, directory: route.directory, timeout: 60,
    })
    if (!result.ok || !result.json?.output) {
      return { title, error: "The usage server plugin did not answer. Check that it is installed on this OpenCode server." }
    }
    return result.json.output
  }

  // ---- UI ------------------------------------------------------------------------------------------------------
  const bar = (pct, thick, over) =>
    ui.row({ w: 160, h: thick ? 10 : 5, fill: "surface-3", radius: 5, clip: true, shrink: false }, [
      ui.box({
        w: Math.max(0, Math.min(100, pct)) + "%",
        h: "full",
        fill: over ? "status-danger" : "accent",
        opacity: thick ? 1 : 0.65,
        radius: 5,
      }),
    ])

  const section = (r) => {
    const kids = [
      ui.text(r.label, { weight: 600, size: 13, color: "text-strong" }),
      ui.row({ gap: 8, align: "center" }, [bar(r.pct, true, r.pct >= 100), ui.text(r.pct + "% used", { size: 13, color: "text-base" })]),
    ]
    if (r.projText) {
      const flat = r.projection != null ? r.projection : 0
      kids.push(ui.row({ gap: 8, align: "center" }, [bar(flat, false, flat > 100), ui.text(r.projText, { size: 12, color: "text-weak" })]))
    }
    if (r.resets) kids.push(ui.text(r.resets, { size: 12, color: "text-weak" }))
    for (const line of r.details || []) kids.push(ui.text(line, { size: 12, color: "text-weak", wrap: true }))
    return ui.col({ gap: 4 }, kids)
  }

  ctx.AddDialog({
    id: "usage",
    title: "Usage",
    size: "medium",
    render: (view, props) => {
      const d = (props && props.data) || {}
      const report = d.report
      if (!report) return null
      const body = [ui.text(report.title, { weight: 600, size: 15, color: "text-strong" })]
      if (report.error) body.push(ui.text(report.error, { size: 13, color: "status-danger", wrap: true }))
      else if (report.raw) body.push(ui.text(report.raw, { size: 12, mono: true, wrap: true, color: "text-base", selectable: true }))
      else for (const row of report.rows || []) body.push(section(row))
      for (const line of report.details || []) body.push(ui.text(line, { size: 12, color: "text-weak", wrap: true, selectable: true }))
      return ui.col({ gap: 16, pad: 20, w: "full" }, [
        ui.col({ gap: 14 }, body),
        ui.row({ gap: 8, justify: "end" }, [
          ui.button({ text: "Refresh", variant: "secondary", onPress: () => void show(d.scope) }),
          ui.button({ text: "OK", variant: "primary", onPress: () => Dialog.Close() }),
        ]),
      ])
    },
  })

  const safeCollect = async (title, load) => {
    try {
      return { title, ...await load() }
    } catch (e) {
      return { title, error: e && e.message ? e.message : String(e) }
    }
  }

  let latestRequest = 0
  const providers = {
    "claude-usage": { title: "Claude", load: collect },
    "chatgpt-usage": { title: "ChatGPT / OpenAI", load: collectChatGPT },
  }
  const show = async (scope) => {
    const { title, load } = providers[scope]
    const request = ++latestRequest
    const loading = Toast.Show({ title: "Loading usage …", variant: "loading", persistent: true })
    try {
      const report = await safeCollect(title, load)
      if (request === latestRequest) Dialog.Open("usage", { scope, report })
    } finally {
      loading.Dismiss()
    }
  }

  for (const [id, title, description] of [
    ["claude-usage", "Show Claude usage", "Show your official Claude plan limits: session and week, with projection"],
    ["chatgpt-usage", "Show ChatGPT usage", "Show ChatGPT plan limits and the estimated API cost of this chat"],
  ]) {
    ctx.AddCommand({ id, title, description, keywords: "usage quota limit subscription plan", slash: { name: id }, run: () => show(id) })
  }
})
