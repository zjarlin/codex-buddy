/**
 * 原生 Codex Thread 的归属判定：只有用户会话能进入中断恢复、待确认等面向用户的队列。
 *
 * Codex 会在同一 `thread/list` 里返回多种与用户无关的 Thread：
 * - 标题生成 Thread（`ephemeral` / `threadSource: "thread_title"`）
 * - 子代理 Thread（`thread_spawn`，`threadSource: "subagent"` 或列表里的 `subAgentThreadSpawn`）
 * - Guardian 审批复核 Thread（`threadSource: "guardian_review"`，`source.subagent.other`)
 *
 * 这些 Thread 没有用户可读标题，`name` / `preview` 为空，标题会退化成 Thread ID，
 * 用户在界面上只能看到一串 UUID；它们也不该被自动续接或归档。
 */

const DERIVED_THREAD_SOURCES = new Set([
  "subagent",
  "subAgent",
  "subAgentThreadSpawn",
  "subAgentReview",
  "subAgentCompact",
  "subAgentOther",
  "guardian_review",
]);

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * 原生 Subagent Thread 在 `source` 里的描述。
 *
 * 官方协议写作 `subAgent`，但落盘到 rollout / state 时是 `subagent`；
 * 列表行、通知与 `thread/read` 结果可能取任意一种，因此两种都要接受。
 */
function subagentSourceOf(thread: Record<string, unknown>): Record<string, unknown> | null {
  const source = record(thread.source);
  if (!source) return null;
  return record(source.subAgent) ?? record(source.subagent);
}

/**
 * 原生 Subagent Thread 的父 Thread。
 *
 * 官方同时使用两种形态：扁平的 `parentThreadId`，以及嵌套的
 * `source.subAgent.thread_spawn.parent_thread_id`。列表行、通知与 `thread/read`
 * 结果都可能只带其中一种，因此两种都要接受。
 */
export function nativeSubagentParentOf(thread: unknown): string | null {
  const value = record(thread);
  if (!value) return null;
  const flat = value.parentThreadId;
  if (typeof flat === "string" && flat !== "") return flat;
  const spawn = record(subagentSourceOf(value)?.thread_spawn);
  const nested = spawn?.parent_thread_id;
  return typeof nested === "string" && nested !== "" ? nested : null;
}

/** 标题生成 Thread：既不出现在侧栏，也没有可恢复的历史。 */
export function isEphemeralNativeThread(thread: unknown): boolean {
  const value = record(thread);
  if (!value) return false;
  if (value.ephemeral === true) return true;
  return (
    text(value.threadSource) === "thread_title" || text(value.thread_source) === "thread_title"
  );
}

/**
 * 系统派生 Thread：子代理、Guardian 复核等。它们的运行由父 Thread 或官方流程负责，
 * 用户无法直接输入，失败也不该进入面向用户的中断恢复队列。
 */
export function isDerivedNativeThread(thread: unknown): boolean {
  const value = record(thread);
  if (!value) return false;
  if (nativeSubagentParentOf(value) !== null) return true;
  if (DERIVED_THREAD_SOURCES.has(text(value.threadSource))) return true;
  if (DERIVED_THREAD_SOURCES.has(text(value.thread_source))) return true;
  // `source` 既可能是字符串（"vscode"），也可能是 `{ subagent: { ... } }`。
  if (subagentSourceOf(value)) return true;
  // 官方用这个字段表示该 Thread 不接受直接输入，子代理行恒为 false。
  if (value.canAcceptDirectInput === false) return true;
  // 投影后的 Thread 行会给子代理带上 agent 昵称；用户会话没有这个字段。
  return text(value.agentNickname) !== "";
}

/**
 * 原生 `thread/read` 不返回归档标记，只把 rollout 移进 `archived_sessions/`。
 * 归档是用户已经处理过的终态：既不能恢复，也不该继续留在中断队列里。
 */
export function isArchivedNativeThread(thread: unknown): boolean {
  const value = record(thread);
  if (!value) return false;
  if (value.archived === true) return true;
  return /(^|[\\/])archived_sessions([\\/]|$)/u.test(text(value.path));
}

/** 面向用户的会话：既不是标题生成 Thread，也不是系统派生 Thread。 */
export function isUserFacingNativeThread(thread: unknown): boolean {
  return !isEphemeralNativeThread(thread) && !isDerivedNativeThread(thread);
}
