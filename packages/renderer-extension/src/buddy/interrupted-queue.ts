import {
  isArchivedNativeThread,
  isUserFacingNativeThread,
  type BuddyInterrupted,
} from "@codexhost/shared-contracts";
import type { RendererModelClient, RendererThreadTurnState } from "../renderer-model-client.js";
import { assertNativeCodexThread, isMissingNativeThreadError } from "../renderer-native-thread.js";
import { classifyInterruptedRecords } from "./interrupted-sweep.js";

export const INTERRUPTED_QUEUE_STORAGE_KEY = "codexhost.interrupted-queue.v1";
export const AUTO_RESUME_MAX_ATTEMPTS = 3;
/** 一次补录最多按归属复核多少条无标题遗留条目。 */
const ORIGIN_CHECK_LIMIT = 64;
/** 后台发现全量中断的最短间隔；手动补录不受此限制。 */
export const INTERRUPTED_DISCOVERY_INTERVAL_MS = 120_000;
const DISCOVERY_RETRY_MS = 30_000;
// 发现轮询与限流间隔不是整数倍关系，定时器也可能比整点早几毫秒触发；
// 留一点容差，免得多轮扫描都卡在“还差几毫秒”上被整轮丢弃。
const DISCOVERY_CLOCK_TOLERANCE_MS = 5_000;
/** 打开会话时的核对间隔：迟到的终态通知要尽快补上。 */
export const INTERRUPTED_RECONCILE_INTERVAL_MS = 30_000;
/** 侧栏后台核对间隔：没有打开会话时也要发现停下且可继续的会话。 */
export const INTERRUPTED_BACKGROUND_RECONCILE_INTERVAL_MS = 180_000;

/**
 * 条目已无法恢复或归档：会话在 Host 上已不存在，或它其实不是用户会话
 * （旧版本误入队列的子代理 / Guardian 复核 Thread）。两种情况都就地移出队列。
 */
export class InterruptedEntryGoneError extends Error {
  readonly threadId: string;

  constructor(threadId: string, message = "会话已不存在，已移出中断队列。") {
    super(message);
    this.name = "InterruptedEntryGoneError";
    this.threadId = threadId;
  }
}
type Status = BuddyInterrupted["threads"][number]["status"];
export interface InterruptedQueueEntry {
  hostId: string;
  threadId: string;
  turnId: string;
  title: string;
  status: Status;
  /** 自动续接已提交的次数；手动恢复不增加。达到上限后只保留手动入口。 */
  autoResumeAttempts?: number;
}
type SettledStatus = "active" | "completed" | "archived" | "vanished";
interface QueueRecord extends Omit<InterruptedQueueEntry, "status"> {
  status: Status | SettledStatus;
  updatedAt: number;
  previousTurnIds?: string[];
}
interface NotificationManager {
  addNotificationCallback(
    methods: string | readonly string[],
    listener: (event: unknown) => void,
  ): () => void;
}
interface Storage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}
const keyFor = (hostId: string, threadId: string) => JSON.stringify([hostId, threadId]);
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) => (typeof value === "string" ? value : "");
const interrupted = (status: unknown): status is Status =>
  status === "failed" || status === "interrupted" || status === "cancelled";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
/**
 * 原生把手动停止和崩溃留下的半途回合都报成 interrupted，只有见过 turn/interrupt
 * 的 Host 能区分。Host 的单会话扫描是唯一裁决点：没有结论时返回 `false` 或 `null`，
 * 调用方维持原有的入队行为，绝不把“问不到”当成“用户停止过”。
 *
 * 侧栏后台轮询会反复核对同一批次的行，重复查询会把请求量放大；结论按
 * (Host, 会话, 回合) 缓存：已确认的停止永久复用（换回合自然换键），否定与读取失败
 * 只在结算前合并并发请求，结算后删除，等待下一次核对重新确认。
 */
function createUserStopCheck() {
  const answers = new Map<string, Promise<boolean | null>>();
  return (
    client: RendererModelClient,
    hostId: string,
    threadId: string,
    turnId: string,
  ): Promise<boolean | null> => {
    if (!client.buddyInterrupted) return Promise.resolve(null);
    const key = JSON.stringify([hostId, threadId, turnId]);
    const cached = answers.get(key);
    if (cached) return cached;
    const answer = (async () => {
      try {
        const scan = await client.buddyInterrupted?.(threadId);
        const stopped = scan?.stoppedTurns;
        return stopped
          ? stopped.some((entry) => entry.threadId === threadId && entry.turnId === turnId)
          : null;
      } catch {
        return null;
      }
    })();
    answers.set(key, answer);
    // 只记住“确实是手动停止”：否定可能只是 Host 还没收到 turn/interrupt 或读取失败，
    // 下次核对必须重新问，否则会把这个回合误判成可恢复中断。
    void answer.then((value) => {
      if (value !== true) answers.delete(key);
    });
    while (answers.size > 512) {
      const oldest = answers.keys().next().value;
      if (oldest === undefined) break;
      answers.delete(oldest);
    }
    return answer;
  };
}

// 队列消费通知，并由可见窗口低频全量发现补上漏掉终态通知的会话；
// 打开会话时另有单会话核对。启动和连接重绑本身不扫描历史。
export function createInterruptedQueue(options: {
  getHostIds(): string[];
  getManager(hostId: string): Partial<NotificationManager> | null;
  getClient(hostId: string): RendererModelClient | null;
  storage?: Storage;
}) {
  const entries = new Map<string, QueueRecord>();
  const listeners = new Set<() => void>();
  const bindings = new Map<string, { manager: NotificationManager; stop(): void }>();
  const excluded = new Set<string>();
  /**
   * 已按 Thread 归属核对过、确认是用户会话的无标题条目，记录核对时使用的客户端。
   * 记录客户端而不是布尔值：换连接后必须重新核对，否则新 Host 上的同 ID 会话会被永久跳过。
   */
  const originChecked = new Map<string, RendererModelClient>();
  const pending = new Set<string>();
  const errors = new Map<string, string>();
  const subscriptionErrors = new Map<string, string>();
  const stoppedByHost = createUserStopCheck();
  let storageError = "";
  let disposed = false;
  const emit = () => {
    for (const listener of listeners) listener();
  };

  function readStorage(): void {
    try {
      const saved: unknown = JSON.parse(
        options.storage?.getItem(INTERRUPTED_QUEUE_STORAGE_KEY) ?? "[]",
      );
      if (!Array.isArray(saved)) throw new Error("Invalid interrupted queue data");
      for (const value of saved) {
        const entry = record(value);
        if (
          !text(entry.hostId) ||
          !text(entry.threadId) ||
          !text(entry.turnId) ||
          typeof entry.title !== "string" ||
          typeof entry.updatedAt !== "number" ||
          !Number.isFinite(entry.updatedAt) ||
          !(
            interrupted(entry.status) ||
            ["active", "completed", "archived", "vanished"].includes(text(entry.status))
          )
        )
          continue;
        const key = keyFor(entry.hostId as string, entry.threadId as string);
        if ((entries.get(key)?.updatedAt ?? -1) < entry.updatedAt)
          entries.set(key, {
            ...entry,
            autoResumeAttempts:
              typeof entry.autoResumeAttempts === "number" &&
              Number.isFinite(entry.autoResumeAttempts) &&
              entry.autoResumeAttempts >= 0
                ? Math.floor(entry.autoResumeAttempts)
                : undefined,
            previousTurnIds: Array.isArray(entry.previousTurnIds)
              ? entry.previousTurnIds
                  .filter((id): id is string => typeof id === "string")
                  .slice(-64)
              : [],
          } as unknown as QueueRecord);
      }
    } catch (failure) {
      storageError = `中断队列读取失败：${message(failure)}`;
    }
  }
  readStorage();

  function put(entry: Omit<QueueRecord, "updatedAt">): QueueRecord {
    readStorage();
    const key = keyFor(entry.hostId, entry.threadId);
    const previous = entries.get(key);
    const previousTurnIds = new Set(previous?.previousTurnIds ?? []);
    if (previous && previous.turnId !== entry.turnId) previousTurnIds.add(previous.turnId);
    const next = {
      ...entry,
      previousTurnIds: [...previousTurnIds].slice(-64),
      updatedAt: Math.max(Date.now(), (entries.get(key)?.updatedAt ?? 0) + 1),
    };
    entries.set(key, next);
    // 已处理回合保留有限的墓碑，防止迟到通知和其他窗口的旧状态重新入队。
    const settled = [...entries.entries()]
      .filter(([, value]) => !interrupted(value.status))
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    for (const [oldKey] of settled.slice(1000)) entries.delete(oldKey);
    try {
      options.storage?.setItem(
        INTERRUPTED_QUEUE_STORAGE_KEY,
        JSON.stringify([...entries.values()]),
      );
      storageError = options.storage ? "" : "中断队列无法持久保存，请检查本机存储权限。";
    } catch (failure) {
      storageError = `中断队列保存失败：${message(failure)}`;
    }
    emit();
    return next;
  }
  const same = (entry: InterruptedQueueEntry | QueueRecord) => {
    readStorage();
    const current = entries.get(keyFor(entry.hostId, entry.threadId));
    return current?.turnId === entry.turnId && interrupted(current.status);
  };
  const remove = (entry: InterruptedQueueEntry | QueueRecord, status: SettledStatus) => {
    if (same(entry)) put({ ...entry, status });
    originChecked.delete(keyFor(entry.hostId, entry.threadId));
  };
  // 会话已被删除或 rollout 丢失时无法再恢复或归档；保留墓碑，避免迟到通知重新入队。
  // 用户主动操作时由面板展示清理结果，后台核对时在这里留下原因。
  function vanished(
    entry: InterruptedQueueEntry | QueueRecord,
    report = false,
    reason = "会话已不存在，已移出中断队列。",
  ): InterruptedEntryGoneError {
    remove(entry, "vanished");
    if (report) errors.set(entry.hostId, `${reason.replace(/。$/u, "")}：${entry.title}`);
    emit();
    return new InterruptedEntryGoneError(entry.title || entry.threadId, reason);
  }
  // 恢复与归档都不能无限等待：连接卡住时让用户看到失败并可重试。
  async function bounded<T>(operation: Promise<T>, timeoutMs: number, timeout: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(timeout)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  const readMetadata = <T>(operation: Promise<T>) =>
    bounded(operation, 20_000, "会话读取超时，请检查连接后重试。");

  // 核对单个会话，补偿客户端闪退或重连期间错过的终态通知。调用方只传入界面上
  // 已经渲染的原生会话，从不遍历 thread/list 历史；打开会话用较短间隔，
  // 侧栏后台轮询用较长间隔，避免对每个可见行反复读取。
  const reconciling = new Set<string>();
  // 每个会话最近一次核对的时间；间隔由调用方按界面信号选择。
  const reconciledAt = new Map<string, number>();
  // 后台发现按 Host 限流：一次全量核对会读取多个会话并可能调用 Laya，
  // 不能因为窗口重绘或存储事件被反复触发。
  const discovering = new Set<string>();
  const discoveredAt = new Map<string, number>();
  const RECONCILE_RETRY_MS = 10_000;

  async function reconcile(
    hostId: string,
    threadId: string,
    optionsForCall: { intervalMs?: number } = {},
  ): Promise<void> {
    if (disposed) return;
    const key = keyFor(hostId, threadId);
    const client = options.getClient(hostId);
    if (!client?.requestThreadProjection || !client.readThreadTurnState) return;
    if (excluded.has(key) || reconciling.has(key)) return;
    const intervalMs = optionsForCall.intervalMs ?? INTERRUPTED_RECONCILE_INTERVAL_MS;
    const checkedAt = reconciledAt.get(key);
    const now = Date.now();
    if (checkedAt !== undefined && now - checkedAt < intervalMs) return;
    // 高频界面扫描只做内存限流；到点后才解析持久化队列。
    readStorage();
    reconciledAt.set(key, now);
    reconciling.add(key);
    try {
      // 先读最新回合：健康会话只产生这一次读取，只有确实需要补录时才读取标题和归属。
      const state = await readMetadata(client.readThreadTurnState(threadId));
      if (disposed || options.getClient(hostId) !== client) return;
      readStorage();
      const previous = entries.get(key);
      // 归档与系统派生 Thread 不是可恢复的中断：前者用户已经处理过，后者没有独立会话语义。
      // 它们也可能根本没有侧栏行，只能在这里按原生状态清掉，否则旧记录会永远留着。
      if (state.archived || state.derived) {
        // 派生归属是会话本身的属性，记进 excluded 后连迟到的终态通知也不会再入队；
        // 归档可以撤销，只落墓碑，用户取消归档后新的中断仍能重新入队。
        if (state.derived) excluded.add(key);
        if (previous && interrupted(previous.status))
          remove(previous, state.archived ? "archived" : "completed");
        return;
      }
      // 记录过的中断已经继续运行：漏掉 turn/started 时，打开会话按原生状态清掉旧记录。
      if (state.running) {
        if (previous && interrupted(previous.status)) remove(previous, "completed");
        return;
      }
      if (!state.turnId) return;
      // 手动停止是用户的终态决定，不是待恢复的中断。判断依据只在 Host 手里：
      // 它见过 turn/interrupt，原生状态却与崩溃同形，所以要先问 Host。
      // 停止后官方也可能以 failed 收尾，同样不能当成可恢复回合。
      if (
        interrupted(state.status) &&
        (await stoppedByHost(client, hostId, threadId, state.turnId)) === true
      ) {
        // 同一回合的旧记录就地落墓碑；更早回合的记录也不该再显示。
        if (previous && interrupted(previous.status)) remove(previous, "completed");
        return;
      }
      // 同一回合已有记录：原生 completed 不代表已经交付，保留原有的中断判断。
      if (previous && interrupted(previous.status) && previous.turnId === state.turnId) return;
      // 会话已经进入新回合，旧回合的中断记录不再可恢复。
      const stale = previous && interrupted(previous.status) ? previous : null;
      const dropStale = () => {
        if (stale) remove(stale, "completed");
      };
      let status = interrupted(state.status) ? state.status : null;
      if (!status) {
        // 官方把“以命令或错误收尾、没有 Assistant 交付”的回合标为 completed，界面却仍显示可继续；
        // 这类回合交给 Host 的单会话扫描用 Laya 复核，确认中断后才补入队列。
        if (
          (state.turnStatus !== "completed" && state.turnStatus !== "succeeded") ||
          !client.buddyInterrupted
        ) {
          dropStale();
          return;
        }
        const scan = await client.buddyInterrupted(threadId);
        if (disposed || options.getClient(hostId) !== client) return;
        status = scan.runningThreadIds.includes(threadId)
          ? null
          : (scan.threads.find(
              (entry) => entry.threadId === threadId && entry.turnId === state.turnId,
            )?.status ?? null);
        if (!status) {
          dropStale();
          return;
        }
      }
      const value = record(
        await readMetadata(
          client.requestThreadProjection("thread/read", {
            threadId,
            includeTurns: false,
          }),
        ),
      );
      if (disposed || options.getClient(hostId) !== client) return;
      const thread = record(value.thread);
      // 读取标题期间会话可能已经开始新回合：原生状态已经变化时不再补入旧回合。
      if (record(thread.status).type === "active") {
        dropStale();
        return;
      }
      const latest =
        Array.isArray(thread.turns) && thread.turns.length > 0 ? record(thread.turns.at(-1)) : null;
      if (latest && typeof latest.id === "string" && latest.id !== state.turnId) {
        dropStale();
        return;
      }
      // 归档是用户已经处理过的终态，只落墓碑、不进 excluded（取消归档后新中断仍可入队）。
      if (isArchivedNativeThread(thread)) {
        dropStale();
        return;
      }
      if (
        !isUserFacingNativeThread(thread) ||
        thread.modelProvider === "codexhost" ||
        thread.cliVersion === "codexhost"
      ) {
        excluded.add(key);
        dropStale();
        return;
      }
      assertNativeCodexThread(thread, threadId);
      readStorage();
      const current = entries.get(key);
      if (
        current?.status === "archived" ||
        current?.status === "vanished" ||
        current?.previousTurnIds?.includes(state.turnId) ||
        (current?.turnId === state.turnId && current.status !== "active") ||
        (current?.status === "active" && current.turnId !== state.turnId)
      )
        return;
      put({
        hostId,
        threadId,
        turnId: state.turnId,
        title: (text(thread.name) || text(thread.preview) || threadId).slice(0, 160),
        status,
      });
    } catch {
      // 浏览会话时的读取失败不写入队列；连接或会话稍后可用时再重试。
      reconciledAt.set(key, Date.now() - intervalMs + RECONCILE_RETRY_MS);
    } finally {
      reconciling.delete(key);
    }
  }

  async function enrich(entry: QueueRecord, manager: NotificationManager): Promise<void> {
    const client = options.getClient(entry.hostId);
    if (!client?.requestThreadProjection) return;
    const key = keyFor(entry.hostId, entry.threadId);
    try {
      const value = record(
        await readMetadata(
          client.requestThreadProjection("thread/read", {
            threadId: entry.threadId,
            includeTurns: false,
          }),
        ),
      );
      readStorage();
      if (
        disposed ||
        bindings.get(entry.hostId)?.manager !== manager ||
        options.getManager(entry.hostId) !== manager ||
        options.getClient(entry.hostId) !== client ||
        entries.get(key) !== entry
      )
        return;
      const thread = record(value.thread);
      if (isArchivedNativeThread(thread)) {
        put({ ...entry, status: "archived" });
        return;
      }
      if (
        !isUserFacingNativeThread(thread) ||
        thread.modelProvider === "codexhost" ||
        thread.cliVersion === "codexhost"
      ) {
        excluded.add(key);
        put({ ...entry, status: "completed" });
        return;
      }
      assertNativeCodexThread(thread, entry.threadId);
      errors.delete(entry.hostId);
      put({
        ...entry,
        title: (text(thread.name) || text(thread.preview) || entry.title).slice(0, 160),
      });
    } catch (failure) {
      if (
        !disposed &&
        entries.get(key) === entry &&
        bindings.get(entry.hostId)?.manager === manager &&
        options.getManager(entry.hostId) === manager &&
        options.getClient(entry.hostId) === client
      ) {
        // 只有确定不存在才移出队列；超时、断连等读取失败仍保留供重试。
        if (isMissingNativeThreadError(failure)) vanished(entry, true);
        else {
          errors.set(entry.hostId, `会话信息暂不可读：${message(failure)}`);
          emit();
        }
      }
    }
  }

  /** 终态通知先入队，再向 Host 复核；确认是用户停止的回合就地落墓碑。 */
  function dropIfStopped(
    hostId: string,
    manager: NotificationManager,
    threadId: string,
    turnId: string,
  ): void {
    const client = options.getClient(hostId);
    if (!client) return;
    void stoppedByHost(client, hostId, threadId, turnId).then((stopped) => {
      if (stopped !== true || disposed) return;
      // 复核期间可能已经开始新回合、换了连接或被其他窗口处理；
      // 迟到的结论只能移出它自己那一回合。
      if (options.getManager(hostId) !== manager || options.getClient(hostId) !== client) return;
      readStorage();
      const current = entries.get(keyFor(hostId, threadId));
      if (current?.turnId === turnId && interrupted(current.status)) remove(current, "completed");
    });
  }

  function receive(hostId: string, manager: NotificationManager, notification: unknown): void {
    if (
      disposed ||
      bindings.get(hostId)?.manager !== manager ||
      options.getManager(hostId) !== manager
    )
      return;
    const event = record(notification);
    const params = record(event.params);
    const thread = record(params.thread);
    const threadId = text(params.threadId) || text(thread.id);
    if (!threadId) return;
    const key = keyFor(hostId, threadId);
    readStorage();
    const previous = entries.get(key);
    if (event.method === "thread/started") {
      if (isArchivedNativeThread(thread)) {
        // 归档可以撤销，只落墓碑；取消归档后新的中断仍能重新入队。
        if (previous) put({ ...previous, status: "archived" });
        return;
      }
      if (
        !isUserFacingNativeThread(thread) ||
        thread.modelProvider === "codexhost" ||
        thread.cliVersion === "codexhost"
      ) {
        excluded.add(key);
        if (previous) put({ ...previous, status: "completed" });
      }
      return;
    }
    if (event.method === "thread/archived") {
      put({
        hostId,
        threadId,
        turnId: previous?.turnId ?? "archived",
        title: previous?.title ?? threadId,
        status: "archived",
      });
      return;
    }
    if (excluded.has(key)) return;
    const turn = record(params.turn);
    const turnId = text(turn.id);
    if (!turnId || previous?.previousTurnIds?.includes(turnId)) return;
    const base = { hostId, threadId, turnId, title: previous?.title || threadId };
    if (event.method === "turn/started") {
      if (previous?.turnId === turnId) return;
      put({ ...base, status: "active" });
    } else if (event.method === "turn/completed") {
      // 新回合开始后的旧终态，以及已经处理的同回合通知，都不能重新入队。
      if (
        previous?.status === "archived" ||
        (previous?.status === "active" && previous.turnId !== turnId) ||
        (previous?.turnId === turnId && previous.status !== "active")
      )
        return;
      if (!interrupted(turn.status) && turn.status !== "completed" && turn.status !== "succeeded")
        return;
      const next = put({ ...base, status: interrupted(turn.status) ? turn.status : "completed" });
      if (!interrupted(next.status)) return;
      // 原生把手动停止报成 interrupted；入队后立刻向 Host 复核，是用户停下的回合
      // 就地落成墓碑。终态通知本身必须同步入队，否则界面会漏掉这一帧的队列变化。
      // 停止后也可能以 failed 收尾，那条路径不在这里逐条查 Host（每次终态都多一轮
      // 原生读取），由低频核对与提交续接前的拦截负责。
      if (turn.status === "interrupted") void dropIfStopped(hostId, manager, threadId, turnId);
      void enrich(next, manager);
    }
  }

  function refresh(): void {
    if (disposed) return;
    const hostIds = new Set(options.getHostIds());
    for (const [hostId, binding] of bindings) {
      if (!hostIds.has(hostId) || options.getManager(hostId) !== binding.manager) {
        binding.stop();
        bindings.delete(hostId);
      }
    }
    for (const hostId of hostIds) {
      const manager = options.getManager(hostId);
      if (bindings.has(hostId) || !manager?.addNotificationCallback) continue;
      const typed = manager as NotificationManager;
      const binding = { manager: typed, stop: () => {} };
      bindings.set(hostId, binding);
      try {
        binding.stop = typed.addNotificationCallback(
          ["thread/started", "turn/started", "turn/completed", "thread/archived"],
          (event) => receive(hostId, typed, event),
        );
        if (subscriptionErrors.delete(hostId)) emit();
      } catch (failure) {
        bindings.delete(hostId);
        subscriptionErrors.set(hostId, `中断事件订阅失败：${message(failure)}`);
        emit();
      }
    }
  }

  /**
   * 旧版本把子代理 / Guardian 复核 Thread 当成用户会话入了队，标题退化成 Thread ID。
   * 这些会话可能已经被归档，`thread/list`（未归档）不再返回，Host 也就报不出
   * `derivedThreadIds`；因此对“标题就是会话 ID”的遗留条目按需复核一次真实归属。
   * 只读取元数据，结果按会话缓存，持续存在的用户会话不会被反复读取。
   */
  // 队列里可能残留不可恢复的记录：已归档、系统派生 Thread，或原生 rollout 已经不存在。
  // 侧栏只为可见会话挂行，子代理与 Guardian 复核更是从不渲染，单会话核对永远覆盖不到
  // 它们，因此需要一个按连接主动核对一遍的入口。
  const sweeping = new Set<string>();
  const countInterrupted = (hostId: string) =>
    [...entries.values()].filter((entry) => entry.hostId === hostId && interrupted(entry.status))
      .length;
  async function sweep(
    hostId: string,
  ): Promise<{ cleared: number; remaining: number; unchecked: number }> {
    const client = options.getClient(hostId);
    const readState = client?.readThreadTurnState;
    if (disposed || !client || !readState || sweeping.has(hostId))
      return { cleared: 0, remaining: 0, unchecked: 0 };
    const readTurn = (threadId: string) => readState.call(client, threadId);
    sweeping.add(hostId);
    const stillConnected = () => !disposed && options.getClient(hostId) === client;
    let cleared = 0;
    try {
      readStorage();
      const candidates = [...entries.values()].filter(
        (entry) => entry.hostId === hostId && interrupted(entry.status),
      );
      const { verdicts, unchecked } = await classifyInterruptedRecords(
        candidates,
        // 逐条读取沿用核对时的 20 秒上限：卡住的连接只能保留记录，不能卡住整轮清理。
        (threadId) => readMetadata(readTurn(threadId)),
        { shouldContinue: stillConnected },
      );
      if (!stillConnected()) {
        // 连接中途断开时不再写存储，但要如实报告还留了多少条，不能显示成已清空。
        readStorage();
        return { cleared, remaining: countInterrupted(hostId), unchecked };
      }
      for (const { entry, verdict } of verdicts) {
        // 读不到的条目保留：超时和断连不等于会话消失。
        if (verdict === "keep" || verdict === "unreadable") continue;
        if (verdict === "gone") vanished(entry);
        else {
          if (verdict === "derived") excluded.add(keyFor(entry.hostId, entry.threadId));
          remove(entry, verdict === "archived" ? "archived" : "completed");
        }
        cleared += 1;
      }
      readStorage();
      const remaining = countInterrupted(hostId);
      if (cleared > 0) errors.delete(hostId);
      return { cleared, remaining, unchecked };
    } finally {
      sweeping.delete(hostId);
      emit();
    }
  }

  // 面板只显示当前连接的记录，但残留的不可恢复记录分散在各个 Host 上；
  // 用户看不到那些行，也就没有入口清理。这里按已连接 Host 逐个核对，
  // 串行执行，避免一次点击把所有连接同时打满。
  async function sweepAll(): Promise<{
    cleared: number;
    remaining: number;
    unchecked: number;
    offline: number;
    hosts: number;
  }> {
    let cleared = 0;
    let remaining = 0;
    let unchecked = 0;
    let hosts = 0;
    const checked = new Set<string>();
    for (const hostId of new Set(options.getHostIds())) {
      if (disposed) break;
      if (!options.getClient(hostId)?.readThreadTurnState) continue;
      const result = await sweep(hostId);
      cleared += result.cleared;
      remaining += result.remaining;
      unchecked += result.unchecked;
      checked.add(hostId);
      hosts += 1;
    }
    if (disposed) return { cleared, remaining, unchecked, offline: 0, hosts };
    // 未连接或读不到原生状态的 Host 本轮无法核对，这些记录既没清掉也没有原因。
    // 单独计数，避免面板把“没检查”说成“队列已空”，也不误导用户反复点击。
    readStorage();
    const offline = [...entries.values()].filter(
      (entry) => interrupted(entry.status) && !checked.has(entry.hostId),
    ).length;
    return { cleared, remaining, unchecked, offline, hosts };
  }

  async function dropUntitledDerived(hostId: string, client: RendererModelClient): Promise<void> {
    if (!client.requestThreadProjection) return;
    const candidates = [...entries.values()].filter((entry) => {
      const key = keyFor(hostId, entry.threadId);
      return (
        entry.hostId === hostId &&
        interrupted(entry.status) &&
        !excluded.has(key) &&
        originChecked.get(key) !== client &&
        (entry.title.trim() === "" || entry.title === entry.threadId)
      );
    });
    if (candidates.length === 0) return;
    // 一次补录最多复核这么多条：存量幽灵条目是有限的历史问题，不追赶新条目。
    const queue = candidates.slice(0, ORIGIN_CHECK_LIMIT);
    for (const entry of queue) originChecked.set(keyFor(hostId, entry.threadId), client);
    const worker = async () => {
      for (;;) {
        const entry = queue.shift();
        if (!entry) return;
        try {
          const value = record(
            await readMetadata(
              client.requestThreadProjection?.("thread/read", {
                threadId: entry.threadId,
                includeTurns: false,
              }) ?? Promise.resolve({}),
            ),
          );
          if (disposed || options.getClient(hostId) !== client) return;
          if (isUserFacingNativeThread(value.thread)) continue;
          readStorage();
          const current = entries.get(keyFor(hostId, entry.threadId));
          if (!current || !interrupted(current.status) || current.turnId !== entry.turnId) continue;
          excluded.add(keyFor(hostId, entry.threadId));
          put({ ...current, status: "completed" });
        } catch {
          // 读取失败只代表这次核对没结论；下一轮补录再试。
          originChecked.delete(keyFor(hostId, entry.threadId));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
  }

  // 全量发现只用来补“事件和界面都看不到”的会话：跳过运行中、外部 Harness、
  // 已处理回合和本轮扫描期间被其他窗口改过的记录，不覆盖更新的事件状态。
  async function importInterrupted(hostId: string, client: RendererModelClient): Promise<number> {
    const scan = client.buddyInterrupted;
    if (!scan) throw new Error("当前连接无法补录历史中断。");
    readStorage();
    const before = new Map(entries);
    const result = await scan.call(client);
    if (disposed || options.getClient(hostId) !== client) return 0;
    readStorage();
    // 手动停止是终态：Host 明确报告的这些回合不再入队，已排队的旧记录就地落墓碑。
    for (const stopped of result.stoppedTurns ?? []) {
      const queued = entries.get(keyFor(hostId, stopped.threadId));
      if (queued?.turnId === stopped.turnId && interrupted(queued.status))
        remove(queued, "completed");
    }
    const running = new Set(result.runningThreadIds);
    // Host 扫到系统派生 Thread（子代理、Guardian 复核）时会把身份报回来。
    // 这些会话在旧版本里可能已经进了队列，只剩一串 Thread ID 可看；确认身份后
    // 直接移出，而不是等用户在界面上一条条点“归档”。
    for (const threadId of result.derivedThreadIds ?? []) {
      const key = keyFor(hostId, threadId);
      const stale = entries.get(key);
      if (!stale || !interrupted(stale.status)) continue;
      excluded.add(key);
      put({ ...stale, status: "completed" });
    }
    const candidates = result.threads.filter((entry) => {
      const key = keyFor(hostId, entry.threadId);
      const previous = entries.get(key);
      return (
        entry.owner === "codex" &&
        !running.has(entry.threadId) &&
        !excluded.has(key) &&
        entries.get(key) === before.get(key) &&
        previous?.status !== "archived" &&
        previous?.status !== "vanished" &&
        !previous?.previousTurnIds?.includes(entry.turnId) &&
        !(previous?.turnId === entry.turnId && previous.status === "completed")
      );
    });
    // 旧版 Host 的发现接口仍会把派生 Thread 和已归档会话报成可恢复条目，
    // 入队前用原生读取确认一次。读不到的照旧入队（等核对时再判），
    // 本轮没核对到的留到下一轮，避免一次补录把连接打满。
    const readState = client.readThreadTurnState?.bind(client);
    const verdicts = new Map<string, string>();
    if (readState && candidates.length > 0) {
      const classified = await classifyInterruptedRecords(
        candidates.map((entry) => ({ threadId: entry.threadId })),
        (threadId) => readMetadata(readState(threadId)),
        { shouldContinue: () => !disposed && options.getClient(hostId) === client },
      );
      if (disposed || options.getClient(hostId) !== client) return result.unreadable;
      for (const { entry, verdict } of classified.verdicts) verdicts.set(entry.threadId, verdict);
    }
    for (const entry of candidates) {
      const key = keyFor(hostId, entry.threadId);
      const verdict = verdicts.get(entry.threadId);
      // 已入队的不可恢复记录同时落成墓碑：否则它们会一直占着每轮核对的名额。
      const queued = entries.get(key);
      if (verdict === "derived") {
        excluded.add(key);
        if (queued && interrupted(queued.status)) remove(queued, "completed");
        continue;
      }
      if (verdict === "archived" || verdict === "gone") {
        if (queued && interrupted(queued.status))
          remove(queued, verdict === "archived" ? "archived" : "vanished");
        continue;
      }
      // 本轮没核对到的留到下一轮补录，不猜测它是可恢复会话。
      if (readState && verdict === undefined) continue;
      put({ ...entry, hostId });
    }
    await dropUntitledDerived(hostId, client);
    if (disposed || options.getClient(hostId) !== client) return 0;
    return result.unreadable;
  }

  async function act(
    entry: InterruptedQueueEntry,
    action: "resume" | "archive",
    model?: string,
    source: "manual" | "auto" = "manual",
  ): Promise<void> {
    const key = keyFor(entry.hostId, entry.threadId);
    if (!same(entry)) throw new Error("队列中的会话状态已改变。");
    if (source === "auto" && action === "resume") {
      readStorage();
      const current = entries.get(key);
      if (!current || current.turnId !== entry.turnId || !interrupted(current.status))
        throw new Error("队列中的会话状态已改变。");
      if ((current.autoResumeAttempts ?? 0) >= AUTO_RESUME_MAX_ATTEMPTS)
        throw new Error("自动续接次数已达上限，请手动恢复。");
    }
    if (pending.has(key)) throw new Error("该会话正在处理中，请勿重复操作。");
    const client = options.getClient(entry.hostId);
    if (
      !client?.requestThreadProjection ||
      !client.readThreadTurnState ||
      (action === "resume" && !client.buddyContinue)
    ) {
      throw new Error("当前连接无法处理该会话。");
    }
    const ensureCurrent = () => {
      if (disposed || options.getClient(entry.hostId) !== client || !same(entry))
        throw new Error("连接或会话状态已改变。");
    };
    // 用户重新发起操作时，之前那次读取或清理的提示不再有意义。
    errors.delete(entry.hostId);
    pending.add(key);
    emit();
    try {
      let value: Record<string, unknown>;
      let state: RendererThreadTurnState;
      try {
        value = record(
          await readMetadata(
            client.requestThreadProjection("thread/read", {
              threadId: entry.threadId,
              includeTurns: false,
            }),
          ),
        );
        ensureCurrent();
        assertNativeCodexThread(value.thread, entry.threadId);
        // 旧版本可能把子代理 / Guardian 复核 Thread 入了队；恢复或归档它们会把消息
        // 送进别人的子会话。确认归属不是用户会话后直接移出，不再提交任何请求。
        if (!isUserFacingNativeThread(value.thread)) {
          excluded.add(key);
          throw vanished(entry, true, "该会话是系统派生的子会话，已移出中断队列。");
        }
        // 归档的 rollout 已移进 archived_sessions，恢复它只会读不到历史，归档它则一定
        // 返回“no rollout found”。这里就地落墓碑，让两种操作都得到确定结论。
        if (isArchivedNativeThread(value.thread)) {
          remove(entry, "archived");
          // 归档请求本来就是要把这条记录移出队列；已经归档就已是想要的结果，不必报错。
          if (action === "archive") return;
          throw new InterruptedEntryGoneError(
            entry.title || entry.threadId,
            "会话已归档，已移出中断队列。",
          );
        }
        state = await readMetadata(client.readThreadTurnState(entry.threadId));
      } catch (failure) {
        if (isMissingNativeThreadError(failure)) throw vanished(entry);
        throw failure;
      }
      ensureCurrent();
      // Laya 补录的条目在原生状态下可能仍是 completed（结尾没有 Assistant 交付）；
      // 是否真的完成由 Host 续接时再次核对，这里只排除识别不到状态或已换回合的条目。
      const settled =
        (state.turnStatus === undefined && state.status === null) ||
        (state.status !== null && !interrupted(state.status));
      if (state.running || state.turnId !== entry.turnId || settled) {
        remove(entry, "completed");
        throw new Error("会话已运行或最新回合已改变，已移出中断队列。");
      }
      // 队列里可能残留手动停止前排入的记录：用户的停止是终态决定，提交继续只会白跑一次。
      // 就地落成墓碑，之后再点恢复或自动续接也不会重新出现。
      if (action === "resume") {
        const stopped =
          (await stoppedByHost(client, entry.hostId, entry.threadId, entry.turnId)) === true;
        ensureCurrent();
        if (stopped) {
          remove(entry, "completed");
          throw new Error("该会话已被手动停止，不会继续执行。");
        }
      }
      if (source === "auto" && action === "resume") {
        readStorage();
        const current = entries.get(key);
        if (!current || current.turnId !== entry.turnId || !interrupted(current.status))
          throw new Error("队列中的会话状态已改变。");
        put({ ...current, autoResumeAttempts: (current.autoResumeAttempts ?? 0) + 1 });
      }
      // 提交步骤超时只代表结果未知：保留条目，由用户查看会话后决定是否重试。
      const submit = (operation: Promise<void>) =>
        bounded(operation, 60_000, "提交结果未知，请先查看该会话状态后再重试。");
      if (action === "archive") {
        try {
          await submit(
            Promise.resolve(
              client.requestThreadProjection("thread/archive", { threadId: entry.threadId }),
            ).then(() => undefined),
          );
        } catch (failure) {
          // 队列与原生历史短暂不一致时，重新归档会得到“no rollout found”；
          // 这说明 rollout 已经不在 sessions 里，归档目标已经达成，按成功处理。
          if (isMissingNativeThreadError(failure)) remove(entry, "archived");
          else throw failure;
        }
      } else {
        await submit(
          model
            ? (client.buddyContinue?.(entry.threadId, entry.turnId, model) ?? Promise.resolve())
            : (client.buddyContinue?.(entry.threadId, entry.turnId) ?? Promise.resolve()),
        );
      }
      if (!disposed && options.getClient(entry.hostId) === client)
        remove(entry, action === "archive" ? "archived" : "completed");
    } finally {
      pending.delete(key);
      emit();
    }
  }

  return {
    refresh,
    reconcile,
    sweep,
    sweepAll,
    hosts(): string[] {
      return [...new Set(options.getHostIds())];
    },
    list(hostId: string): InterruptedQueueEntry[] {
      return [...entries.values()]
        .filter(
          (entry): entry is QueueRecord & { status: Status } =>
            entry.hostId === hostId && interrupted(entry.status),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt);
    },
    problem: (hostId: string) =>
      storageError || subscriptionErrors.get(hostId) || errors.get(hostId) || "",
    isPending: (entry: InterruptedQueueEntry) => pending.has(keyFor(entry.hostId, entry.threadId)),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    syncStorage() {
      readStorage();
      emit();
    },
    resume: (entry: InterruptedQueueEntry, model?: string, options?: { auto?: boolean }) =>
      act(entry, "resume", model, options?.auto ? "auto" : "manual"),
    archive: (entry: InterruptedQueueEntry) => act(entry, "archive"),
    async importHistory(hostId: string): Promise<number> {
      const client = options.getClient(hostId);
      if (!client?.buddyInterrupted) throw new Error("当前连接无法补录历史中断。");
      return importInterrupted(hostId, client);
    },
    /**
     * 后台发现：与手动补录共享同一套幂等规则，但按 Host 限流且吞掉失败。
     * 未渲染、未打开、也没收到终态通知的会话只能靠这条路径补进队列。
     */
    async discover(hostId: string): Promise<void> {
      const client = options.getClient(hostId);
      if (!client?.buddyInterrupted || discovering.has(hostId)) return;
      const checkedAt = discoveredAt.get(hostId);
      const now = Date.now();
      if (
        checkedAt !== undefined &&
        now - checkedAt < INTERRUPTED_DISCOVERY_INTERVAL_MS - DISCOVERY_CLOCK_TOLERANCE_MS
      )
        return;
      discovering.add(hostId);
      discoveredAt.set(hostId, now);
      try {
        await importInterrupted(hostId, client);
      } catch {
        // 后台发现失败不打扰用户，也不能一直等到下个完整周期才重试。
        discoveredAt.set(
          hostId,
          Date.now() - INTERRUPTED_DISCOVERY_INTERVAL_MS + DISCOVERY_RETRY_MS,
        );
      } finally {
        discovering.delete(hostId);
      }
    },
    dispose() {
      disposed = true;
      discovering.clear();
      originChecked.clear();
      for (const binding of bindings.values()) binding.stop();
      bindings.clear();
      listeners.clear();
    },
  };
}
export type InterruptedQueue = ReturnType<typeof createInterruptedQueue>;
