import { expect, it } from "vitest";
import { batchGitPaths } from "../src/git-path-batches.js";

it("keeps every batch small enough for one SSH command line", () => {
  const paths = Array.from({ length: 5_000 }, (_, index) => `src/feature-${index}/index.ts`);
  const batches = batchGitPaths(paths);
  expect(batches.flat()).toEqual(paths);
  // 最坏情况（每个字符都被转义放大 4 倍）也必须留在 128 KiB 以内。
  for (const batch of batches) expect(batch.join("").length * 4).toBeLessThan(131_072);
});

it("never splits a single oversized path into an empty batch", () => {
  const long = "a".repeat(8_000);
  const batches = batchGitPaths([long, "b.ts", long]);
  expect(batches.flat()).toEqual([long, "b.ts", long]);
  expect(batches.every((batch) => batch.length > 0)).toBe(true);
});

it("returns no batches for an empty path list", () => {
  expect(batchGitPaths([])).toEqual([]);
});
