# AGENTS.md

This repository is the **Herdr** plugin (`id: "herdr"`) for [Termix](https://github.com/Termix-SSH/Termix). It integrates [herdr](https://herdr.dev) (both the modern `herdr-core` / `hc` + `herdr-app` runtime and legacy `herdr` `0.9.x`) into the Termix web UI across desktop and mobile browsers.

## Read First

Before changing anything, read `node_modules/@termix-ssh/plugin-sdk/PLUGIN-GUIDE.md`. It covers the manifest, backend, database, frontend, UI, testing, releasing and submitting to the community registry, and matches the SDK version installed here. If it is missing, run `npm install`. If the guide and the SDK's TypeScript types disagree, the TypeScript types take precedence.

## Tech Stack

- **Runtime & SDK**: `@termix-ssh/plugin-sdk` (`^2.10.1`, Termix Plugin API `^2.0.0`, Termix `>=26.11.2-0`), Node `>=22.12.0`, Express 5, `ssh2`
- **Frontend**: React 19, TypeScript (`~6.0.3`), Tailwind utility classes via `@termix-ssh/plugin-sdk/ui`, `lucide-react`, `react-i18next`
- **Testing & Quality**: Vitest 4 (`termix-plugin test`), `@testing-library/react`, `jsdom`, Prettier

## Commands

```bash
npm run build        # bundle backend and frontend into dist/
npm test             # run backend and frontend Vitest suites
npm run typecheck    # run tsc -p .
npm run validate     # check manifest.json, migrations, changelog, locales and docs
npm run migrations   # generate migrations after changing src/backend/tables.ts
npx termix-plugin migrations --check  # verify migrations match tables.ts
npm run pack         # build <id>-<version>.tmxplug archive
npm run format       # format with Prettier
npm run format:check # verify formatting
```

`npx termix-plugin dev --server <url> --key <tmx_...>` installs the plugin on a Termix server with developer mode enabled and reinstalls it on save. Do not start it unless asked.

## Done Means

- `npm test`, `npm run typecheck`, `npm run validate`, `npm run build`, `npm run format:check` and `npx termix-plugin migrations --check` all pass
- All user-visible strings live in `locales/en.json` and are read via `t()` (no unused or broken interpolation keys)
- `manifest.json`, `package.json` and the top heading of `CHANGELOG.md` share the exact same version
- New routes include an `@openapi` block and route tests
- `docs/index.md` and this `AGENTS.md` match the live codebase

## Directory and Module Map

```text
manifest.json                 Plugin metadata, capabilities, tabs, permissions, host/user settings
locales/en.json               English UI strings (validated against t() calls)
docs/index.md                 End-user documentation shown in Termix
CHANGELOG.md                  Release history (top version must match manifest.json)
src/
  shared/
    herdr.ts                  Shared snapshot/workspace/tab/pane/layout/session types and ID validators
  backend/
    index.ts                  Backend activate() entry point registering Express routes
    routes.ts                 HTTP endpoints: GET /state, GET /sessions, POST /actions, GET /panes/:paneId/output
    actions.ts                Action whitelist, input validation and argv builder for legacy herdr CLI
    remote.ts                 POSIX sh script builder, shell quoting, SSH exec runner and JSON/JSON-RPC parsers
    hc-types.ts               Shared hc / herdr-app document, view.json, terminal and layout tree types + helpers
    hc-tree.ts                Pure layout tree operations (collect, normalize, split, remove/unwrap, swap, resize)
    hc-storage.ts             hc connect JSON-RPC state fetcher, optimistic-concurrency doc.set mutator, atomic view.json writer, remote machine doc loader and herdr-app do bridge
    hc-snapshot.ts            Synthesizes HerdrSnapshot from hc server.status, terminal.list, doc.get("herdr-app"), remote machine docs and ~/.config/herdr-app/view.json
    hc-actions.ts             Executes all workspace, worktree, tab, pane and agent actions on hc hosts (via herdr-app do when running, with full headless hc + view.json fallbacks)
  frontend/
    index.tsx                 Frontend activate() entry point registering the herdr tab, host button and command palette action
    api.ts                    Typed wrapper around usePluginApi() for state, sessions, actions and pane output
    host-settings.ts          Reads host plugin settings (enableHerdr, runtimeMode, binaryPath, sessionName) and builds executeCommand ("hc attach [term]" or "herdr [--session X]")
    HerdrTab.tsx              Root tab component: state polling, terminal attachment lifecycle, toast notifications, toolbar, sidebar/tabbar/terminal/keybar/navigator layout
    HerdrAppSidebar.tsx       Native-style herdr-app left sidebar: Spaces (local + remote machines), Agents (pinned + priority/grouped + sub-agents), instant filter, resizable width/split and 44px rail
    HerdrAppTabBar.tsx        Top tab strip (+ menu for shells/agents/spaces), pane header bar (split switcher pills on mobile/zoom, close buttons, cwd copy, approval keys, inline quick prompt) and bottom status bar
    HerdrSplitGrid.tsx        Live multi-pane split terminal grid for desktop `hc` tabs: positions simultaneous `TerminalView` instances from `HerdrLayout` rects with per-pane focus and close controls
    Navigator.tsx             Inspector drawer/sheet: session switcher, waiting agents, workspaces/worktrees/tabs, scaled PaneMap, live pane output preview and prompt/command composer
    KeyBar.tsx                Touch key bar: latching Ctrl/Alt/Shift, Esc/Tab/arrows/control keys, and runtime-aware workspace/tab/split/zoom actions
    TouchMouseLayer.tsx       Translates touch gestures (tap, two-finger tap, long-press, drag, swipe wheel) into SGR 1006 mouse sequences over xterm
    terminal-input.ts         xterm DOM cell grid reader (WeakMap-cached), SGR mouse encoder, DECSET/DECRST/DECSTR MouseModeTracker and key/modifier byte encoders
tests/
  backend/
    helpers.ts                Mock Termix context, Express test server and ssh2 stream double
    actions.test.ts           Action validation, argv generation and flag-injection tests
    hc-actions.test.ts        hc / herdr-app action execution, pane.close desktop + headless + remote flows, conflict retries and snapshot edge cases
    remote.test.ts            POSIX quoting, script building and error parsing tests
    routes.test.ts            HTTP route, permission, legacy herdr and hc state/action endpoint tests
    integration.test.ts       Optional live herdr integration tests
  frontend/
    activate.test.tsx         End-to-end component tests for HerdrTab, HerdrAppSidebar, HerdrAppTabBar, Navigator, KeyBar and terminal re-attachment
    terminal-input.test.ts    SGR encoding, cell grid caching, MouseModeTracker and key byte encoding tests
    touch-layer.test.tsx      Pointer gesture to SGR mouse sequence tests
```

## Architecture, Data Flow and Key Invariants

- **Embedded SSH Terminal**: The plugin does not bundle xterm. `HerdrTab` renders the SSH Terminal plugin's `terminal.view` component (`optionalDependencies["ssh-terminal"]`) so host keys, TOTP, jump hosts and themes work out of the box. Its handle exposes `sendInput`, `subscribeOutput`, `focus` and `getApplicationCursorKeysMode`.
- **Dual Runtime Support (`hc` vs Legacy `herdr`)**:
  - Host setting `runtimeMode` (`auto`, `hc`, `legacy`) controls detection. In `auto` mode, `buildStateScript` in `src/backend/hc-snapshot.ts` probes `hc` / `herdr-core` first and falls back to legacy `herdr api snapshot`.
  - On `hc` hosts, `TerminalView` runs `hc attach <terminal>` (a raw PTY with no in-terminal chrome). `HerdrAppSidebar`, `HerdrAppTabBar` and `HerdrAppStatusBar` render the workspace, tab, split-pane and agent chrome around the terminal. Whenever an action (`pane.close`, `pane.split`, `pane.focus`, `tab.focus`, `tab.create`, `workspace.focus`, `workspace.create`, `workspace.close`) returns a new `terminal_id`, or when a poll detects that the attached terminal exited or server focus moved, `HerdrTab` bumps `instanceId` to re-attach `TerminalView` cleanly to the active `hc` terminal.
  - On legacy `herdr` hosts, `TerminalView` runs `herdr [--session <name>]`, which draws its own full-screen TUI inside the PTY.
- **`hc` Action Execution (`herdr-app do` + Headless Fallback)**:
  - When targeting the default session on an `hc` host, `tryHerdrAppDo` in `src/backend/hc-storage.ts` invokes `herdr-app do <command> '<json>'` first so a running desktop `herdr-app` window updates live. Exit codes `3` and `127` mean no desktop window is running and trigger the headless fallback; exit code `1` is a real command error and is surfaced as HTTP `422`.
  - On headless hosts (or custom `--session` sockets), `src/backend/hc-actions.ts` mutates the `herdr-app` document in `hc` (`doc.get` + `doc.set` with `if_version` optimistic concurrency and automatic conflict retry), atomically updates `${HERDR_APP_HOME:-$HOME/.config/herdr-app}/view.json`, and sends `terminal.run` / `terminal.kill` / `terminal.keys` / `terminal.label` RPCs over `hc connect`. Linked remote machines (`<machine>/<id>`) pass `"on": "<machine>"` on `doc.get` and `doc.set`.
  - `hc connect` exits `0` even when individual JSON-RPC responses contain an `"error"` object. Always parse responses with `parseHcRpcResponses` and `getHcRpcResult` in `src/backend/remote.ts`.
- **Shell Safety**: Never interpolate user input into shell command strings. `remote.ts` single-quotes every argv token (`quote()`) and pipes POSIX `sh` scripts to `sh -s` over SSH stdin so login shells like `fish` never parse them. Scripts prepend `~/.local/bin`, `~/.cargo/bin`, `~/bin`, `/usr/local/bin` and `/opt/homebrew/bin` to `PATH`. Positional arguments in `actions.ts` that may start with `-` are preceded by `--`.
- **Touch as Mouse**: `TouchMouseLayer` writes SGR (1006) mouse sequences via `sendInput` only while `MouseModeTracker` sees modes `1000`, `1002` or `1003` active (and resets on DECRST or DECSTR `\x1b[!p`). `Shift+drag` with a mouse bypasses the overlay for native text selection. Cell geometry is measured from `.xterm-rows` in `readTerminalGrid` and cached in a `WeakMap` until row count or `.xterm-screen` dimensions change.
- **Blocked Agents & Group Close**:
  - When an agent is `blocked` waiting for interactive approval, `herdr agent prompt` refuses with `agent_blocked`; the UI surfaces one-tap approval keys (`pane.sendKeys`) and `Run` (`pane.run`) alongside live `pane read` output.
  - Closing a legacy workspace with linked git worktrees returns `workspace_group_close_required`; `HerdrTab` prompts for confirmation and retries `workspace.close` with `group: true` (`--group`).
- **Error Budget Discipline**: Host or `herdr` / `hc` failures must return `{ available: false, ... }` on `/state` or a `4xx` (`404`, `422`, `424`) on `/actions`, never `5xx`, so an unreachable host being polled from a phone never trips Termix's plugin error budget.
