import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react";
import {
  useDocsUrl,
  usePluginApi,
  usePluginComponent,
  useSettings,
  useToast,
  useTranslation,
  type TabProps,
} from "@termix-ssh/plugin-sdk/frontend";
import {
  EmptyState,
  ForeignOccluder,
  ListBadge,
  ListRowAction,
  PanelShell,
  useConfirm,
  useIsMobile,
} from "@termix-ssh/plugin-sdk/ui";
import {
  Bot,
  Keyboard,
  ListTree,
  MousePointerClick,
  RotateCw,
  TerminalSquare,
} from "lucide-react";
import type {
  AgentStatus,
  HerdrRuntime,
  HerdrSessionInfo,
  HerdrSnapshot,
  HerdrState,
} from "../shared/herdr";
import {
  apiErrorMessage,
  apiHerdrCode,
  herdrApi,
  type ActionName,
} from "./api";
import {
  herdrLaunchCommand,
  herdrRuntimeMode,
  herdrSessionName,
} from "./host-settings";
import {
  HerdrAppSidebar,
  type AgentSortMode,
  type SidebarMode,
} from "./HerdrAppSidebar";
import { HerdrAppStatusBar, HerdrAppTabBar } from "./HerdrAppTabBar";
import { HerdrSplitGrid, type TerminalHandleLike } from "./HerdrSplitGrid";
import { KeyBar, type KeyBarActions } from "./KeyBar";
import { Navigator } from "./Navigator";
import {
  MouseModeTracker,
  prefixBytes,
  readTerminalGrid,
} from "./terminal-input";
import { TouchMouseLayer } from "./TouchMouseLayer";

const POLL_OPEN_MS = 2500;
const POLL_CLOSED_MS = 8000;
const DEFAULT_NAVIGATOR_WIDTH = 320;
const MIN_NAVIGATOR_WIDTH = 240;
const MAX_NAVIGATOR_WIDTH = 560;
const NAVIGATOR_WIDTH_KEY = "termix.herdr.navigatorWidth";

function coarsePointer(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  );
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (typeof ref === "function") ref(value);
  else if (ref && typeof ref === "object") {
    (ref as { current: T | null }).current = value;
  }
}

type HerdrFailure = Extract<HerdrState, { available: false }>;

/** The failure in a state, if it is one. */
function failureOf(state: HerdrState | null): HerdrFailure | null {
  return state && !state.available ? (state as HerdrFailure) : null;
}

function newInstanceId(): string {
  return typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function resolveFocusTerminalId(
  snapshot: HerdrSnapshot | null,
  action: ActionName,
  params?: Record<string, unknown>,
): string | null {
  if (!snapshot) return null;
  if (action === "pane.focus") {
    const paneId = typeof params?.paneId === "string" ? params.paneId : "";
    const pane =
      snapshot.panes.find((p) => p.pane_id === paneId) ??
      snapshot.agents.find((a) => a.pane_id === paneId);
    return pane?.terminal_id ?? null;
  }
  if (action === "tab.focus") {
    const tabId = typeof params?.tabId === "string" ? params.tabId : "";
    const layout = snapshot.layouts.find((l) => l.tab_id === tabId);
    const pane =
      snapshot.panes.find((p) => p.pane_id === layout?.focused_pane_id) ??
      snapshot.panes.find((p) => p.tab_id === tabId);
    return pane?.terminal_id ?? null;
  }
  if (action === "workspace.focus") {
    const wsId =
      typeof params?.workspaceId === "string" ? params.workspaceId : "";
    const ws = snapshot.workspaces.find((w) => w.workspace_id === wsId);
    const pane =
      snapshot.panes.find((p) => p.tab_id === ws?.active_tab_id && p.focused) ??
      snapshot.panes.find((p) => p.workspace_id === wsId);
    return pane?.terminal_id ?? null;
  }
  return null;
}

/**
 * herdr on one host: the real herdr TUI in Termix's own SSH terminal, with a
 * touch layer that speaks mouse to it, a key bar, and a navigator driven by
 * herdr's API.
 */
export function HerdrTab({ tab, host, isVisible, handleRef }: TabProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const confirm = useConfirm();
  const isMobile = useIsMobile();
  const docs = useDocsUrl();
  const pluginApi = usePluginApi();
  const TerminalView = usePluginComponent("terminal.view");
  const { values: userSettings } = useSettings("user");

  const hostId = Number(host?.id);
  const configuredRuntimeMode = herdrRuntimeMode(host);
  const [sessionOverride, setSessionOverride] = useState<string | undefined>(
    undefined,
  );
  const [sessions, setSessions] = useState<HerdrSessionInfo[]>([]);
  const [runtime, setRuntime] = useState<HerdrRuntime | undefined>(() =>
    configuredRuntimeMode === "hc"
      ? "hc"
      : configuredRuntimeMode === "legacy"
        ? "legacy"
        : undefined,
  );
  const [attachedTerminalId, setAttachedTerminalId] = useState<string | null>(
    null,
  );
  const runtimeRef = useRef<HerdrRuntime | undefined>(undefined);
  const attachedTerminalRef = useRef<string | null>(null);
  runtimeRef.current = runtime;
  attachedTerminalRef.current = attachedTerminalId;

  const configuredSession = herdrSessionName(host);
  const activeSession =
    sessionOverride !== undefined
      ? sessionOverride || "default"
      : configuredSession || "default";

  const api = useMemo(
    () => herdrApi(pluginApi, hostId, sessionOverride),
    [pluginApi, hostId, sessionOverride],
  );
  const launch = herdrLaunchCommand(host, sessionOverride, {
    runtime,
    terminalId: attachedTerminalId,
  });

  const touchSetting = String(userSettings.touchMouse ?? "auto");
  const keyBarSetting = String(userSettings.showKeyBar ?? "auto");
  const notifySetting = String(userSettings.agentNotifications ?? "all");
  const sidebarSetting = String(
    userSettings.sidebarLayout ?? "expanded",
  ) as SidebarMode;
  const agentSortSetting = String(
    userSettings.agentSort ?? "priority",
  ) as AgentSortMode;
  const longPressMs = Number(userSettings.longPressMs ?? 450) || 450;
  const prefix = prefixBytes(userSettings.prefixKey);
  const touchDevice = coarsePointer();

  const [sidebarMode, setSidebarMode] = useState<SidebarMode>(
    sidebarSetting === "rail" || sidebarSetting === "hidden"
      ? sidebarSetting
      : "expanded",
  );
  const [agentSort, setAgentSort] = useState<AgentSortMode>(
    agentSortSetting === "grouped" ? "grouped" : "priority",
  );
  useEffect(() => {
    setSidebarMode(
      sidebarSetting === "rail" || sidebarSetting === "hidden"
        ? sidebarSetting
        : "expanded",
    );
  }, [sidebarSetting]);
  useEffect(() => {
    setAgentSort(agentSortSetting === "grouped" ? "grouped" : "priority");
  }, [agentSortSetting]);

  const [touchOn, setTouchOn] = useState(
    touchSetting === "on" || (touchSetting === "auto" && touchDevice),
  );
  const [keyBarOn, setKeyBarOn] = useState(
    keyBarSetting === "always" ||
      (keyBarSetting === "auto" && (touchDevice || isMobile)),
  );
  // Follow the settings once they load or change.
  useEffect(() => {
    setTouchOn(
      touchSetting === "on" || (touchSetting === "auto" && touchDevice),
    );
  }, [touchSetting, touchDevice]);
  useEffect(() => {
    setKeyBarOn(
      keyBarSetting === "always" ||
        (keyBarSetting === "auto" && (touchDevice || isMobile)),
    );
  }, [keyBarSetting, touchDevice, isMobile]);

  const [navigatorOpen, setNavigatorOpen] = useState(false);
  const [navigatorWidth, setNavigatorWidth] = useState<number>(() => {
    try {
      const raw =
        typeof window !== "undefined"
          ? window.localStorage.getItem(NAVIGATOR_WIDTH_KEY)
          : null;
      const num = raw ? Number(raw) : DEFAULT_NAVIGATOR_WIDTH;
      return Number.isFinite(num)
        ? Math.min(MAX_NAVIGATOR_WIDTH, Math.max(MIN_NAVIGATOR_WIDTH, num))
        : DEFAULT_NAVIGATOR_WIDTH;
    } catch {
      return DEFAULT_NAVIGATOR_WIDTH;
    }
  });
  useEffect(() => {
    try {
      if (typeof window !== "undefined") {
        window.localStorage.setItem(
          NAVIGATOR_WIDTH_KEY,
          String(navigatorWidth),
        );
      }
    } catch {
      // Ignore storage errors.
    }
  }, [navigatorWidth]);

  const navResizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    return () => {
      navResizeCleanupRef.current?.();
    };
  }, []);

  const startNavigatorResize = useCallback(
    (event: React.MouseEvent) => {
      event.preventDefault();
      navResizeCleanupRef.current?.();
      const startX = event.clientX;
      const startW = navigatorWidth;
      const onMove = (moveEvent: MouseEvent) => {
        const next = startW - (moveEvent.clientX - startX);
        setNavigatorWidth(
          Math.min(MAX_NAVIGATOR_WIDTH, Math.max(MIN_NAVIGATOR_WIDTH, next)),
        );
      };
      const cleanup = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", cleanup);
        if (navResizeCleanupRef.current === cleanup) {
          navResizeCleanupRef.current = null;
        }
      };
      navResizeCleanupRef.current = cleanup;
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", cleanup);
    },
    [navigatorWidth],
  );
  const [state, setState] = useState<HerdrState | null>(null);
  const terminalMountedRef = useRef(false);
  terminalMountedRef.current = state !== null;
  const lastSnapFocusedTermRef = useRef<string | null>(null);
  const pendingAttachedTermRef = useRef<string | null>(null);
  const snapshotRef = useRef<HerdrSnapshot | null>(null);
  const prevAgentStatusRef = useRef<Map<string, AgentStatus> | null>(null);
  snapshotRef.current =
    state && state.available
      ? (state as Extract<HerdrState, { available: true }>).snapshot
      : null;

  useEffect(() => {
    prevAgentStatusRef.current = null;
  }, [hostId, sessionOverride]);

  // The embedded terminal, its handle and whether herdr asked for the mouse.
  const [instanceId, setInstanceId] = useState(
    () => (tab.instanceId as string | undefined) ?? newInstanceId(),
  );
  const [reattachNonce, setReattachNonce] = useState(0);
  const [handle, setHandle] = useState<TerminalHandleLike | null>(null);
  // A restored tab reattaches to a session where herdr already turned the
  // mouse on, and that output is not sent again.
  const tracker = useMemo(
    () => new MouseModeTracker(Boolean(tab.restoredSessionId)),
    // A new terminal session starts a fresh tracker.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [instanceId],
  );
  const [mouseWanted, setMouseWanted] = useState(tracker.enabled);
  const terminalRef = useRef<HTMLDivElement>(null);

  const setTerminalHandle = useCallback(
    (value: TerminalHandleLike | null) => {
      setHandle(value);
      assignRef(handleRef, value);
    },
    [handleRef],
  );

  const showSplitGridRef = useRef(false);
  const splitTermIdsRef = useRef(new Set<string>());

  const switchHcTerminal = useCallback(
    (nextTerm: string | null, isExplicit = false) => {
      pendingAttachedTermRef.current = isExplicit ? nextTerm : null;
      attachedTerminalRef.current = nextTerm;
      setAttachedTerminalId(nextTerm);
      if (
        showSplitGridRef.current &&
        nextTerm &&
        splitTermIdsRef.current.has(nextTerm)
      ) {
        return;
      }
      if (terminalMountedRef.current) {
        setTerminalHandle(null);
        setMouseWanted(false);
        setInstanceId(newInstanceId());
      }
    },
    [setTerminalHandle],
  );

  const [, setMouseModeTick] = useState(0);

  useEffect(() => {
    setMouseWanted(tracker.enabled);
    if (!handle) return;
    return handle.subscribeOutput((data) => {
      if (tracker.feed(data)) {
        setMouseWanted(tracker.enabled);
        setMouseModeTick((n) => n + 1);
      }
    });
  }, [handle, tracker]);

  // The terminal gets a connect config, not `host`: it then reads the shell's
  // own record for the host, which carries its font, theme and toolbar
  // settings. Ours only carries this plugin's.
  const terminalHostConfig = useMemo(() => {
    if (!host) return null;
    const port = host.sshPort ?? host.port;
    return { ...host, port, sshPort: port, instanceId };
  }, [host, instanceId]);

  const notifySettingRef = useRef(notifySetting);
  notifySettingRef.current = notifySetting;

  const refresh = useCallback(async () => {
    if (!Number.isFinite(hostId)) return;
    try {
      const nextState = await api.state();
      if (nextState.available) {
        if (nextState.snapshot.runtime === "hc") {
          const liveTermIds = new Set<string>();
          for (const pane of nextState.snapshot.panes) {
            if (pane.terminal_id) liveTermIds.add(pane.terminal_id);
          }
          for (const agent of nextState.snapshot.agents) {
            if (agent.terminal_id) liveTermIds.add(agent.terminal_id);
          }
          const snapTerm = nextState.snapshot.focused_terminal_id ?? null;
          const wasHc = runtimeRef.current === "hc";
          if (!wasHc) {
            runtimeRef.current = "hc";
            setRuntime("hc");
          }
          const curTerm = attachedTerminalRef.current;
          if (curTerm && liveTermIds.has(curTerm)) {
            if (pendingAttachedTermRef.current === curTerm) {
              pendingAttachedTermRef.current = null;
            }
          }
          const curTermDead = Boolean(
            curTerm &&
            curTerm !== pendingAttachedTermRef.current &&
            !liveTermIds.has(curTerm),
          );
          const serverFocusMoved = Boolean(
            snapTerm &&
            snapTerm !== lastSnapFocusedTermRef.current &&
            snapTerm !== curTerm,
          );
          if (
            !wasHc ||
            (!curTerm && snapTerm) ||
            curTermDead ||
            serverFocusMoved
          ) {
            switchHcTerminal(snapTerm);
          }
          lastSnapFocusedTermRef.current = snapTerm;
        } else if (runtimeRef.current !== "legacy") {
          runtimeRef.current = "legacy";
          setRuntime("legacy");
        }
        const prev = prevAgentStatusRef.current;
        const nextMap = new Map<string, AgentStatus>();
        for (const agent of nextState.snapshot.agents) {
          nextMap.set(agent.pane_id, agent.agent_status);
          if (prev && notifySettingRef.current !== "off") {
            const oldStatus = prev.get(agent.pane_id);
            const name = agent.label || agent.agent || agent.pane_id;
            if (oldStatus && oldStatus !== agent.agent_status) {
              const workspace =
                nextState.snapshot.workspaces.find(
                  (ws) => ws.workspace_id === agent.workspace_id,
                )?.label || agent.workspace_id;
              if (agent.agent_status === "blocked") {
                toast.warning(
                  t("notifications.agentBlocked", { name, workspace }),
                );
              } else if (agent.agent_status === "error") {
                toast.error(t("notifications.agentError", { name, workspace }));
              } else if (
                agent.agent_status === "done" &&
                (oldStatus === "working" || oldStatus === "blocked") &&
                notifySettingRef.current === "all"
              ) {
                toast.success(
                  t("notifications.agentDone", { name, workspace }),
                );
              }
            }
          }
        }
        prevAgentStatusRef.current = nextMap;
      }
      setState(nextState);
    } catch (err) {
      setState({
        available: false,
        code: "HERDR_ERROR",
        error: apiErrorMessage(err),
      });
    }
  }, [api, hostId, switchHcTerminal, t, toast]);

  useEffect(() => {
    if (
      !(navigatorOpen || runtime === "hc") ||
      !isVisible ||
      !Number.isFinite(hostId)
    ) {
      return;
    }
    let cancelled = false;
    void api
      .sessions()
      .then((res) => {
        if (!cancelled && Array.isArray(res?.sessions)) {
          setSessions(res.sessions);
        }
      })
      .catch(() => {
        // Ignore when sessions cannot be queried yet.
      });
    return () => {
      cancelled = true;
    };
  }, [navigatorOpen, runtime, isVisible, hostId, api]);

  // Poll while visible: often with the navigator open, slowly otherwise so
  // the header can still flag agents that need you.
  useEffect(() => {
    if (!isVisible || !Number.isFinite(hostId)) return;
    let stopped = false;
    let timer: number | undefined;
    const tick = async () => {
      if (document.visibilityState === "visible") await refresh();
      if (!stopped) {
        timer = window.setTimeout(
          tick,
          navigatorOpen || runtimeRef.current === "hc"
            ? POLL_OPEN_MS
            : POLL_CLOSED_MS,
        );
      }
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [isVisible, hostId, navigatorOpen, refresh]);

  const run = useCallback(
    async (action: ActionName, params?: Record<string, unknown>) => {
      try {
        const predictedTerm =
          runtimeRef.current === "hc"
            ? resolveFocusTerminalId(snapshotRef.current, action, params)
            : null;
        const response = (await api.action(action, params)) as
          | { terminal_id?: unknown; result?: { terminal_id?: unknown } }
          | undefined;
        const returnedTerm =
          typeof response?.terminal_id === "string"
            ? response.terminal_id
            : typeof response?.result?.terminal_id === "string"
              ? response.result.terminal_id
              : null;
        const nextTerm = returnedTerm ?? predictedTerm;
        if (
          runtimeRef.current === "hc" &&
          nextTerm &&
          nextTerm !== attachedTerminalRef.current
        ) {
          switchHcTerminal(nextTerm, true);
        }
        await refresh();
        return true;
      } catch (err) {
        if (
          action === "workspace.close" &&
          !params?.group &&
          apiHerdrCode(err) === "workspace_group_close_required"
        ) {
          const wsId =
            typeof params?.workspaceId === "string" ? params.workspaceId : "";
          const wsName =
            snapshotRef.current?.workspaces.find(
              (ws) => ws.workspace_id === wsId,
            )?.label || wsId;
          const ok = await confirm({
            title: t("navigator.confirm.workspaceGroupClose", { name: wsName }),
            description: t("navigator.confirm.description"),
            confirmLabel: t("navigator.close"),
            destructive: true,
          });
          if (ok) {
            try {
              const retryRes = (await api.action("workspace.close", {
                ...params,
                group: true,
              })) as
                | { terminal_id?: unknown; result?: { terminal_id?: unknown } }
                | undefined;
              const retryTerm =
                typeof retryRes?.terminal_id === "string"
                  ? retryRes.terminal_id
                  : typeof retryRes?.result?.terminal_id === "string"
                    ? retryRes.result.terminal_id
                    : null;
              if (
                runtimeRef.current === "hc" &&
                retryTerm &&
                retryTerm !== attachedTerminalRef.current
              ) {
                switchHcTerminal(retryTerm, true);
              }
              await refresh();
              return true;
            } catch (retryErr) {
              toast.error(apiErrorMessage(retryErr));
              return false;
            }
          }
          return false;
        }
        toast.error(apiErrorMessage(err));
        return false;
      }
    },
    [api, confirm, refresh, switchHcTerminal, t, toast],
  );

  const selectSession = useCallback(
    (nextSession: string) => {
      const normalized = nextSession === "default" ? "" : nextSession;
      if ((sessionOverride ?? configuredSession ?? "") === normalized) return;
      const initialMode: HerdrRuntime | undefined =
        configuredRuntimeMode === "hc"
          ? "hc"
          : configuredRuntimeMode === "legacy"
            ? "legacy"
            : undefined;
      setSessionOverride(normalized);
      runtimeRef.current = initialMode;
      setRuntime(initialMode);
      attachedTerminalRef.current = null;
      setAttachedTerminalId(null);
      lastSnapFocusedTermRef.current = null;
      pendingAttachedTermRef.current = null;
      setState(null);
      setTerminalHandle(null);
      setMouseWanted(false);
      setInstanceId(newInstanceId());
      setReattachNonce((n) => n + 1);
    },
    [
      sessionOverride,
      configuredSession,
      configuredRuntimeMode,
      setTerminalHandle,
    ],
  );

  /** The current snapshot, fetching one when there is none yet. */
  const currentSnapshot = useCallback(async () => {
    if (snapshotRef.current) return snapshotRef.current;
    await refresh();
    return snapshotRef.current;
  }, [refresh]);

  const keyBarActions = useMemo<KeyBarActions>(() => {
    const withPane = (fn: (paneId: string) => void) => async () => {
      const snapshot = await currentSnapshot();
      const paneId =
        snapshot?.focused_pane_id ?? snapshot?.panes[0]?.pane_id ?? null;
      if (paneId) fn(paneId);
    };
    const stepTab = (step: number) => async () => {
      const snapshot = await currentSnapshot();
      if (!snapshot) return;
      const wsId =
        snapshot.focused_workspace_id ?? snapshot.workspaces[0]?.workspace_id;
      const tabs = snapshot.tabs
        .filter((entry) => entry.workspace_id === wsId)
        .sort((a, b) => a.number - b.number);
      if (tabs.length < 2) return;
      const index = Math.max(
        0,
        tabs.findIndex((entry) => entry.tab_id === snapshot.focused_tab_id),
      );
      const next = tabs[(index + step + tabs.length) % tabs.length];
      void run("tab.focus", { tabId: next.tab_id });
    };
    return {
      newTab: async () => {
        const snapshot = await currentSnapshot();
        const wsId =
          snapshot?.focused_workspace_id ??
          snapshot?.workspaces[0]?.workspace_id;
        if (wsId) {
          void run("tab.create", { workspaceId: wsId });
        }
      },
      previousTab: stepTab(-1),
      nextTab: stepTab(1),
      splitRight: withPane(
        (paneId) => void run("pane.split", { paneId, direction: "right" }),
      ),
      splitDown: withPane(
        (paneId) => void run("pane.split", { paneId, direction: "down" }),
      ),
      zoom: withPane((paneId) => void run("pane.zoom", { paneId })),
      toggleSpaces: () => {
        if (isMobile) setNavigatorOpen((open) => !open);
        else
          setSidebarMode((cur) => (cur === "expanded" ? "rail" : "expanded"));
      },
      goTo: () => {
        setNavigatorOpen(true);
      },
      toggleSidebar: () => {
        if (isMobile) setNavigatorOpen((open) => !open);
        else
          setSidebarMode((cur) => (cur === "hidden" ? "expanded" : "hidden"));
      },
    };
  }, [currentSnapshot, isMobile, run]);

  const send = useCallback((data: string) => handle?.sendInput(data), [handle]);
  const readGrid = useCallback(
    () => (terminalRef.current ? readTerminalGrid(terminalRef.current) : null),
    [],
  );

  if (!host || !Number.isFinite(hostId)) {
    return <EmptyState icon={Bot} title={t("tab.noHost")} />;
  }
  if (!TerminalView) {
    return (
      <EmptyState
        icon={TerminalSquare}
        title={t("tab.needsTerminal")}
        hint={t("tab.needsTerminalHint")}
      />
    );
  }
  if (!launch || !terminalHostConfig) {
    return (
      <EmptyState
        icon={Bot}
        title={t("tab.badSettings")}
        hint={t("tab.badSettingsHint")}
      />
    );
  }

  const snapshot = snapshotRef.current;
  const failure = failureOf(state);
  const waiting = snapshot?.agents.filter(
    (agent) =>
      agent.agent_status === "blocked" || agent.agent_status === "error",
  ).length;
  const layerActive = touchOn && mouseWanted && Boolean(handle);

  const status = failure
    ? t(`errors.${failure.code}`)
    : snapshot
      ? (snapshot.workspaces.find((ws) => ws.focused)?.label ?? "")
      : t("status.connecting");

  const navigator = (
    <div className="flex h-full flex-col overflow-y-auto">
      {snapshot ? (
        <Navigator
          snapshot={snapshot}
          run={run}
          readPane={api.readPane}
          sessions={sessions}
          activeSession={activeSession}
          onSelectSession={selectSession}
          onCloseNavigator={
            isMobile ? () => setNavigatorOpen(false) : undefined
          }
        />
      ) : (
        <EmptyState
          icon={Bot}
          title={failure ? t(`errors.${failure.code}`) : t("status.connecting")}
          hint={failure?.error}
        />
      )}
    </div>
  );

  const showHcChrome = Boolean(snapshot && snapshot.runtime === "hc");
  const effectiveSidebarMode: SidebarMode =
    navigatorOpen && sidebarMode === "expanded" ? "rail" : sidebarMode;

  const activeWsId =
    snapshot?.focused_workspace_id ??
    snapshot?.workspaces[0]?.workspace_id ??
    null;
  const focusedTab = snapshot
    ? (snapshot.tabs.find(
        (entry) =>
          entry.workspace_id === activeWsId &&
          entry.tab_id === snapshot.focused_tab_id,
      ) ??
      snapshot.tabs.find(
        (entry) => entry.workspace_id === activeWsId && entry.focused,
      ) ??
      snapshot.tabs.find((entry) => entry.workspace_id === activeWsId))
    : undefined;
  const focusedLayout =
    snapshot && focusedTab
      ? snapshot.layouts.find((entry) => entry.tab_id === focusedTab.tab_id)
      : undefined;
  const tabPanes =
    snapshot && focusedTab
      ? snapshot.panes.filter((entry) => entry.tab_id === focusedTab.tab_id)
      : [];
  const focusedPaneId =
    focusedLayout?.focused_pane_id ??
    snapshot?.focused_pane_id ??
    tabPanes.find((entry) => entry.focused)?.pane_id ??
    tabPanes[0]?.pane_id ??
    null;
  const splitPaneCount =
    focusedLayout?.panes.filter((lp) =>
      Boolean(tabPanes.find((p) => p.pane_id === lp.pane_id)?.terminal_id),
    ).length ?? 0;
  const showSplitGrid = Boolean(
    showHcChrome &&
    !isMobile &&
    focusedLayout &&
    !focusedLayout.zoomed &&
    splitPaneCount > 1,
  );
  showSplitGridRef.current = showSplitGrid;
  splitTermIdsRef.current = new Set(
    tabPanes
      .map((p) => p.terminal_id)
      .filter((id): id is string => Boolean(id)),
  );

  return (
    <PanelShell
      icon={<Bot className="size-4" />}
      title={host.name || t("tab.title")}
      status={status}
      docs={docs}
      scroll={false}
      actions={
        <>
          <ListRowAction
            label={t(touchOn ? "toolbar.touchOff" : "toolbar.touchOn")}
            tone={touchOn ? "brand" : "default"}
            aria-pressed={touchOn}
            onClick={() => setTouchOn((on) => !on)}
          >
            <MousePointerClick className="size-4" />
          </ListRowAction>
          <ListRowAction
            label={t(keyBarOn ? "toolbar.keysOff" : "toolbar.keysOn")}
            tone={keyBarOn ? "brand" : "default"}
            aria-pressed={keyBarOn}
            onClick={() => setKeyBarOn((on) => !on)}
          >
            <Keyboard className="size-4" />
          </ListRowAction>
          <ListRowAction
            label={t("toolbar.navigator")}
            tone={navigatorOpen ? "brand" : "default"}
            aria-pressed={navigatorOpen}
            onClick={() => setNavigatorOpen((open) => !open)}
          >
            <span className="relative flex">
              <ListTree className="size-4" />
              {Boolean(waiting) && (
                <span className="absolute -right-2 -top-2">
                  <ListBadge tone="warning">{waiting}</ListBadge>
                </span>
              )}
            </span>
          </ListRowAction>
          <ListRowAction
            label={t("toolbar.reattach")}
            onClick={() => {
              setTerminalHandle(null);
              setMouseWanted(false);
              setInstanceId(newInstanceId());
              setReattachNonce((n) => n + 1);
              void refresh();
            }}
          >
            <RotateCw className="size-4" />
          </ListRowAction>
        </>
      }
    >
      <div className="flex min-h-0 flex-1">
        {showHcChrome && snapshot && !isMobile && (
          <HerdrAppSidebar
            snapshot={snapshot}
            run={run}
            mode={effectiveSidebarMode}
            onModeChange={setSidebarMode}
            agentSort={agentSort}
            onAgentSortChange={setAgentSort}
          />
        )}
        <div className="relative flex min-w-0 flex-1 flex-col">
          {showHcChrome && snapshot && (
            <HerdrAppTabBar
              snapshot={snapshot}
              run={run}
              sidebarMode={isMobile ? "hidden" : effectiveSidebarMode}
              isSplitGridVisible={showSplitGrid}
              onExpandSidebar={() => {
                if (isMobile) setNavigatorOpen(true);
                else setSidebarMode("expanded");
              }}
            />
          )}
          <div
            ref={terminalRef}
            className="relative min-h-0 flex-1 overflow-hidden"
          >
            {state !== null &&
              (showSplitGrid && focusedLayout ? (
                <HerdrSplitGrid
                  TerminalView={TerminalView}
                  host={host}
                  sessionOverride={sessionOverride}
                  isVisible={isVisible}
                  touchDevice={touchDevice}
                  reattachNonce={reattachNonce}
                  layout={focusedLayout}
                  panes={tabPanes}
                  focusedPaneId={focusedPaneId}
                  run={run}
                  onFocusedHandleChange={setTerminalHandle}
                />
              ) : (
                <TerminalView
                  key={instanceId}
                  handleRef={setTerminalHandle}
                  hostConfig={terminalHostConfig}
                  isVisible={isVisible}
                  title={host.name}
                  showTitle={false}
                  splitScreen={false}
                  executeCommand={launch}
                  disableAutoFocus={touchDevice}
                />
              ))}
            {layerActive && (
              <TouchMouseLayer
                readGrid={readGrid}
                send={send}
                longPressMs={longPressMs}
                motionEnabled={tracker.motionEnabled}
                anyEventEnabled={tracker.anyEventEnabled}
              />
            )}
          </div>
          {keyBarOn && (
            <KeyBar
              send={send}
              prefix={prefix}
              runtime={showHcChrome ? "hc" : "legacy"}
              appCursor={() => handle?.getApplicationCursorKeysMode() ?? false}
              showKeyboard={() => handle?.focus()}
              actions={keyBarActions}
            />
          )}
          {showHcChrome && snapshot && (
            <HerdrAppStatusBar
              snapshot={snapshot}
              run={run}
              sessions={sessions}
              activeSession={activeSession}
              onSelectSession={selectSession}
            />
          )}
          {navigatorOpen && isMobile && (
            <ForeignOccluder className="absolute inset-0 z-20 bg-background">
              {navigator}
            </ForeignOccluder>
          )}
        </div>
        {navigatorOpen && !isMobile && (
          <aside
            style={{ width: `${navigatorWidth}px` }}
            className="relative shrink-0 border-l border-border"
          >
            <div
              role="separator"
              aria-orientation="vertical"
              title={t("chrome.resizeNavigator")}
              data-testid="herdr-navigator-resize-handle"
              onMouseDown={startNavigatorResize}
              onDoubleClick={() => setNavigatorWidth(DEFAULT_NAVIGATOR_WIDTH)}
              className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize transition-colors hover:bg-accent-brand/50"
            />
            {navigator}
          </aside>
        )}
      </div>
    </PanelShell>
  );
}
