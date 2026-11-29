import { beforeEach, expect, it, vi } from "vitest";
import { installRendererExternalSteering } from "../src/renderer-external-steering.js";
import {
  resetRemoteAppServerRecoveryState,
  type RemoteAppServerControl,
} from "../src/renderer-ssh-app-server.js";

beforeEach(() => {
  resetRemoteAppServerRecoveryState();
});

const DRAINING = Object.assign(new Error("Server is draining; retry after reconnecting"), {
  code: -32600,
  data: { reason: "serverShuttingDown" },
});

function fixture(input: {
  start?: (attempt: number) => Promise<unknown>;
  control?: RemoteAppServerControl;
  /** 远端 SSH 的 manager 只有 sendRequest（主进程 RPC 冻结形状）。 */
  rpcOnlyManager?: boolean;
}) {
  const events: string[] = [];
  let starts = 0;
  const rpc = vi.fn(async (method: unknown, params: unknown): Promise<unknown> => {
    if (method === "turn/start") {
      starts += 1;
      events.push(`turn/start#${starts}`);
      return (input.start ?? (async () => ({ turn: { id: "t1" } })))(starts);
    }
    if (method === "thread/resume") {
      events.push("thread/resume");
      return { thread: { id: "thread" } };
    }
    events.push(String(method));
    void params;
    return {};
  });
  // Desktop 本地 manager 带完整 steer 绑定；远端 SSH 的主进程 RPC manager 只有 sendRequest。
  const manager: Record<string, unknown> & {
    sendRequest: typeof rpc;
  } = input.rpcOnlyManager
    ? {
        kind: "main-process-rpc",
        getHostId: () => "remote-ssh-discovered:252",
        sendRequest: rpc,
      }
    : {
        sendRequest: rpc,
        getConversation: vi.fn(() => undefined),
        steerTurn: vi.fn(async () => ({ turnId: "official" })),
        getStreamRole: vi.fn(() => ({ role: "owner" })),
        getTurnCoordinator: () => ({
          loadMessages: async () => undefined,
          readMessages: () => [],
          mutate: () => [],
          options: {
            submissionHost: { getActiveTurnId: () => null, hasPendingTurnStart: () => false },
          },
        }),
        startTurn: vi.fn(async () => ({ turn: { id: "t1" } })),
      };
  const recovery = {
    hostId: "remote-ssh-discovered:252",
    control: input.control ?? {
      probe: vi.fn(),
      reset: vi.fn(async () => ({
        state: "missing" as const,
        restarted: true,
        pid: 42,
        reason: null,
      })),
    },
    isCurrent: () => true,
    sleep: async () => {},
    now: (() => {
      let now = 0;
      return () => (now += 1_000);
    })(),
  };
  const prepareTurnInput = vi.fn((params: unknown) => ({ ...(params as object), prepared: true }));
  const dispose = installRendererExternalSteering(manager, undefined, prepareTurnInput, recovery);
  if (!dispose) throw new Error("Steering binding was not installed");
  return { manager, rpc, events, recovery, prepareTurnInput, dispose };
}

it("replays a drained turn/start after replacing the remote generation", async () => {
  const f = fixture({
    start: async (attempt) => {
      if (attempt === 1) throw DRAINING;
      return { turn: { id: "replayed" } };
    },
    control: {
      probe: vi.fn(async () => ({
        state: "running" as const,
        restarted: false,
        pid: 43,
        reason: null,
      })),
      reset: vi.fn(async () => ({
        state: "missing" as const,
        restarted: true,
        pid: 42,
        reason: null,
      })),
    },
  });
  try {
    await expect(
      f.manager.sendRequest("turn/start", { threadId: "thread", input: [] }),
    ).resolves.toEqual({ turn: { id: "replayed" } });
    expect(f.events).toEqual(["turn/start#1", "thread/resume", "turn/start#2"]);
    // 重放的是同一份输入：准备钩子只跑一次，不会被重新加工。
    expect(f.prepareTurnInput).toHaveBeenCalledTimes(1);
    expect(Reflect.get(f.manager, "startTurn")).toHaveBeenCalledTimes(0);
  } finally {
    f.dispose();
  }
});

it("surfaces the original draining error when the replacement never answers", async () => {
  const f = fixture({
    start: async () => {
      throw DRAINING;
    },
    control: {
      probe: vi.fn(async () => ({
        state: "missing" as const,
        restarted: false,
        pid: null,
        reason: null,
      })),
      reset: vi.fn(async () => ({
        state: "missing" as const,
        restarted: true,
        pid: 42,
        reason: null,
      })),
    },
  });
  try {
    await expect(
      f.manager.sendRequest("turn/start", { threadId: "thread", input: [] }),
    ).rejects.toThrow("Server is draining");
    expect(f.events).toEqual(["turn/start#1"]);
  } finally {
    f.dispose();
  }
});

it("leaves ordinary failures and other methods untouched", async () => {
  const f = fixture({
    start: async () => {
      throw new Error("cwd is not a directory");
    },
  });
  try {
    await expect(
      f.manager.sendRequest("turn/start", { threadId: "thread", input: [] }),
    ).rejects.toThrow("cwd is not a directory");
    expect(f.recovery.control.reset).not.toHaveBeenCalled();
    await f.manager.sendRequest("thread/resume", { threadId: "thread" });
    expect(f.events).toEqual(["turn/start#1", "thread/resume"]);
    expect(f.prepareTurnInput).toHaveBeenCalledTimes(1);
  } finally {
    f.dispose();
  }
});

it("replays a drained turn/start for a Host manager that only exposes sendRequest", async () => {
  const f = fixture({
    rpcOnlyManager: true,
    start: async (attempt) => {
      if (attempt === 1) throw DRAINING;
      return { turn: { id: "replayed" } };
    },
    control: {
      probe: vi.fn(async () => ({
        state: "running" as const,
        restarted: false,
        pid: 43,
        reason: null,
      })),
      reset: vi.fn(async () => ({
        state: "missing" as const,
        restarted: true,
        pid: 42,
        reason: null,
      })),
    },
  });
  try {
    // 只有 sendRequest 的 manager 也必须装上自愈：这正是远端 SSH 项目的真实形状。
    for (const key of ["steerTurn", "startTurn", "getTurnCoordinator", "getStreamRole"]) {
      expect(Reflect.get(f.manager, key)).toBeUndefined();
    }
    expect(Reflect.get(f.manager, "sendRequest")).not.toBe(f.rpc);
    await expect(
      f.manager.sendRequest("turn/start", { threadId: "thread", input: [] }),
    ).resolves.toEqual({ turn: { id: "replayed" } });
    expect(f.events).toEqual(["turn/start#1", "thread/resume", "turn/start#2"]);
    expect(f.recovery.control.reset).toHaveBeenCalledTimes(1);
    // rpc-only manager 不安装 steer 改写，也不会凭空多出方法。
    expect(Reflect.get(f.manager, "steerTurn")).toBeUndefined();
  } finally {
    f.dispose();
    // dispose 之后必须还原原始 sendRequest，且不残留自造 prototype。
    expect(Reflect.get(f.manager, "sendRequest")).toBe(f.rpc);
  }
});

it("keeps a sendRequest-only manager's other methods untouched while draining recovers", async () => {
  const f = fixture({
    rpcOnlyManager: true,
    start: async (attempt) => {
      if (attempt === 1) throw DRAINING;
      return { turn: { id: "replayed" } };
    },
  });
  try {
    await f.manager.sendRequest("thread/read", { threadId: "thread" });
    expect(f.events).toEqual(["thread/read"]);
    expect(f.recovery.control.reset).not.toHaveBeenCalled();
  } finally {
    f.dispose();
  }
});
