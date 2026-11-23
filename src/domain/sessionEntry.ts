/**
 * 会话 jsonl 条目 → 可渲染消息（工单44，2026-11-23）：快路径整读与「按需前缀读」共用的唯一口径。
 *
 * 为什么单拎出来：同一条映射原先只写在 `piCore.fastRenderMessagesFromJsonl` 里，刀B 的
 * 前缀扫描（src/domain/jsonlPrefix.ts）要用同一套——两处各写一份必然分裂（工单43 遗留 3a
 * 的教训：`custom_message` 只在权威路径认，快路径整条吞掉 → 提示晚到闪烁）。
 *
 * 口径（别在这里加判断）：
 * - `type:"message"` → 原样搬运 `entry.message`（pi 投影里的 Message 形状）。
 * - `type:"custom_message"`（扩展 `appendCustomMessageEntry` 写的那种，压缩指针就是它）→
 *   映射成 pi 投影的 `{role:"custom", customType, content, display}`。
 *   **要不要给人看仍归 domain/customMessage.ts**，这里不做 display 语义判定。
 * - 其余条目（custom / compaction / model_change / …）在这里一律 null：压缩摘要与上下文
 *   编辑是投影语义，不是「文件里的消息行」，由 pi 侧投影决定怎么出。
 */
export interface SessionEntryLike {
  type?: string;
  message?: unknown;
  customType?: unknown;
  content?: unknown;
  display?: unknown;
  timestamp?: unknown;
  [k: string]: unknown;
}

export function messageFromSessionEntry(e: SessionEntryLike | null | undefined): any | null {
  if (!e) return null;
  if (e.type === "message" && e.message) return e.message;
  if (e.type === "custom_message") {
    // display 原样透传（缺省就是 false 语义，由谓词判定）；timestamp 有则带，缺则不补假值
    return {
      role: "custom",
      customType: e.customType,
      content: e.content,
      display: e.display,
      ...(e.timestamp != null ? { timestamp: e.timestamp } : {}),
    };
  }
  return null;
}
