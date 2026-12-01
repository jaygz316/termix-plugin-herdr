import { isTerminalId } from "../shared/herdr.js";
import { findLeafTerminal } from "./hc-tree.js";
import {
  HC_BLOCK_PANE_RE,
  prefixMachineAddress,
  splitMachineAddress,
  stripSynthesizedPanePrefix,
  type HcAppDocValue,
  type HcMachine,
  type HcTerminal,
  type HcViewJson,
} from "./hc-types.js";
import {
  PREAMBLE,
  buildHcRpcScript,
  checkHerdrResult,
  getHcRpcResult,
  hcScriptHead,
  HerdrCommandError,
  parseHcRpcResponses,
  runScript,
  shQuote,
  type SshClientLike,
} from "./remote.js";

const STATE_MARKER = "__TERMIX_HC_STATE__";
const VIEW_MARKER = "__TERMIX_HC_VIEW__";

export interface HcFetchedState {
  docVersion: number;
  docValue: HcAppDocValue;
  view: HcViewJson;
  terminals: HcTerminal[];
  machines: HcMachine[];
}

export interface HcExtraRpc {
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
  ignoreKinds?: string[];
}

export function atomicWriteViewLines(view: HcViewJson): string[] {
  return [
    'app_dir="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"',
    'mkdir -p "$app_dir"',
    'tmp_view="$app_dir/.view.json.tmp.$$"',
    `printf '%s\\n' ${shQuote(JSON.stringify(view))} > "$tmp_view" && mv -f "$tmp_view" "$app_dir/view.json"`,
  ];
}

export async function writeHcViewOnly(
  client: SshClientLike,
  view: HcViewJson,
): Promise<void> {
  const script = [...PREAMBLE, ...atomicWriteViewLines(view), ""].join("\n");
  const res = await runScript(client, script);
  checkHerdrResult(res);
}

export async function fetchHcDocAndView(
  client: SshClientLike,
  binary: string,
  session: string,
  machine?: string | null,
): Promise<HcFetchedState> {
  const rpcLines = [
    { id: 2, method: "terminal.list", params: { all: false } },
    {
      id: 3,
      method: "doc.get",
      params: {
        name: "herdr-app",
        ...(machine ? { on: machine } : {}),
      },
    },
  ].map((req) =>
    shQuote(
      JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        method: req.method,
        params: req.params,
      }),
    ),
  );
  const script = [
    ...hcScriptHead(binary, session),
    `printf '%s\\n' ${shQuote(STATE_MARKER)}`,
    `printf '%s\\n' ${rpcLines.join(" ")} | "$H" connect`,
    "rc=$?",
    'if [ "$rc" -ne 0 ]; then exit "$rc"; fi',
    `printf '\\n%s\\n' ${shQuote(VIEW_MARKER)}`,
    'view_file="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/view.json"',
    'if [ -f "$view_file" ]; then cat "$view_file"; fi',
    "",
  ].join("\n");
  const res = await runScript(client, script);
  const [rpcPart, viewPart] = res.stdout.split(`\n${VIEW_MARKER}\n`);
  const responses = parseHcRpcResponses({
    ...res,
    stdout: rpcPart ?? "",
  });

  const listRes = getHcRpcResult<{
    terminals?: HcTerminal[];
    machines?: HcMachine[];
  }>(responses, 2);
  const docRes = getHcRpcResult<{
    version?: number;
    value?: HcAppDocValue | null;
  }>(responses, 3);

  let view: HcViewJson = {};
  if (viewPart && viewPart.trim().startsWith("{")) {
    try {
      view = JSON.parse(viewPart.trim()) as HcViewJson;
    } catch {
      view = {};
    }
  }

  return {
    docVersion: typeof docRes?.version === "number" ? docRes.version : 0,
    docValue:
      docRes?.value && typeof docRes.value === "object"
        ? docRes.value
        : { spaces: [] },
    view,
    terminals: Array.isArray(listRes?.terminals) ? listRes.terminals : [],
    machines: Array.isArray(listRes?.machines) ? listRes.machines : [],
  };
}

export async function saveHcDocAndView(
  client: SshClientLike,
  binary: string,
  session: string,
  options: {
    machine?: string | null;
    docVersion: number;
    docValue: HcAppDocValue;
    view?: HcViewJson;
    extraRpc?: HcExtraRpc[];
  },
): Promise<void> {
  const rpcCalls: HcExtraRpc[] = [
    ...(options.extraRpc ?? []),
    {
      id: "doc_set",
      method: "doc.set",
      params: {
        name: "herdr-app",
        ...(options.machine ? { on: options.machine } : {}),
        version: options.docVersion,
        value: options.docValue,
      },
    },
  ];
  const extraAfter = options.view
    ? atomicWriteViewLines(options.view)
    : undefined;
  const script = buildHcRpcScript(
    binary,
    session,
    rpcCalls.map(({ id, method, params }) => ({ id, method, params })),
    extraAfter,
  );
  const res = await runScript(client, script);
  const responses = parseHcRpcResponses(res);
  for (const call of rpcCalls) {
    getHcRpcResult(responses, call.id, { ignoreKinds: call.ignoreKinds });
  }
}

/**
 * Reads `doc.get` + `view.json`, runs `mutator`, and writes `doc.set` +
 * `view.json`. Retries once automatically on a `doc.set` version conflict.
 */
export async function mutateHcDoc<T>(
  client: SshClientLike,
  binary: string,
  session: string,
  machine: string | null | undefined,
  mutator: (state: HcFetchedState) => {
    docValue?: HcAppDocValue;
    view?: HcViewJson;
    extraRpc?: HcExtraRpc[];
    result: T;
  },
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const state = await fetchHcDocAndView(client, binary, session, machine);
    const out = mutator(state);
    try {
      if (out.docValue !== undefined) {
        await saveHcDocAndView(client, binary, session, {
          machine,
          docVersion: state.docVersion,
          docValue: out.docValue,
          view: out.view,
          extraRpc: out.extraRpc,
        });
      } else if (out.view !== undefined) {
        await writeHcViewOnly(client, out.view);
      }
      return out.result;
    } catch (err) {
      if (
        attempt === 0 &&
        err instanceof HerdrCommandError &&
        err.herdrCode === "conflict"
      ) {
        continue;
      }
      throw err;
    }
  }
  throw new HerdrCommandError(
    "Document update conflicted",
    "HERDR_ERROR",
    "conflict",
  );
}

export async function fetchRemoteHcDocs(
  client: SshClientLike,
  binary: string,
  session: string,
  machines: string[],
): Promise<Record<string, HcAppDocValue | null>> {
  if (machines.length === 0) return {};
  const requests = machines.map((m, i) => ({
    id: `m_${i}`,
    method: "doc.get",
    params: { name: "herdr-app", on: m },
  }));
  const script = buildHcRpcScript(binary, session, requests);
  const res = await runScript(client, script);
  const responses = parseHcRpcResponses(res);
  const out: Record<string, HcAppDocValue | null> = {};
  machines.forEach((m, i) => {
    const docRes = getHcRpcResult<{ value?: HcAppDocValue | null }>(
      responses,
      `m_${i}`,
      { ignoreKinds: ["unavailable", "machine_unknown", "not_found"] },
    );
    out[m] =
      docRes?.value && typeof docRes.value === "object" ? docRes.value : null;
  });
  return out;
}

export interface HerdrAppDoOutcome {
  handled: boolean;
  paneId?: string;
  terminalId?: string;
}

/**
 * Runs a command in the live `herdr-app` desktop window when one is open on
 * the default session. Returns `{ handled: false }` only when no window is
 * running (exit 3 or 127); throws `HerdrCommandError` if a running window
 * rejects the command.
 */
export async function tryHerdrAppDo(
  client: SshClientLike,
  session: string,
  command: string,
  args?: Record<string, unknown>,
): Promise<HerdrAppDoOutcome> {
  // Desktop herdr-app attaches to the default session unless started manually
  // with HC_SESSION; avoid mutating the wrong session when overridden.
  if (session) return { handled: false };

  const argv = [
    "do",
    command,
    ...(args && Object.keys(args).length > 0 ? [JSON.stringify(args)] : []),
  ];
  const script = [
    ...PREAMBLE,
    "command -v herdr-app >/dev/null 2>&1 || exit 127",
    "herdr-app status >/dev/null 2>&1 || exit 3",
    `exec herdr-app ${argv.map(shQuote).join(" ")}`,
    "",
  ].join("\n");
  const res = await runScript(client, script);
  if (res.code === 3 || res.code === 127) {
    return { handled: false };
  }
  if (res.code !== 0) {
    checkHerdrResult(res);
  }
  const trimmed = res.stdout.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        pane?: unknown;
        terminal?: unknown;
      };
      return {
        handled: true,
        ...(typeof parsed.pane === "string" ? { paneId: parsed.pane } : {}),
        ...(typeof parsed.terminal === "string"
          ? { terminalId: parsed.terminal }
          : {}),
      };
    } catch {
      // Ignore non-JSON output.
    }
  }
  return { handled: true };
}

/**
 * Resolves a plugin `paneId` (`p<hex>`, `<machine>/p<hex>`, `tb...:p0`,
 * `pane-<name>`, or terminal address `t7` / `<machine>/t4`) to its `hc`
 * terminal address.
 */
export async function resolveHcPaneTerminal(
  client: SshClientLike,
  binary: string,
  session: string,
  paneId: string,
): Promise<string> {
  const { machine, localId } = splitMachineAddress(paneId);
  if (!HC_BLOCK_PANE_RE.test(paneId) && !localId.includes(":p")) {
    const candidate = prefixMachineAddress(
      machine,
      stripSynthesizedPanePrefix(localId),
    );
    if (isTerminalId(candidate)) return candidate;
  }

  const { docValue } = await fetchHcDocAndView(
    client,
    binary,
    session,
    machine,
  );
  for (const space of docValue.spaces ?? []) {
    for (const tab of space.tabs ?? []) {
      const term = findLeafTerminal(tab.root, localId, `${tab.id}:p0`);
      if (term) return prefixMachineAddress(machine, term);
    }
  }
  throw new HerdrCommandError(
    `Could not resolve terminal for pane ${paneId}`,
    "HERDR_ERROR",
    "pane_not_found",
  );
}
