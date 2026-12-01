import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Input, useConfirm } from "@termix-ssh/plugin-sdk/ui";
import { Plus, RefreshCw, Server, Trash2 } from "lucide-react";
import type { HerdrMachineInfo } from "../shared/herdr";
import type { ActionName } from "./api";

export interface MachineManagerProps {
  machines: HerdrMachineInfo[];
  busy: boolean;
  onAction: (action: ActionName, params?: Record<string, unknown>) => void;
}

export function MachineManager({
  machines,
  busy,
  onAction,
}: MachineManagerProps): React.ReactElement {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [via, setVia] = useState("");

  const submitAdd = (e: React.FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    const tgt = target.trim();
    if (!n || !tgt) return;
    onAction("machine.add", {
      name: n,
      target: tgt,
      ...(via.trim() ? { via: via.trim() } : {}),
    });
    setName("");
    setTarget("");
    setVia("");
    setAdding(false);
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
          {t("machines.heading")}
        </span>
        <Button
          variant="ghost"
          size="xs"
          onClick={() => setAdding((v) => !v)}
          disabled={busy}
        >
          <Plus className="h-3 w-3" />
          {t("machines.add")}
        </Button>
      </div>

      {adding && (
        <form
          onSubmit={submitAdd}
          className="space-y-1.5 border border-border bg-background/60 p-2"
        >
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("machines.namePlaceholder")}
            className="h-7 text-xs"
            required
          />
          <Input
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            placeholder={t("machines.targetPlaceholder")}
            className="h-7 text-xs"
            required
          />
          <Input
            value={via}
            onChange={(e) => setVia(e.target.value)}
            placeholder={t("machines.viaPlaceholder")}
            className="h-7 text-xs"
          />
          <div className="flex justify-end gap-1">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setAdding(false)}
            >
              {t("machines.cancel")}
            </Button>
            <Button
              type="submit"
              size="xs"
              disabled={busy || !name.trim() || !target.trim()}
            >
              {t("machines.save")}
            </Button>
          </div>
        </form>
      )}

      {machines.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t("machines.empty")}</p>
      ) : (
        <div className="space-y-1">
          {machines.map((m) => {
            const connected = m.state === "connected";
            return (
              <div
                key={m.name}
                className="flex flex-col gap-1 border border-border/70 bg-background/40 px-2 py-1.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        connected ? "bg-emerald-500" : "bg-amber-500"
                      }`}
                    />
                    <Server className="h-3 w-3 shrink-0 text-muted-foreground" />
                    <span className="truncate font-medium">{m.name}</span>
                    {m.version && (
                      <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                        v{m.version}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      disabled={busy}
                      title={t("machines.newSpace")}
                      onClick={() =>
                        onAction("workspace.create", { machine: m.name })
                      }
                    >
                      <Plus className="h-3 w-3" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      disabled={busy}
                      title={t("machines.reconnect")}
                      onClick={() =>
                        onAction("machine.connect", { name: m.name })
                      }
                    >
                      <RefreshCw className="h-3 w-3" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      disabled={busy}
                      title={t("machines.remove")}
                      onClick={async () => {
                        const ok = await confirm({
                          title: t("machines.removeConfirmTitle", {
                            name: m.name,
                          }),
                          description: t("machines.removeConfirmBody"),
                          confirmText: t("machines.remove"),
                          destructive: true,
                        });
                        if (ok) {
                          onAction("machine.remove", { name: m.name });
                        }
                      }}
                    >
                      <Trash2 className="h-3 w-3 text-destructive" />
                    </Button>
                  </div>
                </div>
                {(m.target || m.why) && (
                  <div className="truncate font-mono text-[10px] text-muted-foreground">
                    {m.target}
                    {m.why ? ` · ${m.why}` : ""}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
