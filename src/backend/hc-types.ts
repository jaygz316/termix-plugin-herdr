import { randomBytes } from "node:crypto";

export interface HcTerminalStatus {
  id?: string;
  state?: string;
  app?: string | null;
  msg?: string | null;
  why?: string | null;
}

export interface HcTerminalForeground {
  pid?: number;
  name?: string;
  argv?: string[];
  cwd?: string;
}

export interface HcTerminal {
  id?: string;
  address: string;
  name?: string | null;
  argv?: string[];
  cwd?: string | null;
  state?: string;
  title?: string | null;
  parent?: string | null;
  keep?: boolean;
  reported?: boolean;
  turn?: number;
  status?: HcTerminalStatus | null;
  foreground?: HcTerminalForeground | null;
  labels?: Record<string, string>;
}

export interface HcMachine {
  name: string;
  target?: string;
  id?: string;
  host?: string;
  version?: string | null;
  state?: string;
  why?: string | null;
  temporary?: boolean;
}

export interface HcAppLayoutNode {
  id?: string;
  type?: "row" | "column" | "leaf" | "split" | string;
  size?: { weight?: number; px?: number };
  content?: { terminal?: string; mod?: string };
  terminalId?: string;
  terminal?: string;
  label?: string;
  direction?: "right" | "down";
  ratio?: number;
  children?: HcAppLayoutNode[];
  first?: HcAppLayoutNode;
  second?: HcAppLayoutNode;
}

export interface HcAppTab {
  id: string;
  name?: string;
  root?: HcAppLayoutNode;
}

export interface HcAppSpace {
  id: string;
  name?: string;
  folder?: string;
  tabs?: HcAppTab[];
}

export interface HcAppDocValue {
  spaces?: HcAppSpace[];
  [key: string]: unknown;
}

export interface HcTabView {
  focused?: string | null;
  zoomed?: string | null;
  settled?: number | null;
  [key: string]: unknown;
}

export interface HcAttentionEntry {
  word?: string;
  seen?: boolean;
  [key: string]: unknown;
}

export interface HcViewJson {
  active?: string | null;
  spaces?: Record<string, string>;
  tabs?: Record<string, HcTabView>;
  attention?: Record<string, HcAttentionEntry>;
  [key: string]: unknown;
}

export const HC_BLOCK_PANE_RE = /^(?:[A-Za-z0-9_.-]+\/)?p[0-9a-f]{8,64}$/;
export const HC_REAL_SPACE_RE = /^(?:[A-Za-z0-9_.-]+\/)?sp[0-9a-f]{8,64}$/;
export const HC_REAL_TAB_RE = /^(?:[A-Za-z0-9_.-]+\/)?tb[0-9a-f]{8,64}$/;

export function randomHexId(prefix: string): string {
  return `${prefix}${randomBytes(16).toString("hex")}`;
}

export function splitMachineAddress(address: string): {
  machine: string | null;
  localId: string;
} {
  const slash = address.indexOf("/");
  if (slash <= 0) return { machine: null, localId: address };
  return {
    machine: address.slice(0, slash),
    localId: address.slice(slash + 1),
  };
}

export function prefixMachineAddress(
  machine: string | null | undefined,
  localId: string,
): string {
  if (!machine) return localId;
  if (localId.startsWith(`${machine}/`)) return localId;
  return `${machine}/${localId}`;
}

export function stripSynthesizedPanePrefix(localPaneId: string): string {
  return localPaneId.startsWith("pane-")
    ? localPaneId.slice("pane-".length)
    : localPaneId;
}

/** Maps an AgentKind to the launch argv `herdr-app` uses. */
export function agentArgvForKind(kind: string): string[] {
  if (kind === "codex") return ["codex", "--no-daemon"];
  if (kind === "cursor") return ["cursor-agent"];
  return [kind];
}
