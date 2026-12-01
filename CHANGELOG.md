# Changelog

## 2.0.0

### Changed

- Migrated to Termix Plugin API v2 (`engine.api: "^2.0.0"`, `engine.termix: ">=26.11.2-0"`, `@termix-ssh/plugin-sdk` `^2.10.1`) for sandboxed plugin backend processes and framed frontends
- Wrapped custom overlays (`+` New Menu and mobile Navigator sheet) in `ForeignOccluder` so they layer cleanly above the framed `terminal.view` component
- Enabled `createMockCtx({ sandbox: true })` in backend tests and added `checkFrameApp` and `checkFrameViews` frame-compatibility checks in frontend tests

## 1.4.1

### Fixed

- Closing panes now works across single-pane tabs, split panes, agent rows, desktop `herdr-app`, headless `hc` servers and linked remote machines (`<machine>/<pane>`), and automatically re-attaches the embedded terminal to the surviving focused terminal
- `herdr-app do` action calls now pass the exact parameter schemas (`{ pane, confirmed: true }`, `{ id, confirmed: true }`, `{ pane, target | direction }`, `{ space, name, folder, argv }`), surface command errors as HTTP 422 instead of ignoring them, and fall back to headless `hc` mutations only when no `herdr-app` window is running
- `hc connect` JSON-RPC error responses are parsed and checked on exit 0, with automatic optimistic-concurrency retry on `doc.set` conflicts and atomic `view.json` writes
- Headless `hc` support for `pane.resize`, directional and target `pane.swap`, `pane.rename` label clearing, `pane.sendText` without trailing Enter, and git worktree create/remove
- Snapshot pruning for dead or exited `hc` terminals, custom `herdr.label` pane titles, `view.json` attention acknowledgment (`seen`), and safe pane IDs for custom terminal names
- Key bar in `hc` mode hides legacy tmux `Prefix` and wires `Spaces`, `Go to` and `Sidebar` buttons to the `herdr-app` sidebar and Navigator instead of sending `\x02` sequences into raw PTYs
- Top tab bar `+` menu no longer clips inside horizontal scroll containers, close buttons appear on single-pane and single-tab headers as well as split-pane pills and sidebar agent rows, and touch/keyboard focus reveals row actions

## 1.4.0

### Added

- Mouse-resizable left sidebar (`160px`–`480px`, drag below `110px` to snap into compact rail mode, drag rail edge to reopen, double-click to reset), mouse-resizable horizontal split between the Spaces and Agents lists, and mouse-resizable right Navigator inspector (`240px`–`560px`), all persisted in `localStorage`
- Instant search / filter bar in the `herdr-app` sidebar header to filter Spaces, branches, machines and Agents in real time and press `Enter` to jump to the first match
- Inline Quick Prompt / Command bar (`MessageSquare` button) and inline blocked-agent approval keys directly in the pane header bar above the terminal
- Click-to-copy working directory (`cwd`) in the pane header bar, multi-tab count badges on Spaces, and one-click jump to the next waiting (`blocked` / `error`) agent from the bottom status bar

## 1.3.0

### Added

- Native `herdr-app` desktop chrome around `hc attach` terminals: a collapsible left sidebar (`HerdrAppSidebar`) with colored Space badges, machine groupings (`This computer` and linked remote machines) and a Priority / Grouped-by-space Agents list; a top tab strip and `+` New Menu (`HerdrAppTabBar`) for opening terminals, launching agents (`claude`, `codex`, `gemini`, `opencode`, `copilot`, `cursor`, `pi`) in a new tab or creating spaces; a focused pane header bar with multi-pane split switching and quick split/zoom/interrupt actions; and a bottom status bar (`HerdrAppStatusBar`)
- Host setting `runtimeMode` (`auto`, `hc` or `legacy`) to explicitly choose between `herdr-core` / `herdr-app` and legacy `herdr`, plus user settings `sidebarLayout` (`expanded`, `rail` or `hidden`) and `agentSort` (`priority` or `grouped`)

## 1.2.0

### Added

- Support for the new `herdr-core` (`hc`) and `herdr-app` architecture alongside legacy `herdr`
- Snapshot synthesis from `hc connect` (`server.status`, `terminal.list`, `doc.get("herdr-app")`) and `~/.config/herdr-app/view.json`, including linked remote machines (`<machine>/<terminal>`) and sub-agents
- Direct terminal attachment (`hc attach <terminal>`) in the embedded SSH terminal when connected to an `hc` host, switching terminals automatically when focusing workspaces, tabs, panes or agents in the navigator
- Agent pin and unpin (`agent.pin` / `herdr.pinned`), pane interrupt (`pane.interrupt`), OSC 7501 status messages (`status_msg`) and `error` status badges in the navigator
- A `^\` (`Ctrl+\`) key on the key bar for detaching from `hc attach`

## 1.1.0

### Added

- A session switcher in the navigator for listing and attaching to named herdr sessions (`GET /hosts/:hostId/sessions` and `?session=` overrides)
- Live focused-pane output preview (`pane read`) in the navigator with one-tap Copy and Refresh
- One-tap approval keys (`Enter`, `y`, `n`, `Esc`, `1`, `2`, `3`, `↑`, `↓`, `^C`) when an agent is blocked waiting for input, and toast notifications when agents need input or finish (`agentNotifications` setting)
- Workspace creation with an optional working directory (`--cwd`), git worktree creation and removal (`worktree.create`, `worktree.remove`), and group workspace close retry (`--group`)
- Pane rename (including `--clear`), resize (`pane.resize`), swap (`pane.swap`) and a quick picker to launch an agent (`claude`, `codex`, `gemini`, `opencode`, `copilot`, `cursor`, `pi`) in a plain shell pane
- Two-finger tap as an immediate right-click in the touch mouse layer, and cached terminal cell geometry so touch drags don't reflow the DOM on every move
- Latching `Shift`, `Backspace`, `/`, `Ctrl+Z` and `Ctrl+L` on the key bar
- Host-scoped command palette entry (`Open in Herdr`) and a mobile `Show terminal` button

## 1.0.0

### Added

- A Herdr tab that attaches to herdr on a host inside Termix's SSH terminal
- Touch as mouse: tap to click, long press to right click, long press and drag to drag, swipe to scroll
- A key bar with herdr's prefix, Ctrl, Alt, Esc, Tab, arrows and herdr actions
- A navigator with workspaces, tabs, agents waiting, a map of the current tab's panes and a text box that sends to the focused pane
- Open in Herdr on host rows and in the SSH terminal's toolbar
- Host settings for the herdr binary and session, and user settings for touch, long press, prefix key and the key bar
