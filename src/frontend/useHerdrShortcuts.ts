import { useEffect } from "react";
import type { HerdrSnapshot } from "../shared/herdr";
import type { ActionName } from "./api";

export interface HerdrShortcutHandlers {
  enabled: boolean;
  snapshot: HerdrSnapshot | null;
  onAction: (action: ActionName, params?: Record<string, unknown>) => void;
  onTogglePalette: () => void;
  onToggleHelp: () => void;
  onToggleSidebar: () => void;
  onToggleInspector: () => void;
  onToggleNavigator: () => void;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

/**
 * Registers global keyboard shortcuts mirroring `herdr-app`'s default
 * `keys.json` (Ctrl+Shift+K/P palette, Ctrl+Shift+B sidebar, Ctrl+Shift+N/T/O/E/Z
 * workspace/tab/pane actions, Ctrl+Shift+G git/files inspector, Ctrl+Shift+? help,
 * Alt+1..9 spaces, Alt+[/] tabs, Alt+Up/Down agents).
 */
export function useHerdrShortcuts({
  enabled,
  snapshot,
  onAction,
  onTogglePalette,
  onToggleHelp,
  onToggleSidebar,
  onToggleInspector,
  onToggleNavigator,
}: HerdrShortcutHandlers): void {
  useEffect(() => {
    if (!enabled) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      // Palette and help work even when an input is focused (on Escape or Ctrl+Shift+K/P).
      if (mod && e.shiftKey && (key === "k" || key === "p")) {
        e.preventDefault();
        e.stopPropagation();
        onTogglePalette();
        return;
      }
      if (mod && e.shiftKey && (e.key === "?" || e.key === "/")) {
        e.preventDefault();
        e.stopPropagation();
        onToggleHelp();
        return;
      }

      // Avoid stealing keys while typing into forms/inputs (note: xterm's hidden
      // helper textarea has class `xterm-helper-textarea`, so allow Ctrl+Shift
      // and Alt shortcuts when focus is in the terminal itself).
      const target = e.target;
      const inXterm =
        target instanceof HTMLElement &&
        target.classList.contains("xterm-helper-textarea");
      if (!inXterm && isEditableElement(target)) return;

      if (mod && e.shiftKey) {
        if (key === "b") {
          e.preventDefault();
          onToggleSidebar();
          return;
        }
        if (key === "g") {
          e.preventDefault();
          onToggleInspector();
          return;
        }
        if (key === "i") {
          e.preventDefault();
          onToggleNavigator();
          return;
        }
        if (key === "n") {
          e.preventDefault();
          onAction("workspace.create", {});
          return;
        }
        if (key === "t" && snapshot?.focused_workspace_id) {
          e.preventDefault();
          onAction("tab.create", {
            workspaceId: snapshot.focused_workspace_id,
          });
          return;
        }
        if (key === "o" && snapshot?.focused_pane_id) {
          e.preventDefault();
          onAction("pane.split", {
            paneId: snapshot.focused_pane_id,
            direction: "right",
          });
          return;
        }
        if (key === "e" && snapshot?.focused_pane_id) {
          e.preventDefault();
          onAction("pane.split", {
            paneId: snapshot.focused_pane_id,
            direction: "down",
          });
          return;
        }
        if (key === "z" && snapshot?.focused_pane_id) {
          e.preventDefault();
          onAction("pane.zoom", { paneId: snapshot.focused_pane_id });
          return;
        }
      }

      if (e.altKey && !mod && !e.shiftKey && snapshot) {
        if (key >= "1" && key <= "9") {
          const idx = Number(key) - 1;
          const ws = snapshot.workspaces[idx];
          if (ws) {
            e.preventDefault();
            onAction("workspace.focus", { workspaceId: ws.workspace_id });
          }
          return;
        }
        if (e.key === "]" || e.key === "[") {
          const wsId = snapshot.focused_workspace_id;
          const wsTabs = snapshot.tabs.filter(
            (t) => t.workspace_id === wsId && !t.settled,
          );
          if (wsTabs.length > 1) {
            e.preventDefault();
            const cur = wsTabs.findIndex(
              (t) => t.tab_id === snapshot.focused_tab_id,
            );
            const delta = e.key === "]" ? 1 : -1;
            const next = wsTabs[(cur + delta + wsTabs.length) % wsTabs.length];
            if (next) onAction("tab.focus", { tabId: next.tab_id });
          }
          return;
        }
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          if (snapshot.agents.length > 0) {
            e.preventDefault();
            const cur = snapshot.agents.findIndex(
              (a) => a.pane_id === snapshot.focused_pane_id,
            );
            const delta = e.key === "ArrowDown" ? 1 : -1;
            const next =
              snapshot.agents[
                (cur + delta + snapshot.agents.length) % snapshot.agents.length
              ];
            if (next) onAction("pane.focus", { paneId: next.pane_id });
          }
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    enabled,
    snapshot,
    onAction,
    onTogglePalette,
    onToggleHelp,
    onToggleSidebar,
    onToggleInspector,
    onToggleNavigator,
  ]);
}
