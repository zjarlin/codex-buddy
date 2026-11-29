import { rmSync } from "node:fs";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@codexhost/shared-contracts";

import { OfficialRuntimeScope } from "../src/codex-runtime/official-runtime-scope.js";
import type { OwnedOfficialBackend } from "../src/codex-runtime/official-runtime-owner.js";
import type {
  OfficialAppServerConnection,
  OfficialAppServerExit,
} from "../src/official-app-server-connection.js";
import { createFixture, requestId, writeRequest } from "./app-server-host-fixture.js";

const DRAINING = "Server is draining; retry after reconnecting";

type Fixture = ReturnType<typeof createFixture>;

const INITIALIZE_PARAMS = {
  clientInfo: { name: "official-draining-test", version: "1" },
  capabilities: { experimentalApi: true },
};

/**
 * How one native generation treats a user turn:
 * - `draining`: refuses with the graceful-shutdown error, then exits (the real
 *   bootstrap kills the draining app-server right after it answers).
 * - `silent-exit`: never answers, then exits, so the Owner retires the request.
 * - `ok`: answers normally.
 */
type TurnBehaviour = "draining" | "silent-exit" | "ok";

function nativeConnection(behaviour: TurnBehaviour, drainMethods: readonly string[] = []) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const closed = Promise.withResolvers<OfficialAppServerExit>();
  const received: JsonObject[] = [];
  let settled = false;
  const finish = (exit: OfficialAppServerExit): void => {
    if (settled) return;
    settled = true;
    stdin.end();
    stdout.end();
    stderr.end();
    closed.resolve(exit);
  };
  let input = "";
  stdin.on("data", (chunk: Buffer) => {
    input += chunk.toString();
    let newline: number;
    while ((newline = input.indexOf("\n")) >= 0) {
      const request = JSON.parse(input.slice(0, newline)) as JsonObject;
      input = input.slice(newline + 1);
      received.push(request);
      if (request.id === undefined || typeof request.method !== "string") continue;
      if (drainMethods.includes(request.method)) {
        stdout.write(
          `${JSON.stringify({ id: request.id, error: { code: -32603, message: DRAINING } })}\n`,
        );
        setImmediate(() => finish({ code: 0, signal: "SIGTERM" }));
        continue;
      }
      if (request.method === "turn/start") {
        if (behaviour === "draining") {
          stdout.write(
            `${JSON.stringify({ id: request.id, error: { code: -32603, message: DRAINING } })}\n`,
          );
          setImmediate(() => finish({ code: 0, signal: "SIGTERM" }));
        } else if (behaviour === "silent-exit") {
          setImmediate(() => finish({ code: 0, signal: "SIGTERM" }));
        } else {
          stdout.write(
            `${JSON.stringify({ id: request.id, result: { turn: { id: "turn-replayed" } } })}\n`,
          );
        }
        continue;
      }
      if (request.method === "thread/start" && behaviour !== "ok") {
        stdout.write(
          `${JSON.stringify({ id: request.id, error: { code: -32603, message: DRAINING } })}\n`,
        );
        continue;
      }
      const result =
        request.method === "initialize"
          ? { userAgent: "synthetic-native" }
          : request.method === "thread/start"
            ? { thread: { id: "official-thread" } }
            : { data: [] };
      stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
    }
  });
  const value: OfficialAppServerConnection = {
    stdin,
    stdout,
    stderr,
    closed: closed.promise,
    close: () => finish({ code: 0, signal: null }),
  };
  return { value, received };
}

/** Synthetic native process pool: generation 0 misbehaves, later ones work. */
function nativeGenerations(behaviour: TurnBehaviour, drainMethods: readonly string[] = []) {
  const events: string[] = [];
  const generations: {
    exit: PromiseWithResolvers<OfficialAppServerExit>;
    connections: ReturnType<typeof nativeConnection>[];
    stop: ReturnType<typeof vi.fn>;
  }[] = [];
  const createBackend = vi.fn((): OwnedOfficialBackend => {
    const index = generations.length;
    const exit = Promise.withResolvers<OfficialAppServerExit>();
    const connections: ReturnType<typeof nativeConnection>[] = [];
    let exited = false;
    exit.promise.then(() => {
      exited = true;
    });
    const stop = vi.fn(async () => {
      events.push(`stop:${String(index)}`);
      for (const connection of connections) connection.value.close();
      if (!exited) exit.resolve({ code: 0, signal: null });
    });
    generations.push({ exit, connections, stop });
    return {
      closed: exit.promise,
      async start() {
        events.push(`start:${String(index)}`);
      },
      async connect() {
        const connection = nativeConnection(
          index === 0 ? behaviour : "ok",
          index === 0 ? drainMethods : [],
        );
        connections.push(connection);
        return connection.value;
      },
      stop,
    };
  });
  return { events, createBackend, generations };
}

function scopeWithOwnRecovery(behaviour: TurnBehaviour, drainMethods: readonly string[] = []) {
  const native = nativeGenerations(behaviour, drainMethods);
  const scope = new OfficialRuntimeScope({
    permanentHome: "/synthetic/home",
    createBackend: native.createBackend,
    diagnosticOutput: new PassThrough(),
    recovery: {},
  });
  return { ...native, scope };
}

async function desktopInitialize(fixture: Fixture): Promise<void> {
  await fixture.ready;
  writeRequest(fixture.desktopInput, { id: 1, method: "initialize", params: INITIALIZE_PARAMS });
  await fixture.collector.waitFor((message) => requestId(message, 1));
  writeRequest(fixture.desktopInput, { method: "initialized" });
}

async function runTurn(behaviour: TurnBehaviour, turnId: number) {
  const f = scopeWithOwnRecovery(behaviour);
  const fixture = createFixture({ officialRuntimeScope: f.scope });
  const cleanup = async (): Promise<void> => {
    fixture.host.close();
    await fixture.running;
    await f.scope.close();
    rmSync(fixture.mappingStoreDirectory, { recursive: true, force: true });
  };
  return { f, fixture, cleanup, turnId };
}

describe("a draining native generation during a Desktop turn", () => {
  it("replaces the generation and replays the same turn/start once", async () => {
    const { f, fixture, cleanup } = await runTurn("draining", 2);
    try {
      await desktopInitialize(fixture);
      writeRequest(fixture.desktopInput, {
        id: 2,
        method: "turn/start",
        params: { threadId: "official-thread", input: [{ type: "text", text: "hello" }] },
      });

      await expect(fixture.collector.waitFor((message) => requestId(message, 2))).resolves.toEqual({
        id: 2,
        result: { turn: { id: "turn-replayed" } },
      });

      expect(f.events).toEqual(["start:0", "stop:0", "start:1"]);
      expect(f.createBackend).toHaveBeenCalledTimes(2);
      // The replay carried the identical Desktop frame to the new generation.
      expect(
        f.generations[1]?.connections[0]?.received.find(
          (request) => request.method === "turn/start",
        ),
      ).toMatchObject({
        method: "turn/start",
        params: {
          threadId: "official-thread",
          input: [{ type: "text", text: "hello" }],
        },
      });
      expect(
        fixture.collector.messages.some(
          (message) => requestId(message, 2) && message.error !== undefined,
        ),
      ).toBe(false);
    } finally {
      await cleanup();
    }
  });

  it("recovers a turn whose generation exited before answering", async () => {
    const { f, fixture, cleanup } = await runTurn("silent-exit", 4);
    try {
      await desktopInitialize(fixture);
      writeRequest(fixture.desktopInput, {
        id: 4,
        method: "turn/start",
        params: { threadId: "official-thread", input: [{ type: "text", text: "after exit" }] },
      });

      await expect(fixture.collector.waitFor((message) => requestId(message, 4))).resolves.toEqual({
        id: 4,
        result: { turn: { id: "turn-replayed" } },
      });
      expect(f.createBackend).toHaveBeenCalledTimes(2);
      expect(f.events).toEqual(["start:0", "stop:0", "start:1"]);
    } finally {
      await cleanup();
    }
  });

  it("replaces the generation once for two draining turns on different threads", async () => {
    const { f, fixture, cleanup } = await runTurn("draining", 0);
    try {
      await desktopInitialize(fixture);
      for (const [id, threadId] of [
        [6, "thread-a"],
        [7, "thread-b"],
      ] as const) {
        writeRequest(fixture.desktopInput, {
          id,
          method: "turn/start",
          params: { threadId, input: [{ type: "text", text: "parallel" }] },
        });
      }

      for (const id of [6, 7]) {
        await expect(
          fixture.collector.waitFor((message) => requestId(message, id)),
        ).resolves.toEqual({ id, result: { turn: { id: "turn-replayed" } } });
      }
      expect(f.createBackend).toHaveBeenCalledTimes(2);
      expect(f.events).toEqual(["start:0", "stop:0", "start:1"]);
    } finally {
      await cleanup();
    }
  });

  it("does not replace the generation for a method that cannot be replayed", async () => {
    const { f, fixture, cleanup } = await runTurn("draining", 3);
    try {
      await desktopInitialize(fixture);
      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "thread/start",
        params: { model: "official/model" },
      });

      // thread/start is not registered for replay: its refusal reaches Desktop
      // unchanged instead of spawning a second native process.
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 3)),
      ).resolves.toMatchObject({ id: 3, error: { code: -32603, message: DRAINING } });
      expect(f.createBackend).toHaveBeenCalledOnce();
      expect(f.events).toEqual(["start:0"]);
    } finally {
      await cleanup();
    }
  });
});

describe("a draining native generation during a Host-owned request", () => {
  it("retries a background request that the native generation refused with an error", async () => {
    // 原生对内部请求的 draining 是 `{ error }` 正常答复，不是 reject：换代必须
    // 同样生效，否则手机/控制台/委派仍收到可自愈的失败。线程自动标题就走在
    // `#requestOfficial` 上，用它当观测点。
    const f = scopeWithOwnRecovery("ok", ["thread/name/set"]);
    const fixture = createFixture({ officialRuntimeScope: f.scope });
    try {
      await desktopInitialize(fixture);
      writeRequest(fixture.desktopInput, {
        id: 9,
        method: "turn/start",
        params: { threadId: "official-thread", input: [{ type: "text", text: "标题触发" }] },
      });
      await fixture.collector.waitFor((message) => requestId(message, 9));

      // The rename hit the draining generation, so the Host replaced it and retried.
      await expect(
        fixture.collector.waitFor(
          (message) =>
            message.method === "thread/name/updated" &&
            (message.params as JsonObject | undefined)?.threadName === "标题触发",
        ),
      ).resolves.toBeDefined();
      expect(f.events).toEqual(["start:0", "stop:0", "start:1"]);
      expect(
        f.generations[1]?.connections[0]?.received.some(
          (request) => request.method === "thread/name/set",
        ),
      ).toBe(true);
    } finally {
      fixture.host.close();
      await fixture.running;
      await f.scope.close();
      rmSync(fixture.mappingStoreDirectory, { recursive: true, force: true });
    }
  });
});
