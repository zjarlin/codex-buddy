import { z } from "zod";

export const BUDDY_MODELS_METHOD = "codexhost/buddy/models";
export const BUDDY_CATALOG_SYNC_METHOD = "codexhost/buddy/catalog-sync";
export const BUDDY_JEV_KEY_METHOD = "codexhost/buddy/jev-key";
export const BUDDY_STATUS_METHOD = "codexhost/buddy/status";
export const BUDDY_SETTINGS_METHOD = "codexhost/buddy/settings";
export const BUDDY_CANCEL_METHOD = "codexhost/buddy/cancel";
export const EMERGENCY_PROVIDER_METHOD = "codexhost/emergency/provider";
export const BUDDY_INTERRUPTED_METHOD = "codexhost/buddy/interrupted";
export const BUDDY_CONTINUE_METHOD = "codexhost/buddy/continue";
export const BUDDY_HEALTH_METHOD = "codexhost/buddy/health";
export const nativeContinuationPrompt =
  "继续本会话上一次尚未完成的请求。先核对已有回答、工具结果和当前实际状态，从中断处继续；不要盲目重放已完成的命令、修改或外部操作。若上次请求已经完成，简要说明即可。";
export const buddyContinueSchema = z
  .object({
    threadId: z.string().min(1),
    turnId: z.string().min(1),
    model: z.string().trim().min(1).max(512).optional(),
  })
  .strict();
export const buddyInterruptedParamsSchema = z
  .object({
    /** 只核对这一个会话；省略时扫描当前 Host 的全部未归档会话。 */
    threadId: z.string().trim().min(1).max(512).optional(),
  })
  .strict();
export const buddyInterruptedSchema = z.object({
  threads: z
    .array(
      z.object({
        threadId: z.string(),
        turnId: z.string(),
        title: z.string(),
        status: z.enum(["failed", "interrupted", "cancelled"]),
        owner: z.enum(["codex", "external"]).default("codex"),
      }),
    )
    .default([]),
  runningThreadIds: z.array(z.string()).default([]),
  /**
   * 由用户手动停止的回合。原生终态只有 `interrupted`，与崩溃或客户端退出留下的
   * 半途回合同形；只有见过 `turn/interrupt` 的 Host 能区分。这些回合是用户的终态决定，
   * 不出现在 `threads` 里，也不再参与手动恢复或自动续接。
   */
  stoppedTurns: z.array(z.object({ threadId: z.string(), turnId: z.string() })).default([]),
  /**
   * 扫描中识别为系统派生 Thread（子代理、Guardian 复核、标题生成等）的会话 ID。
   * 它们不会出现在 `threads` 里；客户端据此清掉历史版本误入队列的条目。
   * 省略等价于空数组，旧 Host 不返回该字段时行为不变。
   */
  derivedThreadIds: z.array(z.string()).optional(),
  unreadable: z.number(),
});
export type BuddyInterrupted = z.infer<typeof buddyInterruptedSchema>;
// 单个供应商只回答“当前请求能否到达它”；它不证明某个模型或账号可用。
export const providerHealthSchema = z.object({
  id: z.string().min(1).max(120),
  name: z.string().min(1).max(120),
  baseUrl: z.string().min(1),
  fallback: z.boolean().default(false),
  healthy: z.boolean(),
  status: z.number().int().nullable().default(null),
  reason: z.string().nullable().default(null),
});
// 网关健康检查回答“现在是否可以开始新的续接请求”。providers 保留主供应商和
// 当前会话可用的备用供应商；healthy 表示至少一个目标可用，代理仍按现有顺序切换。
// supported=false 表示当前 Host 还没有这个能力，客户端应退回手动恢复。
export const buddyHealthSchema = z.object({
  supported: z.boolean().default(true),
  healthy: z.boolean(),
  checkedAt: z.number().int().nonnegative(),
  status: z.number().int().nullable().default(null),
  reason: z.string().nullable().default(null),
  providers: z.array(providerHealthSchema).default([]),
});
export const buddyHealthParamsSchema = z
  .object({
    /** 用该会话的显式供应商选择决定检查哪些目标；省略时按主供应商的自动顺序。 */
    threadId: z.string().trim().min(1).max(512).optional(),
  })
  .strict();
export type BuddyHealth = z.infer<typeof buddyHealthSchema>;
export type ProviderHealth = z.infer<typeof providerHealthSchema>;
const buddySettingsShape = {
  enabled: z.boolean().default(true),
  privateMode: z.boolean().default(false),
  role: z.enum(["auto", "git", "io", "executor"]).default("auto"),
  bypass: z.boolean().default(true),
  jev: z.boolean().default(true),
  // System One 模型名同时是网关平台选择器：`typesafe/jev` 或内网 `laya`。
  systemOneModel: z.string().trim().min(1).max(200).default("typesafe/jev"),
  executorModel: z.string().max(200).nullable().default(null),
} as const;
// 持久化读取忽略未知字段，兼容旧规划设置但不再向浏览器暴露。
// 旧隐私开关仅迁移为普通固定模型配置，不再建立执行隔离。
function migratePrivateSettings(settings: z.infer<z.ZodObject<typeof buddySettingsShape>>) {
  if (!settings.privateMode) return settings;
  return {
    ...settings,
    privateMode: false,
    enabled: true,
    executorModel: settings.executorModel === "q3-4b" ? "q3-4b" : "q3-14b",
    role: "executor" as const,
    bypass: false,
    jev: false,
  };
}
export const buddySettingsFileSchema = z
  .object(buddySettingsShape)
  .transform(migratePrivateSettings);
// 浏览器写入仍保持 strict，避免拼写错误或未声明字段静默落盘。
export const buddySettingsSchema = z
  .object(buddySettingsShape)
  .strict()
  .transform(migratePrivateSettings);
export type BuddySettings = z.infer<typeof buddySettingsSchema>;
// JEV 连接单独配置，不进入会回传浏览器的 settings，避免密钥泄露到 renderer。
// apiKey 与 baseURL 均可选：省略表示保持不变，null/空串表示清除该项。
export const buddyJevKeySchema = z
  .object({
    apiKey: z.string().trim().max(400).nullable().optional(),
    baseURL: z.string().trim().max(500).nullable().optional(),
  })
  .strict();
export type BuddyJevKey = z.infer<typeof buddyJevKeySchema>;
// 应急供应商连接配置：apiKey 与 baseURL 均可选；省略表示保持不变，null/空串表示清除该项。
// enabled 控制是否启用故障转移反向代理（仅当已配置时生效）。
export const emergencyProviderConfigSchema = z
  .object({
    apiKey: z.string().trim().max(400).nullable().optional(),
    baseURL: z.string().trim().max(500).nullable().optional(),
    enabled: z.boolean().default(true),
  })
  .strict();
export type EmergencyProviderConfig = z.infer<typeof emergencyProviderConfigSchema>;
export const buddyCatalogSyncSchema = z.object({
  provider: z.string(),
  returned: z.number().int().nonnegative(),
  ids: z.array(z.string()),
});
export type BuddyCatalogSync = z.infer<typeof buddyCatalogSyncSchema>;
export const buddyModelSchema = z.object({
  id: z.string(),
  tier: z.enum(["夯", "垃"]),
  eligible: z.boolean(),
});
export const buddyModelRefreshSchema = z.object({
  returned: z.number().int().nonnegative(),
  synchronized: z.number().int().nonnegative(),
  eligible: z.number().int().nonnegative(),
});
export const buddyDecisionSchema = z.object({
  threadId: z.string(),
  turnId: z.string().nullable(),
  phase: z.enum([
    "discovering",
    "executing",
    "retrying",
    "bypass",
    "completed",
    "failed",
    "cancelled",
  ]),
  role: z.enum(["git", "io", "executor"]),
  difficulty: z.enum(["simple", "standard", "advanced"]),
  score: z.number(),
  reason: z.string(),
  executorModel: z.string().nullable(),
  acceptedModel: z.string().nullable(),
  involvedModels: z.array(z.string()).default([]),
  judgment: z
    .discriminatedUnion("source", [
      z.object({
        source: z.literal("system-one"),
        model: z.string().min(1),
        decisions: z.record(
          z.string(),
          z.object({
            status: z.enum(["automatic", "review", "defer"]),
            strength: z.number(),
            basis: z.enum(["outcome-probability", "confidence-and-probability", "confidence"]),
          }),
        ),
      }),
      // 本地兜底不声称调用过决策模型，也不伪造逐题答案。
      z.object({
        source: z.literal("local-rules"),
        model: z.null(),
        decisions: z.object({}).strict(),
      }),
    ])
    .optional(),
  modelBypass: z
    .object({
      kind: z.literal("git-push"),
      skills: z.array(z.string()),
      skillWarning: z.string().nullable(),
      outcome: z.enum(["pending", "completed", "failed", "cancelled"]),
      successRate: z.number().min(0).max(100).nullable(),
      succeeded: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
    })
    .optional(),
  command: z.string().nullable(),
  exitCode: z.number().nullable(),
  updatedAt: z.string(),
});
export const buddySnapshotSchema = z.object({
  // 旧 Host 的状态可能包含已移除的规划字段；读取时剥离，设置写入仍严格校验。
  settings: buddySettingsFileSchema,
  models: z.array(buddyModelSchema),
  modelRefresh: buddyModelRefreshSchema.optional(),
  decisions: z.array(buddyDecisionSchema),
  // 只回传“是否已配置”，绝不回传密钥本身；baseURL 不是密钥，可回传以便界面显示。
  jevKeyConfigured: z.boolean().default(false),
  jevBaseUrl: z.string().nullable().default(null),
  // 应急供应商：只回传"是否已配置"和"是否启用"，不回传密钥；baseURL 可回传以便界面显示。
  emergencyConfigured: z.boolean().default(false),
  emergencyEnabled: z.boolean().default(false),
  emergencyBaseUrl: z.string().nullable().default(null),
});
export const systemOneModelValues = ["typesafe/jev", "laya"] as const;
export type BuddyModel = z.infer<typeof buddyModelSchema>;
export type BuddyModelRefresh = z.infer<typeof buddyModelRefreshSchema>;
export type BuddyDecision = z.infer<typeof buddyDecisionSchema>;
export type BuddySnapshot = z.infer<typeof buddySnapshotSchema>;
