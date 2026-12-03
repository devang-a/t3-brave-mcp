# t3-brave-mcp

A lightweight, security-scoped **Brave / Chromium MCP bridge** that lets AI coding agents (Claude Code, Codex, Antigravity, or any stdio MCP client) control tabs in your **existing signed-in browser profile** — without launching Chrome with a wide-open `--remote-debugging-port` and without exporting cookies.

## Why this exists

Most browser-agent integrations force a bad trade-off:
- **Isolated browser profiles:** you're logged out of every site and constantly blocked by 2FA, OAuth, and CAPTCHAs.
- **Global `--remote-debugging-port`:** exposes *every* tab and session in your personal browser to any local process.

`t3-brave-mcp` takes a hybrid, per-tab approach using Chrome's `chrome.debugger` API behind an authenticated loopback WebSocket bridge:

- **Hands-free allowlisted auto-open (`browser_open_tab` / `browser_close_tab`):** Configure trusted domains in the extension popup (e.g. `*.example.com`). Agents can quietly open background tabs on allowlisted sites using your live sessions, stay attached across OAuth redirects, and close only tabs they opened.
- **One-click / hotkey live tab handoff (`⌥T` / `Alt+T`):** Halfway through a one-off form or portal you don't want to allowlist? Press `Option+T` (`Alt+T`) — or click **Hand off** in the popup — to attach the agent to your exact live DOM state, then press it again or click `×` when done. The popup displays your live configured shortcut dynamically, and you can rebind it at `brave://extensions/shortcuts`.
- **Resilient attachment & self-healing sessions (Extension `v0.3.2`):**
  - **COOP & renderer-swap survival:** Automatically reattaches on Chromium's `target_closed` detach events caused by Cross-Origin-Opener-Policy (COOP) / BrowsingInstance swaps, cross-origin OAuth redirects, or renderer swaps while preserving the tab's logical `targetId`. Strictly honors user cancellation (`canceled_by_user` on the debugger banner) and never reattaches to restricted browser URLs (`chrome://`, `brave://`, `file://`, etc.).
  - **Sleep-immune keepalive & Memory Saver guard:** Uses a non-wall-clock missed-pong counter (`20s` interval) plus a `30s` `chrome.alarms` health check so macOS sleep/wake clock jumps don't drop the bridge, sets `autoDiscardable: false` on shared tabs while attached so Brave Memory Saver won't discard them, and uses adopt-only `chrome.storage.session` rehydration across Manifest V3 (MV3) service-worker restarts.
  - **Reconnect grace & clean MCP recovery:** The bridge holds targets through brief extension reconnects (`10s` default) and pauses `/tabs/open` or commands briefly instead of failing immediately. The MCP companion (`mcp.mjs`) tears down wedged or stale inner Playwright MCP sessions on transient CDP errors or timeouts (`45s`), automatically retrying **read-only tools once** while **never auto-retrying mutating tools** (clicks, typing, navigation) to prevent duplicate side effects.
- **Multi-agent CDP multiplexing:** Multiple parallel agents can share the bridge concurrently — each MCP session pins its own `targetId` in memory (no shared-file tab clobbering), coordinates `Page.getFrameTree` + `Runtime.enable` context replay without resetting peer sessions, and preserves focus emulation while peer clients remain attached.
- **Strict local security model:** Authenticated `127.0.0.1` loopback bridge (`Bearer` token), strict `chrome-extension://` origin verification on `/extension`, webpage-origin rejection, per-tab `chrome.debugger` scoping, and zero cookie extraction.

## Architecture

```text
MCP Client (Claude / Codex / Antigravity)
   └── stdio MCP (mcp.mjs + backend.mjs)  ──  per-session targetId pin, self-healing Playwright MCP
          └── Authenticated Loopback Bridge (bridge.mjs + cdp-relay.mjs, 127.0.0.1:9334)
                 └── MV3 Extension (extension/worker.js + popup)  ──  per-tab chrome.debugger
                        └── Explicitly handed-off or allowlist-opened Brave tabs
```

See [HANDOFF.md](./HANDOFF.md) for detailed module responsibilities, invariants, and contributor/agent onboarding.

## Quick Start

Requires **Node.js 22+**.

```sh
git clone https://github.com/devang-a/t3-brave-mcp.git
cd t3-brave-mcp
npm ci
```

### 1. Start the local bridge (or install macOS LaunchAgent)

Run in the foreground:
```sh
npm start
```

Or on macOS, install the background LaunchAgent (`local.t3-brave-mcp.bridge`, auto-starts at login):
```sh
node scripts/install-service.mjs install
node scripts/install-service.mjs status
```

To inspect or remove the LaunchAgent:
```sh
node scripts/install-service.mjs print
node scripts/install-service.mjs uninstall
```

First run creates a 256-bit local pairing token at `~/.t3/brave-bridge/token`.

### 2. Load the MV3 extension in Brave (or Chrome)

1. Open `brave://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this repo's `extension/` folder.
3. Open the **T3 Brave Bridge** popup, click the gear icon, paste the token from `~/.t3/brave-bridge/token`, and click **Save**.
4. Add any domains you want hands-free auto-open for under **Allowed sites** (or optionally seed them on first connect via `~/.t3/brave-bridge/allowlist.json`, e.g. `["*.example.com"]`).

> **Upgrading the extension:** After pulling changes that touch `extension/`, click the reload button on **T3 Brave Bridge** in `brave://extensions` so Brave loads the updated service worker and manifest.

### 3. Register the MCP server with your agent client

- **Claude Code:**
  ```sh
  claude mcp add --scope user brave -- node /absolute/path/to/t3-brave-mcp/mcp.mjs
  ```
- **Codex:**
  ```sh
  codex mcp add brave -- node /absolute/path/to/t3-brave-mcp/mcp.mjs
  ```
- **Antigravity / generic MCP `mcp_config.json`:**
  ```json
  {
    "mcpServers": {
      "brave": {
        "command": "node",
        "args": ["/absolute/path/to/t3-brave-mcp/mcp.mjs"]
      }
    }
  }
  ```

Restart your agent session so the `brave` tools appear.

## Exposed MCP Tools

- `browser_backend`: Report or switch between `brave` and `preview` mode, inspect `extensionConnected`, `reconnecting`, `allowlist`, `attachedTargets`, and recent lifecycle diagnostics (`lastDisconnect`, `lastDetach`, `lastReattach`), and pin a `targetId` for the current session.
- `browser_open_tab`: Open (or reuse) an allowlisted `http(s)` URL in Brave (background by default), attach it, and pin its `targetId` for this session.
- `browser_close_tab`: Close an agent-opened tab (refuses to close user-opened personal tabs).
- Standard Playwright MCP `browser_*` tools (`browser_snapshot`, `browser_click`, `browser_type`, `browser_navigate`, `browser_evaluate`, `browser_take_screenshot`, `browser_console_messages`, `browser_network_requests`, etc.).
  - **Excluded for safety:** `browser_close`, `browser_install`, `browser_file_upload`, `browser_drop`, and `browser_run_code`.
  - `browser_tabs` only permits `list` and `select` (use `browser_open_tab` / `browser_close_tab` for tab lifecycle).

## CLI & macOS Helper Scripts

Check status or switch backends from the terminal:
```sh
node backend.mjs status
node backend.mjs brave
node backend.mjs preview
```

macOS double-clickable `.command` wrappers are also included (`Browser Status.command`, `Use Brave.command`, `Use T3 Preview.command`).

## Configuration, State & Logs

Runtime state stays outside the repo in `~/.t3/brave-bridge/` (override with `T3_BRAVE_STATE_DIR`):
- `token`: local 256-bit pairing secret (`0600`)
- `config.json`: loopback endpoint + token (`0600`, override path with `T3_BRAVE_CONFIG`)
- `selection.json`: `brave` / `preview` backend preference (never stores `targetId`)
- `allowlist.json` *(optional)*: JSON array of domain patterns seeded into extension storage on first connect
- `bridge.log` / `bridge-error.log`: timestamped JSON lifecycle logs (never logs tokens)

Environment variables:
- `T3_BRAVE_PORT`: loopback port (default `9334`)
- `T3_BRAVE_STATE_DIR`: state directory (default `~/.t3/brave-bridge`)
- `T3_BRAVE_CONFIG`: explicit path to `config.json`
- `T3_BRAVE_QUIET=1`: silence bridge lifecycle stdout logs
- `BRAVE_EXECUTABLE`: custom Brave/Chromium binary path for `npm run test:brave`

## Testing

```sh
npm test            # 35 unit tests (bridge, auth/origin guards, multiplexing, COOP reattach, backend, MCP recovery, service)
npm run test:brave  # End-to-end smoke test in a disposable Brave profile (including multi-client + cross-origin COOP navigation)
```

## License

MIT — see [LICENSE](./LICENSE). `cdp-relay.mjs` is adapted from T3 Code's MIT-licensed `CdpRelay.ts`; see [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
