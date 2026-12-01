import type {
  HerdrFileEntry,
  HerdrFilesResponse,
  HerdrGitChange,
  HerdrGitChangesResponse,
  HerdrTemplateInfo,
} from "../shared/herdr.js";
import {
  PREAMBLE,
  buildHcRpcScript,
  getHcRpcResult,
  parseHcRpcResponses,
  runScript,
  shQuote,
  type SshClientLike,
} from "./remote.js";
import type { HcTarget } from "./hc-actions.js";

const MAX_DIFF_BYTES = 160_000;
const MAX_FILE_BYTES = 200_000;

/**
 * Fetches installed `hc` agent templates via `templates.list` RPC.
 * Returns an empty array if `hc` is unavailable or has no templates.
 */
export async function listHcTemplates(
  client: SshClientLike,
  target: HcTarget,
): Promise<HerdrTemplateInfo[]> {
  const script = buildHcRpcScript(target.binary, target.session, [
    { id: "templates", method: "templates.list", params: {} },
  ]);
  try {
    const res = await runScript(client, script, 10_000);
    const responses = parseHcRpcResponses(res);
    const result = getHcRpcResult<{
      templates?: Array<{
        name?: string;
        description?: string;
        command?: string[];
      }>;
    }>(responses, "templates");
    const raw = Array.isArray(result?.templates) ? result.templates : [];
    return raw
      .filter(
        (t): t is { name: string; description?: string; command?: string[] } =>
          Boolean(t && typeof t.name === "string" && t.name.trim()),
      )
      .map((t) => ({
        name: t.name.trim(),
        ...(t.description ? { description: String(t.description) } : {}),
        ...(Array.isArray(t.command) ? { command: t.command.map(String) } : {}),
      }));
  } catch {
    return [];
  }
}

async function execCommandOnHostOrMachine(
  client: SshClientLike,
  target: HcTarget,
  argv: string[],
  cwd: string,
  machine?: string | null,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (machine) {
    const script = buildHcRpcScript(target.binary, target.session, [
      {
        id: "exec",
        method: "machine.exec",
        params: {
          on: machine,
          argv,
          cwd,
        },
      },
    ]);
    const res = await runScript(client, script, 15_000);
    const responses = parseHcRpcResponses(res);
    const out = getHcRpcResult<{
      exit_code?: number;
      code?: number;
      stdout?: string;
      stderr?: string;
    }>(responses, "exec");
    return {
      exitCode: out?.exit_code ?? out?.code ?? 0,
      stdout: out?.stdout ?? "",
      stderr: out?.stderr ?? "",
    };
  }

  const lines = [
    ...PREAMBLE,
    `cd -- ${shQuote(cwd)} 2>/dev/null || exit 2`,
    argv.map(shQuote).join(" "),
    "",
  ];
  const res = await runScript(client, lines.join("\n"), 15_000);
  return {
    exitCode: res.code ?? 0,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

/** Parses `git status --porcelain=v1 -b` output. */
export function parseGitPorcelain(stdout: string): {
  branch?: string;
  ahead?: number;
  behind?: number;
  changes: HerdrGitChange[];
} {
  let branch: string | undefined;
  let ahead: number | undefined;
  let behind: number | undefined;
  const changes: HerdrGitChange[] = [];

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line) continue;
    if (line.startsWith("## ")) {
      const header = line.slice(3);
      const aheadMatch = header.match(/ahead (\d+)/);
      const behindMatch = header.match(/behind (\d+)/);
      if (aheadMatch) ahead = Number(aheadMatch[1]);
      if (behindMatch) behind = Number(behindMatch[1]);
      const branchPart = header.split("...")[0]?.split(" [")[0]?.trim();
      if (branchPart && !branchPart.startsWith("No commits yet")) {
        branch = branchPart;
      } else if (branchPart?.startsWith("No commits yet on ")) {
        branch = branchPart.slice("No commits yet on ".length).trim();
      }
      continue;
    }
    if (line.length < 4) continue;
    const indexStatus = line[0];
    const workTreeStatus = line[1];
    const rest = line.slice(3);
    const renameParts = rest.split(" -> ");
    if (renameParts.length === 2) {
      changes.push({
        indexStatus,
        workTreeStatus,
        origPath: renameParts[0],
        path: renameParts[1],
      });
    } else {
      changes.push({
        indexStatus,
        workTreeStatus,
        path: rest,
      });
    }
  }
  return { branch, ahead, behind, changes };
}

/**
 * Inspects git status and optional unified diff for a workspace folder
 * (supports both local host and linked remote `hc` machines).
 */
export async function readHostGitChanges(
  client: SshClientLike,
  target: HcTarget,
  options: {
    cwd: string;
    machine?: string | null;
    diffPath?: string | null;
  },
): Promise<HerdrGitChangesResponse> {
  const statusRes = await execCommandOnHostOrMachine(
    client,
    target,
    ["git", "status", "--porcelain=v1", "-b"],
    options.cwd,
    options.machine,
  );
  if (statusRes.exitCode !== 0) {
    return {
      isGitRepo: false,
      cwd: options.cwd,
      changes: [],
    };
  }
  const parsed = parseGitPorcelain(statusRes.stdout);

  let diff: string | undefined;
  let diffPath: string | undefined;
  if (options.diffPath) {
    diffPath = options.diffPath;
    // Try working tree + staged diff vs HEAD; fall back to plain git diff if no HEAD yet.
    let diffRes = await execCommandOnHostOrMachine(
      client,
      target,
      ["git", "diff", "HEAD", "--", options.diffPath],
      options.cwd,
      options.machine,
    );
    if (diffRes.exitCode !== 0) {
      diffRes = await execCommandOnHostOrMachine(
        client,
        target,
        ["git", "diff", "--", options.diffPath],
        options.cwd,
        options.machine,
      );
    }
    // For untracked files, show their contents as added lines.
    if (!diffRes.stdout.trim()) {
      const match = parsed.changes.find((c) => c.path === options.diffPath);
      if (match && match.indexStatus === "?" && match.workTreeStatus === "?") {
        const fileRes = await execCommandOnHostOrMachine(
          client,
          target,
          ["head", "-c", String(MAX_DIFF_BYTES), "--", options.diffPath],
          options.cwd,
          options.machine,
        );
        if (fileRes.exitCode === 0 && fileRes.stdout) {
          diff = [
            `--- /dev/null`,
            `+++ b/${options.diffPath}`,
            ...fileRes.stdout.split("\n").map((l) => `+${l}`),
          ].join("\n");
        }
      }
    } else {
      diff = diffRes.stdout.slice(0, MAX_DIFF_BYTES);
    }
  }

  return {
    isGitRepo: true,
    cwd: options.cwd,
    ...(parsed.branch ? { branch: parsed.branch } : {}),
    ...(parsed.ahead !== undefined ? { ahead: parsed.ahead } : {}),
    ...(parsed.behind !== undefined ? { behind: parsed.behind } : {}),
    changes: parsed.changes,
    ...(diff !== undefined ? { diff, diffPath } : {}),
  };
}

/**
 * Lists directory entries or reads a single text file in `cwd` (works on both
 * local host and linked remote `hc` machines).
 */
export async function readHostFiles(
  client: SshClientLike,
  target: HcTarget,
  options: {
    cwd: string;
    machine?: string | null;
    filePath?: string | null;
  },
): Promise<HerdrFilesResponse> {
  if (options.filePath) {
    const fullPath = options.filePath.startsWith("/")
      ? options.filePath
      : `${options.cwd.replace(/\/+$/, "")}/${options.filePath}`;
    if (options.machine) {
      const script = buildHcRpcScript(target.binary, target.session, [
        {
          id: "read",
          method: "file.read",
          params: {
            on: options.machine,
            path: fullPath,
            offset: 1,
            limit: 400,
          },
        },
      ]);
      const res = await runScript(client, script, 15_000);
      const responses = parseHcRpcResponses(res);
      const out = getHcRpcResult<{
        content?: string;
        text?: string;
        truncated?: boolean;
      }>(responses, "read");
      const content = (out?.content ?? out?.text ?? "").slice(
        0,
        MAX_FILE_BYTES,
      );
      return {
        cwd: options.cwd,
        file: {
          path: fullPath,
          content,
          ...(out?.truncated ? { truncated: true } : {}),
        },
      };
    }

    const res = await execCommandOnHostOrMachine(
      client,
      target,
      ["head", "-c", String(MAX_FILE_BYTES + 1), "--", fullPath],
      options.cwd,
      null,
    );
    const truncated = res.stdout.length > MAX_FILE_BYTES;
    return {
      cwd: options.cwd,
      file: {
        path: fullPath,
        content: truncated ? res.stdout.slice(0, MAX_FILE_BYTES) : res.stdout,
        ...(truncated ? { truncated: true } : {}),
      },
    };
  }

  // List directory entries via `ls -1ap` (portable across Linux & macOS).
  const res = await execCommandOnHostOrMachine(
    client,
    target,
    ["ls", "-1ap"],
    options.cwd,
    options.machine,
  );
  const base = options.cwd.replace(/\/+$/, "");
  const entries: HerdrFileEntry[] = [];
  for (const rawLine of res.stdout.split("\n")) {
    const line = rawLine.replace(/\r$/, "").trim();
    if (
      !line ||
      line === "./" ||
      line === "../" ||
      line === "." ||
      line === ".."
    ) {
      continue;
    }
    const isDir = line.endsWith("/");
    const name = isDir ? line.slice(0, -1) : line;
    entries.push({
      name,
      path: `${base}/${name}`,
      kind: isDir ? "dir" : "file",
    });
  }
  entries.sort((a, b) => {
    if (a.kind === "dir" && b.kind !== "dir") return -1;
    if (a.kind !== "dir" && b.kind === "dir") return 1;
    return a.name.localeCompare(b.name);
  });
  return {
    cwd: options.cwd,
    entries: entries.slice(0, 300),
  };
}
