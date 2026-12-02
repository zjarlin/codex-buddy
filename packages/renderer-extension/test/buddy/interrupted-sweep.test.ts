import { describe, expect, it, vi } from "vitest";
import type { RendererThreadTurnState } from "../../src/renderer-model-client.js";
import {
  classifyInterruptedRecords,
  INTERRUPTED_SWEEP_LIMIT,
} from "../../src/buddy/interrupted-sweep.js";

const state = (overrides: Partial<RendererThreadTurnState> = {}): RendererThreadTurnState => ({
  running: false,
  status: "failed",
  turnId: "turn",
  ...overrides,
});

describe("interrupted queue sweep", () => {
  it("classifies each record from native state", async () => {
    const read = vi.fn(async (threadId: string) => {
      if (threadId === "archived") return state({ archived: true });
      if (threadId === "derived") return state({ derived: true });
      if (threadId === "gone") throw new Error("no rollout found for thread id gone");
      if (threadId === "offline") throw new Error("connection reset");
      return state();
    });
    const result = await classifyInterruptedRecords(
      ["chat", "archived", "derived", "gone", "offline"].map((threadId) => ({ threadId })),
      read,
    );
    expect(result.verdicts.map(({ entry, verdict }) => [entry.threadId, verdict])).toEqual([
      ["chat", "keep"],
      ["archived", "archived"],
      ["derived", "derived"],
      ["gone", "gone"],
      ["offline", "unreadable"],
    ]);
    expect(result.unchecked).toBe(0);
  });

  it("caps one pass and reports how many records were left unread", async () => {
    const candidates = Array.from({ length: INTERRUPTED_SWEEP_LIMIT + 3 }, (_, index) => ({
      threadId: `chat-${index}`,
    }));
    const result = await classifyInterruptedRecords(candidates, async () => state());
    expect(result.verdicts).toHaveLength(INTERRUPTED_SWEEP_LIMIT);
    expect(result.unchecked).toBe(3);
  });

  it("stops early when the connection goes away mid-pass", async () => {
    let calls = 0;
    // 一批并发 3 条；第二批开始前检查一次，断开后就不再发新请求。
    const result = await classifyInterruptedRecords(
      Array.from({ length: 9 }, (_, index) => ({ threadId: `chat-${index}` })),
      async () => {
        calls += 1;
        return state();
      },
      { shouldContinue: () => calls < 3 },
    );
    // 已核对的结论仍然返回；剩下的算未核对，不能显示成“已清空”。
    expect(calls).toBe(3);
    // 已经读完的这一批结论要带回，不能因为断开就丢弃。
    expect(result.verdicts).toHaveLength(3);
    expect(result.unchecked).toBe(6);
  });
});
