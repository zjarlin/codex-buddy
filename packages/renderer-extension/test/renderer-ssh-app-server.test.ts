import { beforeEach, describe, expect, it, vi } from "vitest";
import { SSH_APP_SERVER_METHOD } from "@codexhost/shared-contracts";
import {
  createRemoteAppServerControl,
  isDrainingFailure,
  isMissingThreadFailure,
  replayTurnStartAfterDrain,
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

function control(states: Array<"running" | "draining" | "missing" | "unreachable">): {
  control: RemoteAppServerControl;
  reset: ReturnType<typeof vi.fn>;
  probe: ReturnType<typeof vi.fn>;
} {
  let index = 0;
  const reset = vi.fn(async () => ({
    state: "missing" as const,
    restarted: true,
    pid: 42,
    reason: null,
  }));
  const probe = vi.fn(async () => {
    const state = states[Math.min(index, states.length - 1)] ?? "running";
    index += 1;
    return {
      state,
      restarted: false,
      pid: state === "unreachable" ? null : 43,
      reason: null,
    };
  });
  return { control: { reset, probe }, reset, probe };
}

describe("drain failure classification", () => {
  it.each([
    new Error("Server is draining; retry after reconnecting"),
    new Error("retry after reconnecting"),
    Object.assign(new Error("rpc failed"), { data: { reason: "serverShuttingDown" } }),
    Object.assign(new Error("rpc failed"), { data: { reason: "Server is draining" } }),
  ])("recognises %j as draining", (error) => {
    expect(isDrainingFailure(error)).toBe(true);
  });

  it.each([new Error("thread not found: abc"), new Error("no rollout found for thread id abc")])(
    "recognises %j as a lost thread",
    (error) => {
      expect(isMissingThreadFailure(error)).toBe(true);
    },
  );

  it("does not mistake unrelated failures for draining or lost threads", () => {
    for (const error of [
      new Error("cwd is not a directory"),
      Object.assign(new Error("unknown variant"), { code: -32602 }),
      { code: -32601, message: "method not found" },
      null,
      "Server is draining",
    ]) {
      expect(isDrainingFailure(error)).toBe(false);
      expect(isMissingThreadFailure(error)).toBe(false);
    }
  });
});

describe("remote app-server control", () => {
  it("sends probe/reset to the local Host executor with a strict payload", async () => {
    const sendLocal = vi.fn().mockResolvedValue({
      state: "draining",
      restarted: false,
      pid: 42,
      reason: null,
    });
    const remote = createRemoteAppServerControl({
      hostId: "host",
      sendLocal,
      isCurrent: () => true,
    });
    await expect(remote.probe()).resolves.toMatchObject({ state: "draining" });
    await remote.reset();
    expect(sendLocal).toHaveBeenNthCalledWith(1, SSH_APP_SERVER_METHOD, {
      hostId: "host",
      action: "probe",
    });
    expect(sendLocal).toHaveBeenNthCalledWith(2, SSH_APP_SERVER_METHOD, {
      hostId: "host",
      action: "reset",
    });
  });

  it("refuses a payload that does not match the contract", async () => {
    const remote = createRemoteAppServerControl({
      hostId: "host",
      sendLocal: async () => ({ state: "exploded" }),
      isCurrent: () => true,
    });
    await expect(remote.probe()).rejects.toThrow();
  });

  it("does not touch a connection that has already been replaced", async () => {
    const sendLocal = vi.fn();
    const remote = createRemoteAppServerControl({
      hostId: "host",
      sendLocal,
      isCurrent: () => false,
    });
    await expect(remote.reset()).rejects.toThrow("SSH 连接已变化");
    expect(sendLocal).not.toHaveBeenCalled();
  });
});

describe("draining recovery", () => {
  it("kills the draining generation once and waits for the replacement to answer", async () => {
    const { control: ctl, reset, probe } = control(["draining", "missing", "running"]);
    const sleeps: number[] = [];
    const attempt = vi.fn(async () => ({ turn: { id: "replayed" } }));
    attempt.mockRejectedValueOnce(DRAINING);
    await expect(
      replayTurnStartAfterDrain({
        hostId: "host",
        control: ctl,
        isCurrent: () => true,
        attempt,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        now: (() => {
          let now = 0;
          return () => (now += 1_000);
        })(),
      }),
    ).resolves.toEqual({ turn: { id: "replayed" } });
    expect(reset).toHaveBeenCalledTimes(1);
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(sleeps.length).toBe(3);
  });

  it("resumes the Thread before replaying on the new generation", async () => {
    const { control: ctl } = control(["running"]);
    const order: string[] = [];
    const attempt = vi.fn(async () => {
      order.push("turn/start");
      if (order.filter((entry) => entry === "turn/start").length === 1) throw DRAINING;
      return { turn: { id: "replayed" } };
    });
    const resume = vi.fn(async () => {
      order.push("thread/resume");
    });
    await replayTurnStartAfterDrain({
      hostId: "host",
      control: ctl,
      isCurrent: () => true,
      attempt,
      resume,
      sleep: async () => {},
      now: () => 0,
    });
    expect(order).toEqual(["turn/start", "thread/resume", "turn/start"]);
  });

  it("retries once more after the new generation reports a lost Thread", async () => {
    const { control: ctl } = control(["running"]);
    const results = [
      () => Promise.reject(DRAINING),
      () => Promise.reject(new Error("thread not found: thread-1")),
      () => Promise.resolve({ turn: { id: "replayed" } }),
    ];
    const attempt = vi.fn(() => (results.shift() ?? results.at(-1))?.() ?? Promise.reject());
    const resume = vi.fn(async () => ({}));
    await expect(
      replayTurnStartAfterDrain({
        hostId: "host",
        control: ctl,
        isCurrent: () => true,
        attempt,
        resume,
        sleep: async () => {},
        now: () => 0,
      }),
    ).resolves.toEqual({ turn: { id: "replayed" } });
    expect(resume).toHaveBeenCalledTimes(2);
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it("surfaces the original error when the replacement never answers", async () => {
    const { control: ctl } = control(["missing"]);
    const attempt = vi.fn(async () => {
      throw DRAINING;
    });
    let now = 0;
    await expect(
      replayTurnStartAfterDrain({
        hostId: "host",
        control: ctl,
        isCurrent: () => true,
        attempt,
        sleep: async () => {
          now += 10_000;
        },
        now: () => (now += 1_000),
      }),
    ).rejects.toThrow("Server is draining");
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("stops polling as soon as SSH itself becomes unreachable", async () => {
    const { control: ctl, probe } = control(["unreachable"]);
    const attempt = vi.fn(async () => {
      throw DRAINING;
    });
    await expect(
      replayTurnStartAfterDrain({
        hostId: "host",
        control: ctl,
        isCurrent: () => true,
        attempt,
        sleep: async () => {},
        now: () => 0,
      }),
    ).rejects.toThrow("Server is draining");
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("does not repeat the kill while several requests hit draining at once", async () => {
    const { control: ctl, reset } = control(["running"]);
    const attempt = vi.fn(async () => {
      throw DRAINING;
    });
    const input = {
      hostId: "host",
      control: ctl,
      isCurrent: () => true,
      attempt,
      sleep: async () => {},
      now: () => 0,
    };
    const results = await Promise.allSettled([
      replayTurnStartAfterDrain(input),
      replayTurnStartAfterDrain(input),
      replayTurnStartAfterDrain(input),
    ]);
    expect(results.every((result) => result.status === "rejected")).toBe(true);
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("respects a cooldown so a loop of drains cannot keep killing the generation", async () => {
    const { control: ctl, reset } = control(["running"]);
    const attempt = vi.fn(async () => {
      throw DRAINING;
    });
    let now = 0;
    const input = {
      hostId: "host",
      control: ctl,
      isCurrent: () => true,
      attempt,
      sleep: async () => {},
      now: () => now,
    };
    await expect(replayTurnStartAfterDrain(input)).rejects.toThrow();
    expect(reset).toHaveBeenCalledTimes(1);
    now = 10_000;
    await expect(replayTurnStartAfterDrain(input)).rejects.toThrow();
    expect(reset).toHaveBeenCalledTimes(1);
    now = 61_000;
    await expect(replayTurnStartAfterDrain(input)).rejects.toThrow();
    expect(reset).toHaveBeenCalledTimes(2);
  });

  it("never kills anything for an unrelated failure", async () => {
    const { control: ctl, reset } = control(["running"]);
    const attempt = vi.fn(async () => {
      throw new Error("cwd is not a directory");
    });
    await expect(
      replayTurnStartAfterDrain({
        hostId: "host",
        control: ctl,
        isCurrent: () => true,
        attempt,
      }),
    ).rejects.toThrow("cwd is not a directory");
    expect(reset).not.toHaveBeenCalled();
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("gives up when the connection changed under the recovery", async () => {
    const { control: ctl, reset } = control(["running"]);
    let current = true;
    const attempt = vi.fn(async () => {
      current = false;
      throw DRAINING;
    });
    await expect(
      replayTurnStartAfterDrain({
        hostId: "host",
        control: ctl,
        isCurrent: () => current,
        attempt,
        sleep: async () => {},
        now: () => 0,
      }),
    ).rejects.toThrow("Server is draining");
    expect(reset).not.toHaveBeenCalled();
  });
});
