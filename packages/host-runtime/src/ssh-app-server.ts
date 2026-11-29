import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { sshAppServerResultSchema, type SshAppServerResult } from "@codexhost/shared-contracts";
import { desktopSshConnection } from "./desktop-ssh-connection.js";

declare const __CODEXHOST_SSH_APP_SERVER_WORKER__: string;

type Execute = (input: {
  arguments: string[];
  environment: NodeJS.ProcessEnv;
  source: string;
  request: string;
}) => Promise<string>;

const execute: Execute = (input) =>
  new Promise((resolve, reject) => {
    const child = spawn("ssh", input.arguments, {
      env: input.environment,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      signal: AbortSignal.timeout(90_000),
    });
    const chunks: Buffer[] = [];
    let size = 0;
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 256 * 1024) {
        child.kill();
        reject(new Error("SSH app-server response is too large"));
        return;
      }
      chunks.push(chunk);
    });
    child.once("close", (code) => {
      if (code !== 0) reject(new Error("SSH app-server request failed"));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    child.stdin.end(
      `globalThis.__CODEXHOST_APP_SERVER_REQUEST__=${JSON.stringify(input.request)};\n${input.source}`,
    );
  });

function workerSource(): Promise<string> {
  if (typeof __CODEXHOST_SSH_APP_SERVER_WORKER__ === "string") {
    return Promise.resolve(__CODEXHOST_SSH_APP_SERVER_WORKER__);
  }
  return readFile(new URL("./ssh-app-server-worker.bundle.mjs", import.meta.url), "utf8");
}

/**
 * 远端项目的对话直连 Desktop 自己的原生 SSH，不经过本机 Host，所以原生 app-server
 * 换代时没有任何一方能重放那一帧。这里只做一件它能做的事：在远端把已经 draining
 * 的那一代进程杀掉，让 Desktop 的引导脚本拉起新一代，然后由调用方重放。
 */
export class SshAppServerService {
  constructor(
    private readonly environment: NodeJS.ProcessEnv,
    private readonly options: { execute?: Execute; workerSource?: () => Promise<string> } = {},
  ) {}

  async probe(hostId: string): Promise<SshAppServerResult> {
    return this.#request(hostId, "probe");
  }

  async reset(hostId: string): Promise<SshAppServerResult> {
    return this.#request(hostId, "reset");
  }

  async #request(hostId: string, action: "probe" | "reset"): Promise<SshAppServerResult> {
    let connection;
    try {
      connection = await desktopSshConnection(hostId, this.environment);
    } catch (error) {
      return {
        state: "unreachable",
        restarted: false,
        pid: null,
        reason: error instanceof Error ? error.message.slice(0, 500) : "SSH connection unavailable",
      };
    }
    const source = await (this.options.workerSource ?? workerSource)();
    const payload = Buffer.from(JSON.stringify({ action })).toString("base64");
    let stdout: string;
    try {
      stdout = await (this.options.execute ?? execute)({
        arguments: [
          "-T",
          "-o",
          "BatchMode=yes",
          "-o",
          "ConnectTimeout=10",
          "-o",
          "SendEnv=-*",
          ...connection.arguments,
          "node --input-type=module -",
        ],
        environment: this.environment,
        source,
        request: payload,
      });
    } catch (error) {
      return {
        state: "unreachable",
        restarted: false,
        pid: null,
        reason:
          error instanceof Error ? error.message.slice(0, 500) : "SSH app-server request failed",
      };
    }
    try {
      return sshAppServerResultSchema.parse(JSON.parse(stdout));
    } catch {
      return {
        state: "unreachable",
        restarted: false,
        pid: null,
        reason: "remote app-server returned an unexpected payload",
      };
    }
  }
}
