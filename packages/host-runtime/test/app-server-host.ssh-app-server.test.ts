import { expect, it, vi } from "vitest";
import type { JsonObject } from "@codexhost/protocol-core";
import { SshAppServerService } from "../src/ssh-app-server.js";
import { createFixture, requestId, stopFixture, writeRequest } from "./app-server-host-fixture.js";

it("routes SSH app-server probe/reset RPCs to the Host's SSH executor only", async () => {
  const fixture = createFixture();
  const probe = vi
    .spyOn(SshAppServerService.prototype, "probe")
    .mockResolvedValue({ state: "draining", restarted: false, pid: 42, reason: null });
  const reset = vi
    .spyOn(SshAppServerService.prototype, "reset")
    .mockResolvedValue({ state: "missing", restarted: true, pid: 42, reason: null });
  let id = 800;
  const rpc = async (method: string, params: JsonObject) => {
    const request = ++id;
    writeRequest(fixture.desktopInput, { id: request, method, params });
    return fixture.collector.waitFor((message) => requestId(message, request));
  };
  try {
    await fixture.ready;
    expect(
      await rpc("codexhost/ssh/app-server", {
        hostId: "remote-ssh-discovered:252",
        action: "probe",
      }),
    ).toMatchObject({
      result: { state: "draining", restarted: false, pid: 42, reason: null },
    });
    expect(probe).toHaveBeenCalledWith("remote-ssh-discovered:252");
    expect(
      await rpc("codexhost/ssh/app-server", {
        hostId: "remote-ssh-discovered:252",
        action: "reset",
      }),
    ).toMatchObject({ result: { state: "missing", restarted: true } });
    expect(reset).toHaveBeenCalledWith("remote-ssh-discovered:252");

    const acceptedProbe = probe.mock.calls.length;
    const acceptedReset = reset.mock.calls.length;
    for (const invalid of [
      // 只接受 probe / reset 两种动作，不接受任意动作名或任意命令。
      { hostId: "remote-ssh-discovered:252", action: "exec" },
      { hostId: "remote-ssh-discovered:252" },
      { hostId: "", action: "probe" },
      { hostId: "remote-ssh-discovered:252", action: "probe", command: "rm -rf /" },
      { hostId: "remote-ssh-discovered:252", action: "probe", arguments: ["okm252"] },
    ]) {
      expect(await rpc("codexhost/ssh/app-server", invalid as JsonObject)).toHaveProperty("error");
    }
    expect(probe).toHaveBeenCalledTimes(acceptedProbe);
    expect(reset).toHaveBeenCalledTimes(acceptedReset);
    // 远端原生连接上没有 codexhost/*，这条 RPC 永远不该转发给原生 app-server。
    expect(fixture.official.stdin.read()).toBeNull();
  } finally {
    vi.restoreAllMocks();
    await stopFixture(fixture);
  }
});

it("surfaces a failing SSH transport as a JSON-RPC error, not a crash", async () => {
  const fixture = createFixture();
  vi.spyOn(SshAppServerService.prototype, "probe").mockRejectedValue(
    new Error("SSH app-server request failed"),
  );
  let id = 900;
  try {
    await fixture.ready;
    writeRequest(fixture.desktopInput, {
      id: ++id,
      method: "codexhost/ssh/app-server",
      params: { hostId: "remote-ssh-discovered:252", action: "probe" },
    });
    const reply = await fixture.collector.waitFor((message) => requestId(message, id));
    expect(reply).toMatchObject({ error: { code: -32095 } });
  } finally {
    vi.restoreAllMocks();
    await stopFixture(fixture);
  }
});
