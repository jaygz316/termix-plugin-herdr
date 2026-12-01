import { afterEach, describe, expect, it } from "vitest";
import { shouldUseHcForAction } from "../../src/backend/hc-actions.js";
import { parseStateOutput } from "../../src/backend/hc-snapshot.js";
import {
  fakeSshClient,
  startServer,
  type Reply,
  type TestServer,
} from "./helpers.js";

let server: TestServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

function buildHcStateDump(options: {
  terminals: unknown[];
  docVersion?: number;
  docValue: unknown;
  view?: unknown;
}): string {
  const rpcLines = [
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { version: "0.1.19", protocol: 2, machines: [] },
    }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      result: { terminals: options.terminals },
    }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      result: {
        version: options.docVersion ?? 4,
        value: options.docValue,
      },
    }),
  ].join("\n");
  const viewStr = options.view ? JSON.stringify(options.view) : "";
  return `__TERMIX_HC_STATE__\n${rpcLines}\n__TERMIX_HC_VIEW__\n${viewStr}\n`;
}

describe("shouldUseHcForAction", () => {
  it("keeps legacy w1:p1 pane.interrupt on legacy herdr while routing hc IDs to hc", () => {
    expect(
      shouldUseHcForAction(
        "herdr",
        "pane.interrupt",
        { paneId: "w1:p1" },
        "auto",
      ),
    ).toBe(false);
    expect(
      shouldUseHcForAction(
        "herdr",
        "pane.interrupt",
        { paneId: "pf7b33a07abda79c075e93c65579ee5ee" },
        "auto",
      ),
    ).toBe(true);
    expect(
      shouldUseHcForAction(
        "herdr",
        "pane.interrupt",
        { paneId: "ucloud/t4" },
        "auto",
      ),
    ).toBe(true);
    expect(
      shouldUseHcForAction(
        "herdr",
        "pane.close",
        { paneId: "pf7b33a07abda79c075e93c65579ee5ee" },
        "legacy",
      ),
    ).toBe(false);
    expect(shouldUseHcForAction("herdr", "workspace.create", {}, "hc")).toBe(
      true,
    );
  });
});

describe("hc pane.close and headless layout mutations", () => {
  it("invokes herdr-app do pane.close with { pane } (no unknown confirmed arg) and returns surviving terminal_id", async () => {
    let closed = false;
    const ssh = fakeSshClient((script): Reply => {
      if (script.includes("'do' 'pane.close'")) {
        expect(script).toContain('\'{"pane":"p11111111"}\'');
        expect(script).not.toContain("confirmed");
        closed = true;
        return { code: 0, out: '{"ok":true}\n' };
      }
      if (script.includes("__TERMIX_HC_STATE__")) {
        return {
          code: 0,
          out: buildHcStateDump({
            terminals: closed
              ? [{ address: "t2", state: "live" }]
              : [
                  { address: "t1", state: "live" },
                  { address: "t2", state: "live" },
                ],
            docValue: {
              spaces: [
                {
                  id: "sp11111111",
                  name: "app",
                  tabs: [
                    {
                      id: "tb11111111",
                      name: "main",
                      root: closed
                        ? { id: "p22222222", type: "terminal", terminal: "t2" }
                        : {
                            type: "row",
                            children: [
                              {
                                id: "p11111111",
                                type: "terminal",
                                terminal: "t1",
                              },
                              {
                                id: "p22222222",
                                type: "terminal",
                                terminal: "t2",
                              },
                            ],
                          },
                    },
                  ],
                },
              ],
            },
            view: {
              active: "sp11111111",
              spaces: { sp11111111: "tb11111111" },
              tabs: {
                tb11111111: {
                  focused: closed ? "p22222222" : "p11111111",
                },
              },
            },
          }),
        };
      }
      return { code: 0, out: "" };
    });

    server = await startServer({
      sshClient: ssh.client,
      hostSettings: { runtimeMode: "hc" },
    });
    const res = await server.request("POST", "/hosts/7/actions", {
      action: "pane.close",
      params: { paneId: "p11111111" },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      result: { pane_id: "p11111111", terminal_id: "t2" },
    });
  });

  it("invokes herdr-app do pane.split with { pane, direction } and returns the new pane and terminal", async () => {
    const ssh = fakeSshClient((script): Reply => {
      if (script.includes("'do' 'pane.split'")) {
        expect(script).toContain(
          '\'{"pane":"p11111111","direction":"right"}\'',
        );
        expect(script).not.toContain("folder");
        return {
          code: 0,
          out: '{"pane":"p33333333","terminal":"t3"}\n',
        };
      }
      return { code: 0, out: "" };
    });

    server = await startServer({
      sshClient: ssh.client,
      hostSettings: { runtimeMode: "hc" },
    });
    const res = await server.request("POST", "/hosts/7/actions", {
      action: "pane.split",
      params: { paneId: "p11111111", direction: "right" },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      result: { pane_id: "p33333333", direction: "right", terminal_id: "t3" },
    });
  });

  it("propagates herdr-app do exit-1 errors as 422 instead of swallowing them", async () => {
    const ssh = fakeSshClient((script): Reply => {
      if (script.includes("'do' 'pane.close'")) {
        return {
          code: 1,
          err: '{"error":"pane not found"}\n',
        };
      }
      return { code: 0, out: "" };
    });

    server = await startServer({
      sshClient: ssh.client,
      hostSettings: { runtimeMode: "hc" },
    });
    const res = await server.request("POST", "/hosts/7/actions", {
      action: "pane.close",
      params: { paneId: "p99999999" },
    });
    expect(res.status).toBe(422);
    expect(res.body.error).toContain("pane not found");
  });

  it("falls back to headless doc.set + terminal.kill when herdr-app exits 3, unwrapping split containers", async () => {
    let savedDocRpc = "";
    const ssh = fakeSshClient((script): Reply => {
      if (script.includes("'do' 'pane.close'")) {
        return { code: 3, err: "herdr-app is not running\n" };
      }
      if (script.includes("__TERMIX_HC_STATE__")) {
        return {
          code: 0,
          out: buildHcStateDump({
            terminals: [
              { address: "t1", state: "live" },
              { address: "t2", state: "live" },
            ],
            docVersion: 7,
            docValue: {
              spaces: [
                {
                  id: "sp11111111",
                  name: "app",
                  tabs: [
                    {
                      id: "tb11111111",
                      name: "main",
                      root: {
                        type: "row",
                        children: [
                          {
                            id: "p11111111",
                            type: "terminal",
                            terminal: "t1",
                            size: 50,
                          },
                          {
                            id: "p22222222",
                            type: "terminal",
                            terminal: "t2",
                            size: 50,
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
            view: {
              active: "sp11111111",
              spaces: { sp11111111: "tb11111111" },
              tabs: {
                tb11111111: { focused: "p11111111", zoomed: "p11111111" },
              },
            },
          }),
        };
      }
      if (script.includes('"method":"doc.set"')) {
        savedDocRpc = script;
        return {
          code: 0,
          out: [
            JSON.stringify({
              jsonrpc: "2.0",
              id: "doc_set",
              result: { version: 8 },
            }),
            JSON.stringify({
              jsonrpc: "2.0",
              id: "kill_pane",
              result: {},
            }),
          ].join("\n"),
        };
      }
      return { code: 0, out: "" };
    });

    server = await startServer({
      sshClient: ssh.client,
      hostSettings: { runtimeMode: "hc" },
    });
    const res = await server.request("POST", "/hosts/7/actions", {
      action: "pane.close",
      params: { paneId: "p11111111" },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      result: { pane_id: "p11111111", terminal_id: "t2" },
    });
    expect(savedDocRpc).toContain('"version":7');
    expect(savedDocRpc).toContain('"terminal":"t1"');
    expect(savedDocRpc).toContain('"method":"terminal.kill"');
    // Unwrapped split children to a single surviving leaf inside the tab root
    expect(savedDocRpc).toContain(
      '"children":[{"id":"p22222222","type":"terminal","terminal":"t2"}]',
    );
  });

  it("removes empty tab and empty space when closing the last pane in a space, and retries on conflict", async () => {
    let attempts = 0;
    let finalSaveScript = "";
    const ssh = fakeSshClient((script): Reply => {
      if (script.includes("'do' 'pane.close'")) {
        return { code: 3, err: "no window\n" };
      }
      if (script.includes("__TERMIX_HC_STATE__")) {
        return {
          code: 0,
          out: buildHcStateDump({
            terminals: [
              { address: "t1", state: "live" },
              { address: "t9", state: "live" },
            ],
            docVersion: attempts === 0 ? 2 : 3,
            docValue: {
              spaces: [
                {
                  id: "sp11111111",
                  name: "temp",
                  tabs: [
                    {
                      id: "tb11111111",
                      name: "only",
                      root: {
                        id: "p11111111",
                        type: "terminal",
                        terminal: "t1",
                      },
                    },
                  ],
                },
                {
                  id: "sp22222222",
                  name: "keep",
                  tabs: [
                    {
                      id: "tb22222222",
                      name: "main",
                      root: {
                        id: "p99999999",
                        type: "terminal",
                        terminal: "t9",
                      },
                    },
                  ],
                },
              ],
            },
            view: { active: "sp11111111" },
          }),
        };
      }
      if (script.includes('"method":"doc.set"')) {
        attempts += 1;
        if (attempts === 1) {
          return {
            code: 0,
            out: JSON.stringify({
              jsonrpc: "2.0",
              id: "doc_set",
              error: {
                code: -32000,
                message: "version mismatch",
                data: { kind: "conflict" },
              },
            }),
          };
        }
        finalSaveScript = script;
        return {
          code: 0,
          out: [
            JSON.stringify({
              jsonrpc: "2.0",
              id: "doc_set",
              result: { version: 4 },
            }),
            JSON.stringify({
              jsonrpc: "2.0",
              id: "kill_pane",
              result: {},
            }),
          ].join("\n"),
        };
      }
      return { code: 0, out: "" };
    });

    server = await startServer({
      sshClient: ssh.client,
      hostSettings: { runtimeMode: "hc" },
    });
    const res = await server.request("POST", "/hosts/7/actions", {
      action: "pane.close",
      params: { paneId: "p11111111" },
    });
    expect(res.status).toBe(200);
    expect(attempts).toBe(2);
    expect(res.body).toEqual({
      result: { pane_id: "p11111111", terminal_id: "t9" },
    });
    expect(finalSaveScript).not.toContain("sp11111111");
    expect(finalSaveScript).toContain('"active":"sp22222222"');
  });

  it("handles remote machine <machine>/<pane> headless close via on: machine", async () => {
    let remoteSaveScript = "";
    const ssh = fakeSshClient((script): Reply => {
      if (script.includes("'do' 'pane.close'")) {
        return { code: 3, err: "no window\n" };
      }
      if (script.includes("__TERMIX_HC_STATE__")) {
        expect(script).toContain('"on":"ucloud"');
        return {
          code: 0,
          out: buildHcStateDump({
            terminals: [{ address: "ucloud/t4", state: "live" }],
            docVersion: 1,
            docValue: {
              spaces: [
                {
                  id: "sp88888888",
                  name: "remote-work",
                  tabs: [
                    {
                      id: "tb88888888",
                      name: "main",
                      root: {
                        id: "p88888888",
                        type: "terminal",
                        terminal: "t4",
                      },
                    },
                  ],
                },
              ],
            },
          }),
        };
      }
      if (script.includes('"method":"doc.set"')) {
        remoteSaveScript = script;
        return {
          code: 0,
          out: [
            JSON.stringify({
              jsonrpc: "2.0",
              id: "doc_set",
              result: { version: 2 },
            }),
            JSON.stringify({
              jsonrpc: "2.0",
              id: "kill_pane",
              result: {},
            }),
          ].join("\n"),
        };
      }
      return { code: 0, out: "" };
    });

    server = await startServer({
      sshClient: ssh.client,
      hostSettings: { runtimeMode: "hc" },
    });
    const res = await server.request("POST", "/hosts/7/actions", {
      action: "pane.close",
      params: { paneId: "ucloud/p88888888" },
    });
    expect(res.status).toBe(200);
    expect(remoteSaveScript).toContain('"on":"ucloud"');
    expect(remoteSaveScript).toContain('"terminal":"ucloud/t4"');
  });

  it("sends literal key tokens without Enter on pane.sendText and clears herdr.label with empty string on pane.rename", async () => {
    const scripts: string[] = [];
    const ssh = fakeSshClient((script): Reply => {
      scripts.push(script);
      if (script.includes("__TERMIX_HC_STATE__")) {
        return {
          code: 0,
          out: buildHcStateDump({
            terminals: [{ address: "t1", state: "live" }],
            docValue: {
              spaces: [
                {
                  id: "sp11111111",
                  name: "app",
                  tabs: [
                    {
                      id: "tb11111111",
                      name: "main",
                      root: {
                        id: "p11111111",
                        type: "terminal",
                        terminal: "t1",
                      },
                    },
                  ],
                },
              ],
            },
          }),
        };
      }
      if (
        script.includes('"method":"terminal.keys"') ||
        script.includes('"method":"terminal.label"')
      ) {
        return {
          code: 0,
          out: JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
        };
      }
      return { code: 0, out: "" };
    });

    server = await startServer({
      sshClient: ssh.client,
      hostSettings: { runtimeMode: "hc" },
    });

    const textRes = await server.request("POST", "/hosts/7/actions", {
      action: "pane.sendText",
      params: { paneId: "p11111111", text: "a b" },
    });
    expect(textRes.status).toBe(200);
    const keysScript = scripts.find((s) =>
      s.includes('"method":"terminal.keys"'),
    )!;
    expect(keysScript).toContain('"keys":["a","space","b"]');
    expect(keysScript).not.toContain('"enter"');

    const renameRes = await server.request("POST", "/hosts/7/actions", {
      action: "pane.rename",
      params: { paneId: "p11111111", clear: true },
    });
    expect(renameRes.status).toBe(200);
    const labelScript = scripts.find((s) =>
      s.includes('"method":"terminal.label"'),
    )!;
    expect(labelScript).toContain('"labels":{"herdr.label":""}');
  });
});

describe("parseStateOutput hc snapshot edge cases", () => {
  it("prunes dead terminal leaves, reads herdr.label, downgrades seen done agents, and wraps short terminal names", () => {
    const raw = buildHcStateDump({
      terminals: [
        {
          address: "t1",
          state: "exited",
          exit_code: 0,
        },
        {
          address: "t2",
          state: "live",
          status: {
            app: "claude",
            state: "done",
          },
          labels: {
            "herdr.label": "Auth Worker",
          },
        },
        {
          address: "bad",
          state: "live",
          cwd: "/tmp",
        },
      ],
      docValue: {
        spaces: [
          {
            id: "sp11111111",
            name: "app",
            tabs: [
              {
                id: "tb11111111",
                name: "main",
                root: {
                  type: "row",
                  children: [
                    { id: "p11111111", type: "terminal", terminal: "t1" },
                    { id: "p22222222", type: "terminal", terminal: "t2" },
                  ],
                },
              },
            ],
          },
        ],
      },
      view: {
        active: "sp11111111",
        tabs: {
          tb11111111: {
            focused: "p11111111",
            zoomed: "p11111111",
          },
        },
        attention: {
          t2: { word: "done", seen: true },
        },
      },
    });

    const snapshot = parseStateOutput({
      stdout: raw,
      stderr: "",
      code: 0,
    })!;
    const appPanes = snapshot.panes.filter(
      (p) => p.workspace_id === "sp11111111",
    );
    expect(appPanes).toHaveLength(1);
    expect(appPanes[0]).toMatchObject({
      pane_id: "p22222222",
      terminal_id: "t2",
      label: "Auth Worker",
      agent_status: "idle",
      focused: true,
    });
    const appLayout = snapshot.layouts.find((l) => l.tab_id === "tb11111111")!;
    expect(appLayout.zoomed).toBe(false);

    const standalone = snapshot.panes.find((p) => p.terminal_id === "bad")!;
    expect(standalone.pane_id).toBe("pane-bad");
  });
});
