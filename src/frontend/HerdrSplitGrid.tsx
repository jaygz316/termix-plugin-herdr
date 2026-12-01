import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type ComponentType,
} from "react";
import { useTranslation, type TabProps } from "@termix-ssh/plugin-sdk/frontend";
import { cn, useConfirm } from "@termix-ssh/plugin-sdk/ui";
import { X } from "lucide-react";
import type { AgentStatus, HerdrLayout, HerdrPane } from "../shared/herdr";
import { herdrLaunchCommand } from "./host-settings";
import type { RunAction } from "./Navigator";

/** What the SSH Terminal plugin's "terminal.view" hands back. */
export interface TerminalHandleLike {
  sendInput: (data: string) => void;
  subscribeOutput: (listener: (data: string) => void) => () => void;
  focus: () => void;
  getApplicationCursorKeysMode: () => boolean;
}

function makeInstanceId(): string {
  return typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function paneDisplayName(pane: HerdrPane | undefined): string {
  if (!pane) return "shell";
  if (pane.label) return pane.label;
  if (pane.agent) return pane.agent;
  if (pane.terminal_title_stripped) return pane.terminal_title_stripped;
  const cwd = pane.foreground_cwd ?? pane.cwd;
  return cwd ? (cwd.split("/").filter(Boolean).pop() ?? cwd) : "shell";
}

function PaneStatusDot({ status }: { status: AgentStatus }) {
  if (status === "blocked") {
    return <span className="size-1.5 shrink-0 rounded-full bg-amber-400" />;
  }
  if (status === "error") {
    return <span className="size-1.5 shrink-0 rounded-full bg-red-400" />;
  }
  if (status === "working") {
    return (
      <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-amber-400" />
    );
  }
  if (status === "done") {
    return <span className="size-1.5 shrink-0 rounded-full bg-emerald-400" />;
  }
  return null;
}

interface HerdrSplitGridProps {
  TerminalView: ComponentType<Record<string, unknown>>;
  host: NonNullable<TabProps["host"]>;
  sessionOverride: string | undefined;
  isVisible: boolean;
  touchDevice: boolean;
  reattachNonce: number;
  layout: HerdrLayout;
  panes: HerdrPane[];
  focusedPaneId: string | null;
  run: RunAction;
  onFocusedHandleChange: (handle: TerminalHandleLike | null) => void;
}

/**
 * Renders an `hc` tab's split layout tree as live side-by-side / stacked
 * `TerminalView` panes positioned from `layout.panes` rects.
 */
export function HerdrSplitGrid({
  TerminalView,
  host,
  sessionOverride,
  isVisible,
  touchDevice,
  reattachNonce,
  layout,
  panes,
  focusedPaneId,
  run,
  onFocusedHandleChange,
}: HerdrSplitGridProps) {
  const { t } = useTranslation();
  const confirm = useConfirm();

  const paneById = useMemo(
    () => new Map(panes.map((p) => [p.pane_id, p])),
    [panes],
  );
  const handlesRef = useRef(new Map<string, TerminalHandleLike>());
  const instanceIdsRef = useRef(new Map<string, string>());
  const hostConfigsRef = useRef(
    new Map<
      string,
      NonNullable<TabProps["host"]> & {
        port: unknown;
        sshPort: unknown;
        instanceId: string;
      }
    >(),
  );
  const handleCallbacksRef = useRef(
    new Map<string, (value: TerminalHandleLike | null) => void>(),
  );
  const focusedPaneIdRef = useRef(focusedPaneId);
  focusedPaneIdRef.current = focusedPaneId;

  const port = host.sshPort ?? host.port;

  // Reset cached host configs when the host or port changes.
  const hostIdentity = `${host.id}:${String(port)}`;
  const prevHostIdentityRef = useRef(hostIdentity);
  if (prevHostIdentityRef.current !== hostIdentity) {
    prevHostIdentityRef.current = hostIdentity;
    hostConfigsRef.current.clear();
  }

  const getHostConfig = useCallback(
    (terminalId: string) => {
      const key = `${reattachNonce}:${terminalId}`;
      let cfg = hostConfigsRef.current.get(key);
      if (!cfg) {
        let id = instanceIdsRef.current.get(key);
        if (!id) {
          id = makeInstanceId();
          instanceIdsRef.current.set(key, id);
        }
        cfg = {
          ...host,
          port,
          sshPort: port,
          instanceId: id,
        };
        hostConfigsRef.current.set(key, cfg);
      }
      return cfg;
    },
    [host, port, reattachNonce],
  );

  // Report the currently focused pane's handle whenever focus moves.
  useEffect(() => {
    const active = focusedPaneId
      ? (handlesRef.current.get(focusedPaneId) ?? null)
      : null;
    onFocusedHandleChange(active);
  }, [focusedPaneId, onFocusedHandleChange]);

  // Clear handle on unmount.
  useEffect(() => {
    return () => {
      onFocusedHandleChange(null);
    };
  }, [onFocusedHandleChange]);

  const setPaneHandle = useCallback(
    (paneId: string, value: TerminalHandleLike | null) => {
      if (value) {
        handlesRef.current.set(paneId, value);
      } else {
        handlesRef.current.delete(paneId);
      }
      if (focusedPaneIdRef.current === paneId) {
        onFocusedHandleChange(value);
      }
    },
    [onFocusedHandleChange],
  );

  const getHandleRef = useCallback(
    (paneId: string) => {
      let cb = handleCallbacksRef.current.get(paneId);
      if (!cb) {
        cb = (value: TerminalHandleLike | null) => setPaneHandle(paneId, value);
        handleCallbacksRef.current.set(paneId, cb);
      }
      return cb;
    },
    [setPaneHandle],
  );

  const confirmClosePane = useCallback(
    async (pane: HerdrPane) => {
      const ok = await confirm({
        title: t("navigator.confirm.pane.close", {
          name: paneDisplayName(pane),
        }),
        description: t("navigator.confirm.description"),
        confirmLabel: t("navigator.close"),
        destructive: true,
      });
      if (ok) {
        await run("pane.close", { paneId: pane.pane_id });
      }
    },
    [confirm, run, t],
  );

  const { area } = layout;
  const safeW = Math.max(1, area.width);
  const safeH = Math.max(1, area.height);

  return (
    <div
      className="relative h-full w-full overflow-hidden"
      data-testid="herdr-split-grid"
    >
      {layout.panes.map(({ pane_id, rect }) => {
        const pane = paneById.get(pane_id);
        const terminalId = pane?.terminal_id;
        if (!pane || !terminalId) return null;

        const isFocused = pane_id === focusedPaneId;
        const launch = herdrLaunchCommand(host, sessionOverride, {
          runtime: "hc",
          terminalId,
        });
        if (!launch) return null;

        const hostConfig = getHostConfig(terminalId);
        const label = paneDisplayName(pane);

        return (
          <div
            key={`${reattachNonce}:${terminalId}`}
            data-testid={`herdr-split-pane-${pane_id}`}
            data-focused={isFocused ? "true" : "false"}
            onMouseDown={() => {
              if (!isFocused) {
                void run("pane.focus", { paneId: pane_id });
                handlesRef.current.get(pane_id)?.focus();
              }
            }}
            style={{
              left: `${((rect.x - area.x) / safeW) * 100}%`,
              top: `${((rect.y - area.y) / safeH) * 100}%`,
              width: `${(rect.width / safeW) * 100}%`,
              height: `${(rect.height / safeH) * 100}%`,
            }}
            className={cn(
              "absolute flex flex-col overflow-hidden border bg-background",
              isFocused ? "border-accent-brand/70 z-10" : "border-border",
            )}
          >
            <div
              className={cn(
                "flex h-6 shrink-0 items-center justify-between gap-1 border-b px-2 text-[11px] select-none",
                isFocused
                  ? "border-accent-brand/30 bg-accent-brand/10 text-foreground font-medium"
                  : "border-border/60 bg-muted/30 text-muted-foreground",
              )}
            >
              <button
                type="button"
                onClick={() => {
                  if (!isFocused) {
                    void run("pane.focus", { paneId: pane_id });
                  }
                  handlesRef.current.get(pane_id)?.focus();
                }}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                <span className="truncate">{label}</span>
                <PaneStatusDot status={pane.agent_status} />
              </button>
              <button
                type="button"
                title={`${t("navigator.closePane")} (${label})`}
                aria-label={`${t("navigator.closePane")} ${label}`}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  void confirmClosePane(pane);
                }}
                className="rounded p-0.5 text-muted-foreground hover:bg-destructive/20 hover:text-destructive"
              >
                <X className="size-3" />
              </button>
            </div>
            <div className="relative min-h-0 flex-1 overflow-hidden">
              <TerminalView
                handleRef={getHandleRef(pane_id)}
                hostConfig={hostConfig}
                isVisible={isVisible}
                title={host.name}
                showTitle={false}
                splitScreen={true}
                executeCommand={launch}
                disableAutoFocus={touchDevice || !isFocused}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}
