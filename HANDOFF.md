# Project Handoff — `t3-brave-mcp`

Concise operational and architectural handoff for continuing development or troubleshooting `t3-brave-mcp`.

## 1. Current State

- **Repository:** `https://github.com/devang-a/t3-brave-mcp` (branch `main`, public MIT repo)
- **Versions:**
  - Package (`package.json`): `0.1.0` (Node.js `>=22`, ES modules)
  - Extension (`extension/manifest.json`): `0.3.2` (Manifest V3)
  - MCP Companion (`mcp.mjs`): `0.2.0`
- **Verification:** `npm test` passes **35/35** unit tests across 4 suites (`test/backend.test.mjs`, `test/bridge.test.mjs`, `test/install-service.test.mjs`, `test/worker.test.mjs`). End-to-end smoke test (`npm run test:brave`) launches a disposable Brave profile and verifies multi-client CDP multiplexing, stdio MCP tool execution, and cross-origin COOP navigation survival.
- **Latest milestone (`60c9416`):** Fixed Brave connection drops, COOP/renderer-swap debugger detaches, and wedged MCP sessions, plus earlier commits (`522b183`–`6391e14`) that switched the default handoff shortcut to `Alt+T` (`⌥T` on macOS) and made the popup read the live bound shortcut dynamically.

## 2. File Map

| File | Role |
| --- | --- |
| `cli.mjs` | Entry point (`npm start`). Initializes `~/.t3/brave-bridge/` (`token`, `config.json`, optional `allowlist.json`) and starts the loopback bridge on `127.0.0.1:9334`. |
| `bridge.mjs` | Authenticated `127.0.0.1` HTTP + WebSocket bridge. Hosts `/extension` (MV3 worker link), `/status`, `/json/list`, `/tabs/open`, `/tabs/close`, and `/devtools/page/:targetId` (CDP clients). Manages `reconnectGrace`, target lifecycle, runtime context caching, and method-aware command timeouts. |
| `cdp-relay.mjs` | Per-client CDP (Chrome DevTools Protocol) session facade adapted from T3 Code's `CdpRelay.ts`. Enforces 64 MiB payload budget, coordinates `Page.getFrameTree` + `Runtime.enable` ordering, and guards `Emulation.setFocusEmulationEnabled` across peer clients. |
| `backend.mjs` | `BackendController` + CLI (`node backend.mjs brave\|preview\|status`). Reads/writes `selection.json` (`backend` only), pins `targetId` per-process in memory, checks health (`isHealthy`), deduplicates concurrent `connectOverCDP` calls, and waits through brief bridge `reconnecting` windows. |
| `mcp.mjs` | Stdio MCP server wrapping `@playwright/mcp` over `BackendController`. Exposes `browser_backend`, `browser_open_tab`, `browser_close_tab`, and safe Playwright `browser_*` tools. Handles transient failure detection, inner-session teardown, single read-only retry, and mutating-tool non-retry. |
| `extension/manifest.json` | MV3 manifest (`v0.3.2`), permissions (`debugger`, `activeTab`, `tabs`, `storage`, `alarms`), loopback `host_permissions`, and `toggle-handoff` command (`Alt+T`). |
| `extension/worker.js` | Extension service worker. Manages per-tab `chrome.debugger` attachment, allowlist matching, `autoDiscardable` toggle, sleep-immune `bridge.ping` keepalive + 30s alarm watchdog, adopt-only session rehydration, and `target_closed` COOP auto-reattach. |
| `extension/popup.html`, `extension/popup.js` | Extension popup UI: live bridge status pill, one-click handoff/release with dynamic shortcut badge, active tabs list (click to focus, `×` to unshare), allowlist chips, and settings drawer (token + port). |
| `scripts/install-service.mjs` | macOS `launchctl` LaunchAgent installer (`local.t3-brave-mcp.bridge`) using stable Homebrew `opt` Node path when available. |
| `Browser Status.command`, `Use Brave.command`, `Use T3 Preview.command` | macOS double-clickable wrappers around `node backend.mjs ...`. |
| `test/*.test.mjs`, `test-brave.mjs` | Unit test suites (mocked/loopback) and real-Brave disposable-profile E2E smoke test. |

## 3. Core Architecture & Invariants (Do Not Break)

1. **Security boundary:**
   - Bridge binds strictly to `127.0.0.1` and validates a >=32-char token via `crypto.timingSafeEqual`.
   - `/extension` rejects any upgrade whose `Origin` does not match `^chrome-extension://[a-p]{32}$`; all HTTP/WS routes reject non-extension web origins even if the token is valid.
   - Never expose cookies, launch a wide-open debugging port, or persist `targetId` in shared `selection.json`.
   - `browser_close_tab` must refuse to close user-opened tabs (`!info.agentOpened`).
   - Excluded Playwright MCP tools (`browser_close`, `browser_install`, `browser_file_upload`, `browser_drop`, `browser_run_code`) stay blocked; `browser_tabs` only allows `list` and `select`.

2. **Per-session `targetId` pinning & multi-agent multiplexing:**
   - `BackendController.sessionTargetId` lives strictly in memory so parallel MCP processes do not clobber each other.
   - Multiple CDP clients may attach to the same `targetId`. `bridge.mjs` caches `Runtime.executionContextCreated` events per target and replays them to joining clients without calling `Runtime.disable` on peers.
   - `cdp-relay.mjs` delays `Runtime.enable` until any in-flight `Page.getFrameTree` finishes on the same session, and `bridge.mjs` guards `runtimeEnableInFlight` against stale completions after `bridge.targetReset`.
   - `Emulation.setFocusEmulationEnabled(false)` is suppressed while peer relays are attached to the same target.

3. **COOP / renderer-swap reattach vs. user consent:**
   - Chromium fires `chrome.debugger.onDetach` with `reason === "target_closed"` on live tabs during Cross-Origin-Opener-Policy (COOP) / BrowsingInstance swaps and cross-origin OAuth redirects.
   - `extension/worker.js` retries `chrome.debugger.attach` with `[120, 250, 500, 900]` ms backoff while preserving the tab's original logical `targetId`, emits `bridge.targetReset` (`reattached: true`, WS close code `1012`), and re-publishes targets.
   - **Never** auto-reattach on `canceled_by_user` (user clicked Cancel on Brave's debugger banner), on `tabs.onRemoved`, on intentional unshare/disconnect, or on restricted/non-HTTP(S) URLs (`RESTRICTED_URL_RE`).
   - Rehydration on service-worker restart (`rehydrateAdoptedTabs`) is **adopt-only**: it probes previously shared `tabId`s from `chrome.storage.session` with `Target.getTargetInfo` and never calls `chrome.debugger.attach()`.

4. **Sleep/wake resilience & tab-discard protection:**
   - Extension keepalive uses a missed-pong counter (`KEEP_ALIVE_MS = 20000`, `MAX_MISSED_PONGS = 3`) instead of wall-clock timestamps so laptop sleep/wake clock jumps do not tear down healthy sockets.
   - Attached tabs are marked `autoDiscardable: false` and restored to `autoDiscardable: true` whenever detached, unshared, or disconnected.
   - Bridge keeps targets alive during `reconnectGrace` (default `10s`, including when 0 tabs are shared) and pauses incoming `/tabs/open`, `/tabs/close`, and CDP commands briefly (up to `4s`) while waiting for the service worker to reconnect.

5. **Self-healing MCP companion without duplicate side effects:**
   - `mcp.mjs` enforces `INNER_CALL_TIMEOUT_MS = 45000` on inner Playwright MCP calls.
   - On transient errors (`SHARED_TRANSIENT_RE`, `THROWN_TRANSIENT_RE`), it always tears down the stale/wedged inner Playwright MCP client/server and disconnects CDP (`closeInnerIfSame`).
   - **Read-only tools only** (`browser_snapshot`, `browser_take_screenshot`, `browser_console_messages`, `browser_network_requests`, `browser_network_request`, `browser_find`, and `browser_tabs` with `action: "list"`) auto-retry **at most once** after waiting up to `2.2s` for target recovery.
   - **Mutating tools** (clicks, typing, navigation, `browser_evaluate`, `browser_tabs select`, etc.) **never auto-retry** — they return an error noting the session was cleanly reset and instructing the caller to run `browser_snapshot` first.

## 4. Operations & Troubleshooting

- **Bridge service (macOS LaunchAgent):**
  ```sh
  node scripts/install-service.mjs status
  node scripts/install-service.mjs install   # (re)install and kickstart
  node scripts/install-service.mjs uninstall
  ```
- **Inspect runtime diagnostics (no secrets logged):**
  - `node backend.mjs status` — reports `backend`, `extensionConnected`, `reconnecting`, `allowlist`, `attachedTargets`, `lastDisconnect`, `lastDetach`, `lastReattach`.
  - `~/.t3/brave-bridge/bridge.log` and `bridge-error.log` — timestamped JSON lifecycle events.
- **After modifying `extension/`:** Reload **T3 Brave Bridge** in `brave://extensions`.
- **After modifying `bridge.mjs`, `cdp-relay.mjs`, or `cli.mjs`:** Restart the LaunchAgent (`node scripts/install-service.mjs install` or `launchctl kickstart -k gui/$(id -u)/local.t3-brave-mcp.bridge`).
- **After modifying `mcp.mjs` or `backend.mjs`:** Restart the MCP client/agent session (stdio server spawns per session).

## 5. Verification Checklist Before Pushing

```sh
npm test            # Fast (~2s), must pass 100%
npm run test:brave  # Optional real-Brave E2E check (opens temporary Brave window, cleans up temp profile)
```

Verify `git status` and `git diff` contain no runtime state, tokens, personal paths, or private domains (`~/.t3/brave-bridge/` must stay outside the repo).

## 6. Known Limitations / Future Directions

- **Unpacked extension updates are manual:** Because the extension is loaded unpacked in Developer Mode, Brave does not auto-reload it after `git pull`; users must click Reload in `brave://extensions`.
- **Service installer is macOS-only:** `scripts/install-service.mjs` targets macOS `launchctl`; Linux/Windows users run `npm start` under their own supervisor (`systemd`, etc.).
- **Intentionally unsupported actions:** File uploads (`browser_file_upload`), drag-drop (`browser_drop`), arbitrary Playwright code (`browser_run_code`), and browser-wide close/install remain excluded by design for safety.
