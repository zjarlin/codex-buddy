import { z } from "zod";

export const SSH_APP_SERVER_METHOD = "codexhost/ssh/app-server";

// 只支持两种远端运维动作：读取原生 app-server 复用的控制通道状态，或强制结束已
// draining 的那一代原生进程。它不是任意进程管理，也不是 SSH 命令代理。
export const sshAppServerParamsSchema = z
  .object({
    hostId: z.string().trim().min(1).max(1024),
    action: z.enum(["probe", "reset"]),
  })
  .strict();
export type SshAppServerParams = z.infer<typeof sshAppServerParamsSchema>;

/** running：能正常开新回合；draining：进程仍在但拒绝新回合；missing：控制通道不存在；unreachable：SSH 或运行时不通。 */
export const sshAppServerStateSchema = z.enum(["running", "draining", "missing", "unreachable"]);
export type SshAppServerState = z.infer<typeof sshAppServerStateSchema>;

export const sshAppServerResultSchema = z
  .object({
    state: sshAppServerStateSchema,
    /** reset 是否真的结束了旧一代原生进程。 */
    restarted: z.boolean().default(false),
    /** 目标原生进程 pid（probe 命中时给出，便于排障）。 */
    pid: z.number().int().positive().nullable().default(null),
    /** 失败原因，只放稳定的短文本，绝不透传远端输出。 */
    reason: z.string().max(2000).nullable().default(null),
  })
  .strict();
export type SshAppServerResult = z.infer<typeof sshAppServerResultSchema>;
