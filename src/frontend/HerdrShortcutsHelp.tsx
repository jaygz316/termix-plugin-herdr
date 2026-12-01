import React, { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { ForeignOccluder } from "@termix-ssh/plugin-sdk/frontend";
import { Keyboard, X } from "lucide-react";

export interface HerdrShortcutsHelpProps {
  open: boolean;
  onClose: () => void;
}

const SHORTCUT_ROWS: Array<{ keys: string; labelKey: string }> = [
  { keys: "Ctrl+Shift+K / P", labelKey: "shortcuts.palette" },
  { keys: "Ctrl+Shift+B", labelKey: "shortcuts.toggleSidebar" },
  { keys: "Ctrl+Shift+G", labelKey: "shortcuts.toggleInspector" },
  { keys: "Ctrl+Shift+I", labelKey: "shortcuts.toggleNavigator" },
  { keys: "Ctrl+Shift+N", labelKey: "shortcuts.newSpace" },
  { keys: "Ctrl+Shift+T", labelKey: "shortcuts.newTab" },
  { keys: "Ctrl+Shift+O", labelKey: "shortcuts.splitRight" },
  { keys: "Ctrl+Shift+E", labelKey: "shortcuts.splitDown" },
  { keys: "Ctrl+Shift+Z", labelKey: "shortcuts.zoomPane" },
  { keys: "Alt+1 .. Alt+9", labelKey: "shortcuts.selectSpace" },
  { keys: "Alt+[ / Alt+]", labelKey: "shortcuts.cycleTabs" },
  { keys: "Alt+Up / Alt+Down", labelKey: "shortcuts.cycleAgents" },
  { keys: "Ctrl+Shift+?", labelKey: "shortcuts.help" },
];

export function HerdrShortcutsHelp({
  open,
  onClose,
}: HerdrShortcutsHelpProps): React.ReactElement | null {
  const { t } = useTranslation();

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <ForeignOccluder className="absolute inset-0 z-40 flex items-center justify-center bg-black/50 p-4">
      <div
        role="dialog"
        aria-label={t("shortcuts.title")}
        className="flex max-h-[75vh] w-full max-w-md flex-col border border-border bg-card shadow-lg"
      >
        <div className="flex items-center justify-between border-b border-border px-3 py-2">
          <div className="flex items-center gap-1.5 text-xs font-medium">
            <Keyboard className="h-3.5 w-3.5 text-primary" />
            <span>{t("shortcuts.title")}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("shortcuts.close")}
            className="text-muted-foreground hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-border/60 px-3 py-1">
          {SHORTCUT_ROWS.map((row) => (
            <div
              key={row.labelKey}
              className="flex items-center justify-between gap-3 py-1.5 text-xs"
            >
              <span className="text-foreground">{t(row.labelKey)}</span>
              <kbd className="shrink-0 border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                {row.keys}
              </kbd>
            </div>
          ))}
        </div>
      </div>
    </ForeignOccluder>
  );
}
