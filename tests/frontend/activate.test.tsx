import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import {
  checkFrameApp,
  checkFrameViews,
  renderWithApp,
  type RenderedPluginApp,
} from "@termix-ssh/plugin-sdk/testing";
import type { PluginManifest } from "@termix-ssh/plugin-sdk/manifest";
import * as plugin from "../../src/frontend/index";
import manifestJson from "../../manifest.json";
import locales from "../../locales/en.json";

const manifest = manifestJson as unknown as PluginManifest;

let rendered: RenderedPluginApp | null = null;
afterEach(async () => {
  await rendered?.deactivate();
  rendered = null;
});

const host = {
  id: "7",
  name: "box",
  ip: "10.0.0.5",
  port: 22,
  username: "jay",
  enableSsh: true,
  pluginSettings: { herdr: { enableHerdr: true } },
};

const snapshot = {
  version: "0.9.5",
  protocol: 22,
  focused_workspace_id: "w1",
  focused_tab_id: "w1:t1",
  focused_pane_id: "w1:p1",
  workspaces: [
    {
      workspace_id: "w1",
      label: "api",
      number: 1,
      focused: true,
      active_tab_id: "w1:t1",
      agent_status: "blocked",
      pane_count: 1,
      tab_count: 1,
    },
  ],
  tabs: [
    {
      tab_id: "w1:t1",
      workspace_id: "w1",
      label: "main",
      number: 1,
      focused: true,
      agent_status: "blocked",
      pane_count: 1,
    },
  ],
  panes: [
    {
      pane_id: "w1:p1",
      tab_id: "w1:t1",
      workspace_id: "w1",
      focused: true,
      agent: "claude",
      agent_status: "blocked",
    },
  ],
  layouts: [
    {
      tab_id: "w1:t1",
      workspace_id: "w1",
      area: { x: 0, y: 0, width: 80, height: 24 },
      focused_pane_id: "w1:p1",
      zoomed: false,
      panes: [
        {
          pane_id: "w1:p1",
          focused: true,
          rect: { x: 0, y: 0, width: 80, height: 24 },
        },
      ],
    },
  ],
  agents: [
    {
      pane_id: "w1:p1",
      tab_id: "w1:t1",
      workspace_id: "w1",
      focused: true,
      agent: "claude",
      agent_status: "blocked",
    },
  ],
};

/** Stands in for the SSH Terminal plugin's "terminal.view". */
function fakeTerminal() {
  const input: string[] = [];
  const props: Record<string, unknown>[] = [];
  let emit: (data: string) => void = () => {};
  function FakeTerminal(p: Record<string, unknown>) {
    props.push(p);
    useEffect(() => {
      const handle = {
        sendInput: (data: string) => input.push(data),
        subscribeOutput: (listener: (data: string) => void) => {
          emit = listener;
          return () => {};
        },
        focus: () => {},
        getApplicationCursorKeysMode: () => false,
      };
      (p.handleRef as (h: unknown) => void)(handle);
      return () => (p.handleRef as (h: unknown) => void)(null);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <div data-testid="fake-terminal" />;
  }
  return { FakeTerminal, input, props, output: (data: string) => emit(data) };
}

function api(post = vi.fn(async () => ({ data: { result: {} } }))) {
  return {
    get: vi.fn(async () => ({ data: { available: true, snapshot } })),
    post,
    put: vi.fn(),
    delete: vi.fn(),
  } as never;
}

describe("herdr activate", () => {
  it("registers the tab and the host button", async () => {
    rendered = await renderWithApp(plugin, { manifest, locales });
    expect(rendered.registered.tabs()).toEqual(["herdr"]);
    expect(rendered.registered.hostActions()).toEqual([
      expect.objectContaining({ id: "herdr" }),
    ]);
    expect(rendered.registered.slot("terminal.toolbar")).toEqual([]);
  });

  it("offers the host button only where herdr is on and SSH is used", async () => {
    rendered = await renderWithApp(plugin, { manifest, locales });
    const ids = (h: unknown) =>
      rendered!.registered.hostActionsFor(h).map((a) => a.id);
    expect(ids(host)).toContain("herdr");
    expect(ids({ ...host, pluginSettings: {} })).toContain("herdr");
    expect(
      ids({ ...host, pluginSettings: { herdr: { enableHerdr: false } } }),
    ).not.toContain("herdr");
    expect(ids({ ...host, enableSsh: false })).not.toContain("herdr");
  });

  it("explains when the SSH Terminal plugin is missing", async () => {
    rendered = await renderWithApp(plugin, { manifest, locales, api: api() });
    rendered.renderTab("herdr", {
      host,
      isVisible: true,
      tab: { id: "t", type: "herdr", label: "" },
    });
    expect(await screen.findByText(locales.tab.needsTerminal)).toBeTruthy();
  });

  it("launches herdr in the embedded terminal and drives it", async () => {
    const terminal = fakeTerminal();
    const post = vi.fn(async () => ({ data: { result: {} } }));
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: api(post),
    });
    rendered.app.registerComponent(
      "terminal.view",
      terminal.FakeTerminal as never,
    );
    rendered.renderTab("herdr", {
      host: {
        ...host,
        pluginSettings: { herdr: { enableHerdr: true, sessionName: "work" } },
      },
      isVisible: true,
      tab: { id: "t", type: "herdr", label: "" },
    });

    await screen.findByTestId("fake-terminal");
    expect(terminal.props.at(-1)).toMatchObject({
      executeCommand: "herdr --session work",
      hostConfig: expect.objectContaining({ id: "7", port: 22 }),
    });

    // The key bar is off on a desktop until asked for. Its Esc and herdr's
    // picker keys go into the terminal.
    expect(screen.queryByTestId("herdr-key-bar")).toBeNull();
    fireEvent.click(screen.getByLabelText(locales.toolbar.keysOn));
    fireEvent.click(await screen.findByLabelText(locales.keys.esc));
    fireEvent.click(screen.getByLabelText(locales.actions.workspacesHint));
    expect(terminal.input).toEqual(["\x1b", "\x02w"]);

    // Split right asks herdr's API about the focused pane.
    fireEvent.click(screen.getByLabelText(locales.actions.splitRight));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith("/hosts/7/actions", {
        action: "pane.split",
        params: { paneId: "w1:p1", direction: "right" },
      }),
    );
  });

  it("puts the touch layer over the terminal once herdr asks for the mouse", async () => {
    const terminal = fakeTerminal();
    rendered = await renderWithApp(plugin, { manifest, locales, api: api() });
    rendered.app.registerComponent(
      "terminal.view",
      terminal.FakeTerminal as never,
    );
    rendered.renderTab("herdr", {
      host,
      isVisible: true,
      tab: { id: "t", type: "herdr", label: "" },
    });
    await screen.findByTestId("fake-terminal");
    // Turn touch on by hand (jsdom has no coarse pointer).
    fireEvent.click(screen.getByLabelText(locales.toolbar.touchOn));
    expect(screen.queryByTestId("herdr-touch-layer")).toBeNull();
    terminal.output("\x1b[?1000h\x1b[?1006h");
    expect(await screen.findByTestId("herdr-touch-layer")).toBeTruthy();
    terminal.output("\x1b[?1000l");
    await waitFor(() =>
      expect(screen.queryByTestId("herdr-touch-layer")).toBeNull(),
    );
  });

  it("lists workspaces, previews pane output, and drives agents and worktrees in the navigator", async () => {
    const terminal = fakeTerminal();
    const post = vi.fn(async () => ({ data: { result: {} } }));
    const get = vi.fn(async (url: string) => {
      if (url.includes("/panes/")) {
        return { data: { text: "Allow bash tool? [y/n]" } };
      }
      if (url.includes("/sessions")) {
        return {
          data: {
            activeSession: "default",
            sessions: [
              { name: "default", workspace_count: 1, pane_count: 1 },
              { name: "ops", workspace_count: 2, pane_count: 3 },
            ],
          },
        };
      }
      return { data: { available: true, snapshot } };
    });
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: { get, post, put: vi.fn(), delete: vi.fn() } as never,
    });
    rendered.app.registerComponent(
      "terminal.view",
      terminal.FakeTerminal as never,
    );
    rendered.renderTab("herdr", {
      host,
      isVisible: true,
      tab: { id: "t", type: "herdr", label: "" },
    });
    fireEvent.click(await screen.findByLabelText(locales.toolbar.navigator));
    expect(await screen.findByText(locales.navigator.attention)).toBeTruthy();
    expect(screen.getByText("1. api")).toBeTruthy();
    expect(screen.getByTestId("herdr-pane-map")).toBeTruthy();

    // Live output preview shows the focused pane's text.
    await waitFor(() =>
      expect(screen.getByTestId("herdr-pane-output").textContent).toContain(
        "Allow bash tool? [y/n]",
      ),
    );

    // One-tap approval key sends pane.sendKeys to the blocked agent.
    fireEvent.click(screen.getByLabelText("Send y to claude"));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith("/hosts/7/actions", {
        action: "pane.sendKeys",
        params: { paneId: "w1:p1", keys: ["y", "enter"] },
      }),
    );

    // Creating a git worktree sends worktree.create.
    fireEvent.click(screen.getByLabelText(locales.navigator.newWorktree));
    fireEvent.change(
      screen.getByPlaceholderText(locales.navigator.worktreeBranchPlaceholder),
      { target: { value: "feat/auth" } },
    );
    fireEvent.click(screen.getByText(locales.navigator.createWorktree));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith("/hosts/7/actions", {
        action: "worktree.create",
        params: { workspaceId: "w1", branch: "feat/auth" },
      }),
    );

    fireEvent.change(
      screen.getByPlaceholderText(locales.navigator.promptPlaceholder),
      {
        target: { value: "run the tests" },
      },
    );
    fireEvent.click(screen.getByText(locales.navigator.prompt));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith("/hosts/7/actions", {
        action: "agent.prompt",
        params: { paneId: "w1:p1", text: "run the tests" },
      }),
    );
  });

  it("attaches directly to hc terminals when snapshot runtime is hc", async () => {
    const terminal = fakeTerminal();
    const post = vi.fn(async () => ({ data: { result: {} } }));
    const hcSnapshot = {
      version: "0.1.19",
      protocol: 2,
      runtime: "hc",
      focused_workspace_id: "sp903df98277bdbccbfbf63cdea22046d6",
      focused_tab_id: "tb687ff508b103c6e1ee70bb55917be69a",
      focused_pane_id: "pf7b33a07abda79c075e93c65579ee5ee",
      focused_terminal_id: "t5",
      workspaces: [
        {
          workspace_id: "sp903df98277bdbccbfbf63cdea22046d6",
          label: "money",
          number: 1,
          focused: true,
          active_tab_id: "tb687ff508b103c6e1ee70bb55917be69a",
          agent_status: "done",
          pane_count: 1,
          tab_count: 1,
        },
      ],
      tabs: [
        {
          tab_id: "tb687ff508b103c6e1ee70bb55917be69a",
          workspace_id: "sp903df98277bdbccbfbf63cdea22046d6",
          label: "money",
          number: 1,
          focused: true,
          agent_status: "done",
          pane_count: 1,
        },
      ],
      panes: [
        {
          pane_id: "pf7b33a07abda79c075e93c65579ee5ee",
          tab_id: "tb687ff508b103c6e1ee70bb55917be69a",
          workspace_id: "sp903df98277bdbccbfbf63cdea22046d6",
          focused: true,
          agent: "claude",
          agent_status: "done",
          terminal_id: "t5",
          status_msg: "relabeled income",
          pinned: true,
        },
      ],
      layouts: [
        {
          tab_id: "tb687ff508b103c6e1ee70bb55917be69a",
          workspace_id: "sp903df98277bdbccbfbf63cdea22046d6",
          area: { x: 0, y: 0, width: 100, height: 40 },
          focused_pane_id: "pf7b33a07abda79c075e93c65579ee5ee",
          zoomed: false,
          panes: [
            {
              pane_id: "pf7b33a07abda79c075e93c65579ee5ee",
              focused: true,
              rect: { x: 0, y: 0, width: 100, height: 40 },
            },
          ],
        },
      ],
      agents: [
        {
          pane_id: "pf7b33a07abda79c075e93c65579ee5ee",
          tab_id: "tb687ff508b103c6e1ee70bb55917be69a",
          workspace_id: "sp903df98277bdbccbfbf63cdea22046d6",
          focused: true,
          agent: "claude",
          agent_status: "done",
          terminal_id: "t5",
          status_msg: "relabeled income",
          pinned: true,
        },
      ],
    };

    const get = vi.fn(async () => ({
      data: { available: true, snapshot: hcSnapshot },
    }));
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: { get, post, put: vi.fn(), delete: vi.fn() } as never,
    });
    rendered.app.registerComponent(
      "terminal.view",
      terminal.FakeTerminal as never,
    );
    rendered.renderTab("herdr", {
      host,
      isVisible: true,
      tab: { id: "t", type: "herdr", label: "" },
    });

    await waitFor(() =>
      expect(terminal.props.at(-1)).toMatchObject({
        executeCommand: "hc attach t5",
      }),
    );

    // The native herdr-app chrome (left sidebar, top tab bar, bottom status bar)
    // renders automatically around the terminal on hc hosts.
    const sidebar = screen.getByTestId("herdr-app-sidebar");
    expect(sidebar).toBeTruthy();
    expect(screen.getByTestId("herdr-app-tabbar")).toBeTruthy();
    expect(screen.getByTestId("herdr-app-statusbar")).toBeTruthy();
    expect(screen.getByTestId("herdr-sidebar-resize-handle")).toBeTruthy();
    expect(screen.getByTestId("herdr-sidebar-split-handle")).toBeTruthy();

    // Dragging the sidebar resize handle updates its width, and double-click resets it.
    const resizeHandle = screen.getByTestId("herdr-sidebar-resize-handle");
    fireEvent.mouseDown(resizeHandle, { clientX: 240 });
    fireEvent.mouseMove(window, { clientX: 310 });
    fireEvent.mouseUp(window);
    expect(sidebar.getAttribute("style")).toContain("310px");
    fireEvent.doubleClick(resizeHandle);
    expect(sidebar.getAttribute("style")).toContain("240px");

    // Collapsing the sidebar switches to the compact numbered rail.
    fireEvent.click(screen.getByLabelText(locales.toolbar.sidebarCollapse));
    expect(screen.getByTestId("herdr-app-rail")).toBeTruthy();
    fireEvent.click(screen.getByLabelText(locales.toolbar.sidebarExpand));
    expect(screen.getByTestId("herdr-app-sidebar")).toBeTruthy();

    fireEvent.click(await screen.findByLabelText(locales.toolbar.navigator));
    expect(await screen.findByText(/relabeled income/)).toBeTruthy();

    fireEvent.click(screen.getByLabelText(locales.navigator.unpinAgent));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith("/hosts/7/actions", {
        action: "agent.pin",
        params: {
          paneId: "pf7b33a07abda79c075e93c65579ee5ee",
          pinned: false,
        },
      }),
    );

    // On hc hosts, the key bar hides legacy Prefix and routes Spaces to the sidebar
    // instead of sending tmux prefix bytes to the raw PTY.
    fireEvent.click(screen.getByLabelText(locales.toolbar.keysOn));
    await screen.findByTestId("herdr-key-bar");
    expect(screen.queryByLabelText(locales.keys.prefixHint)).toBeNull();
    fireEvent.click(screen.getByLabelText(locales.actions.workspacesHcHint));
    expect(terminal.input).toEqual([]);

    // Single-pane tabs still show the Close Pane button in the pane header bar,
    // confirm with the user, call pane.close, and re-attach TerminalView when a
    // surviving terminal_id is returned.
    post.mockImplementationOnce(async () => ({
      data: {
        result: {
          pane_id: "pf7b33a07abda79c075e93c65579ee5ee",
          terminal_id: "t9",
        },
      },
    }));
    fireEvent.click(screen.getByTestId("herdr-close-focused-pane"));
    fireEvent.click(await screen.findByText(locales.navigator.close));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith("/hosts/7/actions", {
        action: "pane.close",
        params: { paneId: "pf7b33a07abda79c075e93c65579ee5ee" },
      }),
    );
    await waitFor(() =>
      expect(terminal.props.at(-1)).toMatchObject({
        executeCommand: "hc attach t9",
      }),
    );
  });

  it("renders side-by-side split panes in HerdrSplitGrid on hc hosts", async () => {
    const terminal = fakeTerminal();
    const post = vi.fn(async () => ({ data: { result: {} } }));
    const splitSnapshot = {
      version: "0.1.19",
      protocol: 2,
      runtime: "hc",
      focused_workspace_id: "sp11111111",
      focused_tab_id: "tb11111111",
      focused_pane_id: "p11111111",
      focused_terminal_id: "t5",
      workspaces: [
        {
          workspace_id: "sp11111111",
          label: "bound",
          number: 1,
          focused: true,
          active_tab_id: "tb11111111",
          agent_status: "idle",
          pane_count: 2,
          tab_count: 1,
        },
      ],
      tabs: [
        {
          tab_id: "tb11111111",
          workspace_id: "sp11111111",
          label: "bound",
          number: 1,
          focused: true,
          agent_status: "idle",
          pane_count: 2,
        },
      ],
      panes: [
        {
          pane_id: "p11111111",
          tab_id: "tb11111111",
          workspace_id: "sp11111111",
          focused: true,
          label: "left-pane",
          agent_status: "idle",
          terminal_id: "t5",
        },
        {
          pane_id: "p22222222",
          tab_id: "tb11111111",
          workspace_id: "sp11111111",
          focused: false,
          label: "right-pane",
          agent_status: "idle",
          terminal_id: "t6",
        },
      ],
      layouts: [
        {
          tab_id: "tb11111111",
          workspace_id: "sp11111111",
          area: { x: 0, y: 0, width: 100, height: 40 },
          focused_pane_id: "p11111111",
          zoomed: false,
          panes: [
            {
              pane_id: "p11111111",
              focused: true,
              rect: { x: 0, y: 0, width: 50, height: 40 },
            },
            {
              pane_id: "p22222222",
              focused: false,
              rect: { x: 50, y: 0, width: 50, height: 40 },
            },
          ],
        },
      ],
      agents: [],
    };

    const get = vi.fn(async () => ({
      data: { available: true, snapshot: splitSnapshot },
    }));
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: { get, post, put: vi.fn(), delete: vi.fn() } as never,
    });
    rendered.app.registerComponent(
      "terminal.view",
      terminal.FakeTerminal as never,
    );
    rendered.renderTab("herdr", {
      host,
      isVisible: true,
      tab: { id: "t", type: "herdr", label: "" },
    });

    const grid = await screen.findByTestId("herdr-split-grid");
    expect(grid).toBeTruthy();

    const leftPane = screen.getByTestId("herdr-split-pane-p11111111");
    const rightPane = screen.getByTestId("herdr-split-pane-p22222222");
    expect(leftPane.getAttribute("data-focused")).toBe("true");
    expect(rightPane.getAttribute("data-focused")).toBe("false");
    expect(leftPane.getAttribute("style")).toContain("width: 50%");
    expect(rightPane.getAttribute("style")).toContain("left: 50%");

    // Both terminals attach simultaneously.
    const commands = terminal.props.map((p) => p.executeCommand);
    expect(commands).toContain("hc attach t5");
    expect(commands).toContain("hc attach t6");

    // Clicking the unfocused split pane focuses it via pane.focus.
    fireEvent.mouseDown(rightPane);
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith("/hosts/7/actions", {
        action: "pane.focus",
        params: { paneId: "p22222222" },
      }),
    );

    // Closing the right split pane via its pane header button confirms and sends pane.close.
    fireEvent.click(
      screen.getByLabelText(`${locales.navigator.closePane} right-pane`),
    );
    fireEvent.click(await screen.findByText(locales.navigator.close));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith("/hosts/7/actions", {
        action: "pane.close",
        params: { paneId: "p22222222" },
      }),
    );
  });

  it("runs cleanly in an API v2 frame", async () => {
    const { problems } = await checkFrameApp(plugin, {
      manifest: manifestJson,
    });
    expect(problems).toEqual([]);
  });

  it("asks Termix only for what a frame may read", async () => {
    const { refused } = await checkFrameViews(plugin, {
      manifest: manifestJson,
      hosts: [host],
      respond: (_method, path) => {
        if (path.endsWith("/state")) return { available: true, snapshot };
        if (path.endsWith("/sessions"))
          return { activeSession: "default", sessions: [{ name: "default" }] };
        return {};
      },
    });
    expect(refused).toEqual([]);
  });
});
