import {
  DEFAULT_BINARY,
  isHcBinaryName,
  isLegacyEntityId as sharedIsLegacyEntityId,
  isPaneId,
  isTerminalId,
  type HerdrRuntimeMode,
  type HerdrSnapshot,
} from "../shared/herdr.js";
import {
  extractHcStateParts,
  buildStateScript,
  parseStateOutput,
} from "./hc-snapshot.js";
import {
  fetchHcDocAndView,
  fetchRemoteHcDocs,
  mutateHcDoc,
  resolveHcPaneTerminal,
  tryHerdrAppDo,
  writeHcViewOnly,
  type HcExtraRpc,
} from "./hc-storage.js";
import {
  collectLeafNodes,
  collectLeafTerminals,
  findLeafTerminal,
  leafMatchesPaneId,
  normalizeTabRoot,
  removeLeafFromTree,
  resizeLeafInTree,
  splitLeafInTree,
  swapLeavesInTree,
  swapNeighborInTree,
} from "./hc-tree.js";
import {
  HC_BLOCK_PANE_RE,
  HC_REAL_SPACE_RE,
  HC_REAL_TAB_RE,
  agentArgvForKind,
  prefixMachineAddress,
  randomHexId,
  splitMachineAddress,
  stripSynthesizedPanePrefix,
  type HcAppDocValue,
  type HcAppSpace,
  type HcAppTab,
  type HcTerminal,
  type HcViewJson,
} from "./hc-types.js";
import {
  HerdrCommandError,
  NOT_FOUND_MARK,
  PREAMBLE,
  buildHcRpcScript,
  buildHcScript,
  checkHerdrResult,
  getHcRpcResult,
  hcScriptHead,
  parseHcRpcResponses,
  parseHerdrResult,
  runScript,
  shQuote,
  type SshClientLike,
} from "./remote.js";
import { executeHcExtraAction } from "./hc-extra-actions.js";

export interface HcTarget {
  binary: string;
  session: string;
  runtimeMode?: HerdrRuntimeMode;
}

/** True when an entity id belongs to legacy herdr (`w1`, `w1:t1`, `w1:p1`). */
export function isLegacyEntityId(id: unknown): boolean {
  return typeof id === "string" && sharedIsLegacyEntityId(id);
}

const HC_ONLY_ACTIONS = new Set([
  "machine.add",
  "machine.connect",
  "machine.rename",
  "machine.remove",
  "tab.settle",
  "tab.unsettle",
  "terminal.keep",
  "terminal.park",
  "terminal.respawn",
  "workspace.move",
  "tab.move",
]);

/**
 * Determines whether an action request targets `hc` (`herdr-core`) rather than
 * legacy `herdr`.
 */
export function shouldUseHcForAction(
  binary: string,
  actionName: string,
  params: Record<string, unknown>,
  runtimeMode: HerdrRuntimeMode = "auto",
): boolean {
  if (runtimeMode === "legacy") return false;
  if (runtimeMode === "hc" || isHcBinaryName(binary)) return true;
  if (HC_ONLY_ACTIONS.has(actionName)) return true;
  const id =
    params.paneId ?? params.tabId ?? params.workspaceId ?? params.targetPaneId;
  if (typeof id === "string" && id.length > 0) {
    return !isLegacyEntityId(id);
  }
  return false;
}

/**
 * Builds the `sh -s` script for `GET /hosts/:hostId/sessions`, supporting both
 * `hc` (`herdr-core`) state/socket directories and legacy `herdr session list`.
 */
export function buildSessionsScript(
  binary: string,
  runtimeMode: HerdrRuntimeMode = "auto",
): string {
  const hcCollect = [
    'state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/herdr-core"',
    'run_dir="${XDG_RUNTIME_DIR:-/tmp}/herdr-core"',
    "{",
    "  printf 'default\\n'",
    '  if [ -d "$state_dir" ]; then',
    '    for d in "$state_dir"/*; do [ -d "$d" ] && basename "$d"; done',
    "  fi",
    '  if [ -d "$run_dir" ]; then',
    '    for s in "$run_dir"/*.sock; do [ -S "$s" ] && basename "$s" .sock; done',
    "  fi",
    "} | sort -u | {",
    `  printf '{"sessions":['`,
    "  first=1",
    "  while IFS= read -r n; do",
    "    case \"$n\" in ''|*[!A-Za-z0-9_.-]*) continue ;; esac",
    "    running=false",
    '    [ -S "$run_dir/$n.sock" ] && running=true',
    '    if [ "$first" -eq 1 ]; then first=0; else printf ","; fi',
    '    printf \'{"name":"%s","running":%s}\' "$n" "$running"',
    "  done",
    `  printf ']}\\n'`,
    "}",
  ];

  if (
    runtimeMode === "hc" ||
    (runtimeMode !== "legacy" && isHcBinaryName(binary))
  ) {
    return [...hcScriptHead(binary, ""), ...hcCollect, ""].join("\n");
  }

  const assign = binary.startsWith("~/")
    ? `H="$HOME"/${shQuote(binary.slice(2))}`
    : `H=${shQuote(binary)}`;
  const autoDetect =
    runtimeMode !== "legacy" && binary === DEFAULT_BINARY
      ? [
          'if command -v hc >/dev/null 2>&1; then HC_BIN=hc; elif command -v herdr-core >/dev/null 2>&1; then HC_BIN=herdr-core; else HC_BIN=""; fi',
          'if [ -n "$HC_BIN" ]; then',
          ...hcCollect.map((l) => `  ${l}`),
          "  exit 0",
          "fi",
        ]
      : [];

  return [
    ...PREAMBLE,
    assign,
    ...autoDetect,
    `command -v "$H" >/dev/null 2>&1 || { echo ${NOT_FOUND_MARK} >&2; exit 127; }`,
    `exec "$H" 'session' 'list' '--json'`,
    "",
  ].join("\n");
}

/**
 * Resolves a pane id (`p<hex>`, `<machine>/p<hex>`, `tb...:p0`, `pane-<name>`,
 * or `t<base36>`) to its underlying `hc` terminal address.
 */
export async function resolveHcTerminalId(
  client: SshClientLike,
  target: HcTarget,
  paneId: string,
): Promise<string> {
  return resolveHcPaneTerminal(client, target.binary, target.session, paneId);
}

/** Reads recent output lines from an `hc` pane or terminal. */
export async function readHcPaneOutput(
  client: SshClientLike,
  target: HcTarget,
  paneId: string,
  lines: number,
): Promise<string> {
  if (!isPaneId(paneId)) {
    throw new HerdrCommandError("Invalid pane id", "HERDR_ERROR");
  }
  const terminalId = await resolveHcTerminalId(client, target, paneId);
  const result = await runScript(
    client,
    buildHcScript(target.binary, target.session, [
      "read",
      "--lines",
      String(lines),
      terminalId,
    ]),
  );
  checkHerdrResult(result);
  return result.stdout;
}

async function createHcTerminal(
  client: SshClientLike,
  target: HcTarget,
  options: {
    cwd?: string | null;
    machine?: string | null;
    argv?: string[];
    task?: string;
    spaceId: string;
    tabId: string;
    where: string;
  },
): Promise<string> {
  const script = buildHcRpcScript(target.binary, target.session, [
    {
      id: 1,
      method: "terminal.run",
      params: {
        keep: true,
        no_parent: true,
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.machine ? { on: options.machine } : {}),
        ...(options.argv ? { argv: options.argv } : {}),
        ...(options.task ? { task: options.task } : {}),
        labels: {
          "herdr.space": options.spaceId,
          "herdr.tab": options.tabId,
          where: options.where,
        },
      },
    },
  ]);
  const res = await runScript(client, script);
  const responses = parseHcRpcResponses(res);
  const runRes = getHcRpcResult<{
    address?: string;
    terminal?: { address?: string };
  }>(responses, 1);
  const addr = runRes?.address ?? runRes?.terminal?.address;
  if (addr) return addr;
  throw new HerdrCommandError("Failed to create hc terminal", "HERDR_ERROR");
}

function pickFocusedTerminalFromDoc(
  docValue: HcAppDocValue,
  view: HcViewJson,
  machine: string | null,
  terminals: HcTerminal[],
): string | undefined {
  const spaces = docValue.spaces ?? [];
  const activeWsId = view.active ?? null;
  const activeSpace =
    spaces.find((s) => prefixMachineAddress(machine, s.id) === activeWsId) ??
    spaces[0];

  if (activeSpace) {
    const fullWsId = prefixMachineAddress(machine, activeSpace.id);
    const tabs = activeSpace.tabs ?? [];
    const desiredTabId = view.spaces?.[fullWsId];
    const activeTab =
      tabs.find((t) => prefixMachineAddress(machine, t.id) === desiredTabId) ??
      tabs[0];
    if (activeTab) {
      const fullTabId = prefixMachineAddress(machine, activeTab.id);
      const desiredPane = view.tabs?.[fullTabId]?.focused ?? undefined;
      const desiredLocalPane = desiredPane
        ? splitMachineAddress(desiredPane).localId
        : undefined;
      const leafTerm =
        findLeafTerminal(
          activeTab.root,
          desiredLocalPane,
          `${activeTab.id}:p0`,
        ) ?? findLeafTerminal(activeTab.root, undefined, `${activeTab.id}:p0`);
      if (leafTerm) return prefixMachineAddress(machine, leafTerm);
    }
  }

  for (const space of spaces) {
    for (const tab of space.tabs ?? []) {
      const term = findLeafTerminal(tab.root, undefined, `${tab.id}:p0`);
      if (term) return prefixMachineAddress(machine, term);
    }
  }

  return terminals.find((t) => t.state === "live")?.address;
}

/**
 * Converts arbitrary text into `hc` `terminal.keys` tokens without appending an
 * extra Enter keystroke.
 */
export function textToHcKeyTokens(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, "\n");
  const out: string[] = [];
  for (const ch of normalized) {
    if (ch === "\n" || ch === "\r") out.push("enter");
    else if (ch === "\t") out.push("tab");
    else if (ch === " ") out.push("space");
    else if (ch === "+") out.push("plus");
    else if (ch === "\x1b") out.push("escape");
    else if (ch === "\x7f") out.push("backspace");
    else {
      const code = ch.codePointAt(0) ?? 0;
      if (code >= 1 && code <= 26) {
        out.push(`ctrl+${String.fromCharCode(code + 96)}`);
      } else if (code >= 32) {
        out.push(ch);
      }
    }
  }
  return out;
}

function shellDirExpr(folder: string): string {
  if (folder === "~") return '"$HOME"';
  if (folder.startsWith("~/")) return `"$HOME"/${shQuote(folder.slice(2))}`;
  return shQuote(folder);
}

async function runWorktreeScript(
  client: SshClientLike,
  target: HcTarget,
  machine: string | null,
  lines: string[],
): Promise<string> {
  if (!machine) {
    const res = await runScript(client, [...PREAMBLE, ...lines, ""].join("\n"));
    checkHerdrResult(res);
    return res.stdout.trim();
  }
  const rpc = buildHcRpcScript(target.binary, target.session, [
    {
      id: 1,
      method: "machine.exec",
      params: {
        on: machine,
        command: "sh",
        args: ["-c", [...PREAMBLE, ...lines].join("\n")],
      },
    },
  ]);
  const res = await runScript(client, rpc);
  const responses = parseHcRpcResponses(res);
  const execRes = getHcRpcResult<{
    code?: number;
    stdout?: string;
    stderr?: string;
  }>(responses, 1);
  if (execRes && typeof execRes.code === "number" && execRes.code !== 0) {
    checkHerdrResult({
      code: execRes.code,
      stdout: execRes.stdout ?? "",
      stderr: execRes.stderr ?? "",
    });
  }
  return (execRes?.stdout ?? "").trim();
}

/**
 * Executes a validated herdr action against `hc` (`herdr-core`) and/or
 * `herdr-app`.
 */
export async function executeHcAction(
  client: SshClientLike,
  target: HcTarget,
  actionName: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  switch (actionName) {
    case "agent.prompt": {
      const termId = await resolveHcTerminalId(
        client,
        target,
        String(params.paneId),
      );
      const prompt = String(params.text);
      return parseHerdrResult(
        await runScript(
          client,
          buildHcScript(target.binary, target.session, [
            "send",
            "--json",
            ...(prompt.startsWith("-") ? ["--"] : []),
            termId,
            prompt,
          ]),
        ),
      );
    }

    case "pane.run": {
      const termId = await resolveHcTerminalId(
        client,
        target,
        String(params.paneId),
      );
      const command = String(params.command);
      return parseHerdrResult(
        await runScript(
          client,
          buildHcScript(target.binary, target.session, [
            "send",
            "--force",
            "--json",
            ...(command.startsWith("-") ? ["--"] : []),
            termId,
            command,
          ]),
        ),
      );
    }

    case "pane.sendKeys": {
      const termId = await resolveHcTerminalId(
        client,
        target,
        String(params.paneId),
      );
      const keyList = params.keys as string[];
      return parseHerdrResult(
        await runScript(
          client,
          buildHcScript(target.binary, target.session, [
            "keys",
            "--json",
            termId,
            ...keyList,
          ]),
        ),
      );
    }

    case "pane.sendText": {
      const termId = await resolveHcTerminalId(
        client,
        target,
        String(params.paneId),
      );
      const tokens = textToHcKeyTokens(String(params.text));
      if (tokens.length === 0) return {};
      const chunks: string[][] = [];
      for (let i = 0; i < tokens.length; i += 200) {
        chunks.push(tokens.slice(i, i + 200));
      }
      const requests = chunks.map((keys, idx) => ({
        id: idx + 1,
        method: "terminal.keys",
        params: { terminal: termId, keys },
      }));
      const res = await runScript(
        client,
        buildHcRpcScript(target.binary, target.session, requests),
      );
      const responses = parseHcRpcResponses(res);
      for (const req of requests) {
        getHcRpcResult(responses, req.id);
      }
      return {};
    }

    case "pane.interrupt": {
      const termId = await resolveHcTerminalId(
        client,
        target,
        String(params.paneId),
      );
      return parseHerdrResult(
        await runScript(
          client,
          buildHcScript(target.binary, target.session, [
            "interrupt",
            "--json",
            termId,
          ]),
        ),
      );
    }

    case "agent.pin": {
      const termId = await resolveHcTerminalId(
        client,
        target,
        String(params.paneId),
      );
      const pinned = params.pinned !== false;
      return parseHerdrResult(
        await runScript(
          client,
          buildHcScript(target.binary, target.session, [
            "label",
            "--json",
            termId,
            pinned ? "herdr.pinned=true" : "herdr.pinned=",
          ]),
        ),
      );
    }

    case "agent.start": {
      const termId = await resolveHcTerminalId(
        client,
        target,
        String(params.paneId),
      );
      const launchCmd = agentArgvForKind(String(params.kind)).join(" ");
      return parseHerdrResult(
        await runScript(
          client,
          buildHcScript(target.binary, target.session, [
            "send",
            "--force",
            "--json",
            termId,
            launchCmd,
          ]),
        ),
      );
    }

    case "workspace.focus": {
      const wsId = String(params.workspaceId);
      if (HC_REAL_SPACE_RE.test(wsId)) {
        const appRes = await tryHerdrAppDo(
          client,
          target.session,
          "space.select",
          { id: wsId },
        );
        if (appRes.handled) {
          return {
            workspace_id: wsId,
            ...(appRes.terminalId ? { terminal_id: appRes.terminalId } : {}),
          };
        }
      }
      const { machine, localId } = splitMachineAddress(wsId);
      const state = await fetchHcDocAndView(
        client,
        target.binary,
        target.session,
        machine,
      );
      state.view.active = wsId;
      await writeHcViewOnly(client, state.view);

      let nextTerm = pickFocusedTerminalFromDoc(
        state.docValue,
        state.view,
        machine,
        state.terminals,
      );
      if (!HC_REAL_SPACE_RE.test(wsId)) {
        const standalone = state.terminals.find((t) => {
          if (t.state !== "live") return false;
          const parts = splitMachineAddress(t.address);
          if (parts.machine !== machine) return false;
          if (localId === "space-terminals") {
            return !t.labels?.["herdr.space"];
          }
          return t.labels?.["herdr.space"] === localId;
        });
        if (standalone) nextTerm = standalone.address;
      }
      return {
        workspace_id: wsId,
        ...(nextTerm ? { terminal_id: nextTerm } : {}),
      };
    }

    case "workspace.create": {
      const name = typeof params.label === "string" ? params.label.trim() : "";
      const cwd = typeof params.cwd === "string" ? params.cwd.trim() : "";
      const agent = typeof params.agent === "string" ? params.agent.trim() : "";
      const template =
        typeof params.template === "string" ? params.template.trim() : "";
      const task = typeof params.task === "string" ? params.task.trim() : "";
      const argv = template
        ? [template]
        : agent
          ? agentArgvForKind(agent)
          : undefined;
      const machine =
        typeof params.machine === "string" && params.machine.trim()
          ? params.machine.trim()
          : null;
      const appRes = await tryHerdrAppDo(client, target.session, "space.new", {
        ...(name ? { name } : {}),
        ...(cwd ? { folder: cwd } : {}),
        ...(machine ? { machine } : {}),
        ...(argv ? { argv } : {}),
        ...(task ? { task } : {}),
      });
      if (appRes.handled) {
        return {
          ok: true,
          ...(appRes.paneId ? { pane_id: appRes.paneId } : {}),
          ...(appRes.terminalId ? { terminal_id: appRes.terminalId } : {}),
        };
      }

      const localSpId = randomHexId("sp");
      const localTbId = randomHexId("tb");
      const localPaneId = randomHexId("p");
      const termAddr = await createHcTerminal(client, target, {
        cwd: cwd || null,
        machine,
        ...(argv ? { argv } : {}),
        ...(task ? { task } : {}),
        spaceId: localSpId,
        tabId: localTbId,
        where: `${name || "space"} / 1`,
      });
      const localTerm = splitMachineAddress(termAddr).localId;
      const fullSpId = prefixMachineAddress(machine, localSpId);
      const fullTbId = prefixMachineAddress(machine, localTbId);
      const fullPaneId = prefixMachineAddress(machine, localPaneId);

      await mutateHcDoc(
        client,
        target.binary,
        target.session,
        machine,
        (state) => {
          const newSpace: HcAppSpace = {
            id: localSpId,
            name: name || "",
            folder: cwd || "~",
            tabs: [
              {
                id: localTbId,
                name: name || "1",
                root: {
                  id: localTbId,
                  type: "row",
                  children: [
                    {
                      id: localPaneId,
                      size: { weight: 1 },
                      content: { terminal: localTerm },
                    },
                  ],
                },
              },
            ],
          };
          const nextDoc: HcAppDocValue = {
            ...state.docValue,
            spaces: [...(state.docValue.spaces ?? []), newSpace],
          };
          const nextView: HcViewJson = {
            ...state.view,
            active: fullSpId,
            spaces: { ...(state.view.spaces ?? {}), [fullSpId]: fullTbId },
            tabs: {
              ...(state.view.tabs ?? {}),
              [fullTbId]: { focused: fullPaneId, zoomed: null, settled: null },
            },
          };
          return { docValue: nextDoc, view: nextView, result: undefined };
        },
      );

      return {
        workspace_id: fullSpId,
        tab_id: fullTbId,
        pane_id: fullPaneId,
        terminal_id: termAddr,
      };
    }

    case "workspace.rename": {
      const wsId = String(params.workspaceId);
      const name = String(params.label).trim();
      if (HC_REAL_SPACE_RE.test(wsId)) {
        const appRes = await tryHerdrAppDo(
          client,
          target.session,
          "space.rename",
          { id: wsId, name },
        );
        if (appRes.handled) {
          return { workspace_id: wsId, label: name };
        }
      }
      const { machine, localId } = splitMachineAddress(wsId);
      await mutateHcDoc(
        client,
        target.binary,
        target.session,
        machine,
        (state) => {
          const spaces = [...(state.docValue.spaces ?? [])];
          const space = spaces.find((s) => s.id === localId);
          if (!space) {
            throw new HerdrCommandError(
              "space not found",
              "HERDR_ERROR",
              "not_found",
            );
          }
          space.name = name;
          return {
            docValue: { ...state.docValue, spaces },
            result: undefined,
          };
        },
      );
      return { workspace_id: wsId, label: name };
    }

    case "workspace.close": {
      const wsId = String(params.workspaceId);
      if (HC_REAL_SPACE_RE.test(wsId)) {
        const appRes = await tryHerdrAppDo(
          client,
          target.session,
          "space.close",
          { id: wsId, confirmed: true },
        );
        if (appRes.handled) {
          const snap = await readHostSnapshot(client, target);
          return {
            workspace_id: wsId,
            ...(snap?.focused_terminal_id
              ? { terminal_id: snap.focused_terminal_id }
              : {}),
          };
        }
      }
      const { machine, localId } = splitMachineAddress(wsId);
      const outcome = await mutateHcDoc<{
        closedDocSpace: boolean;
        terminals: HcTerminal[];
        nextTerminalId?: string | null;
      }>(client, target.binary, target.session, machine, (state) => {
        const spaces = [...(state.docValue.spaces ?? [])];
        const idx = spaces.findIndex((s) => s.id === localId);
        if (idx < 0) {
          return {
            result: {
              closedDocSpace: false,
              terminals: state.terminals,
            },
          };
        }
        const [removed] = spaces.splice(idx, 1);
        const removedTerms = (removed!.tabs ?? [])
          .flatMap((t) => collectLeafTerminals(t.root))
          .map((t) => prefixMachineAddress(machine, t));
        const killRpc: HcExtraRpc[] = removedTerms.map((terminal, i) => ({
          id: `kill_${i}`,
          method: "terminal.kill",
          params: { terminal },
          ignoreKinds: ["not_found", "finished"],
        }));

        const nextSpacesView = { ...(state.view.spaces ?? {}) };
        delete nextSpacesView[wsId];
        const nextTabsView = { ...(state.view.tabs ?? {}) };
        for (const t of removed!.tabs ?? []) {
          delete nextTabsView[prefixMachineAddress(machine, t.id)];
        }
        const nextActive =
          state.view.active === wsId
            ? spaces[0]
              ? prefixMachineAddress(machine, spaces[0].id)
              : null
            : (state.view.active ?? null);
        const nextDoc: HcAppDocValue = { ...state.docValue, spaces };
        const nextView: HcViewJson = {
          ...state.view,
          active: nextActive,
          spaces: nextSpacesView,
          tabs: nextTabsView,
        };
        const removedSet = new Set(removedTerms);
        const nextTerminalId = pickFocusedTerminalFromDoc(
          nextDoc,
          nextView,
          machine,
          state.terminals.filter((t) => !removedSet.has(t.address)),
        );
        return {
          docValue: nextDoc,
          view: nextView,
          extraRpc: killRpc,
          result: {
            closedDocSpace: true,
            terminals: state.terminals,
            nextTerminalId,
          },
        };
      });

      if (outcome.closedDocSpace) {
        return {
          workspace_id: wsId,
          ...(outcome.nextTerminalId
            ? { terminal_id: outcome.nextTerminalId }
            : {}),
        };
      }

      // Standalone or remote label-grouped space without a herdr-app doc entry.
      const matchingTerms = outcome.terminals.filter((t) => {
        if (t.state !== "live") return false;
        const parts = splitMachineAddress(t.address);
        if (parts.machine !== machine) return false;
        if (localId === "space-terminals") return !t.labels?.["herdr.space"];
        return t.labels?.["herdr.space"] === localId;
      });
      if (matchingTerms.length === 0) {
        throw new HerdrCommandError(
          "space not found",
          "HERDR_ERROR",
          "not_found",
        );
      }
      const killRequests = matchingTerms.map((t, i) => ({
        id: `kill_${i}`,
        method: "terminal.kill",
        params: { terminal: t.address },
      }));
      const res = await runScript(
        client,
        buildHcRpcScript(target.binary, target.session, killRequests),
      );
      const responses = parseHcRpcResponses(res);
      for (const req of killRequests) {
        getHcRpcResult(responses, req.id, {
          ignoreKinds: ["not_found", "finished"],
        });
      }
      const killedSet = new Set(matchingTerms.map((t) => t.address));
      const surviving = outcome.terminals.find(
        (t) => t.state === "live" && !killedSet.has(t.address),
      )?.address;
      return {
        workspace_id: wsId,
        ...(surviving ? { terminal_id: surviving } : {}),
      };
    }

    case "tab.focus": {
      const tabId = String(params.tabId);
      if (HC_REAL_TAB_RE.test(tabId)) {
        const appRes = await tryHerdrAppDo(
          client,
          target.session,
          "tab.select",
          { id: tabId },
        );
        if (appRes.handled) {
          return {
            tab_id: tabId,
            ...(appRes.terminalId ? { terminal_id: appRes.terminalId } : {}),
          };
        }
      }
      const { machine, localId } = splitMachineAddress(tabId);
      const state = await fetchHcDocAndView(
        client,
        target.binary,
        target.session,
        machine,
      );
      const space = (state.docValue.spaces ?? []).find((s) =>
        (s.tabs ?? []).some((t) => t.id === localId),
      );
      let nextTerm: string | undefined;
      if (space) {
        const fullWsId = prefixMachineAddress(machine, space.id);
        state.view.active = fullWsId;
        state.view.spaces = { ...(state.view.spaces ?? {}), [fullWsId]: tabId };
        await writeHcViewOnly(client, state.view);
        nextTerm = pickFocusedTerminalFromDoc(
          state.docValue,
          state.view,
          machine,
          state.terminals,
        );
      } else if (localId.startsWith("tab-")) {
        const candidate = prefixMachineAddress(
          machine,
          localId.slice("tab-".length),
        );
        if (isTerminalId(candidate)) nextTerm = candidate;
      }
      return {
        tab_id: tabId,
        ...(nextTerm ? { terminal_id: nextTerm } : {}),
      };
    }

    case "tab.create": {
      const wsId = String(params.workspaceId);
      const name = typeof params.label === "string" ? params.label.trim() : "";
      const cwd = typeof params.cwd === "string" ? params.cwd.trim() : "";
      const agent = typeof params.agent === "string" ? params.agent.trim() : "";
      const template =
        typeof params.template === "string" ? params.template.trim() : "";
      const task = typeof params.task === "string" ? params.task.trim() : "";
      const argv = template
        ? [template]
        : agent
          ? agentArgvForKind(agent)
          : undefined;
      if (HC_REAL_SPACE_RE.test(wsId)) {
        const appRes = await tryHerdrAppDo(client, target.session, "tab.new", {
          space: wsId,
          ...(name ? { name } : {}),
          ...(cwd ? { folder: cwd } : {}),
          ...(argv ? { argv } : {}),
          ...(task ? { task } : {}),
        });
        if (appRes.handled) {
          return {
            workspace_id: wsId,
            ...(appRes.paneId ? { pane_id: appRes.paneId } : {}),
            ...(appRes.terminalId ? { terminal_id: appRes.terminalId } : {}),
          };
        }
      }

      const { machine, localId: localWsId } = splitMachineAddress(wsId);
      const preState = await fetchHcDocAndView(
        client,
        target.binary,
        target.session,
        machine,
      );
      const existingSpace = (preState.docValue.spaces ?? []).find(
        (s) => s.id === localWsId,
      );
      if (!existingSpace && localWsId !== "space-terminals") {
        throw new HerdrCommandError(
          "space not found",
          "HERDR_ERROR",
          "not_found",
        );
      }

      const localTbId = randomHexId("tb");
      const localPaneId = randomHexId("p");
      const tabName =
        name ||
        template ||
        agent ||
        String(((existingSpace?.tabs ?? []).length || 0) + 1);
      const termAddr = await createHcTerminal(client, target, {
        cwd: cwd || existingSpace?.folder || null,
        machine,
        ...(argv ? { argv } : {}),
        ...(task ? { task } : {}),
        spaceId: existingSpace ? existingSpace.id : localWsId,
        tabId: localTbId,
        where: `${existingSpace?.name || "space"} / ${tabName}`,
      });

      if (!existingSpace) {
        return {
          tab_id: prefixMachineAddress(
            machine,
            `tab-${splitMachineAddress(termAddr).localId}`,
          ),
          pane_id: termAddr,
          terminal_id: termAddr,
        };
      }

      const localTerm = splitMachineAddress(termAddr).localId;
      const fullTbId = prefixMachineAddress(machine, localTbId);
      const fullPaneId = prefixMachineAddress(machine, localPaneId);

      await mutateHcDoc(
        client,
        target.binary,
        target.session,
        machine,
        (state) => {
          const spaces = [...(state.docValue.spaces ?? [])];
          const space = spaces.find((s) => s.id === localWsId);
          if (!space) {
            throw new HerdrCommandError(
              "space not found",
              "HERDR_ERROR",
              "not_found",
            );
          }
          const newTab: HcAppTab = {
            id: localTbId,
            name: tabName,
            root: {
              id: localTbId,
              type: "row",
              children: [
                {
                  id: localPaneId,
                  size: { weight: 1 },
                  content: { terminal: localTerm },
                },
              ],
            },
          };
          space.tabs = [...(space.tabs ?? []), newTab];
          const nextView: HcViewJson = {
            ...state.view,
            active: wsId,
            spaces: { ...(state.view.spaces ?? {}), [wsId]: fullTbId },
            tabs: {
              ...(state.view.tabs ?? {}),
              [fullTbId]: { focused: fullPaneId, zoomed: null, settled: null },
            },
          };
          return {
            docValue: { ...state.docValue, spaces },
            view: nextView,
            result: undefined,
          };
        },
      );

      return { tab_id: fullTbId, pane_id: fullPaneId, terminal_id: termAddr };
    }

    case "tab.rename": {
      const tabId = String(params.tabId);
      const name = String(params.label).trim();
      if (HC_REAL_TAB_RE.test(tabId)) {
        const appRes = await tryHerdrAppDo(
          client,
          target.session,
          "tab.rename",
          { id: tabId, name },
        );
        if (appRes.handled) {
          return { tab_id: tabId, label: name };
        }
      }
      const { machine, localId } = splitMachineAddress(tabId);
      await mutateHcDoc(
        client,
        target.binary,
        target.session,
        machine,
        (state) => {
          const spaces = [...(state.docValue.spaces ?? [])];
          for (const space of spaces) {
            const tab = (space.tabs ?? []).find((t) => t.id === localId);
            if (tab) {
              tab.name = name;
              return {
                docValue: { ...state.docValue, spaces },
                result: undefined,
              };
            }
          }
          throw new HerdrCommandError(
            "tab not found",
            "HERDR_ERROR",
            "not_found",
          );
        },
      );
      return { tab_id: tabId, label: name };
    }

    case "tab.close": {
      const tabId = String(params.tabId);
      if (HC_REAL_TAB_RE.test(tabId)) {
        const appRes = await tryHerdrAppDo(
          client,
          target.session,
          "tab.close",
          { id: tabId, confirmed: true },
        );
        if (appRes.handled) {
          const snap = await readHostSnapshot(client, target);
          return {
            tab_id: tabId,
            ...(snap?.focused_terminal_id
              ? { terminal_id: snap.focused_terminal_id }
              : {}),
          };
        }
      }

      const { machine, localId } = splitMachineAddress(tabId);
      if (localId.startsWith("tab-")) {
        const termAddr = prefixMachineAddress(
          machine,
          localId.slice("tab-".length),
        );
        if (isTerminalId(termAddr)) {
          const res = await runScript(
            client,
            buildHcRpcScript(target.binary, target.session, [
              {
                id: "kill_tab",
                method: "terminal.kill",
                params: { terminal: termAddr },
              },
            ]),
          );
          const responses = parseHcRpcResponses(res);
          getHcRpcResult(responses, "kill_tab", {
            ignoreKinds: ["not_found", "finished"],
          });
          return { tab_id: tabId };
        }
      }

      const nextTerminalId = await mutateHcDoc(
        client,
        target.binary,
        target.session,
        machine,
        (state) => {
          const spaces = [...(state.docValue.spaces ?? [])];
          for (let sIdx = 0; sIdx < spaces.length; sIdx++) {
            const space = spaces[sIdx]!;
            const tabs = [...(space.tabs ?? [])];
            const tIdx = tabs.findIndex((t) => t.id === localId);
            if (tIdx < 0) continue;

            const [removed] = tabs.splice(tIdx, 1);
            space.tabs = tabs;
            const fullWsId = prefixMachineAddress(machine, space.id);
            const removedTerms = collectLeafTerminals(removed!.root).map((t) =>
              prefixMachineAddress(machine, t),
            );
            const killRpc: HcExtraRpc[] = removedTerms.map((terminal, i) => ({
              id: `kill_${i}`,
              method: "terminal.kill",
              params: { terminal },
              ignoreKinds: ["not_found", "finished"],
            }));

            const nextSpacesView = { ...(state.view.spaces ?? {}) };
            const nextTabsView = { ...(state.view.tabs ?? {}) };
            delete nextTabsView[tabId];
            let nextActive = state.view.active ?? null;

            if (tabs.length === 0) {
              spaces.splice(sIdx, 1);
              delete nextSpacesView[fullWsId];
              if (nextActive === fullWsId) {
                nextActive = spaces[0]
                  ? prefixMachineAddress(machine, spaces[0].id)
                  : null;
              }
            } else if (nextSpacesView[fullWsId] === tabId) {
              nextSpacesView[fullWsId] = prefixMachineAddress(
                machine,
                tabs[0]!.id,
              );
            }

            const nextDoc: HcAppDocValue = { ...state.docValue, spaces };
            const nextView: HcViewJson = {
              ...state.view,
              active: nextActive,
              spaces: nextSpacesView,
              tabs: nextTabsView,
            };
            const removedSet = new Set(removedTerms);
            const nextTerm = pickFocusedTerminalFromDoc(
              nextDoc,
              nextView,
              machine,
              state.terminals.filter((t) => !removedSet.has(t.address)),
            );
            return {
              docValue: nextDoc,
              view: nextView,
              extraRpc: killRpc,
              result: nextTerm,
            };
          }
          throw new HerdrCommandError(
            "tab not found",
            "HERDR_ERROR",
            "not_found",
          );
        },
      );

      return {
        tab_id: tabId,
        ...(nextTerminalId ? { terminal_id: nextTerminalId } : {}),
      };
    }

    case "pane.focus": {
      const paneId = String(params.paneId);
      const { machine, localId } = splitMachineAddress(paneId);
      const strippedLocal = stripSynthesizedPanePrefix(localId);
      const state = await fetchHcDocAndView(
        client,
        target.binary,
        target.session,
        machine,
      );

      let termId: string | null = null;
      let matchedSpaceId: string | null = null;
      let matchedTabId: string | null = null;

      for (const space of state.docValue.spaces ?? []) {
        for (const tab of space.tabs ?? []) {
          const found =
            findLeafTerminal(tab.root, localId, `${tab.id}:p0`) ??
            findLeafTerminal(tab.root, strippedLocal, `${tab.id}:p0`);
          if (found) {
            termId = prefixMachineAddress(machine, found);
            matchedSpaceId = prefixMachineAddress(machine, space.id);
            matchedTabId = prefixMachineAddress(machine, tab.id);
            break;
          }
        }
        if (termId) break;
      }

      if (
        !termId &&
        !HC_BLOCK_PANE_RE.test(paneId) &&
        !localId.includes(":p")
      ) {
        const candidate = prefixMachineAddress(machine, strippedLocal);
        if (isTerminalId(candidate)) termId = candidate;
      }

      const appArgs = HC_BLOCK_PANE_RE.test(paneId)
        ? { pane: paneId }
        : termId
          ? { terminal: termId }
          : { pane: paneId };
      const appRes = await tryHerdrAppDo(
        client,
        target.session,
        "pane.focus",
        appArgs,
      );
      if (appRes.handled) {
        const outTerm = appRes.terminalId ?? termId;
        return {
          pane_id: paneId,
          ...(outTerm ? { terminal_id: outTerm } : {}),
        };
      }

      const nextView: HcViewJson = { ...state.view };
      if (matchedSpaceId && matchedTabId) {
        nextView.active = matchedSpaceId;
        nextView.spaces = {
          ...(nextView.spaces ?? {}),
          [matchedSpaceId]: matchedTabId,
        };
        nextView.tabs = {
          ...(nextView.tabs ?? {}),
          [matchedTabId]: {
            ...(nextView.tabs?.[matchedTabId] ?? {}),
            focused: paneId,
          },
        };
      }
      if (termId) {
        nextView.attention = {
          ...(nextView.attention ?? {}),
          [termId]: {
            ...(nextView.attention?.[termId] ?? {}),
            seen: true,
          },
        };
      }

      const term = termId
        ? state.terminals.find((t) => t.address === termId)
        : undefined;
      if (term && typeof term.turn === "number" && termId) {
        const appDirLines = [
          'app_dir="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"',
          'mkdir -p "$app_dir"',
          'tmp_view="$app_dir/.view.json.tmp.$$"',
          `printf '%s\\n' ${shQuote(JSON.stringify(nextView))} > "$tmp_view" && mv -f "$tmp_view" "$app_dir/view.json"`,
        ];
        const res = await runScript(
          client,
          buildHcRpcScript(
            target.binary,
            target.session,
            [
              {
                id: "seen",
                method: "terminal.label",
                params: {
                  terminal: termId,
                  labels: { "herdr.seen": String(term.turn) },
                },
              },
            ],
            appDirLines,
          ),
        );
        const responses = parseHcRpcResponses(res);
        getHcRpcResult(responses, "seen", {
          ignoreKinds: ["not_found", "finished"],
        });
      } else {
        await writeHcViewOnly(client, nextView);
      }

      return { pane_id: paneId, ...(termId ? { terminal_id: termId } : {}) };
    }

    case "pane.rename": {
      const paneId = String(params.paneId);
      const termId = await resolveHcTerminalId(client, target, paneId);
      const newLabel = params.clear === true ? "" : String(params.label).trim();
      const res = await runScript(
        client,
        buildHcRpcScript(target.binary, target.session, [
          {
            id: 1,
            method: "terminal.label",
            params: {
              terminal: termId,
              labels: { "herdr.label": newLabel },
            },
          },
        ]),
      );
      const responses = parseHcRpcResponses(res);
      getHcRpcResult(responses, 1);
      return { pane_id: paneId, terminal_id: termId, label: newLabel };
    }

    case "pane.split": {
      const paneId = String(params.paneId);
      const dir = params.direction === "down" ? "down" : "right";
      const reqCwd = typeof params.cwd === "string" ? params.cwd.trim() : "";

      if (HC_BLOCK_PANE_RE.test(paneId) && !reqCwd) {
        const appRes = await tryHerdrAppDo(
          client,
          target.session,
          "pane.split",
          {
            pane: paneId,
            direction: dir,
          },
        );
        if (appRes.handled) {
          return {
            pane_id: appRes.paneId ?? paneId,
            direction: dir,
            ...(appRes.terminalId ? { terminal_id: appRes.terminalId } : {}),
          };
        }
      }

      const { machine, localId } = splitMachineAddress(paneId);
      const strippedLocal = stripSynthesizedPanePrefix(localId);
      const preState = await fetchHcDocAndView(
        client,
        target.binary,
        target.session,
        machine,
      );

      let foundSpace: HcAppSpace | undefined;
      let foundTab: HcAppTab | undefined;
      let foundTermLocal: string | undefined;
      for (const space of preState.docValue.spaces ?? []) {
        for (const tab of space.tabs ?? []) {
          const leaves = collectLeafNodes(tab.root, `${tab.id}:p0`);
          const leaf = leaves.find(
            (l) =>
              leafMatchesPaneId(l.node, localId, l.paneId) ||
              leafMatchesPaneId(l.node, strippedLocal, l.paneId),
          );
          if (leaf) {
            foundSpace = space;
            foundTab = tab;
            foundTermLocal = leaf.terminalId;
            break;
          }
        }
        if (foundTab) break;
      }

      if (!foundSpace || !foundTab) {
        throw new HerdrCommandError(
          "pane not found",
          "HERDR_ERROR",
          "pane_not_found",
        );
      }

      const existingTerm = foundTermLocal
        ? preState.terminals.find(
            (t) => t.address === prefixMachineAddress(machine, foundTermLocal),
          )
        : undefined;
      const inheritedCwd =
        reqCwd ||
        existingTerm?.foreground?.cwd ||
        existingTerm?.cwd ||
        foundSpace.folder ||
        null;

      const localNewPaneId = randomHexId("p");
      const termAddr = await createHcTerminal(client, target, {
        cwd: inheritedCwd,
        machine,
        spaceId: foundSpace.id,
        tabId: foundTab.id,
        where: `${foundSpace.name || "space"} / ${foundTab.name || "1"}`,
      });
      const localNewTerm = splitMachineAddress(termAddr).localId;
      const fullNewPaneId = prefixMachineAddress(machine, localNewPaneId);
      const fullTabId = prefixMachineAddress(machine, foundTab.id);

      await mutateHcDoc(
        client,
        target.binary,
        target.session,
        machine,
        (state) => {
          const spaces = [...(state.docValue.spaces ?? [])];
          for (const space of spaces) {
            for (const tab of space.tabs ?? []) {
              const splitByLocal = splitLeafInTree(
                tab.root,
                localId,
                dir,
                localNewPaneId,
                localNewTerm,
                `${tab.id}:p0`,
              );
              const splitRes = splitByLocal.split
                ? splitByLocal
                : splitLeafInTree(
                    tab.root,
                    strippedLocal,
                    dir,
                    localNewPaneId,
                    localNewTerm,
                    `${tab.id}:p0`,
                  );
              if (splitRes.split) {
                tab.root = normalizeTabRoot(splitRes.updated, tab.id);
                const nextView: HcViewJson = {
                  ...state.view,
                  tabs: {
                    ...(state.view.tabs ?? {}),
                    [fullTabId]: {
                      ...(state.view.tabs?.[fullTabId] ?? {}),
                      focused: fullNewPaneId,
                      zoomed: null,
                    },
                  },
                };
                return {
                  docValue: { ...state.docValue, spaces },
                  view: nextView,
                  result: undefined,
                };
              }
            }
          }
          throw new HerdrCommandError(
            "pane not found",
            "HERDR_ERROR",
            "pane_not_found",
          );
        },
      );

      return {
        pane_id: fullNewPaneId,
        direction: dir,
        terminal_id: termAddr,
      };
    }

    case "pane.zoom": {
      const paneId = String(params.paneId);
      if (HC_BLOCK_PANE_RE.test(paneId)) {
        const appRes = await tryHerdrAppDo(
          client,
          target.session,
          "pane.zoom",
          { pane: paneId },
        );
        if (appRes.handled) {
          const snap = await readHostSnapshot(client, target);
          return {
            pane_id: paneId,
            ...(snap?.focused_terminal_id
              ? { terminal_id: snap.focused_terminal_id }
              : {}),
          };
        }
      }

      const { machine, localId } = splitMachineAddress(paneId);
      const strippedLocal = stripSynthesizedPanePrefix(localId);
      const state = await fetchHcDocAndView(
        client,
        target.binary,
        target.session,
        machine,
      );
      for (const space of state.docValue.spaces ?? []) {
        for (const tab of space.tabs ?? []) {
          const leaves = collectLeafNodes(tab.root, `${tab.id}:p0`);
          const matched = leaves.some(
            (l) =>
              leafMatchesPaneId(l.node, localId, l.paneId) ||
              leafMatchesPaneId(l.node, strippedLocal, l.paneId),
          );
          if (matched) {
            const fullTabId = prefixMachineAddress(machine, tab.id);
            const cur = state.view.tabs?.[fullTabId]?.zoomed;
            state.view.tabs = {
              ...(state.view.tabs ?? {}),
              [fullTabId]: {
                ...(state.view.tabs?.[fullTabId] ?? {}),
                focused: paneId,
                zoomed: cur === paneId ? null : paneId,
              },
            };
            await writeHcViewOnly(client, state.view);
            return { pane_id: paneId };
          }
        }
      }
      throw new HerdrCommandError(
        "pane not found",
        "HERDR_ERROR",
        "pane_not_found",
      );
    }

    case "pane.swap": {
      const paneId = String(params.paneId);
      const targetPaneId =
        typeof params.targetPaneId === "string"
          ? params.targetPaneId
          : undefined;
      const dir =
        typeof params.direction === "string"
          ? (params.direction as "left" | "right" | "up" | "down")
          : undefined;

      if (HC_BLOCK_PANE_RE.test(paneId)) {
        const appRes = await tryHerdrAppDo(
          client,
          target.session,
          "pane.swap",
          {
            pane: paneId,
            ...(targetPaneId ? { target: targetPaneId } : {}),
            ...(dir ? { direction: dir } : {}),
          },
        );
        if (appRes.handled) {
          const snap = await readHostSnapshot(client, target);
          return {
            pane_id: paneId,
            ...(snap?.focused_terminal_id
              ? { terminal_id: snap.focused_terminal_id }
              : {}),
          };
        }
      }

      const { machine, localId } = splitMachineAddress(paneId);
      const strippedLocal = stripSynthesizedPanePrefix(localId);
      const targetLocal = targetPaneId
        ? stripSynthesizedPanePrefix(splitMachineAddress(targetPaneId).localId)
        : undefined;

      await mutateHcDoc(
        client,
        target.binary,
        target.session,
        machine,
        (state) => {
          const spaces = [...(state.docValue.spaces ?? [])];
          for (const space of spaces) {
            for (const tab of space.tabs ?? []) {
              const fallback = `${tab.id}:p0`;
              const swapped = targetLocal
                ? swapLeavesInTree(tab.root, localId, targetLocal, fallback) ||
                  swapLeavesInTree(
                    tab.root,
                    strippedLocal,
                    targetLocal,
                    fallback,
                  )
                : dir
                  ? swapNeighborInTree(tab.root, localId, dir, fallback) ||
                    swapNeighborInTree(tab.root, strippedLocal, dir, fallback)
                  : false;
              if (swapped) {
                return {
                  docValue: { ...state.docValue, spaces },
                  result: undefined,
                };
              }
            }
          }
          throw new HerdrCommandError(
            "pane not found",
            "HERDR_ERROR",
            "pane_not_found",
          );
        },
      );
      return { pane_id: paneId };
    }

    case "pane.resize": {
      const paneId = String(params.paneId);
      const dir = params.direction as "left" | "right" | "up" | "down";
      const amount = params.amount !== undefined ? Number(params.amount) : 0.1;
      const { machine, localId } = splitMachineAddress(paneId);
      const strippedLocal = stripSynthesizedPanePrefix(localId);

      await mutateHcDoc(
        client,
        target.binary,
        target.session,
        machine,
        (state) => {
          const spaces = [...(state.docValue.spaces ?? [])];
          let existsInSinglePane = false;
          for (const space of spaces) {
            for (const tab of space.tabs ?? []) {
              const fallback = `${tab.id}:p0`;
              const resized =
                resizeLeafInTree(tab.root, localId, dir, amount, fallback) ||
                resizeLeafInTree(
                  tab.root,
                  strippedLocal,
                  dir,
                  amount,
                  fallback,
                );
              if (resized) {
                return {
                  docValue: { ...state.docValue, spaces },
                  result: undefined,
                };
              }
              const leaves = collectLeafNodes(tab.root, fallback);
              if (
                leaves.some(
                  (l) =>
                    leafMatchesPaneId(l.node, localId, l.paneId) ||
                    leafMatchesPaneId(l.node, strippedLocal, l.paneId),
                )
              ) {
                existsInSinglePane = true;
              }
            }
          }
          if (existsInSinglePane) {
            return { result: undefined };
          }
          throw new HerdrCommandError(
            "pane not found",
            "HERDR_ERROR",
            "pane_not_found",
          );
        },
      );
      return { pane_id: paneId };
    }

    case "pane.close": {
      const paneId = String(params.paneId);
      if (HC_BLOCK_PANE_RE.test(paneId)) {
        const appRes = await tryHerdrAppDo(
          client,
          target.session,
          "pane.close",
          { pane: paneId },
        );
        if (appRes.handled) {
          const snap = await readHostSnapshot(client, target);
          return {
            pane_id: paneId,
            ...(snap?.focused_terminal_id
              ? { terminal_id: snap.focused_terminal_id }
              : {}),
          };
        }
      }

      const { machine, localId } = splitMachineAddress(paneId);
      const strippedLocal = stripSynthesizedPanePrefix(localId);

      const docOutcome = await mutateHcDoc<{
        handledInDoc: boolean;
        terminals: HcTerminal[];
        nextTerminalId?: string | null;
      }>(client, target.binary, target.session, machine, (state) => {
        const spaces = [...(state.docValue.spaces ?? [])];
        for (let sIdx = 0; sIdx < spaces.length; sIdx++) {
          const space = spaces[sIdx]!;
          const tabs = [...(space.tabs ?? [])];
          for (let tIdx = 0; tIdx < tabs.length; tIdx++) {
            const tab = tabs[tIdx]!;
            const fallback = `${tab.id}:p0`;
            const leaves = collectLeafNodes(tab.root, fallback);
            const matchedLeaf = leaves.find(
              (l) =>
                leafMatchesPaneId(l.node, localId, l.paneId) ||
                leafMatchesPaneId(l.node, strippedLocal, l.paneId),
            );
            if (!matchedLeaf) continue;

            const remByLocal = removeLeafFromTree(tab.root, localId, fallback);
            const rem = remByLocal.removed
              ? remByLocal
              : removeLeafFromTree(tab.root, strippedLocal, fallback);

            const fullWsId = prefixMachineAddress(machine, space.id);
            const fullTabId = prefixMachineAddress(machine, tab.id);
            const nextSpacesView = { ...(state.view.spaces ?? {}) };
            const nextTabsView = { ...(state.view.tabs ?? {}) };
            let nextActive = state.view.active ?? null;

            if (!rem.updated) {
              tabs.splice(tIdx, 1);
              space.tabs = tabs;
              delete nextTabsView[fullTabId];
              if (tabs.length === 0) {
                spaces.splice(sIdx, 1);
                delete nextSpacesView[fullWsId];
                if (nextActive === fullWsId) {
                  nextActive = spaces[0]
                    ? prefixMachineAddress(machine, spaces[0].id)
                    : null;
                }
              } else if (nextSpacesView[fullWsId] === fullTabId) {
                nextSpacesView[fullWsId] = prefixMachineAddress(
                  machine,
                  tabs[0]!.id,
                );
              }
            } else {
              tab.root = normalizeTabRoot(rem.updated, tab.id);
              const surviving = collectLeafNodes(tab.root, fallback);
              const survivingIds = surviving.map((l) =>
                prefixMachineAddress(machine, l.paneId),
              );
              const prevTabView = nextTabsView[fullTabId] ?? {};
              const nextFocused =
                prevTabView.focused &&
                survivingIds.includes(prevTabView.focused)
                  ? prevTabView.focused
                  : (survivingIds[0] ?? null);
              const nextZoomed =
                prevTabView.zoomed &&
                surviving.length > 1 &&
                survivingIds.includes(prevTabView.zoomed)
                  ? prevTabView.zoomed
                  : null;
              nextTabsView[fullTabId] = {
                ...prevTabView,
                focused: nextFocused,
                zoomed: nextZoomed,
              };
            }

            const fullRemovedTerm = matchedLeaf.terminalId
              ? prefixMachineAddress(machine, matchedLeaf.terminalId)
              : null;
            const extraRpc: HcExtraRpc[] = fullRemovedTerm
              ? [
                  {
                    id: "kill_pane",
                    method: "terminal.kill",
                    params: { terminal: fullRemovedTerm },
                    ignoreKinds: ["not_found", "finished"],
                  },
                ]
              : [];

            const nextDoc: HcAppDocValue = { ...state.docValue, spaces };
            const nextView: HcViewJson = {
              ...state.view,
              active: nextActive,
              spaces: nextSpacesView,
              tabs: nextTabsView,
            };
            const nextTerminalId = pickFocusedTerminalFromDoc(
              nextDoc,
              nextView,
              machine,
              state.terminals.filter((t) => t.address !== fullRemovedTerm),
            );

            return {
              docValue: nextDoc,
              view: nextView,
              extraRpc,
              result: {
                handledInDoc: true,
                terminals: state.terminals,
                nextTerminalId,
              },
            };
          }
        }
        return {
          result: {
            handledInDoc: false,
            terminals: state.terminals,
          },
        };
      });

      if (docOutcome.handledInDoc) {
        return {
          pane_id: paneId,
          ...(docOutcome.nextTerminalId
            ? { terminal_id: docOutcome.nextTerminalId }
            : {}),
        };
      }

      const candidateTerm = prefixMachineAddress(machine, strippedLocal);
      if (
        !HC_BLOCK_PANE_RE.test(paneId) &&
        !localId.includes(":p") &&
        isTerminalId(candidateTerm)
      ) {
        const res = await runScript(
          client,
          buildHcRpcScript(target.binary, target.session, [
            {
              id: "kill_term",
              method: "terminal.kill",
              params: { terminal: candidateTerm },
            },
          ]),
        );
        const responses = parseHcRpcResponses(res);
        const killEnvelope = responses.get("kill_term");
        const errKind =
          killEnvelope?.error && typeof killEnvelope.error === "object"
            ? killEnvelope.error.data?.kind
            : undefined;
        getHcRpcResult(responses, "kill_term", { ignoreKinds: ["finished"] });
        if (errKind === "finished") {
          const rmRes = await runScript(
            client,
            buildHcRpcScript(target.binary, target.session, [
              {
                id: "rm_term",
                method: "terminal.rm",
                params: { terminal: candidateTerm },
              },
            ]),
          );
          const rmResponses = parseHcRpcResponses(rmRes);
          getHcRpcResult(rmResponses, "rm_term", {
            ignoreKinds: ["not_found"],
          });
        }
        const surviving = docOutcome.terminals.find(
          (t) => t.state === "live" && t.address !== candidateTerm,
        )?.address;
        return {
          pane_id: paneId,
          ...(surviving ? { terminal_id: surviving } : {}),
        };
      }

      throw new HerdrCommandError(
        "pane not found",
        "HERDR_ERROR",
        "pane_not_found",
      );
    }

    case "worktree.create": {
      const wsId = String(params.workspaceId);
      const branchName = String(params.branch);
      const labelName =
        typeof params.label === "string" && params.label.trim()
          ? params.label.trim()
          : branchName;
      const { machine, localId } = splitMachineAddress(wsId);
      const state = await fetchHcDocAndView(
        client,
        target.binary,
        target.session,
        machine,
      );
      const space = (state.docValue.spaces ?? []).find((s) => s.id === localId);
      if (!space) {
        throw new HerdrCommandError(
          "space not found",
          "HERDR_ERROR",
          "not_found",
        );
      }

      const firstLeafTerm = (space.tabs ?? [])
        .map((t) => findLeafTerminal(t.root, undefined, `${t.id}:p0`))
        .find(Boolean);
      const liveTerm = firstLeafTerm
        ? state.terminals.find(
            (t) => t.address === prefixMachineAddress(machine, firstLeafTerm),
          )
        : undefined;
      const folder =
        liveTerm?.foreground?.cwd || liveTerm?.cwd || space.folder || "";
      if (!folder) {
        throw new HerdrCommandError(
          "workspace has no folder",
          "HERDR_ERROR",
          "invalid_params",
        );
      }

      const slug = branchName.replace(/[^A-Za-z0-9._-]/g, "-");
      const wtPath = await runWorktreeScript(client, target, machine, [
        `repo_dir=${shellDirExpr(folder)}`,
        'cd "$repo_dir" || exit 1',
        'repo_root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo \'{"error":{"code":"not_git_repo","message":"workspace folder is not a git repository"}}\' >&2; exit 1; }',
        'repo_name=$(basename "$repo_root")',
        `wt_path="$HOME/.herdr/worktrees/$repo_name/${slug}"`,
        'mkdir -p "$(dirname "$wt_path")"',
        `if git show-ref --verify --quiet ${shQuote(`refs/heads/${branchName}`)}; then`,
        `  git worktree add "$wt_path" ${shQuote(branchName)} >&2 || exit 1`,
        "else",
        `  git worktree add -b ${shQuote(branchName)} "$wt_path" >&2 || exit 1`,
        "fi",
        'printf "%s" "$wt_path"',
      ]);

      return executeHcAction(client, target, "workspace.create", {
        label: labelName,
        cwd: wtPath,
        ...(machine ? { machine } : {}),
      });
    }

    case "worktree.remove": {
      const wsId = String(params.workspaceId);
      const force = params.force === true;
      const { machine, localId } = splitMachineAddress(wsId);
      const state = await fetchHcDocAndView(
        client,
        target.binary,
        target.session,
        machine,
      );
      const space = (state.docValue.spaces ?? []).find((s) => s.id === localId);
      const firstLeafTerm = space
        ? (space.tabs ?? [])
            .map((t) => findLeafTerminal(t.root, undefined, `${t.id}:p0`))
            .find(Boolean)
        : undefined;
      const liveTerm = firstLeafTerm
        ? state.terminals.find(
            (t) => t.address === prefixMachineAddress(machine, firstLeafTerm),
          )
        : undefined;
      const folder =
        space?.folder || liveTerm?.foreground?.cwd || liveTerm?.cwd || "";

      const closeRes = await executeHcAction(
        client,
        target,
        "workspace.close",
        { workspaceId: wsId },
      );

      if (folder && folder !== "~") {
        await runWorktreeScript(client, target, machine, [
          `wt_dir=${shellDirExpr(folder)}`,
          'if [ -d "$wt_dir" ]; then',
          '  git_dir=$(git -C "$wt_dir" rev-parse --git-dir 2>/dev/null || true)',
          '  wt_top=$(git -C "$wt_dir" rev-parse --show-toplevel 2>/dev/null || true)',
          '  common_dir=$(git -C "$wt_dir" rev-parse --git-common-dir 2>/dev/null || true)',
          '  case "$git_dir" in',
          "    */worktrees/*)",
          `      if [ -n "$common_dir" ] && [ -n "$wt_top" ]; then git --git-dir="$common_dir" worktree remove ${force ? "--force " : ""}"$wt_top" >&2 || exit 1; fi`,
          "      ;;",
          "  esac",
          "fi",
        ]);
      }

      return closeRes;
    }

    default: {
      const extra = await executeHcExtraAction(
        client,
        target,
        actionName,
        params,
        async () => {
          try {
            const snap = await readHostSnapshot(client, target);
            return snap.focused_terminal_id ?? null;
          } catch {
            return null;
          }
        },
      );
      if (extra !== undefined) return extra;
      throw new HerdrCommandError(
        `Unsupported action: ${actionName}`,
        "HERDR_ERROR",
      );
    }
  }
}

/**
 * Reads the current `HerdrSnapshot` from a host (auto-detecting `hc` vs
 * legacy `herdr`), hydrating connected remote machines' `herdr-app` docs when
 * available.
 */
export async function readHostSnapshot(
  client: SshClientLike,
  target: HcTarget,
): Promise<HerdrSnapshot> {
  const result = await runScript(
    client,
    buildStateScript(target.binary, target.session, target.runtimeMode),
  );
  const hcParts = extractHcStateParts(result);
  let remoteDocs: Record<string, HcAppDocValue | null> | undefined;
  if (hcParts && hcParts.connectedMachines.length > 0) {
    try {
      remoteDocs = await fetchRemoteHcDocs(
        client,
        target.binary,
        target.session,
        hcParts.connectedMachines,
      );
    } catch {
      remoteDocs = undefined;
    }
  }
  const snapshot = parseStateOutput(result, remoteDocs);
  if (!snapshot || !Array.isArray(snapshot.workspaces)) {
    throw new HerdrCommandError(
      "herdr returned an unexpected snapshot",
      "HERDR_ERROR",
    );
  }
  return snapshot;
}
