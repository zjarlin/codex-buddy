import {
  threadOwnershipListResultSchema,
  threadSteeringInspectResultSchema,
  THREAD_REFERENCE_SOURCE_HOST_PARAM,
  THREAD_STEER_DELIVERY_PARAM,
} from "@codexhost/shared-contracts";
import { verifyNativeCodexThread } from "./renderer-native-thread.js";
import { isUnsupportedMethod } from "./renderer-request-sender.js";
import {
  replayTurnStartAfterDrain,
  type RemoteAppServerControl,
} from "./renderer-ssh-app-server.js";

const THREAD_STEERING_INSPECT_METHOD = "codexhost/thread/steering/inspect";
const THREAD_OWNERSHIP_LIST_METHOD = "codexhost/thread/ownership/list";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type RendererMethod = (...args: unknown[]) => unknown;

/**
 * 远端 SSH 项目的 manager 由主进程 RPC 暴露（`kind: "main-process-rpc"`，只有 `sendRequest`），
 * 没有 Desktop 本地的 steer / startTurn / getTurnCoordinator 绑定。draining 自愈只需要发送通道，
 * 所以请求能力与 steer 改写能力分两层判定，缺后者时只装发送通道。
 */
interface RequestManager {
  sendRequest: RendererMethod;
  getStreamRole?: RendererMethod;
  getConversation?: RendererMethod;
}

interface SteeringManager extends RequestManager {
  steerTurn: RendererMethod;
  startTurn: RendererMethod;
  getTurnCoordinator: RendererMethod;
}

function isRequestManager(value: unknown): value is RequestManager {
  return isRecord(value) && typeof value.sendRequest === "function";
}

function isSteeringManager(value: unknown): value is SteeringManager {
  return (
    isRequestManager(value) &&
    ["steerTurn", "startTurn", "getTurnCoordinator"].every(
      (key) => typeof (value as unknown as Record<string, unknown>)[key] === "function",
    )
  );
}

function submissionHost(manager: SteeringManager): {
  getActiveTurnId(threadId: string): unknown;
  hasPendingTurnStart(threadId: string): unknown;
} {
  const coordinator = manager.getTurnCoordinator();
  const options = isRecord(coordinator) ? coordinator.options : null;
  const host = isRecord(options) ? options.submissionHost : null;
  if (
    !isRecord(host) ||
    typeof host.getActiveTurnId !== "function" ||
    typeof host.hasPendingTurnStart !== "function"
  ) {
    throw new Error("Desktop turn submission binding is unavailable");
  }
  return {
    getActiveTurnId: (threadId) => (host.getActiveTurnId as RendererMethod).call(host, threadId),
    hasPendingTurnStart: (threadId) =>
      (host.hasPendingTurnStart as RendererMethod).call(host, threadId),
  };
}

type SteeringMethodName = "sendRequest" | "steerTurn";

function installSteeringMethods(
  manager: RequestManager,
  replacements: Partial<Record<SteeringMethodName, RendererMethod>>,
): (name: SteeringMethodName) => void {
  const originalPrototype: object | null = Object.getPrototypeOf(manager);
  const overrides: object = Object.create(originalPrototype);
  // 远端 manager 没有 steerTurn，不能把它列进改写名单（否则会被替换成 undefined）。
  const names = (["sendRequest", "steerTurn"] as const).filter(
    (name) => typeof replacements[name] === "function",
  );
  const descriptors = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(manager, name)]),
  );
  for (const name of names) {
    const own = descriptors.get(name);
    // Desktop's RpcTarget forbids own properties over RPC, including functions.
    // Override inherited methods on a private prototype, never on the instance
    // or the shared class prototype. Plain-object targets retain their own shape.
    Object.defineProperty(own ? manager : overrides, name, {
      configurable: own?.configurable ?? true,
      enumerable: own?.enumerable ?? false,
      writable: true,
      value: replacements[name],
    });
  }
  if (names.some((name) => !descriptors.get(name))) {
    Object.setPrototypeOf(manager, overrides);
  }
  return (name) => {
    const own = descriptors.get(name);
    const holder = own ? manager : overrides;
    if (Reflect.get(holder, name) === replacements[name]) {
      if (own) Object.defineProperty(manager, name, own);
      else Reflect.deleteProperty(overrides, name);
    }
    if (
      Object.getPrototypeOf(manager) === overrides &&
      names.every((key) => !Object.hasOwn(overrides, key))
    ) {
      Object.setPrototypeOf(manager, originalPrototype);
    }
  };
}

const INTERRUPTED_QUEUE_REASON = "Interrupted before the steer was accepted.";

async function preserveQueuedFollowUps(
  manager: SteeringManager,
  threadId: string,
): Promise<() => void> {
  const coordinator = manager.getTurnCoordinator();
  if (
    !isRecord(coordinator) ||
    typeof coordinator.loadMessages !== "function" ||
    typeof coordinator.readMessages !== "function" ||
    typeof coordinator.mutate !== "function"
  ) {
    throw new Error("Desktop follow-up queue binding is unavailable");
  }
  await coordinator.loadMessages.call(coordinator, threadId);
  const messages: unknown = coordinator.readMessages.call(coordinator, threadId);
  if (!Array.isArray(messages)) throw new Error("Desktop follow-up queue is unavailable");
  const alreadyPaused = new Set(
    messages
      .filter((message) => isRecord(message) && message.pausedReason != null)
      .map((message) => (message as Record<string, unknown>).id),
  );
  return () => {
    // A real interrupted terminal pauses Desktop's queue. Resume only pauses introduced
    // by this replacement, including messages queued while cancellation was pending.
    (coordinator.mutate as RendererMethod).call(coordinator, threadId, (current: unknown) => {
      if (!Array.isArray(current)) return current;
      return current.map((message) => {
        if (
          !isRecord(message) ||
          alreadyPaused.has(message.id) ||
          message.pausedReason !== INTERRUPTED_QUEUE_REASON
        )
          return message;
        const resumed = { ...message };
        delete resumed.pausedReason;
        return resumed;
      });
    });
  };
}

/**
 * 远端项目的 `turn/start` 直穿 Desktop 原生 SSH，本机 Host 不在链路上，只有这里能自愈。
 * 命中 draining 时先结束远端那一代原生进程、等新一代就绪，再把同一条请求重放一次。
 */
export interface DrainedTurnRecovery {
  hostId: string;
  control: RemoteAppServerControl;
  isCurrent(): boolean;
  /** 只给测试注入等待/时钟；生产不传，用真实定时器。 */
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

/**
 * For a steer the Host delivers as a new Turn, use Desktop's normal start presentation BEFORE it
 * creates an old-Turn steering Item. Only this operation's outgoing start RPC becomes steer; Host
 * owns stop/wait/start. Official Threads and native same-Turn steering keep Desktop's own steer.
 */
export function installRendererExternalSteering(
  target: unknown,
  sendTurnStart?: (params: unknown, send: (params: unknown) => unknown) => unknown,
  prepareTurnInput?: (params: unknown) => unknown,
  recovery?: DrainedTurnRecovery | null,
): (() => void) | null {
  if (!isRequestManager(target)) return null;
  const manager = target;
  const steering = isSteeringManager(target) ? target : null;
  // 两类形状：Desktop 本地 manager（完整 steer 绑定）与本机 RPC 暴露的远端 manager
  // （`kind: "main-process-rpc"`，只有 sendRequest）。后者只装 draining 自重放，别的 target 一律不碰。
  if (!steering) {
    const kind = isRecord(manager) ? manager.kind : undefined;
    if (kind !== "main-process-rpc" || !recovery) return null;
  }
  const originalSteer = steering ? steering.steerTurn : null;
  const originalSend = manager.sendRequest;
  const routes = new Map<string, { threadId: string; expectedTurnId: string }>();
  // Threads whose Desktop steer presentation is in flight; their outgoing steer names that choice.
  const activeTurnSteers = new Map<string, number>();
  const pending = new Map<
    string,
    { messageId: string; fingerprint: string; promise: Promise<unknown> }
  >();
  let disposed = false;

  // 真正的发送路径：远端只要在这一层之外再加一道“draining 后复位并重放”就够了。
  const dispatch: RendererMethod = function (method, params, options) {
    const messageId = isRecord(params) ? params.clientUserMessageId : null;
    const route =
      typeof messageId === "string" && isRecord(params)
        ? routes.get(`${params.threadId}\u0000${messageId}`)
        : undefined;
    if (
      method !== "turn/start" ||
      !isRecord(params) ||
      !route ||
      route.threadId !== params.threadId
    ) {
      // The same outgoing boundary also covers Desktop's locally queued starts.
      // Attachment preparation is connection-scoped and leaves native/local input alone.
      if (method === "turn/start" && sendTurnStart) {
        return sendTurnStart(params, (input) => {
          if (disposed) throw new Error("External submission binding was disposed");
          return originalSend.call(manager, method, input, options);
        });
      }
      if (
        method === "turn/steer" &&
        isRecord(params) &&
        typeof params.threadId === "string" &&
        activeTurnSteers.has(params.threadId)
      ) {
        params = { ...params, [THREAD_STEER_DELIVERY_PARAM]: "activeTurn" };
      }
      return originalSend.call(manager, method, params, options);
    }
    if (disposed) return Promise.reject(new Error("External steering binding was disposed"));
    return Promise.resolve(
      originalSend.call(
        manager,
        "turn/steer",
        {
          threadId: route.threadId,
          expectedTurnId: route.expectedTurnId,
          clientUserMessageId: messageId,
          input: params.input,
          additionalContext: params.additionalContext,
          responsesapiClientMetadata: params.responsesapiClientMetadata,
          ...(params[THREAD_REFERENCE_SOURCE_HOST_PARAM] !== undefined
            ? { [THREAD_REFERENCE_SOURCE_HOST_PARAM]: params[THREAD_REFERENCE_SOURCE_HOST_PARAM] }
            : {}),
          [THREAD_STEER_DELIVERY_PARAM]: "newTurn",
        },
        options,
      ),
    ).then((response) => {
      if (!isRecord(response) || typeof response.turnId !== "string" || !response.turnId) {
        throw new Error("External steering returned no replacement Turn identity");
      }
      return {
        turn: {
          id: response.turnId,
          status: "inProgress",
          items: [],
          error: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
          itemsView: "full",
        },
      };
    });
  };

  const send: RendererMethod = function (method, params, options) {
    if ((method === "turn/start" || method === "turn/steer") && prepareTurnInput) {
      params = prepareTurnInput(params);
    }
    if (method !== "turn/start" || !recovery) return dispatch(method, params, options);
    // 请求只准备一次；复位后重放的仍是同一份输入（同一个 clientUserMessageId）。
    const input = params;
    const threadId = isRecord(input) ? input.threadId : null;
    return replayTurnStartAfterDrain({
      hostId: recovery.hostId,
      control: recovery.control,
      isCurrent: recovery.isCurrent,
      attempt: () => Promise.resolve(dispatch(method, input, options)),
      ...(recovery.sleep
        ? { sleep: (ms: number) => recovery.sleep?.(ms) ?? Promise.resolve() }
        : {}),
      ...(recovery.now ? { now: () => recovery.now?.() ?? Date.now() } : {}),
      ...(typeof threadId === "string" && threadId
        ? {
            resume: () =>
              Promise.resolve(originalSend.call(manager, "thread/resume", { threadId })),
          }
        : {}),
    });
  };

  /**
   * The Host's delivery for this steer. A Host without steering inspection (an older or remote
   * Host) still answers Thread ownership, where every External Thread stops and restarts; a stock
   * app-server answers neither, so its Thread is confirmed native first.
   */
  const inspectDelivery = async (
    threadId: string,
    text: string | undefined,
  ): Promise<"official" | "activeTurn" | "newTurn"> => {
    try {
      const response = await originalSend.call(manager, THREAD_STEERING_INSPECT_METHOD, {
        threadId,
        ...(text !== undefined ? { text } : {}),
      });
      return threadSteeringInspectResultSchema.parse(response).delivery;
    } catch (error) {
      if (!isUnsupportedMethod(error, THREAD_STEERING_INSPECT_METHOD)) throw error;
    }
    let ownershipResponse: unknown;
    try {
      ownershipResponse = await originalSend.call(manager, THREAD_OWNERSHIP_LIST_METHOD, {
        threadIds: [threadId],
      });
    } catch (error) {
      if (!isUnsupportedMethod(error, THREAD_OWNERSHIP_LIST_METHOD)) throw error;
      await verifyNativeCodexThread(
        (method, params) => originalSend.call(manager, method, params),
        threadId,
      );
      return "official";
    }
    const ownership = threadOwnershipListResultSchema.parse(ownershipResponse);
    const owner = ownership.threads.find((thread) => thread.threadId === threadId)?.owner;
    if (!owner) throw new Error("Thread ownership could not be resolved for steering");
    return owner === "codex" ? "official" : "newTurn";
  };

  // 只有具备 Desktop 本地 steer 绑定的 manager 才会走到这里（远端 manager 不注册该方法）。
  const steer: RendererMethod = async function (...args) {
    if (!steering || !originalSteer)
      throw new Error("External steering is unavailable for this Host");
    const [
      threadId,
      input,
      restoreMessage,
      serviceTier,
      attachments,
      clientUserMessageId,
      additionalContext,
      toolOutput,
      onMessageAdded,
    ] = args;
    if (typeof threadId !== "string") return originalSteer.apply(manager, args);
    const role = manager.getStreamRole?.(threadId);
    // Let Desktop forward to the owning window; its manager performs the replacement.
    if (isRecord(role) && role.role === "follower") return originalSteer.apply(manager, args);
    const conversation = manager.getConversation?.(threadId);
    // 原生远端服务没有 codexhost RPC；同一 Manager 的已加载元数据可确认原生 Thread。
    if (
      isRecord(conversation) &&
      conversation.id === threadId &&
      typeof conversation.modelProvider === "string" &&
      conversation.modelProvider.length > 0 &&
      conversation.modelProvider !== "codexhost"
    ) {
      return originalSteer.apply(manager, args);
    }
    let host: ReturnType<typeof submissionHost> | null = null;
    let expectedTurnId: unknown;
    try {
      host = submissionHost(steering);
      expectedTurnId = host.getActiveTurnId(threadId);
    } catch {
      // Official steering must not depend on our additional presentation binding.
    }
    const text = Array.isArray(input)
      ? input
          .filter((item) => isRecord(item) && typeof item.text === "string")
          .map((item) => (item as Record<string, unknown>).text as string)
          .join("\n")
      : undefined;
    const delivery = await inspectDelivery(threadId, text);
    if (disposed) throw new Error("External steering binding was disposed");
    if (delivery === "official") return originalSteer.apply(manager, args);
    if (delivery === "activeTurn") {
      // Native steering joins the running Turn, which is exactly Desktop's own steer presentation.
      // The outgoing steer names this delivery so the Host follows it rather than deciding again.
      activeTurnSteers.set(threadId, (activeTurnSteers.get(threadId) ?? 0) + 1);
      try {
        return await originalSteer.apply(manager, args);
      } finally {
        const remaining = (activeTurnSteers.get(threadId) ?? 1) - 1;
        if (remaining > 0) activeTurnSteers.set(threadId, remaining);
        else activeTurnSteers.delete(threadId);
      }
    }
    if (!host) throw new Error("Desktop turn submission binding is unavailable");
    const currentRole = manager.getStreamRole?.(threadId);
    if (isRecord(currentRole) && currentRole.role === "follower")
      return originalSteer.apply(manager, args);
    if (
      !Array.isArray(input) ||
      input.length === 0 ||
      input.some((item) => {
        if (!isRecord(item)) return true;
        if (item.type === "text") return typeof item.text !== "string";
        if (item.type === "localImage") return typeof item.path !== "string" || !item.path;
        if (item.type === "image") return typeof item.url !== "string" || !item.url;
        return true;
      }) ||
      !input.some(
        (item) =>
          isRecord(item) &&
          (item.type !== "text" || (typeof item.text === "string" && item.text.trim())),
      )
    ) {
      throw new Error("External steering requires non-empty text or image input");
    }
    // Keep image-only follow-ups intact. Host validates saved paths before stopping the Turn.
    if (toolOutput != null) throw new Error("External steering cannot replace a tool response");
    if (!isRecord(restoreMessage) || !isRecord(restoreMessage.context)) {
      throw new Error("Desktop steering message context is unavailable");
    }
    const messageId =
      typeof clientUserMessageId === "string" && clientUserMessageId
        ? clientUserMessageId
        : typeof restoreMessage.id === "string" && restoreMessage.id
          ? restoreMessage.id
          : crypto.randomUUID();
    const fingerprint = JSON.stringify(input);
    const existing = pending.get(threadId);
    if (existing) {
      if (existing.messageId === messageId && existing.fingerprint === fingerprint)
        return existing.promise;
      throw new Error("This Thread is already changing direction");
    }
    if (expectedTurnId != null && (typeof expectedTurnId !== "string" || !expectedTurnId)) {
      throw new Error("Desktop active Turn identity is invalid");
    }
    if (expectedTurnId == null && host.hasPendingTurnStart(threadId)) {
      throw new Error("Previous Turn submission has not been confirmed yet");
    }
    const context = restoreMessage.context;
    const routeKey = `${threadId}\u0000${messageId}`;
    if (typeof expectedTurnId === "string") routes.set(routeKey, { threadId, expectedTurnId });
    const promise = Promise.resolve()
      .then(async () => {
        if (disposed) throw new Error("External steering binding was disposed");
        const resumeQueue = await preserveQueuedFollowUps(steering, threadId);
        if (disposed) throw new Error("External steering binding was disposed");
        const response = await steering.startTurn(
          threadId,
          {
            request: {
              threadId,
              input,
              clientUserMessageId: messageId,
              additionalContext,
              responsesapiClientMetadata: restoreMessage.responsesapiClientMetadata,
              cwd: restoreMessage.cwd,
              serviceTier,
              model: null,
              effort: null,
              collaborationMode: context.collaborationMode ?? null,
            },
            context: {
              attachments: attachments ?? [],
              commentAttachments: context.commentAttachments ?? [],
              mcpAppModelContextAttachments: context.mcpAppModelContextAttachments,
              useAppServerPermissionDefault: true,
            },
          },
          onMessageAdded,
        );
        if (
          !isRecord(response) ||
          !isRecord(response.turn) ||
          typeof response.turn.id !== "string"
        ) {
          throw new Error("Desktop returned no replacement Turn identity");
        }
        try {
          resumeQueue();
        } catch {
          // Never turn an accepted input into a failed delivery (and invite a retry).
          console.error("codexhost could not restore follow-up queue state after steering");
        }
        return { turnId: response.turn.id };
      })
      .finally(() => {
        routes.delete(routeKey);
        pending.delete(threadId);
      });
    pending.set(threadId, { messageId, fingerprint, promise });
    return promise;
  };

  const restoreMethod = installSteeringMethods(
    manager,
    steering ? { sendRequest: send, steerTurn: steer } : { sendRequest: send },
  );
  return () => {
    disposed = true;
    if (steering) restoreMethod("steerTurn");
    // In-flight starts must fail closed, not accidentally become ordinary start RPCs.
    if (pending.size === 0) {
      restoreMethod("sendRequest");
    } else {
      void Promise.allSettled([...pending.values()].map(({ promise }) => promise)).then(() => {
        restoreMethod("sendRequest");
      });
    }
  };
}
