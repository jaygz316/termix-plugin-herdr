import {
  prefixMachineAddress,
  randomHexId,
  splitMachineAddress,
  stripSynthesizedPanePrefix,
  type HcAppLayoutNode,
  type HcAppTab,
} from "./hc-types.js";
import {
  fetchHcDocAndView,
  mutateHcDoc,
  tryHerdrAppDo,
  writeHcViewOnly,
} from "./hc-storage.js";
import { removeLeafFromTree, splitLeafInTree } from "./hc-tree.js";
import {
  HerdrCommandError,
  buildHcRpcScript,
  getHcRpcResult,
  parseHcRpcResponses,
  runScript,
  type SshClientLike,
} from "./remote.js";
import type { HcTarget } from "./hc-actions.js";

function resolveTerminalId(
  paneId: string,
  state: Awaited<ReturnType<typeof fetchHcDocAndView>>,
): string {
  const { machine, localId } = splitMachineAddress(paneId);
  const stripped = stripSynthesizedPanePrefix(localId);
  const direct = prefixMachineAddress(machine, stripped);
  if (state.terminals.some((t) => t.address === direct)) return direct;

  const spaces = Array.isArray(state.docValue?.spaces)
    ? state.docValue.spaces
    : [];
  const walk = (node: HcAppLayoutNode | undefined): string | null => {
    if (!node) return null;
    const nodeId = node.id ? prefixMachineAddress(machine, node.id) : null;
    const term = node.content?.terminal ?? node.terminalId ?? node.terminal;
    if (nodeId === paneId && term) {
      return prefixMachineAddress(machine, term);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        const hit = walk(child);
        if (hit) return hit;
      }
    }
    if (node.first) {
      const hit = walk(node.first);
      if (hit) return hit;
    }
    if (node.second) {
      const hit = walk(node.second);
      if (hit) return hit;
    }
    return null;
  };
  for (const sp of spaces) {
    for (const tab of sp.tabs ?? []) {
      const hit = walk(tab.root);
      if (hit) return hit;
    }
  }
  return direct;
}

/**
 * Executes extended `hc` / `herdr-app` actions (space/tab move, tab settle,
 * terminal keep/park/respawn, remote machine management).
 * Returns `undefined` when the action is not handled here.
 */
export async function executeHcExtraAction(
  client: SshClientLike,
  target: HcTarget,
  actionName: string,
  params: Record<string, unknown>,
  readFocusedTerminalId: () => Promise<string | null>,
): Promise<unknown | undefined> {
  const { binary, session } = target;

  switch (actionName) {
    case "workspace.move": {
      const workspaceId = String(params.workspaceId);
      const index = Number(params.index);
      const { machine, localId } = splitMachineAddress(workspaceId);
      const appRes = await tryHerdrAppDo(client, session, "space.move", {
        id: localId,
        index,
      });
      if (appRes.handled) {
        return { ok: true, workspace_id: workspaceId, index };
      }

      return await mutateHcDoc(client, binary, session, machine, (state) => {
        const docValue = structuredClone(state.docValue ?? { spaces: [] });
        const spaces = Array.isArray(docValue.spaces) ? docValue.spaces : [];
        const fromIdx = spaces.findIndex((s) => s.id === localId);
        if (fromIdx === -1) {
          throw new HerdrCommandError("Space not found", "HERDR_ERROR");
        }
        const toIdx = Math.max(0, Math.min(spaces.length - 1, index - 1));
        const [moved] = spaces.splice(fromIdx, 1);
        spaces.splice(toIdx, 0, moved);
        docValue.spaces = spaces;
        return {
          docValue,
          result: { ok: true, workspace_id: workspaceId, index: toIdx + 1 },
        };
      });
    }

    case "tab.move": {
      const tabId = String(params.tabId);
      const { machine, localId } = splitMachineAddress(tabId);
      const doArgs: Record<string, unknown> = { id: localId };
      if (params.index !== undefined) doArgs.index = Number(params.index);
      if (params.by !== undefined) doArgs.by = Number(params.by);

      const appRes = await tryHerdrAppDo(client, session, "tab.move", doArgs);
      if (appRes.handled) {
        return { ok: true, tab_id: tabId };
      }

      return await mutateHcDoc(client, binary, session, machine, (state) => {
        const docValue = structuredClone(state.docValue ?? { spaces: [] });
        const spaces = Array.isArray(docValue.spaces) ? docValue.spaces : [];
        for (const sp of spaces) {
          const tabs = sp.tabs ?? [];
          const fromIdx = tabs.findIndex((t) => t.id === localId);
          if (fromIdx === -1) continue;
          let toIdx: number;
          if (params.index !== undefined) {
            toIdx = Math.max(
              0,
              Math.min(tabs.length - 1, Number(params.index) - 1),
            );
          } else {
            const by = Number(params.by ?? 0);
            toIdx =
              (((fromIdx + by) % tabs.length) + tabs.length) % tabs.length;
          }
          const [moved] = tabs.splice(fromIdx, 1);
          tabs.splice(toIdx, 0, moved);
          sp.tabs = tabs;
          return {
            docValue,
            result: { ok: true, tab_id: tabId, index: toIdx + 1 },
          };
        }
        throw new HerdrCommandError("Tab not found", "HERDR_ERROR");
      });
    }

    case "tab.settle":
    case "tab.unsettle": {
      const tabId = String(params.tabId);
      const settling = actionName === "tab.settle";
      const { machine, localId } = splitMachineAddress(tabId);
      const appRes = await tryHerdrAppDo(
        client,
        session,
        settling ? "tab.settle" : "tab.unsettle",
        { id: localId },
      );
      if (appRes.handled) {
        const terminalId = await readFocusedTerminalId();
        return {
          ok: true,
          tab_id: tabId,
          settled: settling,
          ...(terminalId ? { terminal_id: terminalId } : {}),
        };
      }

      const state = await fetchHcDocAndView(client, binary, session, machine);
      const view = structuredClone(state.view ?? {});
      view.tabs = { ...(view.tabs ?? {}) };
      const existing = { ...(view.tabs[tabId] ?? {}) };
      existing.settled = settling ? Date.now() : null;
      view.tabs[tabId] = existing;
      await writeHcViewOnly(client, view);
      return { ok: true, tab_id: tabId, settled: settling };
    }

    case "terminal.keep": {
      const paneId = String(params.paneId);
      const place =
        params.place === "right" || params.place === "down"
          ? params.place
          : "tab";
      const { machine } = splitMachineAddress(paneId);
      const initial = await fetchHcDocAndView(client, binary, session, machine);
      const terminalId = resolveTerminalId(paneId, initial);
      const localTerm = splitMachineAddress(terminalId).localId;

      const appRes = await tryHerdrAppDo(client, session, "terminal.keep", {
        terminal: terminalId,
        place,
      });
      if (appRes.handled) {
        return { ok: true, terminal_id: terminalId, place };
      }

      return await mutateHcDoc(client, binary, session, machine, (state) => {
        const docValue = structuredClone(state.docValue ?? { spaces: [] });
        const spaces = Array.isArray(docValue.spaces) ? docValue.spaces : [];
        const view = structuredClone(state.view ?? {});
        const activeWsId = view.active ?? null;
        const activeWsLocal = activeWsId
          ? splitMachineAddress(activeWsId).localId
          : null;
        let targetSpace =
          spaces.find((s) => s.id === activeWsLocal) ?? spaces[0];
        if (!targetSpace) {
          targetSpace = {
            id: randomHexId("sp"),
            tabs: [],
          };
          spaces.push(targetSpace);
          docValue.spaces = spaces;
        }
        const wsFullId = prefixMachineAddress(machine, targetSpace.id);
        const newPaneLocalId = randomHexId("p");
        const newPaneFullId = prefixMachineAddress(machine, newPaneLocalId);

        if (place === "tab") {
          const newTabLocalId = randomHexId("tb");
          const newTabFullId = prefixMachineAddress(machine, newTabLocalId);
          const newTab: HcAppTab = {
            id: newTabLocalId,
            root: {
              id: newPaneLocalId,
              type: "leaf",
              content: { terminal: localTerm },
            },
          };
          targetSpace.tabs = [...(targetSpace.tabs ?? []), newTab];
          view.active = wsFullId;
          view.spaces = { ...(view.spaces ?? {}), [wsFullId]: newTabFullId };
          view.tabs = {
            ...(view.tabs ?? {}),
            [newTabFullId]: { focused: newPaneFullId, zoomed: null },
          };
          return {
            docValue,
            view,
            extraRpc: [
              {
                id: "label_term",
                method: "terminal.label",
                params: {
                  terminal: terminalId,
                  labels: {
                    "herdr.space": targetSpace.id,
                    "herdr.tab": newTabLocalId,
                  },
                },
                ignoreKinds: ["not_found"],
              },
            ],
            result: {
              ok: true,
              terminal_id: terminalId,
              tab_id: newTabFullId,
              pane_id: newPaneFullId,
            },
          };
        }

        // Split into current active tab of targetSpace.
        const tabs = targetSpace.tabs ?? [];
        const desiredTabFull = view.spaces?.[wsFullId];
        const desiredTabLocal = desiredTabFull
          ? splitMachineAddress(desiredTabFull).localId
          : null;
        const targetTab = tabs.find((t) => t.id === desiredTabLocal) ?? tabs[0];
        if (!targetTab || !targetTab.root) {
          throw new HerdrCommandError(
            "No active tab to split into",
            "HERDR_ERROR",
          );
        }
        const tabFullId = prefixMachineAddress(machine, targetTab.id);
        const focusedPaneFull = view.tabs?.[tabFullId]?.focused;
        const focusedPaneLocal = focusedPaneFull
          ? splitMachineAddress(focusedPaneFull).localId
          : (targetTab.root.id ?? "");
        const splitRes = splitLeafInTree(
          targetTab.root,
          focusedPaneLocal,
          place,
          newPaneLocalId,
          localTerm,
          `${targetTab.id}:p0`,
        );
        if (!splitRes.split) {
          throw new HerdrCommandError("Target pane not found", "HERDR_ERROR");
        }
        targetTab.root = splitRes.updated;
        view.active = wsFullId;
        view.spaces = { ...(view.spaces ?? {}), [wsFullId]: tabFullId };
        view.tabs = {
          ...(view.tabs ?? {}),
          [tabFullId]: {
            ...(view.tabs?.[tabFullId] ?? {}),
            focused: newPaneFullId,
            zoomed: null,
          },
        };
        return {
          docValue,
          view,
          extraRpc: [
            {
              id: "label_term",
              method: "terminal.label",
              params: {
                terminal: terminalId,
                labels: {
                  "herdr.space": targetSpace.id,
                  "herdr.tab": targetTab.id,
                },
              },
              ignoreKinds: ["not_found"],
            },
          ],
          result: {
            ok: true,
            terminal_id: terminalId,
            tab_id: tabFullId,
            pane_id: newPaneFullId,
          },
        };
      });
    }

    case "terminal.park": {
      const paneId = String(params.paneId);
      const { machine, localId } = splitMachineAddress(paneId);
      const initial = await fetchHcDocAndView(client, binary, session, machine);
      const terminalId = resolveTerminalId(paneId, initial);

      const appRes = await tryHerdrAppDo(client, session, "terminal.park", {
        terminal: terminalId,
      });
      if (appRes.handled) {
        const nextTerminalId = await readFocusedTerminalId();
        return {
          ok: true,
          parked_terminal_id: terminalId,
          ...(nextTerminalId ? { terminal_id: nextTerminalId } : {}),
        };
      }

      return await mutateHcDoc(client, binary, session, machine, (state) => {
        const docValue = structuredClone(state.docValue ?? { spaces: [] });
        const spaces = Array.isArray(docValue.spaces) ? docValue.spaces : [];
        const view = structuredClone(state.view ?? {});
        let removed = false;

        for (let si = 0; si < spaces.length; si++) {
          const sp = spaces[si];
          const tabs = sp.tabs ?? [];
          for (let ti = 0; ti < tabs.length; ti++) {
            const tab = tabs[ti];
            if (!tab.root) continue;
            const res = removeLeafFromTree(tab.root, localId, `${tab.id}:p0`);
            if (!res.removed) continue;
            removed = true;
            if (res.updated) {
              tab.root = res.updated;
            } else {
              tabs.splice(ti, 1);
            }
            if (tabs.length === 0) {
              spaces.splice(si, 1);
            }
            break;
          }
          if (removed) break;
        }

        if (!removed) {
          throw new HerdrCommandError(
            "Pane not found in layout",
            "HERDR_ERROR",
          );
        }
        docValue.spaces = spaces;
        return {
          docValue,
          view,
          extraRpc: [
            {
              id: "keep_off",
              method: "terminal.keep",
              params: { terminal: terminalId, keep: false },
              ignoreKinds: ["not_found"],
            },
            {
              id: "clear_labels",
              method: "terminal.label",
              params: {
                terminal: terminalId,
                labels: { "herdr.space": "", "herdr.tab": "" },
              },
              ignoreKinds: ["not_found"],
            },
          ],
          result: { ok: true, parked_terminal_id: terminalId },
        };
      });
    }

    case "terminal.respawn": {
      const paneId = String(params.paneId);
      const keep = Boolean(params.keep);
      const { machine } = splitMachineAddress(paneId);
      const initial = await fetchHcDocAndView(client, binary, session, machine);
      const terminalId = resolveTerminalId(paneId, initial);
      const script = buildHcRpcScript(binary, session, [
        {
          id: "keep",
          method: "terminal.keep",
          params: { terminal: terminalId, keep },
        },
      ]);
      const res = await runScript(client, script);
      const responses = parseHcRpcResponses(res);
      const out = getHcRpcResult(responses, "keep");
      return { ok: true, terminal_id: terminalId, keep, result: out };
    }

    case "machine.add": {
      const name = String(params.name);
      const targetStr = String(params.target);
      const via =
        typeof params.via === "string" && params.via.trim()
          ? params.via.trim()
          : undefined;
      const script = buildHcRpcScript(binary, session, [
        {
          id: "add",
          method: "machine.add",
          params: {
            name,
            target: targetStr,
            ...(via ? { via } : {}),
          },
        },
      ]);
      const res = await runScript(client, script, 35_000);
      const responses = parseHcRpcResponses(res);
      const out = getHcRpcResult(responses, "add");
      return { ok: true, name, result: out };
    }

    case "machine.connect": {
      const name = String(params.name);
      const script = buildHcRpcScript(binary, session, [
        {
          id: "connect",
          method: "machine.connect",
          params: { name },
        },
      ]);
      const res = await runScript(client, script, 25_000);
      const responses = parseHcRpcResponses(res);
      const out = getHcRpcResult(responses, "connect");
      return { ok: true, name, result: out };
    }

    case "machine.rename": {
      const name = String(params.name);
      const newName = String(params.newName);
      const script = buildHcRpcScript(binary, session, [
        {
          id: "rename",
          method: "machine.rename",
          params: { name, new_name: newName },
        },
      ]);
      const res = await runScript(client, script);
      const responses = parseHcRpcResponses(res);
      const out = getHcRpcResult(responses, "rename");
      return { ok: true, name, newName, result: out };
    }

    case "machine.remove": {
      const name = String(params.name);
      const script = buildHcRpcScript(binary, session, [
        {
          id: "rm",
          method: "machine.rm",
          params: { name },
        },
      ]);
      const res = await runScript(client, script);
      const responses = parseHcRpcResponses(res);
      const out = getHcRpcResult(responses, "rm");
      return { ok: true, name, result: out };
    }

    default:
      return undefined;
  }
}
