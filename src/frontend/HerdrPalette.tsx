import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ForeignOccluder } from "@termix-ssh/plugin-sdk/frontend";
import {
  Bot,
  Columns2,
  FolderGit2,
  HelpCircle,
  Layers,
  Maximize2,
  PanelLeft,
  Plus,
  Rows2,
  Search,
  Server,
  Sparkles,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import type { HerdrSnapshot, HerdrTemplateInfo } from "../shared/herdr";
import type { ActionName } from "./api";

export interface HerdrPaletteProps {
  open: boolean;
  snapshot: HerdrSnapshot | null;
  templates: HerdrTemplateInfo[];
  onClose: () => void;
  onAction: (action: ActionName, params?: Record<string, unknown>) => void;
  onToggleSidebar: () => void;
  onToggleInspector: () => void;
  onToggleHelp: () => void;
}

interface PaletteItem {
  id: string;
  group: "agent" | "space" | "tab" | "template" | "command";
  title: string;
  subtitle?: string;
  shortcut?: string;
  icon: React.ReactNode;
  run: () => void;
}

export function HerdrPalette({
  open,
  snapshot,
  templates,
  onClose,
  onAction,
  onToggleSidebar,
  onToggleInspector,
  onToggleHelp,
}: HerdrPaletteProps): React.ReactElement | null {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIdx(0);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = [];
    const wsById = new Map(
      (snapshot?.workspaces ?? []).map((w) => [w.workspace_id, w]),
    );

    if (snapshot) {
      for (const a of snapshot.agents) {
        const ws = wsById.get(a.workspace_id);
        out.push({
          id: `agent:${a.pane_id}`,
          group: "agent",
          title: a.label || a.agent || a.pane_id,
          subtitle: [a.agent_status, ws?.label, a.machine, a.status_msg]
            .filter(Boolean)
            .join(" · "),
          icon: <Bot className="h-3.5 w-3.5 text-primary" />,
          run: () => onAction("pane.focus", { paneId: a.pane_id }),
        });
      }

      for (const ws of snapshot.workspaces) {
        out.push({
          id: `space:${ws.workspace_id}`,
          group: "space",
          title: ws.label,
          subtitle: [ws.machine, ws.worktree?.branch, ws.folder]
            .filter(Boolean)
            .join(" · "),
          shortcut: ws.number <= 9 ? `Alt+${ws.number}` : undefined,
          icon: ws.machine ? (
            <Server className="h-3.5 w-3.5 text-muted-foreground" />
          ) : (
            <Layers className="h-3.5 w-3.5 text-muted-foreground" />
          ),
          run: () =>
            onAction("workspace.focus", { workspaceId: ws.workspace_id }),
        });
      }

      for (const tab of snapshot.tabs) {
        const ws = wsById.get(tab.workspace_id);
        out.push({
          id: `tab:${tab.tab_id}`,
          group: "tab",
          title: tab.label,
          subtitle: [ws?.label, tab.settled ? t("tabs.settledBadge") : null]
            .filter(Boolean)
            .join(" · "),
          icon: <TerminalIcon className="h-3.5 w-3.5 text-muted-foreground" />,
          run: () => {
            if (tab.settled) {
              onAction("tab.unsettle", { tabId: tab.tab_id });
            }
            onAction("tab.focus", { tabId: tab.tab_id });
          },
        });
      }

      if (snapshot.focused_workspace_id) {
        const wsId = snapshot.focused_workspace_id;
        for (const tpl of templates) {
          out.push({
            id: `template:${tpl.name}`,
            group: "template",
            title: t("palette.runTemplate", { name: tpl.name }),
            subtitle: tpl.description,
            icon: <Sparkles className="h-3.5 w-3.5 text-primary" />,
            run: () =>
              onAction("tab.create", {
                workspaceId: wsId,
                template: tpl.name,
                label: tpl.name,
              }),
          });
        }
      }
    }

    // Core commands
    out.push({
      id: "cmd:new-space",
      group: "command",
      title: t("palette.cmdNewSpace"),
      shortcut: "Ctrl+Shift+N",
      icon: <Plus className="h-3.5 w-3.5" />,
      run: () => onAction("workspace.create", {}),
    });

    if (snapshot?.focused_workspace_id) {
      const wsId = snapshot.focused_workspace_id;
      out.push({
        id: "cmd:new-tab",
        group: "command",
        title: t("palette.cmdNewTab"),
        shortcut: "Ctrl+Shift+T",
        icon: <Plus className="h-3.5 w-3.5" />,
        run: () => onAction("tab.create", { workspaceId: wsId }),
      });
    }

    if (snapshot?.focused_pane_id) {
      const paneId = snapshot.focused_pane_id;
      out.push(
        {
          id: "cmd:split-right",
          group: "command",
          title: t("palette.cmdSplitRight"),
          shortcut: "Ctrl+Shift+O",
          icon: <Columns2 className="h-3.5 w-3.5" />,
          run: () => onAction("pane.split", { paneId, direction: "right" }),
        },
        {
          id: "cmd:split-down",
          group: "command",
          title: t("palette.cmdSplitDown"),
          shortcut: "Ctrl+Shift+E",
          icon: <Rows2 className="h-3.5 w-3.5" />,
          run: () => onAction("pane.split", { paneId, direction: "down" }),
        },
        {
          id: "cmd:zoom",
          group: "command",
          title: t("palette.cmdZoom"),
          shortcut: "Ctrl+Shift+Z",
          icon: <Maximize2 className="h-3.5 w-3.5" />,
          run: () => onAction("pane.zoom", { paneId }),
        },
      );
    }

    out.push(
      {
        id: "cmd:inspector",
        group: "command",
        title: t("palette.cmdInspector"),
        shortcut: "Ctrl+Shift+G",
        icon: <FolderGit2 className="h-3.5 w-3.5" />,
        run: onToggleInspector,
      },
      {
        id: "cmd:sidebar",
        group: "command",
        title: t("palette.cmdToggleSidebar"),
        shortcut: "Ctrl+Shift+B",
        icon: <PanelLeft className="h-3.5 w-3.5" />,
        run: onToggleSidebar,
      },
      {
        id: "cmd:help",
        group: "command",
        title: t("palette.cmdShortcutsHelp"),
        shortcut: "Ctrl+Shift+?",
        icon: <HelpCircle className="h-3.5 w-3.5" />,
        run: onToggleHelp,
      },
    );

    return out;
  }, [
    snapshot,
    templates,
    t,
    onAction,
    onToggleSidebar,
    onToggleInspector,
    onToggleHelp,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items.slice(0, 40);
    return items
      .filter((item) => {
        const hay =
          `${item.title} ${item.subtitle ?? ""} ${item.group}`.toLowerCase();
        return q.split(/\s+/).every((part) => hay.includes(part));
      })
      .slice(0, 40);
  }, [items, query]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  if (!open) return null;

  const execute = (item: PaletteItem | undefined) => {
    if (!item) return;
    onClose();
    item.run();
  };

  return (
    <ForeignOccluder className="absolute inset-0 z-40 flex items-start justify-center bg-black/50 p-4 pt-12">
      <div
        role="dialog"
        aria-label={t("palette.title")}
        className="flex max-h-[70vh] w-full max-w-lg flex-col border border-border bg-card shadow-lg"
      >
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIdx((i) =>
                  filtered.length ? (i + 1) % filtered.length : 0,
                );
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIdx((i) =>
                  filtered.length
                    ? (i - 1 + filtered.length) % filtered.length
                    : 0,
                );
              } else if (e.key === "Enter") {
                e.preventDefault();
                execute(filtered[activeIdx]);
              }
            }}
            placeholder={t("palette.placeholder")}
            className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label={t("palette.close")}
            className="text-muted-foreground hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto py-1">
          {filtered.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-muted-foreground">
              {t("palette.empty")}
            </div>
          ) : (
            filtered.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => execute(item)}
                className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors ${
                  idx === activeIdx
                    ? "bg-accent text-accent-foreground"
                    : "text-foreground hover:bg-accent/50"
                }`}
              >
                <span className="shrink-0">{item.icon}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">
                    {item.title}
                  </span>
                  {item.subtitle && (
                    <span className="block truncate text-[11px] text-muted-foreground">
                      {item.subtitle}
                    </span>
                  )}
                </span>
                {item.shortcut && (
                  <kbd className="shrink-0 border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                    {item.shortcut}
                  </kbd>
                )}
              </button>
            ))
          )}
        </div>
      </div>
    </ForeignOccluder>
  );
}
