import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SshAppServerService } from "../src/ssh-app-server.js";

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(
    cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function environment(
  connections: unknown[] = [
    { hostId: "remote-ssh-discovered:252", source: "discovered", alias: "okm252" },
  ],
) {
  const directory = await mkdtemp(path.join(tmpdir(), "ssh-app-server-"));
  cleanup.push(directory);
  await writeFile(
    path.join(directory, ".codex-global-state.json"),
    JSON.stringify({ "codex-managed-remote-connections": connections }),
  );
  return { CODEX_HOME: directory } satisfies NodeJS.ProcessEnv;
}

function service(
  env: NodeJS.ProcessEnv,
  execute: (input: {
    arguments: string[];
    environment: NodeJS.ProcessEnv;
    source: string;
    request: string;
  }) => Promise<string>,
) {
  return new SshAppServerService(env, { execute, workerSource: async () => "// worker" });
}

it("runs the worker over SSH on stdin with the saved connection arguments", async () => {
  const env = await environment();
  const execute = vi
    .fn()
    .mockResolvedValue(
      JSON.stringify({ state: "draining", restarted: false, pid: 42, reason: null }),
    );
  const s = service(env, execute);
  await expect(s.probe("remote-ssh-discovered:252")).resolves.toEqual({
    state: "draining",
    restarted: false,
    pid: 42,
    reason: null,
  });
  const input = execute.mock.calls[0]?.[0];
  if (!input) throw new Error("SSH execute was not called");
  expect(input.arguments).toEqual([
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "SendEnv=-*",
    "okm252",
    "node --input-type=module -",
  ]);
  expect(input.source).toBe("// worker");
  expect(JSON.parse(Buffer.from(input.request, "base64").toString("utf8"))).toEqual({
    action: "probe",
  });
});

it("asks for reset without ever passing arbitrary commands", async () => {
  const env = await environment();
  const execute = vi
    .fn()
    .mockResolvedValue(
      JSON.stringify({ state: "missing", restarted: true, pid: 42, reason: null }),
    );
  const s = service(env, execute);
  await expect(s.reset("remote-ssh-discovered:252")).resolves.toMatchObject({ restarted: true });
  const input = execute.mock.calls[0]?.[0];
  expect(JSON.parse(Buffer.from(input?.request ?? "", "base64").toString("utf8"))).toEqual({
    action: "reset",
  });
});

it("reports unreachable when the Host is not a saved SSH connection", async () => {
  const env = await environment();
  const execute = vi.fn();
  const s = service(env, execute);
  await expect(s.probe("remote-ssh-discovered:unknown")).resolves.toMatchObject({
    state: "unreachable",
    restarted: false,
    pid: null,
  });
  expect(execute).not.toHaveBeenCalled();
});

it.each([
  ["ssh exits non-zero", async () => Promise.reject(new Error("ssh: connect refused"))],
  ["stdout is not JSON", async () => Promise.resolve("bash: node: command not found")],
  [
    "payload fails the contract",
    async () => Promise.resolve(JSON.stringify({ state: "running", pid: "42" })),
  ],
])("reports unreachable when %s", async (_label, execute) => {
  const env = await environment();
  const s = service(env, execute as never);
  const result = await s.reset("remote-ssh-discovered:252");
  expect(result.state).toBe("unreachable");
  expect(result.restarted).toBe(false);
  expect(result.pid).toBeNull();
  expect(result.reason).toBeTruthy();
});
