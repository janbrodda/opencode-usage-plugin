import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { runInNewContext } from "node:vm"
import { fileURLToPath } from "node:url"
import { formatClaude } from "../index"
import { renderReport } from "../src/presentation"

const source = readFileSync(new URL("../init.js", import.meta.url), "utf8")

test("each desktop command uses the shared dialog with only its own provider", async () => {
  const module = { exports: null as unknown as (ctx: unknown) => void }
  const ui = new Proxy({}, { get: (_, kind) => (...args: unknown[]) => ({ kind, args }) })
  runInNewContext(source, {
    module,
    require: (id: string) => id === "@opencode/ui" ? ui : { defineWindow: (setup: unknown) => setup },
  })

  const commands = new Map<string, () => Promise<void>>()
  let render: (view: unknown, props: unknown) => unknown
  let popup: unknown
  let rpcRequests = 0
  module.exports({
    GetService(name: string) {
      return {
        App: { Platform: "windows", Route: () => ({ server: "local", directory: "/test" }) },
        Server: { RpcAsync: async (id: string, method: string, input: object) => {
          rpcRequests++
          assert.equal(id, "claude-usage")
          assert.equal(method, "chatgpt")
          assert.deepEqual(Object.keys(input), [])
          return { ok: true, json: { output: { title: "ChatGPT", rows: [
            { label: "Codex (5 h)", pct: 42, projection: 110, projText: "~110% projected at reset" },
          ] } } }
        } },
        Process: { RunAsync: async () => ({ stdout: "", stderr: "Claude is unavailable" }) },
        Toast: { Show: () => ({ Dismiss() {} }) },
        Dialog: { Open(id: string, data: unknown) { assert.equal(id, "usage"); popup = data } },
      }[name]
    },
    AddDialog(spec: { render: typeof render }) { render = spec.render },
    AddCommand(spec: { id: string; description: string; run: () => Promise<void> }) {
      assert.ok(spec.description.trim(), `Missing autocomplete description for ${spec.id}`)
      commands.set(spec.id, spec.run)
    },
  })

  assert.deepEqual([...commands.keys()], ["claude-usage", "chatgpt-usage"])
  await commands.get("chatgpt-usage")!()
  assert.equal(rpcRequests, 1)
  const view = JSON.stringify(render!(null, { data: popup }))
  assert.doesNotMatch(view, /Claude is unavailable/)
  assert.match(view, /ChatGPT/)
  assert.match(view, /42% used/)
  assert.match(view, /110% projected at reset/)
  assert.match(view, /status-danger/)

  await commands.get("claude-usage")!()
  assert.equal(rpcRequests, 1)
  const claude = JSON.stringify(render!(null, { data: popup }))
  assert.match(claude, /Claude is unavailable/)
  assert.doesNotMatch(claude, /ChatGPT/)
})

test("the web client leaves usage commands to the server without looking up Process", () => {
  const module = { exports: null as unknown as (ctx: unknown) => void }
  runInNewContext(source, {
    module,
    require: (id: string) => id === "@opencode/ui" ? {} : { defineWindow: (setup: unknown) => setup },
  })

  module.exports({
    GetService(name: string) {
      assert.equal(name, "App")
      return { Platform: "web" }
    },
    AddDialog: () => assert.fail("Web must not register the desktop popup"),
    AddCommand: () => assert.fail("Web must not duplicate the server commands"),
  })
})

test("the text fallback formats a Claude window with the same usage and projection bars", async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = fileURLToPath(new URL("./empty-claude", import.meta.url))
  const raw = "Current session: 42% used, resets 11:00pm (UTC)"
  try {
    const report = await formatClaude(raw, Date.UTC(2026, 11, 28, 21))
    const text = renderReport({ title: "Claude", ...report })
    assert.match(text, /Session \(5 h\)\n[█░]+  42% used\n[▄▁]+  ~70% projected at reset/)
    assert.match(text, /Resets: .+\(in 2h 0min\)/)
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})
