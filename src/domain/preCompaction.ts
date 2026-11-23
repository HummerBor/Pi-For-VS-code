/**
 * 压缩前历史分区（工单44，2026-11-23）：哪些消息归「压缩前历史」折叠区、哪些归消息区。
 *
 * 背景（docs/decisions.md §十七 + DIRECTOR 工单44，已取证勿重查）：pi 压缩**不删 jsonl**，
 * 只把 `agent.state.messages` 换成 `buildSessionProjection().messages` —— 以 `firstKeptEntryId`
 * 为界，之前那段历史没有任何渲染路径，用户以为记录丢了。补这条渲染路径，先要把「边界在哪」
 * 算清楚：`firstKeptEntryId` 指向的那条消息**属于消息区**（pi 的 `buildContextEntries` 从它
 * 开始往 contextEntries 里收，见 vendor/pi/dist/bundle/chunks 里 buildContextEntries 实现），
 * 它之前的全归折叠区。
 *
 * 三条硬口径（工单44 验收就按它判）：
 * 1. **绝不重叠**：折叠区 ⊆ prev、消息区 = next 的非摘要部分，同一条不许在两边都出现。
 * 2. **对齐不上就不折**（foldCount=0）：宁可少一个折叠区，也不许把别的会话/别的分支的消息
 *    塞进来。prev 是不是「同一会话的上一版」用**时间戳锚点**判（边界那条的时间戳两边必须
 *    一致），不做文本比对——文本比对既慢，又会被 markdown/附件路径的双向缩写骗。
 * 3. 本模块**不猜「哪些是新的」**：「该不该折」只由调用方用「新 list 里出现 compactionSummary
 *    且摘要条数比上次多」这一条判定（见 webview/features/messageList.ts 的 collectPreCompaction）。
 *
 * 为什么是纯函数：真机会话一次性 1500+ 条，边界算错就是「丢记录」或「一条画两遍」，
 * 必须能被 node 裸跑用例逐条钉住（scripts/test/preCompaction.test.mjs）。
 */

/** 消息的最小形状（protocol.SessionMessage 的结构性子集，避免 domain ↔ core 反向依赖） */
export interface MessageLike {
  role?: string;
  timestamp?: unknown;
  [k: string]: unknown;
}

export function isCompactionSummary(m: unknown): boolean {
  return !!m && (m as MessageLike).role === "compactionSummary";
}

/** 一份消息流里有多少条压缩摘要（「该不该折」的判据之一，与 renderAll 的浮动条基线同口径） */
export function countCompactionSummaries(list: MessageLike[] | null | undefined): number {
  if (!list || !list.length) return 0;
  let n = 0;
  for (let i = 0; i < list.length; i++) if (isCompactionSummary(list[i])) n++;
  return n;
}

/** 最后一条压缩摘要的下标（没有 = -1）。
 *  为什么不是「第一条」：pi 的 `buildContextEntries` 只把**最近一次**压缩放进上下文，
 *  但旧摘要可能作为历史随 prev 一起出现在前面（多次压缩），边界以**最后一条**为准。 */
export function lastSummaryIndex(list: MessageLike[] | null | undefined): number {
  if (!list || !list.length) return -1;
  for (let i = list.length - 1; i >= 0; i--) if (isCompactionSummary(list[i])) return i;
  return -1;
}

/** 消息区起始下标 = 最后一条压缩摘要的下一位。
 *
 *  坑（2026-11-23 样本实证）：pi 的 compaction 条目若带 `systemMessage`，
 *  `sessionEntryToContextMessages` 返回 **[systemMessage, compactionSummary]**——即摘要块
 *  前面还挂一条 `role:"system"` 的合成前言（时间戳 = 压缩时间，不在 jsonl 里）。
 *  所以「消息区首条」必须从**摘要之后**数，不能拿「第一条非摘要」当锚点（那会把合成前言
 *  当边界，时间戳对不上 → 整个折叠区建不出来）。 */
export function keptStartIndex(list: MessageLike[] | null | undefined): number {
  const last = lastSummaryIndex(list);
  return last < 0 ? 0 : last + 1;
}

/** 时间戳归一化：pi 消息的 timestamp 有 number（ms）与 ISO 字符串两种形态，
 *  缺省/非法一律 null（null = 不做该侧判定，宁可少折也不误折） */
export function tsOf(m: MessageLike | null | undefined): number | null {
  if (!m) return null;
  const v = (m as MessageLike).timestamp;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

export interface PreCompactionSplit {
  /** prev 里归折叠区的条数（0 = 不折：没有前史，或对不齐） */
  foldCount: number;
  /** next 里归消息区的条数（= next 去掉压缩摘要） */
  keptCount: number;
  /** true = 时间戳锚点两边对上（同一条消息）或该侧无时间戳可判；false = 明确对不上 */
  aligned: boolean;
}

/**
 * 用「上一次画进 DOM 的那份 list」和「刚收到的新 list」算出边界。
 *
 * 成立前提（压缩的语义保证）：新 list = [压缩摘要] + prev 的**尾部**（firstKeptEntryId 起）。
 * 所以 foldCount = prev.length - keptCount；再用时间戳锚点确认 prev[foldCount] 确实是
 * next 里消息区首条那条。锚点对不上 → 整体不折（跨会话、context_edit 删过条、分支切换都会这样）。
 */
export function splitPreCompaction(
  prev: MessageLike[] | null | undefined,
  next: MessageLike[] | null | undefined
): PreCompactionSplit {
  const p = prev || [];
  const n = next || [];
  const start = keptStartIndex(n);
  const summaryIdx = lastSummaryIndex(n);
  // next 里根本没有压缩摘要 = 不是压缩后的快照，无从谈边界
  if (summaryIdx < 0) return { foldCount: 0, keptCount: n.length, aligned: false };
  const keptCount = n.length - start;
  // 全部历史都被压成摘要（消息区只剩摘要本身）：prev 全归折叠区，无从对不齐
  if (keptCount <= 0) return { foldCount: p.length, keptCount: 0, aligned: p.length > 0 };
  const foldCount = p.length - keptCount;
  if (foldCount < 0) return { foldCount: 0, keptCount, aligned: false };
  const a = tsOf(n[start]);
  const b = foldCount < p.length ? tsOf(p[foldCount]) : null;
  if (a != null && b != null && a !== b) return { foldCount: 0, keptCount, aligned: false };
  // 反向护栏：折叠区末条不能晚于消息区首条（防 prev 比 next 还新的错位，例如两个分支交叉）
  if (a != null && foldCount > 0) {
    const last = tsOf(p[foldCount - 1]);
    if (last != null && last > a) return { foldCount: 0, keptCount, aligned: false };
  }
  return { foldCount, keptCount, aligned: true };
}

/**
 * 刀B 用：宿主按需读出来的「firstKeptEntryId 之前那段」有多长归折叠区。
 *
 * 按构造，扫出来的整段都在边界之前，所以正常情况返回全量；只有拿到消息区首条时间戳时
 * 才做一次防御性截断（扫描期间会话被追加/对齐错位时，宁可丢尾也不许同一条画两遍）。
 */
export function foldLengthBeforeKept(
  msgs: MessageLike[] | null | undefined,
  firstKeptTs: unknown
): number {
  const list = msgs || [];
  const anchor = tsOf({ timestamp: firstKeptTs });
  if (anchor == null) return list.length;
  for (let i = 0; i < list.length; i++) {
    const t = tsOf(list[i]);
    if (t != null && t >= anchor) return i; // 从这条起属于消息区
  }
  return list.length;
}
