import { readlink } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";

const execFileAsync = promisify(execFile);

const requestSchema = z
  .object({
    action: z.enum(["probe", "reset"]),
  })
  .strict();

const PROBE_TIMEOUT_MS = 12_000;
const RESET_KILL_WAIT_MS = 20_000;
const NATIVE_LISTEN = "--listen";
const NATIVE_DAEMON_FLAG = "features.code_mode_host";
const DRAINING = /server is draining|serverShuttingDown/i;

// 只认 Desktop 引导的原生 daemon 与它的 proxy 客户端，绝不能碰到 TUI、VSCode 或
// `/opt/aio-gpt` 另装的 app-server：它们各自的 `--listen` 形态不同，也无人自动拉起。
export function parseProcesses(stdout: string): Array<{ pid: number; args: string }> {
  const rows: Array<{ pid: number; args: string }> = [];
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const args = match[2] ?? "";
    if (!Number.isSafeInteger(pid) || pid <= 0 || !args) continue;
    rows.push({ pid, args });
  }
  return rows;
}

// `codex app-server proxy` 的父进程是 sshd，它是 Desktop 的连接客户端；结尾的
// `--listen unix://` 只属于引导脚本拉起的原生服务端。两者都要排除，因为杀掉 proxy
// 只会让 Desktop 断开重连，不会换代。
export function isProxyProcess(args: string): boolean {
  return /(^|\s)app-server\s+proxy(\s|$)/u.test(args);
}

export function isManagedNativeDaemon(args: string): boolean {
  if (!/app-server/u.test(args)) return false;
  if (isProxyProcess(args)) return false;
  if (!args.includes(NATIVE_DAEMON_FLAG)) return false;
  if (/codexhost\s+remote\s+app-server\s+listener/u.test(args)) return false;
  // `--listen unix://` 可以带也可不带具体 socket；任何非 unix 监听都不属于 Desktop 引导。
  const listenIndex = args.split(/\s+/u).indexOf(NATIVE_LISTEN);
  if (listenIndex < 0) return false;
  const target = args.split(/\s+/u)[listenIndex + 1] ?? "";
  return target === "unix://" || target.startsWith("unix://");
}

async function listProcesses(): Promise<Array<{ pid: number; args: string }>> {
  const { stdout } = await execFileAsync("ps", ["-eo", "pid=,args="], {
    maxBuffer: 8 * 1024 * 1024,
    timeout: 10_000,
  });
  return parseProcesses(stdout);
}

function controlSocket(): string {
  const home = process.env.CODEX_HOME ?? path.join(process.env.HOME ?? os.homedir(), ".codex");
  return path.join(home, "app-server-control", "app-server-control.sock");
}

/** 直接连 symlink 指向的真实 socket：Desktop 换代时会原子替换 symlink，旧文件不保证被删。 */
export async function resolveSocket(): Promise<string> {
  const configured = controlSocket();
  try {
    const target = await readlink(configured);
    return path.isAbsolute(target) ? target : path.resolve(path.dirname(configured), target);
  } catch {
    return configured;
  }
}

interface Frame {
  id: number;
  result?: unknown;
  error?: { code?: unknown; message?: unknown; data?: unknown };
}

// 最小 WebSocket 客户端：本机与远端都只说同一条 JSON-RPC 文本帧协议，这里不引第三方依赖。
class ControlChannel {
  readonly #socket: net.Socket;
  #buffer: Buffer = Buffer.alloc(0);
  #nextId = 0;

  private constructor(socket: net.Socket) {
    this.#socket = socket;
  }

  static async connect(socketPath: string, timeoutMs: number): Promise<ControlChannel> {
    const socket = net.connect({ path: socketPath });
    socket.setNoDelay(true);
    await new Promise<void>((resolve, reject) => {
      const fail = (error: Error): void => {
        socket.destroy();
        reject(error);
      };
      const timer = setTimeout(
        () => fail(new Error("Remote app-server control channel timed out")),
        timeoutMs,
      );
      timer.unref();
      socket.once("error", fail);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.off("error", fail);
        resolve();
      });
    });
    const channel = new ControlChannel(socket);
    await channel.#handshake(timeoutMs);
    return channel;
  }

  async #handshake(timeoutMs: number): Promise<void> {
    const key = Buffer.from(
      // 16 字节随机值，按 WebSocket 握手要求做 base64。
      Array.from({ length: 16 }, () => Math.floor(Math.random() * 256)),
    ).toString("base64");
    this.#socket.write(
      [
        "GET / HTTP/1.1",
        "Host: localhost",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        "",
        "",
      ].join("\r\n"),
    );
    const deadline = Date.now() + timeoutMs;
    const header = await this.#readUntil(Buffer.from("\r\n\r\n"), deadline);
    const status = /^HTTP\/1\.[01] (\d{3})/u.exec(header.toString("latin1"))?.[1];
    if (status !== "101") throw new Error("Remote app-server rejected the control channel");
  }

  async #readUntil(marker: Buffer, deadline: number): Promise<Buffer> {
    for (;;) {
      const index = this.#buffer.indexOf(marker);
      if (index >= 0) {
        const head = this.#buffer.subarray(0, index);
        this.#buffer = this.#buffer.subarray(index + marker.length);
        return head;
      }
      await this.#pull(deadline);
    }
  }

  async #pull(deadline: number): Promise<void> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Remote app-server control channel timed out");
    await new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        this.#socket.off("data", onData);
        this.#socket.off("error", onError);
        this.#socket.off("close", onClose);
      };
      const onData = (chunk: Buffer): void => {
        cleanup();
        this.#buffer = Buffer.concat([this.#buffer, chunk]);
        resolve();
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(error);
      };
      const onClose = (): void => {
        cleanup();
        reject(new Error("Remote app-server control channel closed"));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Remote app-server control channel timed out"));
      }, remaining);
      timer.unref();
      this.#socket.once("data", onData);
      this.#socket.once("error", onError);
      this.#socket.once("close", onClose);
    });
  }

  async call(method: string, params: unknown, timeoutMs = PROBE_TIMEOUT_MS): Promise<Frame> {
    const id = ++this.#nextId;
    this.#socket.write(maskFrame(JSON.stringify({ jsonrpc: "2.0", id, method, params })));
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const payload = await this.#readFrame(deadline);
      let value: unknown;
      try {
        value = JSON.parse(payload);
      } catch {
        continue;
      }
      if (typeof value !== "object" || value === null) continue;
      const frame = value as Frame;
      if (frame.id !== id) continue;
      return frame;
    }
  }

  async #readFrame(deadline: number): Promise<string> {
    const header = await this.#take(2, deadline);
    const opcode = (header[0] ?? 0) & 0x0f;
    let length = (header[1] ?? 0) & 0x7f;
    if (length === 126) length = (await this.#take(2, deadline)).readUInt16BE(0);
    else if (length === 127) {
      const wide = await this.#take(8, deadline);
      const value = wide.readBigUInt64BE(0);
      if (value > BigInt(8 * 1024 * 1024)) throw new Error("Remote frame is too large");
      length = Number(value);
    }
    const payload = length === 0 ? Buffer.alloc(0) : await this.#take(length, deadline);
    if (opcode === 0x8) throw new Error("Remote app-server closed the control channel");
    return payload.toString("utf8");
  }

  async #take(size: number, deadline: number): Promise<Buffer> {
    while (this.#buffer.length < size) await this.#pull(deadline);
    const value = this.#buffer.subarray(0, size);
    this.#buffer = this.#buffer.subarray(size);
    return value;
  }

  close(): void {
    this.#socket.destroy();
  }
}

function maskFrame(payload: string): Buffer {
  const data = Buffer.from(payload, "utf8");
  const length = data.length;
  const header =
    length < 126
      ? Buffer.from([0x81, 0x80 | length])
      : length < 65_536
        ? (() => {
            const head = Buffer.alloc(4);
            head[0] = 0x81;
            head[1] = 0x80 | 126;
            head.writeUInt16BE(length, 2);
            return head;
          })()
        : (() => {
            const head = Buffer.alloc(10);
            head[0] = 0x81;
            head[1] = 0x80 | 127;
            head.writeBigUInt64BE(BigInt(length), 2);
            return head;
          })();
  const mask = Buffer.from([
    Math.floor(Math.random() * 256),
    Math.floor(Math.random() * 256),
    Math.floor(Math.random() * 256),
    Math.floor(Math.random() * 256),
  ]);
  const masked = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) {
    masked[index] = (data[index] ?? 0) ^ (mask[index & 3] ?? 0);
  }
  return Buffer.concat([header, mask, masked]);
}

export function draining(frame: Frame): boolean {
  if (!frame.error) return false;
  const data = frame.error.data;
  const reason =
    typeof data === "object" &&
    data !== null &&
    typeof (data as { reason?: unknown }).reason === "string"
      ? (data as { reason: string }).reason
      : "";
  const message = typeof frame.error.message === "string" ? frame.error.message : "";
  return DRAINING.test(reason) || DRAINING.test(message);
}

export interface SshAppServerDeps {
  listProcesses(): Promise<Array<{ pid: number; args: string }>>;
  connect(socketPath: string): Promise<ControlConnection>;
  kill(pid: number, signal: NodeJS.Signals): void;
  sleep(ms: number): Promise<void>;
  socketPath(): Promise<string>;
  home(): string;
  now(): number;
}

/** 控制通道的最小契约：测试只依赖这两件事，不依赖真实 WebSocket。 */
export interface ControlConnection {
  call(method: string, params: unknown): Promise<Frame>;
  close(): void;
}

export interface SshAppServerProbe {
  state: "running" | "draining" | "missing";
  pid: number | null;
  reason: string | null;
}

export interface SshAppServerReset {
  restarted: boolean;
  pid: number | null;
  state: "running" | "draining" | "missing";
  reason: string | null;
}

/** 与 `sshAppServerResultSchema` 同形；worker 不能引 contracts 包，故在此镜像一份。 */
export type SshAppServerWorkerResult = {
  state: "running" | "draining" | "missing" | "unreachable";
  restarted: boolean;
  pid: number | null;
  reason: string | null;
};

export async function probe(deps: SshAppServerDeps): Promise<SshAppServerProbe> {
  const processes = await deps.listProcesses();
  const daemons = processes.filter((entry) => isManagedNativeDaemon(entry.args));
  const pid = daemons[0]?.pid ?? null;
  // 本机没有任何 Desktop 引导的原生 daemon（例如被外部杀掉、还没重建）时不必连 socket：
  // 复位也无从下手，直接给出 missing 让调用方保留原错误。
  if (pid === null) {
    return { state: "missing", pid: null, reason: "no managed remote app-server process" };
  }
  let channel: ControlConnection | null = null;
  try {
    channel = await deps.connect(await deps.socketPath());
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ECONNREFUSED") {
      return { state: "missing", pid, reason: "remote app-server control channel is absent" };
    }
    return { state: "missing", pid, reason: "remote app-server control channel is unreachable" };
  }
  try {
    await channel.call("initialize", {
      clientInfo: { name: "codexhost-probe", version: "0" },
      capabilities: { experimentalApi: true },
    });
    // `thread/start` 是用户提交消息实际走的顶点；draining 的原生进程会在这里直接拒绝。
    // 用 ephemeral 回合，既不落盘也不消耗预算。
    const response = await channel.call("thread/start", {
      approvalPolicy: "never",
      permissions: ":read-only",
      ephemeral: true,
      cwd: deps.home(),
    });
    if (draining(response)) return { state: "draining", pid, reason: null };
    // 原生进程答复了 RPC 就不是 draining；其它错误（工作目录、线程库）不代表要换代。
    return {
      state: "running",
      pid,
      reason:
        response.error && typeof response.error.message === "string"
          ? response.error.message.slice(0, 500)
          : null,
    };
  } catch (error) {
    return {
      state: "missing",
      pid,
      reason: error instanceof Error ? error.message : "remote app-server probe failed",
    };
  } finally {
    channel.close();
  }
}

async function waitForExit(
  pids: readonly number[],
  timeoutMs: number,
  deps: SshAppServerDeps,
): Promise<boolean> {
  const deadline = deps.now() + timeoutMs;
  for (;;) {
    const alive = (await deps.listProcesses()).filter((entry) => pids.includes(entry.pid));
    if (alive.length === 0) return true;
    if (deps.now() >= deadline) return false;
    await deps.sleep(250);
  }
}

export async function reset(deps: SshAppServerDeps): Promise<SshAppServerReset> {
  const before = await probe(deps);
  if (before.state === "running")
    return {
      restarted: false,
      pid: before.pid,
      state: "running",
      reason: "remote app-server is healthy",
    };
  if (before.pid === null) {
    return {
      restarted: false,
      pid: null,
      state: "missing",
      reason: "no managed remote app-server process",
    };
  }
  // SIGTERM 只会让原生进程进入 draining 且**不会退出**（实测 60 s 仍在）；要换代必须
  // SIGKILL。Desktop 的引导脚本在约 10 s 内重建新一代并重建 socket symlink。
  try {
    deps.kill(before.pid, "SIGKILL");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") {
      return {
        restarted: false,
        pid: before.pid,
        state: "draining",
        reason: "could not stop the draining process",
      };
    }
  }
  const exited = await waitForExit([before.pid], RESET_KILL_WAIT_MS, deps);
  // 退出后这一代就不存在了；Desktop 会在约 10 s 内重建新一代，调用方轮询 probe 等它回来。
  return {
    restarted: exited,
    pid: before.pid,
    state: exited ? "missing" : "draining",
    reason: exited ? null : "draining process did not exit",
  };
}

export function createDefaultDeps(): SshAppServerDeps {
  return {
    listProcesses,
    connect: (socketPath) => ControlChannel.connect(socketPath, PROBE_TIMEOUT_MS),
    kill: (pid, signal) => process.kill(pid, signal),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    socketPath: resolveSocket,
    home: () => process.env.HOME ?? os.homedir(),
    now: () => Date.now(),
  };
}

/**
 * 远端 Worker 的唯一执行入口。它的返回值形状与 `sshAppServerResultSchema` 一致：
 * 任何异常都折叠成 `unreachable`，绝不让远端栈里的细节漏给渲染层。
 */
export async function readSshAppServerOnHost(
  request: unknown,
  deps: SshAppServerDeps = createDefaultDeps(),
): Promise<SshAppServerWorkerResult> {
  try {
    const parsed = requestSchema.parse(request);
    if (parsed.action === "reset") return await reset(deps);
    return { ...(await probe(deps)), restarted: false };
  } catch {
    return {
      state: "unreachable",
      restarted: false,
      pid: null,
      reason: "remote probe failed",
    };
  }
}

const encoded = (globalThis as { __CODEXHOST_APP_SERVER_REQUEST__?: unknown })
  .__CODEXHOST_APP_SERVER_REQUEST__;

// 与 Git message Worker 一样：请求体随源码经 stdin 进入远端 node，避免 argv 长度上限。
if (process.argv[1] === "-") {
  let request: unknown;
  try {
    if (typeof encoded === "string")
      request = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  } catch {
    request = undefined;
  }
  process.stdout.write(JSON.stringify(await readSshAppServerOnHost(request)));
}
