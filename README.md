# opencode-claude-usage

A small plugin for **OpenCode** that adds a `/claude-usage` command. It opens a popup with your **official Claude plan limits** (5-hour session and weekly) and the tokens used in those windows, without sending a prompt to any model.

The plugin has two parts:

| Part | Files | What it does |
| --- | --- | --- |
| GUI | `plugin.toml`, `init.js` | popup in the OpenCode desktop app |
| Server | `index.ts` | text output for UIs that cannot load the GUI part, such as the web UI (off by default) |

`gui-experimental.cjs` is the older Electron popup. Current OpenCode no longer loads it.

Each limit has a thick bar for the current usage and a thinner bar below it with a linear projection of where you will land at the next reset (red when it exceeds 100%). Illustrative text sketch (the real popup uses graphical bars and different numbers):

```
Session (5 h)
[####------------]  20% used
~125% projected at reset (limit in ~3h 13min)
Resets: Wed 09/12, 12:20 (in 4h 12min)
Tokens: 37.3k in/out
```

## How it works

- Percentages and reset times come from the real Claude Code CLI: the plugin runs `claude -p "/usage"` and reformats the output. It does not read your OAuth token and does not call any undocumented Anthropic endpoint.
- The projection extrapolates the usage so far linearly to the end of the window. It ignores pauses and bursts, so it is rough, especially early in a window ("too early" in the first 5%).
- Token lines are summed from Claude Code's local session logs (`~/.claude/projects`, or `$CLAUDE_CONFIG_DIR/projects`) for the matching window. In the popup this uses a short `node -e` helper; without Node on PATH the token lines are left out.

## Text output for the web UI (server half)

The web UI cannot load third-party GUI plugins. `index.ts` therefore also registers `/claude-usage` on the server: it switches the session to a local "output model" that only returns the usage text, then switches back. No request reaches a real model. The output matches the popup; token numbers cover only the machine the server runs on.

To install it on a server, put this folder in `~/.config/opencode/plugins/claude-usage` and create an empty file `.enable-text-command` in it. Without that file the server half does nothing, so the desktop app only shows the popup command. The `claude` CLI must be signed in on that machine (`OPENCODE_CLAUDE_PATH` overrides its location). Times are shown in the system time zone, or `Europe/Berlin` if that is UTC; set `CLAUDE_USAGE_TZ` to override.

## Requirements

- The Claude Code CLI (`claude`) installed and signed in on the machine that runs the plugin. The server part finds it via `OPENCODE_CLAUDE_PATH`, then `PATH`, then `~/.local/bin/claude`. The popup tries `claude` on `PATH`, then `%USERPROFILE%\.local\bin\claude.exe`.
- The GUI plugin API is young and may change.

## Install: desktop app

```
git clone https://github.com/janbrodda/opencode-claude-usage ~/.config/opencode/plugins/claude-usage
```

Then restart the app, enable **Claude Usage** under **Settings > Extensions > Plugins** if needed, and confirm the trust dialog. After a `git pull` that changes files, the app asks for approval again and needs a restart.

Keep only one copy: a second clone in the app's data folder (`<data>/plugins`, on Windows `%APPDATA%\rune-opencode\plugins`) can be loaded instead of this one.
## Limitations

- **Token numbers are local only.** They cover sessions on the machine where the plugin runs, not claude.ai in the browser, other devices, or bots using your subscription elsewhere. The percentages come from Anthropic and cover your whole account.
- Tokens are an approximation. The log format is undocumented and may change.
- The plugin parses the English text output of `/usage` (it tolerates extra fields such as "day 6 of 7"). If Claude Code changes the format, the popup falls back to the raw output.
- Tested only on Windows 11 ARM64 with Claude Code 2.1.x. macOS and Linux are untested.

## Disclaimer

Unofficial community plugin, not affiliated with Anthropic or OpenCode.

## License

MIT
