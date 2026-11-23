/**
 * 会话 jsonl「前缀按需读」（工单44 刀B，2026-11-23）：从文件头流式读到 `firstKeptEntryId`
 * 那一行就停，产出「压缩前历史」的消息数组。
 *
 * 为什么不复用快路径的整读：`fastRenderMessagesFromJsonl` 吃的是 `fs.readFileSync` 全量字符串，
 * 700MB 级会话会直接撞 V8 字符串上限（"Cannot create a string longer than 0x1fffffe8"），
 * 那正是需要本模块兜底的场景。所以这里流式读、**读到边界立刻 destroy**，并且双上限封顶：
 *
 * - `MAX_SCAN_BYTES`（30MB）：扫到这么多字节还没碰到边界就放弃（返回 stop:"budget"，
 *   调用方据此**不建折叠区**）。理由：折叠区是「看得见的补偿」，宁可没有，也不能为了它
 *   把一个几百 MB 的会话在启动期读一遍——那是用户明确否掉的「jsonl 全量平铺」变种。
 * - `MAX_KEEP_MESSAGES`（5,000）：保留**最近的** 5000 条（环形窗口，丢最旧的并计数），
 *   被丢的条数回给 UI 做脚注「更早的 N 条省略」。之所以丢最旧的而不是最新的：紧挨压缩点的
 *   那段才是有上下文价值的（摘要从那里往前压的）。
 *
 * 边界口径（与 src/domain/preCompaction.ts 同一份事实）：`firstKeptEntryId` 指向的那条
 * **属于消息区**，所以碰到它就停，不把它收进折叠区数据。
 */
import * as fs from "fs";
import { StringDecoder } from "string_decoder";
import { messageFromSessionEntry, type SessionEntryLike } from "./sessionEntry";

/** 扫描字节上限：超出即放弃折叠区（见头注释的取舍） */
export const MAX_SCAN_BYTES = 30 * 1024 * 1024;
/** 保留条数上限：超出丢最旧的，丢弃数进 omitted */
export const MAX_KEEP_MESSAGES = 5000;

export interface PrefixScanResult {
  /** 压缩前历史（保持文件顺序 = 时间顺序） */
  messages: any[];
  /** 因条数上限被丢掉的更早条数 */
  omitted: number;
  /** 停止原因：boundary=碰到 firstKeptEntryId 行；budget=撞字节上限；eof=读到文件尾也没碰到；
   *  error=读盘失败（文件被删/权限） */
  stop: "boundary" | "budget" | "eof" | "error";
}

/**
 * 从 `file` 头开始读，直到 `stopEntryId` 那一行。
 * 只有 `stop === "boundary"` 时 `messages` 才可信（其余情况调用方必须丢弃）。
 */
export function scanJsonlPrefix(
  file: string,
  stopEntryId: string,
  opts?: { maxBytes?: number; maxMessages?: number }
): Promise<PrefixScanResult> {
  const maxBytes = opts?.maxBytes ?? MAX_SCAN_BYTES;
  const maxMessages = opts?.maxMessages ?? MAX_KEEP_MESSAGES;
  return new Promise<PrefixScanResult>((resolve) => {
    const messages: any[] = [];
    let omitted = 0;
    let scanned = 0;
    let pending = "";
    let settled = false;
    const decoder = new StringDecoder("utf8");

    const done = (stop: PrefixScanResult["stop"]) => {
      if (settled) return;
      settled = true;
      stream.destroy();
      resolve({ messages, omitted, stop });
    };

    /** 处理一整行；返回 true = 碰到边界（调用方立刻停） */
    const takeLine = (ln: string): boolean => {
      if (!ln.trim()) return false;
      let e: SessionEntryLike;
      try {
        e = JSON.parse(ln);
      } catch {
        return false; // 崩溃尾部半行跳过（与 fastRenderMessagesFromJsonl 同口径）
      }
      if (!e) return false;
      if (stopEntryId && (e as any).id === stopEntryId) return true;
      const m = messageFromSessionEntry(e);
      if (!m) return false;
      messages.push(m);
      while (messages.length > maxMessages) {
        messages.shift();
        omitted++;
      }
      return false;
    };

    const stream = fs.createReadStream(file, { highWaterMark: 1024 * 1024 });
    stream.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      scanned += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
      pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
      let nl = pending.indexOf("\n");
      while (nl !== -1) {
        const ln = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        if (takeLine(ln)) return done("boundary");
        nl = pending.indexOf("\n");
      }
      if (scanned > maxBytes) done("budget");
    });
    stream.on("end", () => {
      pending += decoder.end();
      if (pending && takeLine(pending)) return done("boundary");
      done("eof");
    });
    stream.on("error", () => done("error"));
  });
}
