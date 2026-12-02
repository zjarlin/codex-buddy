import { describe, expect, it } from "vitest";

import {
  isArchivedNativeThread,
  isDerivedNativeThread,
  isEphemeralNativeThread,
  isUserFacingNativeThread,
  nativeSubagentParentOf,
} from "../src/index.js";

const userThread = {
  id: "user",
  source: "vscode",
  threadSource: "user",
  modelProvider: "sub2api",
  cliVersion: "0.172.0",
  name: "Fix the build",
  preview: "Fix the build",
};

describe("native Thread origin", () => {
  it("accepts a user Thread even though it is not a Subagent", () => {
    expect(isUserFacingNativeThread(userThread)).toBe(true);
    expect(isDerivedNativeThread(userThread)).toBe(false);
    expect(nativeSubagentParentOf(userThread)).toBeNull();
  });

  it("rejects title generation Threads", () => {
    expect(isEphemeralNativeThread({ ephemeral: true })).toBe(true);
    expect(isEphemeralNativeThread({ threadSource: "thread_title" })).toBe(true);
    expect(isEphemeralNativeThread({ thread_source: "thread_title" })).toBe(true);
    expect(isUserFacingNativeThread({ ephemeral: true })).toBe(false);
  });

  it("rejects Subagent Threads in both parent shapes", () => {
    const flattened = { threadSource: "subagent", parentThreadId: "parent" };
    const nested = {
      threadSource: "subAgentThreadSpawn",
      source: { subagent: { thread_spawn: { parent_thread_id: "parent", depth: 1 } } },
    };
    expect(nativeSubagentParentOf(flattened)).toBe("parent");
    expect(nativeSubagentParentOf(nested)).toBe("parent");
    expect(isUserFacingNativeThread(flattened)).toBe(false);
    expect(isUserFacingNativeThread(nested)).toBe(false);
    // 列表行有时只带 source，没有 parentThreadId。
    expect(isDerivedNativeThread({ source: { subagent: { other: "guardian" } } })).toBe(true);
    expect(isUserFacingNativeThread({ canAcceptDirectInput: false })).toBe(false);
    // 投影后的 Thread 行只保留 agent 昵称，没有 source 与 threadSource。
    expect(isUserFacingNativeThread({ agentNickname: "Chandrasekhar" })).toBe(false);
    expect(isUserFacingNativeThread({ agentNickname: "" })).toBe(true);
  });

  it("rejects Guardian review Threads", () => {
    expect(isUserFacingNativeThread({ threadSource: "guardian_review" })).toBe(false);
    expect(isUserFacingNativeThread({ thread_source: "guardian_review" })).toBe(false);
    expect(isUserFacingNativeThread({ threadSource: "subAgentReview" })).toBe(false);
    expect(isUserFacingNativeThread({ threadSource: "subAgentCompact" })).toBe(false);
  });

  it("does not treat missing or unrelated metadata as derived", () => {
    expect(isUserFacingNativeThread(null)).toBe(true);
    expect(isUserFacingNativeThread(undefined)).toBe(true);
    expect(isUserFacingNativeThread({})).toBe(true);
    expect(isUserFacingNativeThread({ threadSource: "user", canAcceptDirectInput: null })).toBe(
      true,
    );
    expect(isUserFacingNativeThread({ threadSource: "futureSourceKind" })).toBe(true);
  });

  it("recognises archived rollouts from the flag or the archived_sessions path", () => {
    expect(isArchivedNativeThread({ archived: true })).toBe(true);
    expect(
      isArchivedNativeThread({ path: "/home/u/.codex/archived_sessions/rollout-1.jsonl" }),
    ).toBe(true);
    expect(
      isArchivedNativeThread({ path: "C:\\Users\\u\\.codex\\archived_sessions\\r.jsonl" }),
    ).toBe(true);
    expect(isArchivedNativeThread({ path: "/home/u/.codex/sessions/rollout-1.jsonl" })).toBe(false);
    // 名字里带 archived_sessions 但不是路径段时不能误判。
    expect(
      isArchivedNativeThread({ path: "/home/u/.codex/archived_sessions_backup/x.jsonl" }),
    ).toBe(false);
    expect(isArchivedNativeThread({ archived: false })).toBe(false);
    expect(isArchivedNativeThread(null)).toBe(false);
  });
});
