import {
  SSH_APP_SERVER_METHOD,
  sshAppServerResultSchema,
  type SshAppServerResult,
} from "@codexhost/shared-contracts";
import type { RendererRequestOptions } from "./renderer-request-sender.js";

const DRAINING = /server is draining|retry after reconnecting|serverShuttingDown/i;
const THREAD_MISSING = /thread not found|no rollout found for thread id/i;

function errorMessage(error: unknown): string | null {
  return typeof error === "object" && error !== null && "message" in error
    ? typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : null
    : null;
}

function errorReason(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("data" in error)) return null;
  const data = (error as { data?: unknown }).data;
  if (typeof data !== "object" || data === null || !("reason" in data)) return null;
  const reason = (data as { reason?: unknown }).reason;
  return typeof reason === "string" ? reason : null;
}

/** 原生在换代窗口里对 `turn/start` 回的正是这条正文，Desktop 会原样显示成“提交消息时出错”。 */
export function isDrainingFailure(error: unknown): boolean {
  const message = errorMessage(error);
  const reason = errorReason(error);
  return (message !== null && DRAINING.test(message)) || (reason !== null && DRAINING.test(reason));
}

/**
 * 换代后的新一代原生进程只认得磁盘上的 rollout，内存里的 Thread 全部丢失，直接重放
 * 会得到 `thread not found`。要先把 Thread 重新挂上去。
 */
export function isMissingThreadFailure(error: unknown): boolean {
  const message = errorMessage(error);
  return message !== null && THREAD_MISSING.test(message);
}

export interface RemoteAppServerControl {
  /** 结束远端已 draining 的那一代原生进程；Desktop 会在约 10 s 内拉起新一代。 */
  reset(): Promise<SshAppServerResult>;
  /** 只读探测：只看这一代原生进程能不能接新回合。 */
  probe(): Promise<SshAppServerResult>;
}

/** 一条 draining 常常同时命中多条请求；同一台主机同一时刻只允许一次复位。 */
const RESET_COOLDOWN_MS = 60_000;
const RECOVERY_POLL_MS = 1_500;
const RECOVERY_TIMEOUT_MS = 45_000;

const inFlight = new Map<string, Promise<boolean>>();
const lastResetAt = new Map<string, number>();

export function createRemoteAppServerControl(input: {
  hostId: string;
  /**
   * 必须打到**本机 Host**：`codexhost/ssh/app-server` 是本机网关的扩展方法，远端原生
   * app-server 根本没有 `codexhost/*`（会回 -32601），那条连接也不在本机 Host 的链路上。
   */
  sendLocal: (method: string, params: unknown, options?: RendererRequestOptions) => unknown;
  isCurrent(): boolean;
}): RemoteAppServerControl {
  const call = async (action: "probe" | "reset"): Promise<SshAppServerResult> => {
    if (!input.isCurrent()) throw new Error("SSH 连接已变化，请重试。");
    const result = await input.sendLocal(SSH_APP_SERVER_METHOD, {
      hostId: input.hostId,
      action,
    });
    return sshAppServerResultSchema.parse(result);
  };
  return { reset: () => call("reset"), probe: () => call("probe") };
}

/**
 * 远端项目的 `turn/start` 直接落在 Desktop 自己的原生 app-server 上，本机 Host 无法
 * 像本机原生连接那样换代重放。这里在渲染层补最后一道：命中 draining 时结束远端那一代
 * 进程、等新一代就绪，再重放同一条请求一次。成功则用户完全看不到错误。
 */
export async function recoverDrainedTurn(input: {
  hostId: string;
  control: RemoteAppServerControl;
  isCurrent(): boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<boolean> {
  const running = inFlight.get(input.hostId);
  if (running) return running;
  const task = (async () => {
    const now = input.now ?? Date.now;
    const previous = lastResetAt.get(input.hostId);
    // 冷却期内不再杀进程：连续 draining 说明复位解决不了，继续杀只会让会话更不稳。
    if (previous !== undefined && now() - previous < RESET_COOLDOWN_MS) return false;
    // 连接已经换了就别去碰旧 Host 上的进程：那台机器的会话可能正被别人用着。
    if (!input.isCurrent()) return false;
    lastResetAt.set(input.hostId, now());
    const sleep = input.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let reset: SshAppServerResult;
    try {
      reset = await input.control.reset();
    } catch {
      // 复位本身失败（SSH 断了、契约不符）不改变结论：交回原错误，绝不掩盖。
      return false;
    }
    // 只有真的结束了旧一代（或旧一代本来就不在）才值得等它重建。
    if (!reset.restarted && reset.state !== "missing") return false;
    const deadline = now() + RECOVERY_TIMEOUT_MS;
    while (now() < deadline) {
      await sleep(RECOVERY_POLL_MS);
      if (!input.isCurrent()) return false;
      let probed: SshAppServerResult;
      try {
        probed = await input.control.probe();
      } catch {
        return false;
      }
      if (probed.state === "running") return true;
      // SSH 已经不通时继续轮询没有意义，立即交回原错误。
      if (probed.state === "unreachable") return false;
    }
    return false;
  })().finally(() => {
    inFlight.delete(input.hostId);
  });
  inFlight.set(input.hostId, task);
  return task;
}

/** 只做一次复位 + 一次重放；任何失败都回落到原错误，绝不掩盖真正的故障。 */
export async function replayTurnStartAfterDrain<T>(input: {
  hostId: string;
  control: RemoteAppServerControl;
  isCurrent(): boolean;
  attempt: () => Promise<T>;
  /** 重放前把 Thread 重新挂到新一代原生进程上（远端项目才需要）。 */
  resume?: () => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<T> {
  try {
    return await input.attempt();
  } catch (error) {
    if (!isDrainingFailure(error)) throw error;
    const recovered = await recoverDrainedTurn({
      hostId: input.hostId,
      control: input.control,
      isCurrent: input.isCurrent,
      ...(input.sleep ? { sleep: input.sleep } : {}),
      ...(input.now ? { now: input.now } : {}),
    });
    if (!recovered || !input.isCurrent()) throw error;
    if (input.resume) {
      try {
        await input.resume();
      } catch {
        // 新一代可能还没接好这个 Thread；重放会给出真正原因。
      }
    }
    try {
      return await input.attempt();
    } catch (retryError) {
      if (!isMissingThreadFailure(retryError) || !input.resume) throw retryError;
      await input.resume();
      return input.attempt();
    }
  }
}

/** 只给测试用：清空按主机维护的复位状态。 */
export function resetRemoteAppServerRecoveryState(): void {
  inFlight.clear();
  lastResetAt.clear();
}
