import { describe, expect, it, vi } from "vitest";
import type { RendererHostRoute } from "@codexhost/desktop-control/renderer-bindings";
import { BUDDY_HEALTH_METHOD, SSH_APP_SERVER_METHOD } from "@codexhost/shared-contracts";

const captured: Array<{ recovery?: unknown }> = [];

vi.mock("../src/renderer-external-queue.js", () => ({ installRendererExternalQueue: vi.fn() }));
vi.mock("../src/renderer-thread-archive.js", () => ({ installRendererThreadArchive: vi.fn() }));
vi.mock("../src/renderer-external-steering.js", () => ({
  installRendererExternalSteering: vi.fn(
    (_target: unknown, _sendTurnStart?: unknown, _prepare?: unknown, recovery?: unknown) => {
      captured.push({ recovery });
      return () => undefined;
    },
  ),
}));

const { createRendererHostClients } = await import("../src/renderer-host-clients.js");

function fixture(sendRemote: ReturnType<typeof vi.fn>, sendLocal: ReturnType<typeof vi.fn>) {
  const remote = {
    hostId: "remote-ssh-discovered:252",
    supportsHostExtensions: false,
    manager: { sendRequest: sendRemote },
  } as unknown as RendererHostRoute;
  const local = {
    hostId: "local",
    manager: { sendRequest: sendLocal },
  } as unknown as RendererHostRoute;
  const clients = createRendererHostClients(() => ({
    forHost: (hostId: string) => (hostId === "local" ? local : remote),
    hostIdForComposer: () => remote.hostId,
    forComposer: () => remote,
    dispose: vi.fn(),
  }));
  const client = clients.forHost(remote.hostId);
  if (!client) throw new Error("Fixture client unavailable");
  return {
    clients,
    client,
    recovery: () => {
      const entry = captured.at(-1)?.recovery as
        | {
            hostId: string;
            control: {
              probe(): Promise<unknown>;
              reset(): Promise<unknown>;
            };
            isCurrent(): boolean;
          }
        | null
        | undefined;
      if (!entry) throw new Error("Remote recovery was not installed");
      return entry;
    },
  };
}

describe("remote SSH app-server control wiring", () => {
  it("resets the remote generation through the local Host executor", async () => {
    captured.length = 0;
    const sendRemote = vi.fn().mockRejectedValue({ code: -32601, message: "Method not found" });
    const sendLocal = vi.fn().mockResolvedValue({
      state: "missing",
      restarted: true,
      pid: 42,
      reason: null,
    });
    const f = fixture(sendRemote, sendLocal);
    try {
      const recovery = f.recovery();
      expect(recovery.hostId).toBe("remote-ssh-discovered:252");
      await expect(recovery.control.reset()).resolves.toEqual({
        state: "missing",
        restarted: true,
        pid: 42,
        reason: null,
      });
      expect(sendLocal).toHaveBeenCalledWith(SSH_APP_SERVER_METHOD, {
        hostId: "remote-ssh-discovered:252",
        action: "reset",
      });
      // 远端原生 app-server 没有 codexhost/*，一次都不该往那条连接上发。
      const forwarded = sendRemote.mock.calls.filter(
        ([method]) => method === SSH_APP_SERVER_METHOD,
      );
      expect(forwarded).toEqual([]);
    } finally {
      f.clients.dispose();
    }
  });

  it("falls back to the local Host when the remote lacks buddy/health", async () => {
    captured.length = 0;
    const sendRemote = vi.fn().mockRejectedValue({ code: -32601, message: "Method not found" });
    const health = { supported: true, healthy: true, checkedAt: 1, status: 200 };
    const sendLocal = vi.fn().mockResolvedValue(health);
    const f = fixture(sendRemote, sendLocal);
    try {
      if (!f.client.buddyHealth) throw new Error("Fixture health client unavailable");
      await expect(f.client.buddyHealth()).resolves.toMatchObject({ supported: true });
      expect(sendRemote).toHaveBeenCalledWith(BUDDY_HEALTH_METHOD, {});
      expect(sendLocal).toHaveBeenCalledWith(BUDDY_HEALTH_METHOD, {});
    } finally {
      f.clients.dispose();
    }
  });
});
