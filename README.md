# opencode-claude-usage

A usage plugin for **OpenCode 2.6.7**. Desktop displays Claude and ChatGPT usage in the same popup. The web UI and TUI can use the same commands with text output.

| Command | Shows |
| --- | --- |
| `/claude-usage` | Claude plan limits and local Claude Code token counts |
| `/chatgpt-usage` | ChatGPT subscription limits when available, and API-equivalent cost estimates for the current OpenCode chat |

Each limit has a thick bar for current usage. When the start and reset time can be derived from the response, a thinner bar projects where usage will land at the next reset. The projection is linear and ignores pauses and bursts. The popup highlights projected values over 100% in red. Example:

```
Session (5 h)
[####------------]  20% used
~125% projected at reset (limit in ~3h 13min)
Resets: Wed 09/12, 12:20 (in 4h 12min)
Tokens: 37.3k in/out
```

## Install

```sh
git clone https://github.com/janbrodda/opencode-claude-usage
cd opencode-claude-usage
npm ci
npm run build
```

Add the checkout directory to `plugins` in your global `opencode.json(c)`:

```json
{
  "plugins": ["/absolute/path/to/opencode-claude-usage"]
}
```

In Desktop, approve **Claude Usage** under **Settings > Extensions > Plugins**. The popup runs Claude Code locally and calls the plugin on the connected OpenCode server for ChatGPT figures. Keep just one installed copy. If you have the former ChatGPT usage plugin installed, remove its config entry; its `/usage` command is replaced here by `/chatgpt-usage`. OpenCode's built-in `/usage` stays available.

### Web UI and TUI

On the machine running the OpenCode background service, build the plugin and enable the server-side commands with:

```json
{
  "plugins": [
    { "package": "/absolute/path/to/opencode-claude-usage", "options": { "enableTextCommand": true } }
  ]
}
```

An empty `.enable-text-command` file at the checkout root still works. Connect through the background service (e.g. `opencode pair` for web); the plugin uses that service's authenticated client. Run text commands in an idle chat with a normal model selected. The plugin delivers the precomputed report through an in-process output model, with zero model tokens and no inference request, then restores the previous model and variant. Text reports are saved in chat history. The Desktop popup does not add anything to chat history.

## What the numbers mean

- **Claude:** `claude -p "/usage"` supplies account percentages and resets. Claude Code must be installed and signed in on the machine running it. The server checks `OPENCODE_CLAUDE_PATH`, `PATH`, then `~/.local/bin/claude`; Desktop checks `PATH` and the Windows native installer location. Token counts are approximate and local to that machine, based on `~/.claude/projects` or `$CLAUDE_CONFIG_DIR/projects`. The popup omits the token lines without Node on `PATH`. If the English CLI output changes shape, the raw output is shown instead.
- **ChatGPT:** Legacy Codex OAuth connections can read rolling limits, additional credit balances and any Business individual budget through the Codex usage endpoint. This read-only endpoint is not a stable public API. The native **Sign in with ChatGPT** token-sharing grant does not authorize it; the plugin shows a [usage settings link](https://chatgpt.com/settings/usage) instead. An OpenAI API key alone has no subscription quota. Credentials stay in the OpenCode server and are never returned to the popup.
- **Chat cost estimate:** OpenCode's recorded tokens in the current chat are priced using model catalog prices or the included OpenAI price snapshot. This is a reference estimate, not account-wide API usage, an invoice, or an extra subscription charge. Business credit budgets are also shown at the reference rate of $0.04 per credit; that rate is not applied to additional Codex credits.
- **Time zones:** Server reports use `CLAUDE_USAGE_TZ` when set, otherwise the server time zone (with `Europe/Berlin` as fallback on UTC servers). The Claude popup uses the desktop time zone.

After updating the checkout, run `npm ci` and `npm run build` again, then reload the plugin. Run `npm test` for the parser, pricing, quota, and fallback tests.

## Disclaimer

Unofficial community plugin, not affiliated with Anthropic or OpenCode.

## License

MIT
