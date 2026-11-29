// 每条 SSH Git 命令都作为**单个命令行字符串**交给远端 shell，受 Linux
// `MAX_ARG_STRLEN`（131072 字节）约束；超出时远端直接报 "Argument list too long"。
// 路径条数多的仓库（几千个改动 / 暂存文件）必须分批下发，不能一次全塞进一条命令。
// 预算按最坏情况估算：路径里的每个 `'` 会被 quote 成 `'\''`，长度最多放大 4 倍。
const PATH_BATCH_BUDGET = 24_000;

export function batchGitPaths(paths: readonly string[], budget = PATH_BATCH_BUDGET): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const path of paths) {
    const cost = path.length * 4 + 8;
    if (current.length > 0 && size + cost > budget) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(path);
    size += cost;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
