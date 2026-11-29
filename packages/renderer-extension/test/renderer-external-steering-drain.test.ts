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
  const manager = {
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
    expect(f.manager.startTurn).not.toHaveBeenCalled();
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
