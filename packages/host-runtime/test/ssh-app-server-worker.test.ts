import { expect, it, vi } from "vitest";
import {
  isManagedNativeDaemon,
  isProxyProcess,
  parseProcesses,
  readSshAppServerOnHost,
  type ControlConnection,
  type SshAppServerDeps,
} from "../src/ssh-app-server-worker.js";

const MANAGED =
  "/root/.nix-profile/bin/codex -c features.code_mode_host=true app-server --listen unix://";
const PROXY = "/root/.nix-profile/bin/codex app-server proxy";
const VSCODE = "/usr/local/bin/codex app-server --listen stdio://";
const AIO = "/opt/aio-gpt/bin/codex app-server --listen unix:///run/aio-gpt.sock";
const LISTENER =
  "/root/.nix-profile/bin/codex codexhost remote app-server listener --listen unix://";

function listing() {
  return [
    { pid: 100, args: MANAGED },
    { pid: 101, args: PROXY },
    { pid: 102, args: VSCODE },
    { pid: 103, args: AIO },
    { pid: 104, args: LISTENER },
  ];
}

function channel(replies: Record<string, unknown>): ControlConnection & {
  calls: Array<{ method: string; params: unknown }>;
  close: () => void;
} {
  const calls: Array<{ method: string; params: unknown }> = [];
  return {
    calls,
    close: vi.fn(),
    async call(method, params) {
      calls.push({ method, params });
      const reply = replies[method];
      return (reply ?? { id: 1, result: {} }) as never;
    },
  };
}

function deps(
  overrides: Partial<SshAppServerDeps> & { connection?: ControlConnection } = {},
): SshAppServerDeps & { killed: Array<{ pid: number; signal: NodeJS.Signals }>; sleeps: number[] } {
  const killed: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  const sleeps: number[] = [];
  return {
    killed,
    sleeps,
    listProcesses: async () => listing(),
    connect: async () => overrides.connection ?? channel({}),
    kill: (pid, signal) => {
      killed.push({ pid, signal });
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    socketPath: async () => "/tmp/codex-daemon-0/abc",
    home: () => "/root",
    now: () => Date.now(),
    ...overrides,
  };
}

it("only recognises the Desktop-managed native daemon", () => {
  expect(parseProcesses("  100 codex app-server\nbroken\n0 x\n")).toEqual([
    { pid: 100, args: "codex app-server" },
  ]);
  expect(isProxyProcess(PROXY)).toBe(true);
  expect(isManagedNativeDaemon(MANAGED)).toBe(true);
  for (const args of [PROXY, VSCODE, AIO, LISTENER, "/usr/bin/codex --help"]) {
    expect(isManagedNativeDaemon(args)).toBe(false);
  }
});

it("probes an ephemeral thread on the managed daemon and reports running", async () => {
  const connection = channel({
    initialize: { id: 1, result: {} },
    "thread/start": { id: 2, result: { thread: { id: "t" } } },
  });
  const d = deps({ connection });
  await expect(readSshAppServerOnHost({ action: "probe" }, d)).resolves.toEqual({
    state: "running",
    restarted: false,
    pid: 100,
    reason: null,
  });
  expect(connection.calls.map((call) => call.method)).toEqual(["initialize", "thread/start"]);
  expect(connection.calls[1]?.params).toMatchObject({ ephemeral: true, cwd: "/root" });
  expect(connection.close).toHaveBeenCalledTimes(1);
  expect(d.killed).toEqual([]);
});

it("reports draining when the daemon rejects new turns with serverShuttingDown", async () => {
  const connection = channel({
    initialize: { id: 1, result: {} },
    "thread/start": {
      id: 2,
      error: {
        code: -32600,
        message: "Server is draining; retry after reconnecting",
        data: { reason: "serverShuttingDown" },
      },
    },
  });
  await expect(readSshAppServerOnHost({ action: "probe" }, deps({ connection }))).resolves.toEqual({
    state: "draining",
    restarted: false,
    pid: 100,
    reason: null,
  });
});

it("treats a different RPC error as running, not as a reason to kill", async () => {
  const connection = channel({
    initialize: { id: 1, result: {} },
    "thread/start": { id: 2, error: { code: -32602, message: "cwd is not a directory" } },
  });
  const result = await readSshAppServerOnHost({ action: "probe" }, deps({ connection }));
  expect(result).toMatchObject({ state: "running", pid: 100 });
});

it("reports missing when the control socket is gone", async () => {
  const gone = Object.assign(new Error("connect ENOENT"), { code: "ENOENT" });
  const result = await readSshAppServerOnHost(
    { action: "probe" },
    deps({
      connect: async () => {
        throw gone;
      },
    }),
  );
  expect(result).toMatchObject({ state: "missing", pid: 100 });
});

it("resets a draining daemon with SIGKILL on the managed pid only", async () => {
  const connection = channel({
    initialize: { id: 1, result: {} },
    "thread/start": {
      id: 2,
      error: {
        code: -32600,
        message: "Server is draining",
        data: { reason: "serverShuttingDown" },
      },
    },
  });
  const alive = new Set([100, 101, 102, 103, 104]);
  let listed = 0;
  const d = deps({
    connection,
    listProcesses: async () => {
      listed += 1;
      return listing().filter((entry) => alive.has(entry.pid));
    },
    kill: (pid, signal) => {
      d.killed.push({ pid, signal });
      alive.delete(pid);
    },
  });
  await expect(readSshAppServerOnHost({ action: "reset" }, d)).resolves.toEqual({
    state: "missing",
    restarted: true,
    pid: 100,
    reason: null,
  });
  expect(d.killed).toEqual([{ pid: 100, signal: "SIGKILL" }]);
  expect(listed).toBeGreaterThanOrEqual(2);
  // 其它 codex 进程（proxy / VSCode / /opt/aio-gpt / codexhost listener）一条都不能碰。
  expect([...alive].sort()).toEqual([101, 102, 103, 104]);
});

it("does not kill a healthy daemon", async () => {
  const connection = channel({
    initialize: { id: 1, result: {} },
    "thread/start": { id: 2, result: { thread: { id: "t" } } },
  });
  const d = deps({ connection });
  await expect(readSshAppServerOnHost({ action: "reset" }, d)).resolves.toMatchObject({
    state: "running",
    restarted: false,
    pid: 100,
  });
  expect(d.killed).toEqual([]);
});

it("reports no managed process without connecting or killing", async () => {
  const connect = vi.fn();
  const d = deps({ listProcesses: async () => [{ pid: 101, args: PROXY }], connect });
  await expect(readSshAppServerOnHost({ action: "reset" }, d)).resolves.toMatchObject({
    state: "missing",
    restarted: false,
    pid: null,
  });
  expect(connect).not.toHaveBeenCalled();
});

it("tolerates ESRCH and reports draining when the process refuses to exit", async () => {
  const connection = channel({
    initialize: { id: 1, result: {} },
    "thread/start": {
      id: 2,
      error: {
        code: -32600,
        message: "Server is draining",
        data: { reason: "serverShuttingDown" },
      },
    },
  });
  let now = 0;
  const d = deps({
    connection,
    kill: (pid, signal) => {
      d.killed.push({ pid, signal });
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    },
    sleep: async (ms) => {
      d.sleeps.push(ms);
      now += ms;
    },
    now: () => now,
  });
  const result = await readSshAppServerOnHost({ action: "reset" }, d);
  expect(result).toMatchObject({ state: "draining", restarted: false, pid: 100 });
  expect(d.sleeps.length).toBeGreaterThan(1);
  expect(d.killed).toEqual([{ pid: 100, signal: "SIGKILL" }]);
});

it("collapses unknown requests and transport failures into unreachable", async () => {
  await expect(readSshAppServerOnHost({ action: "explode" }, deps())).resolves.toMatchObject({
    state: "unreachable",
    restarted: false,
    pid: null,
  });
  await expect(
    readSshAppServerOnHost(
      { action: "probe" },
      deps({
        listProcesses: async () => {
          throw new Error("ps exploded");
        },
      }),
    ),
  ).resolves.toMatchObject({ state: "unreachable" });
});
