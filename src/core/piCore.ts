/**
 * piCore —— 核心控制器（DIRECTOR.md 工单四：panel.ts 核心/宿主分层的产品线地基）。
 *
 * 铁律：本文件禁止 import vscode。所有宿主能力经 HostCapabilities 接口注入，
 * VS Code 特定 UI（QuickPick 菜单/文件对话框/编辑器操作）住在 panel.ts（adapter），
 * 经 UiActions 回调进来。本文件只做：onPiEvent 状态机、prompt 组装（附件/代码上下文协议）、
 * 队列转正逻辑、会话恢复编排、webview 消息路由。
 *
 * 搬运纪律：方法体自 panel.ts 逐字符移植（工单四要求行为零变化），仅 vscode 触点换 caps。
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash } from "crypto";
import { PiClient } from "../pi/piClient";
import { STRINGS, NATIVE_KEYS, bb, fmt, fmt2, type Lang } from "./i18n";
import type { CtxEstimateMsg, CtxPricingMsg } from "./protocol";
import type {
  BannerPayload,
  CtxDetailMsg,
  CtxSegment,
  GetSessionStatsResult,
  HostToWebview,
  PiEvent,
  PiUnknownEvent,
  SessionMessage,
  ToolChangedFile,
  WebviewToHost,
} from "./protocol";
import { subagentSnapshot } from "../domain/subagentSnapshot";
import {
  customMessageText,
  filterCustomMessagesForWebview,
  isRenderableCustomMessage,
} from "../domain/customMessage";
import { estimateContextBreakdown } from "../domain/ctxBreakdown";
import { buildUsage, deriveUnitPrices } from "../domain/usageTotals";
import { estimateCost, parsePriceTable, type PriceTable } from "../domain/priceTable";
import { samePath } from "../domain/pathKey";
import { isAllowedImagePath } from "../domain/attachDisplay";
import { readLedgerRows } from "./subagentLedger";
import { messageFromSessionEntry } from "../domain/sessionEntry";
import { scanJsonlPrefix } from "../domain/jsonlPrefix";
import { keptStartIndex } from "../domain/preCompaction";
import { toolDetail } from "../domain/toolDetail";
import type { HostCapabilities } from "./hostCapabilities";

/** webview 消息路由里属于「VS Code 原生 UI 流程」的分支，由 adapter 实现本接口承接 */
export interface UiActions {
  pickSession(scope: "project" | "all"): Promise<void>;
  treeFork(): Promise<void>;
  importSession(): Promise<void>;
  shareSession(): Promise<void>;
  uploadImage(): Promise<void>;
  pickMode(): Promise<void>;
  revealSessionFile(file: string): Promise<void>;
  openPath(path: string): Promise<void>;
  /** 拖入 URI → 绝对路径（vscode.Uri 转 fsPath 并校验存在；不存在的丢弃） */
  resolveUris(uris: string[]): Promise<{ name: string; path: string }[]>;
  more(): Promise<void>;
  settings(): Promise<void>;
  pickModel(): Promise<void>;
  pickThinking(): Promise<void>;
  pickTheme(): Promise<void>;
  pickLang(): Promise<void>;
  /** 压缩上下文（面板原生 /compact：直接压不二次确认，810f39c）；带可选指令的入口在 ⚡ 菜单，属 adapter */
  compactSession(): Promise<void>;
  /** 导出会话为 HTML（面板原生 /export） */
  exportSession(): Promise<void>;
  /** 克隆当前会话（面板原生 /clone） */
  cloneSession(): Promise<void>;
  openTerminalLogin(): void;
  /** pi 启动失败（找不到命令等）：宿主弹错误框并提供一键安装 */
  startError(err: Error): void;
  /** 工单七：展示「本次改动」QuickPick（git/diff/还原语义全在 adapter） */
  showChanges(): Promise<void>;
  /** 工单七：收起「本次改动」条（宿主状态收口，webview 重建不重发） */
  dismissChanges(): Promise<void>;
  /** 变更页（2026-11-05）：算好逐文件 hunk 后回发 changesPage（数据全在 adapter） */
  openChangesPage(): Promise<void>;
  /** 变更页单文件：在 VS Code 中打开原生 diff（路由与 QuickPick 同源） */
  openChangesNativeDiff(path: string): Promise<void>;
  /** 变更页单文件：还原（宿主侧模态确认 + 全部还原守卫，webview 不得绕过） */
  revertChange(path: string): Promise<void>;
  /** 凭证配置页（2026-11-05）：读 auth.json 并回发 authState */
  authOpen(): void;
  /** 凭证配置页：保存某服务商 API key */
  authSave(provider: string, key: string): void;
  /** 凭证配置页：删除某服务商凭证 */
  authDelete(provider: string): void;
}

/** 页脚真相（模型/思考/会话/用量）单一形状：collectState 产出、uiState/state 共用、
 *  启动占位 footFromMemory 同构合成（拆开写两份形状必漂移） */
export interface FootData {
  ver: string;
  model: { name?: string; provider?: string; id: string } | null;
  thinkingLevel: number | null;
  sessionName: string | null;
  sessionFile: string | null;
  /** 用量（预算口径）：contextPercent 是 pi 原生的窗口百分比，后三个字段让 webview 自己算
   *  「占压缩预算」——页脚圆环与用量弹层必须同分母（2026-11-05 用户：拖阈值时两个数
   *  对不上就是错） */
  stats: {
    contextPercent: number | null;
    /** 会话累计花费，**USD 原值**（= pi 的 cost，与 pi 原生 TUI 状态行同一个数）。
     *  页脚恒显美元（2026-11-16 用户拍板）；弹层里才按汇率估人民币，见 usageTotals 注释 */
    cost: number;
    contextTokens?: number | null;
    contextWindow?: number | null;
    contextLimit?: number | null;
  } | null;
}

/** R 刀快路径的 jsonl 读法（工单43 遗留 3a，2026-11-19）：会话文件原文 → 消息流。
 *
 *  为什么单拎成函数：快路径原先只认 `type:"message"`，扩展注入的 `custom_message` 条目
 *  （`harness/memory` 的压缩指针 `customType:"memory-pointer"` 就是这种）在「权威 render
 *  未到」的 2~7s 窗口里被整条吞掉，用户先看到缺提示、随后补上（闪烁；内容不丢但不可信）。
 *  纯 字符串→数组，无宿主依赖：node 裸跑用例可直接断言（scripts/test/fastRender.test.mjs）。
 *
 *  三条口径钉死，别在这里加判断：
 *  - `custom_message` 条目（`{type, customType, content, display, details, timestamp}`，
 *    pi 的 appendCustomMessageEntry 必写这三项）映射成 pi 投影的 Message 形状
 *    `{role:"custom", customType, content, display}`——**挑选口径仍归
 *    domain/customMessage.ts**（出口在 webviewMessages → filterCustomMessagesForWebview）。
 *    这里再写一份「要不要给人看」就是第二个真相源，两侧迟早分裂。
 *  - 只原样搬运 `content`（`string | Content[]` 都交给 customMessageText 拼文本），
 *    不在快路径里另写拼串逻辑。
 *  - 顺序 = 文件行序（jsonl 追加即时间序）：不排序、不去重、不折叠。
 *  半行/坏行跳过（进程被杀的尾部常态），不因一行坏掉丢整份历史。
 *
 *  映射本身（entry → 消息）在 domain/sessionEntry.ts：工单44 刀B 的按需前缀读
 *  （domain/jsonlPrefix.ts）吃同一份，两处都认 `custom_message` 才是「不分裂」。 */
export function fastRenderMessagesFromJsonl(text: string): SessionMessage[] {
  const msgs: SessionMessage[] = [];
  for (const ln of text.split("\n")) {
    if (!ln.trim()) continue;
    try {
      const m = messageFromSessionEntry(JSON.parse(ln));
      if (m) msgs.push(m as SessionMessage);
    } catch { /* 崩溃尾部半行跳过 */ }
  }
  return msgs;
}

export class PiCore {
  static readonly viewId = "piChat.view"; // 保持与原 panel.ts 相同的视图 id 常量位

  private client?: PiClient;
  /** 在途 assistant 消息的全量对象（刀5b）：pi 的 message_start/update 事件自带完整消息
   *  （同一对象 in-place 更新，agent-session.js:501），供切回 busy 页签时 liveSync 重定基；
   *  agent_start 清空（新 run 无在途）、message_start 覆写（新消息开始） */
  private liveMessage: any = null;
  /** 在途标记（工单24）：message_start(assistant) 置位、message_end/agent_start/settled 清除。
   *  liveMessage 引用不是在途凭证——工具窗口期它指向已完成消息（stale），只作内容载体；
   *  误把 stale 消息当在途发 live 基线会双画（工单十八 ×2 同根） */
  private liveStreaming = false;
  /** busy 已从镜像退化为派生真相（工单十五刀6，用户问「busy 还有存在的必要吗」）：
   *  RPC 时代靠镜像+三层对账去猜（piClient 头注释原话），直连后 pi 的 isStreaming
   *  （agent-session.d.ts:295）同步可读——8 处 setter/对账纠偏/观察断言全是给漂移擦屁股，
   *  整树回收。剩两个合成项：①isStreaming 真相；②pendingPrompt 乐观窗口（prompt 已发
   *  尚未翻转的空窗 + /llama 类命令式应答——4s 兑底红线保留，职责收窄为此）。busy 事件
   *  （推 webview）不废：webview 无法轮询，spinner/stop 按钮事件驱动 */
  private get busy(): boolean {
    return this.pendingPrompt || (this.client?.isStreaming ?? false);
  }
  /** 当前编辑器的代码上下文（adapter 监听选区后经 setCodeContext 注入，prompt 组装消费） */
  private codeCtx: { name: string; rel: string; range: string; text: string } | null = null;
  /** 中断后跳过一次 settled 重绘（会话里被中断的消息是空的，重绘会抹掉现场） */
  private abortSkipRender = false;
  /** 排队镜像（插件自己发过的插队消息）。kind = pi 队列归属（工单十六）：插件链路入队一律
   *  streamingBehavior:"steer"（见 sendPromptCore），发送时即知类型，不靠 queue_update 对账猜；
   *  取回重排队时按原类型走 steer()/followUp() */
  private queued: { qid: string; sentText: string; text: string; imageCount: number; codeInfo?: string; kind: "steer" | "followUp";
    /** 工单45 返修3：入队时记下附件快照——转正成气泡时才能按路径取图画缩略图（否则只剩 @名 胶囊） */
    attachNames?: string[]; attachPaths?: { name: string; path: string }[] }[] = [];
  /** 最近一次已知会话名/文件（用于自动命名判断） */
  private lastSessionName: string | null = null;
  /** 命令式应答标记：发出 prompt 后未等到 agent_start 前为 true（用于清除乐观 busy/免误导性中断提示） */
  private pendingPrompt = false;
  /** 压缩进行中（compaction_start→compaction_end）：驱动 webview 状态栏「⏳ 正在压缩上下文」。
   *  手动压缩不走 agent_start（空闲会话无 agent 事件），没有它压缩期间零反馈；且压缩中发消息
   *  被 preflight 拒收时 sendPromptCore 的 busy:false 会清状态栏——webview 靠这条真相保住压缩标签 */
  private compacting = false;
  /** 本轮 agent 运行起点（agent_start 时记录，settled 时算实测耗时）；0=无运行 */
  private runStartTs = 0;
  private lastSessionFile: string | null = null;
  /** 本会话见过的子 agent 句柄（重放 + 实时 entry 累积）：台账行按它收口——没派过
   *  子 agent 的会话一行台账都不给（2026-11 用户实测「没有子 agent 的会话莫名其妙有了」） */
  private subagentHandles = new Set<string>();
  /** 帧里的 task 只在首帧/终态帧带（v23 帧瘦身：省体积），中间帧从这取上次的值 */
  private subagentTaskAcc = new Map<string, string>();
  /** 提前认领的会话文件（跨实例双开守卫的「提前量」，2026-10-22 用户实测同一会话
   *  开两份）：真值 lastSessionFile 要等 refreshState 回填才有值，boot 链上这段空窗
   *  长达数秒（services 扫描）——期间 findHolder 失明，别的实例点同一会话就开出第二份
   *  （两个 pi 实例追写同一个 jsonl，内容分叉、谁都不是全量真相）。认领在「文件被选中」
   *  的那一刻同步写下（ensureClient/claimSession），真值到达即交棒，失败/取消由调用方回滚 */
  private claimedFile: string | null = null;
  /** boot 卡口：记忆会话被别的实例持有时置真——本次启动不恢复会话（视同无记忆，
   *  H 刀口径新建），ensureClient 与 boot 链两处共用这一次裁决 */
  private restoreBlocked = false;
  /** 已自动命名过的会话文件（避免重复 RPC） */
  private autoTitledFor: string | null = null;
  /** pi 侧 queue_update 报告的排队总数（steering+followUp），用于检测“队列变短=插话已被取走” */
  private lastQueueTotal = 0;
  /** 工单十六：取回事务进行中。clearQueue/重排队自己就会触发 queue_update，若不抑制，
   *  「队列变短」会被既有转正逻辑误判成 agent 取走 → 保留集还没重排队就被转正成用户气泡。
   *  抑制期间只记账 lastQueueTotal；收口对账由 retrieveQueued 自己做（历史比对后 queuedDelivered） */
  private retrieving = false;
  // ── 工单24：快照期事件闸门──
  /** 闸门开=快照窗口中：post 出口统一分流，流式/状态事件入队不直发（uiState 本身与
   *  notice/交互应答/subagentUpdate 直发）。不逐事件 case 打补丁——漏一类就是新事故 */
  private gateOpen = false;
  private gateQueue: HostToWebview[] = [];

  /** postUiState 单飞：窗口期再入只标重跑（用最新真相重拉），避免重叠快照互冲 */
  private uiStateRunning = false;
  private uiStateRerun = false;
  /** 原始出口（panel.pipeFromCore）；post 是带闸门的包装（见构造器） */
  private readonly rawPost: (msg: HostToWebview) => void;
  readonly post: (msg: HostToWebview) => void;
  /** 最近一次权限模式徽标文本（webview 重建后补发用：session_start 的 setStatus 只推一次） */
  private lastModeText = "";
  /** 启动恢复闸门：按项目恢复上次会话期间，webviewReady 的重绘等它完成，
   * 避免先画出 -c 恢复的会话再跳到记住的会话（「闪一下 + 标题/内容对不上」的根源） */
  private restoringSession: Promise<void> | null = null;
  /** A 刀（2026-09-23）：快路径渲染过的消息缓存——启动期（pi init 未翻真）postUiState
   *  用它出首帧，不再等 init；boot 链尾权威 render/postUiState 仍会覆盖为真值 */
  private fastRenderMsgs: any[] | null = null;
  /** 工单44：快路径那批消息是从哪个会话文件读的。折叠区数据源只在「同一文件」时成立
   *  （启动了 A、用户又切到 B 的会话里，A 的历史不能拿来当 B 的前史）。 */
  private fastRenderFile: string | null = null;
  /** 工单44 刀B：按需补读的压缩前历史缓存（key = 会话文件|firstKeptEntryId）。
   *  只留最近 2 个：来回切两个已压缩会话时不重复读盘，又不让历史正文在内存里堆。
   *  `skip` = 不建折叠区的原因码（P2-1）：超 30MB 也入缓存，否则每次收工重绘都会
   *  把那份超大前缀重新读一遍 30MB（扫描本身才是成本，不看结果不行）。 */
  private preCompactCache = new Map<string, { messages: any[]; omitted: number; skip?: "budget" }>();
  /** 正在扫的 key（防同会话重绘连发触发重叠扫描） */
  private preCompactInflight = new Set<string>();
  /** 页脚真值缓存（2026-10-19 状态栏 bug）：collectState 成功即更新；启动期（booting）的
   *  uiState 占位帧用它出页脚，不发空 foot 把「— 思考 —」钉在状态栏上（实测 boot 窗口 2~29s） */
  private lastFoot: FootData | null = null;
  /** 压缩横幅（工单六）：单份持有、变更才下发；webview 重建后 webviewReady 握手重发 */
  private banner: BannerPayload | null = null;
  /** 阈值预警闸门：涨破阈值只提醒一次（同一会话）；占比回落（压缩后）/换会话 re-arm */
  private contextWarnArmed = true;
  /** 工单七：本轮 pi 经 edit/write 工具触碰的文件（工具调用提取，同 pi 官方压缩口径
   *  extractFileOpsFromMessage；bash/powershell 改动 pi 自身不追踪，由 adapter git 比对兜底）。
   *  会话域持有：agent_start 清空、换 sessionFile 清空，多标签落地时直接复用为归属层 */
  private runChangedFiles = new Map<string, ToolChangedFile>();
  /** 工单七：toolCallId → 文件路径。end 事件不带 args（实查 pi-agent-core types.d.ts:410
   *  只有 toolCallId/toolName/result/isError），patch 归档必须靠 start 时记下的映射。
   *  注：此修复曾随 5f30a51 后的未提交态被 11:24 的 checkout 连坐丢失，本次重打 */
  private toolCallPaths = new Map<string, string>();
  /** toolCallId → 工具行摘要（start 时的 toolDetail(args)）。end 事件不带 args（见上）,
   *  toolEnd 转发时 detail 恒为空串——webview toolEnd() 整行重建后命令/路径摘要蒸发，
   *  要等 settled 全量重绘（c.arguments）才回来（2026-09-20 用户实测截图）。缓存兜底 */
  private toolCallDetails = new Map<string, string>();
  /** 工单 A（下钻）：subagent 运行留存 —— id（toolCallId 或异步句柄）→ 最新全量 details + 计时。
   *  快照协议消息只带 12 条尾窗（概览够用），下钻要看全量活动流，宿主必须自留正本；
   *  计时同理：pi 事件不带时间戳，宿主首见即起表。上限 30 个防长会话无界增长 */
  private subagentRuns = new Map<string, { details: unknown; startAt: number; endAt?: number }>();
  /** 历史重放**已成功扫完**的会话文件（债务④）：每文件只放一次，此后 live 事件接管，
   *  防切页签 uiState 反复重放同帧覆写 webview 较新状态。
   *  【0.1.108 修订】标记只在扫完之后落——0.1.107 的埋点证明真实 boot 两次都死在
   *  「文件还没落盘/还是 0 字节」的静默 return 上，而标记已提前落地 → 同一 core 永不再试，
   *  浮窗整块空（用户 2026-11-03 报「关了重开就没子智能体面板」）。失败不落标记即自然重试。 */
  private subagentHistoryReplayedFor: string | null = null;
  /** 已终结的 subagent 工具调用 id。异步派发的同步壳在 end 之后还会收到 onUpdate 流（后台
   *  每个回合边界 emitUpdate，pi 照发 tool_execution_update），不拦的话 webview 会重建
   *  已关闭的行——2026-09-18 实测事故：4 次异步派发 = 4 条永转“处理中”幽灵行 */
  private subagentEndedCalls = new Set<string>();

  /** 留存/更新运行正本；超上限淘汰最早的（Map 迭代序即插入序） */
  private trackSubagentRun(id: string, details: unknown): { startAt: number; endAt?: number } {
    // 运行 id 一律字符串判等（2026-10-23 拍板「无视任务内容差异」）：键归一化收口，
    // toolCallId/异步句柄两类 id 在 Map 里都不靠隐式转换碰运气
    const rid = String(id);
    let rec = this.subagentRuns.get(rid);
    if (!rec) {
      rec = { details, startAt: Date.now() };
      this.subagentRuns.set(rid, rec);
      if (this.subagentRuns.size > 30) {
        const oldest = this.subagentRuns.keys().next().value;
        if (oldest !== undefined) this.subagentRuns.delete(oldest);
      }
    } else {
      if (details !== undefined && details !== null) rec.details = details;
    }
    return rec;
  }

  /** 恢复重绘后重放子 agent 浮窗：runs 全是内存态，重载后不重放就「聊天里有卡片、浮窗
   *  却空了」（2026-09-18 用户实测）。数据源=持久化 toolResult.details（磁盘真相），
   *  final:true 原子回放并回填 subagentRuns（下钻视图重载后仍有全量 details）。
   *  异步壳（end 时仍全 running，工单25）与活跑同口径剔除；endAt 用工具结果消息的
   *  时间戳，浮窗「x分钟前」对齐聊天真实时序 */
  /** 帧回填（v23）：harness 只在首帧/终态帧带 task（省体积），中间帧用上次缓存，
   *  否则浮窗任务行会变空。messages/usage 已不进帧（v23）——转录内容改由宿主
   *  按字节偏移增量读子会话 jsonl（caps.pushSubagentTranscriptReload）。 */
  private fillFrameTask(handle: string, detail: unknown): unknown {
    const d = detail as { results?: Array<Record<string, unknown>> } | null;
    const r = d?.results?.[0];
    if (!r || typeof r !== "object") return detail;
    if (typeof r.task === "string" && r.task) this.subagentTaskAcc.set(handle, r.task);
    else {
      const cached = this.subagentTaskAcc.get(handle);
      if (cached) r.task = cached;
    }
    if (this.subagentTaskAcc.size > 30) {
      const oldest = this.subagentTaskAcc.keys().next().value;
      if (oldest !== undefined && oldest !== handle) this.subagentTaskAcc.delete(oldest);
    }
    return detail;
  }

  private replaySubagentRuns(msgs: unknown[]): void {
    for (const msg of msgs) {
      const m = msg as
        | { role?: string; toolName?: string; toolCallId?: string; content?: unknown; details?: unknown; timestamp?: unknown }
        | null;
      if (!m || m.role !== "toolResult" || !m.toolCallId) continue;
      // 【只回放派单回执 2026-11-03】subagent_list / subagent_collect / steer / kill 的回执
      // 也带 details（同样是 runs 形状）—— 当成一单回放就会凭空长出行（实测：一次 list+collect
      // 在重载后各多一行，旧单的 call_xxx 双胞胎就是这么来的）。只有派单工具产生运行
      if (m.toolName !== "subagent") continue;
      const snap = subagentSnapshot(m.details);
      if (!snap || snap.tasks.some((t) => t.status === "running")) continue;
      // 句柄优先（2026-11-03 双胞胎行第三案）：实时/结束两条路 2026-11-02 已改成「快照带 sa-N
      // 就用句柄当行 id」，唯独回放这条路漏了——重载/换页签重放历史上那单时按 toolCallId 落键，
      // 于是同一单在浮窗里变两行（call_xxx 实时行 + sa-N 台账行各一），且台账去重（按 handle 比
      // 行键）也失效。三路同一个口径：有句柄就用句柄
      const rid = snap.tasks.find((t) => t.handle)?.handle ?? m.toolCallId;
      const rec = this.trackSubagentRun(rid, m.details);
      const ts =
        typeof m.timestamp === "number"
          ? m.timestamp
          : typeof m.timestamp === "string"
            ? Date.parse(m.timestamp)
            : NaN;
      if (isFinite(ts)) rec.endAt = ts;
      this.post({
        type: "subagentUpdate",
        id: rid,
        snapshot: snap,
        final: true,
        startAt: rec.startAt,
        endAt: rec.endAt,
      });
    }
  }
  /** 字节通道附件：内容 md5 → 已落盘临时路径。同一内容复用同一路径，
   *  路径层去重天然成立（含 webview 按名判重覆盖不到的「a(1).txt」改名场景） */
  private byteAttachCache = new Map<string, string>();
  /** 工单45：气泡缩略图的「按路径取图」缓存（绝对路径 → data URI）。
   *  为什么必须缓存：整页重绘（uiState 快照/切历史）会把同一条气泡的缩略图重画一遍，
   *  每次重绘都读一次盘 = 白白把几 MB 图片 reinject 进 webview。上限 30 条 FIFO。 */
  private imageDataCache = new Map<string, string>();
  /** 工单45 返修：宿主亲手下发给 webview 的附件路径（`path.resolve` 后的绝对路径）。
   *  上传菜单/资源管理器拖入给的是用户真实 fsPath，不在 `os.tmpdir()` 下，只用 tmp 前缀
   *  白名单取图必被拒 → 气泡只能降级成胶囊（用户要的是缩略图）。所以加这道「放行集」：
   *  只有宿主自己的三个下发入口写它（`attachUri` / `attachFile` / panel 上传菜单），
   *  **webview 传来的任意路径永远进不了这个集合**——宽窄就卡在「宿主给过 webview」这一层。
   *  上限 200 条 FIFO：路径只是字符串，但长会话会累积；超了淘汰最老的（最老的气泡缩略图
   *  退化成胶囊，可重发；内存无上限不可接受）。 */
  private vettedAttachPaths = new Set<string>();
  /** 工单七 run 边界回调：核心只产中性事件，adapter 拿它做 git 快照/比对。
   *  可为 null（宿主未接时收集照常、事件丢弃） */
  onRunStart: (() => void) | null = null;
  onRunSettled: ((files: ToolChangedFile[]) => void) | null = null;

  /** 面板语言（zh 默认 / en），头部 中/EN 按钮切换；持久化由 adapter 完成 */
  lang: Lang = "zh";

  /** 本核心所属标签（工单十五刀3）：panel 的 ensureCore 在创建时赋值；只作为每标签
   *  持久化键的组成（项目会话记忆/模型与思考记忆），核心不感知 UI 标签语义 */
  tabKey = "t1";

  /** 新标签=新会话（工单十五刀4，用户实测打回的根因修复）：panel 对「＋新建标签」
   *  登记的 id 置位。true 时 ensureClient 不带 -c（pi 映射到 SessionManager.create 新持久
   *  会话，session-manager.d.ts:319），restoringSession 跳过按工作区恢复——否则新标签会
   *  continueRecent 接上当前目录最近会话（= 另一标签正在写的文件），两个标签真写同一个
   *  jsonl（写冲突），用户实测「临时会话/记录消失/标题同名」三现象全是它。t1 恒 false，
   *  单标签 continue 语义不变 */
  freshTab = false;

  constructor(
    private readonly caps: HostCapabilities,
    private readonly ui: UiActions,
    post: (msg: HostToWebview) => void,
    private readonly version: string
  ) {
    // [装配] 链路埋点（2026-11-02 boot 杀手教训）：那轮 webviewReady 零留痕、装配日志零输出，
    // 死亡点无从下手——deserialize→attachView→ensureCore→PiCore ctor 四点留痕把断点钉到环。
    // 纯增量不改行为，排查期一过也别删（下次 boot 疑案直接省一轮取证）
    dbgAppend("[装配] PiCore ctor");
    this.rawPost = post;
    // 工单24：出口闸门——所有 this.post 调用点零改动，分流集中在这一处
    this.post = (msg) => {
      if (this.gateOpen && !GATE_PASS_TYPES.has(msg.type)) {
        this.gateQueue.push(msg);
        return;
      }
      this.rawPost(msg);
    };
  }

  /** 当前语言字典：面板通知/状态跟随中/EN 按钮；原生对话框专用键双语展示 */
  get L(): Record<string, any> {
    const lang = this.lang;
    return new Proxy({} as Record<string, any>, {
      get: (_t, k) => {
        const key = String(k);
        return NATIVE_KEYS.has(key) ? bb(key) : (STRINGS[lang][key] ?? bb(key));
      },
    });
  }

  get clientRef(): PiClient | undefined {
    return this.client;
  }
  get isBusy(): boolean {
    return this.busy;
  }

  /** 横幅状态机出口（工单六）：内容变化才下发——refreshState 高频调用，不重发相同文案 */
  private setBanner(b: BannerPayload | null): void {
    const next = b ?? null;
    if (JSON.stringify(next) === JSON.stringify(this.banner)) return;
    this.banner = next;
    this.post({ type: "banner", banner: next });
  }

  /** 关键链路诊断日志（排查图片丢失/状态机等诡异问题用） */
  private dbg(msg: string): void {
    dbgAppend(msg);
  }

  /** adapter 监听编辑器选区后注入代码上下文（选区 → 选中行；无选区 → 整个文件） */
  setCodeContext(ctx: { name: string; rel: string; range: string; text: string } | null): void {
    this.codeCtx = ctx;
  }

  /** 登记「宿主亲手发给 webview 的附件路径」（`getImage` 白名单第二道闸的入口）。
   *
   *  只允许宿主侧调用：`attachUri` / `attachFile` / panel 上传菜单三处。**绝不能吃 webview
   *  传来的路径**——那等于白名单消失（webview 能要求宿主把任意文件读成 data URI）。
   *  一律 `path.resolve` 后再存：调用方给的可能是 fsPath 原样、也可能是带 `..` 的，
   *  存之前折平才能跟 `getImage` 的 `path.resolve(raw)` 对得上（口径见 attachDisplay）。
   *  上限 200 条 FIFO（最老的先淘汰：只是气泡缩略图退化成胶囊，可重发）。
   */
  vouchAttachPaths(paths: string[]): void {
    for (const p of paths || []) {
      if (typeof p !== "string" || !p) continue;
      let abs = "";
      try { abs = path.resolve(p); } catch { continue; }
      if (!abs) continue;
      this.vettedAttachPaths.add(abs);
      if (this.vettedAttachPaths.size > 200) {
        const first = this.vettedAttachPaths.values().next().value;
        if (first !== undefined) this.vettedAttachPaths.delete(first);
      }
    }
  }

  /** 权限模式徽标文本：mode.json 是磁盘全局态（pi 每次 tool_call 重读，用户实测跨页签
   *  立即生效）——刀5b 起一律磁盘优先，lastModeText 仅作文件缺失兑底；否则 A 页签切
   *  模式后切回 B 会用 B 的陈旧缓存回退徽标（显示与执行分裂）。返回空串会把徽标清空
   *  （用户实测徽标消失，fc134df） */
  modeBadgeText(): string {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".pi", "agent", "mode.json"), "utf8")).mode;
      const labels: Record<string, string> = { manual: "Manual", "edit-auto": "Edit automatically", plan: "Plan", auto: "Auto" };
      if (m && labels[m]) return "⚡ " + labels[m];
    } catch {
      // ignore
    }
    if (this.lastModeText) return this.lastModeText;
    return "⚡ Auto";
  }

  /** 首次发消息时才启动 pi 后台进程。（原 forceSession 参数随 ephemeral 判死清点回收——
   *  一切会话都落盘，「必须持久」不再需要显式强制） */
  ensureClient(): PiClient {
    if (this.client) return this.client;

    const cwd = this.caps.getCwd();
    // ⚠ 会话模式读取：默认必须与 package.json 里的 default 保持一致（continue）。
    // 教训：曾默认 ephemeral(--no-session)，用户聊天全程不落盘，进程被替换后记录永久丢失。
    // 🚫 ephemeral 档已判死（用户拍板 2026-09-22，审计红线）：会话文件是 pi 操作的唯一
    // 审计痕迹（删文件等破坏性操作无从追查），「无痕」模式在插件里没有合法场景。归一化后
    // 只剩 continue/new；旧 settings.json 的 "ephemeral" 残值按 continue 安全降级（宁可
    // 恢复最近会话，绝不可不落盘）；piClient 层还有 --no-session 显式抛错兜底。
    // 注解为 string：getConfig 泛型会把默认值收窄成字面量类型（搬运时的类型差异，panel 原版无此问题）
    const rawMode: string = this.caps.getConfig("piChat", "sessionMode", "continue");
    const mode: "new" | "continue" = rawMode === "new" ? "new" : "continue";
    // 工单十五刀4：freshTab（＋新建的标签）不带 -c → piClient 映射到 SessionManager.create
    // （新持久会话）；绝不 continueRecent——否则接上的是别的标签正在写的会话文件（写冲突）
    // H 刀（2026-09-22 用户实测「空页签重启后变成历史第一条/之前点过的页签」，实证见
    // pi-chat-debug.log t56 时间线）：无会话记忆或记忆文件不在的页签**同样禁 -c**。pi 同
    // 口径：没内容的会话没有文件（pi -r 不列）——文件在⇔ 有内容可恢复。-c（continueRecent）
    // 只会把「最近一条会话」强加给空页签（还会和原页签双写同一文件）；无记忆一律 [] 新建。
    this.restoreBlocked = false;
    let mem = this.freshTab ? undefined : this.getSessionForWs(cwd);
    // 用严格闸（isSessionHeldForRestore）：自动恢复绝不许双开——隐藏的副栏也算占用。
    // 用户主动打开走 claimSession → isSessionHeld（宽松版），那是另一回事
    const heldFn = this.caps.isSessionHeldForRestore ?? this.caps.isSessionHeld;
    if (mem && fs.existsSync(mem) && heldFn?.(mem, this.tabKey)) {
      // 双开守卫上闸（2026-10-22）：boot 此前压根不问 findHolder——重启后副栏 t1 与
      // 编辑器标签 p{n} 各自的记忆可能指向同一文件，各自恢复 = 双开双写。被占即视同
      // 无记忆（H 刀口径）：不 -c、不 openTarget，新建会话——绝不让两个 pi 实例追写
      // 同一个 jsonl。认领同步写下：另一实例还在 boot 链上时，它的闸也看得见这里
      this.restoreBlocked = true;
      this.dbg("restore blocked: " + mem + " held by another instance");
      this.post({ type: "notice", text: this.L.sessionOpenElsewhere });
      mem = undefined;
    }
    const memOk = !!mem && fs.existsSync(mem);
    if (memOk && mem) this.claimedFile = mem;
    // 🚫 永不传 --no-session（审计红线，判死见上）；只在 continue 且记忆有效时传 -c
    const args = memOk && mode === "continue" ? ["-c"] : [];
    const sessionDir = this.caps.getConfig("piChat", "sessionDir", "");
    if (sessionDir) args.push("--session-dir", sessionDir);

    const client = new PiClient();
    this.client = client;
    // 包签名随运行时创建定格：菜单打开时对比 detect 新装/卸载（见 sendSlashCommands）
    this.pkgsSig = this.readPkgsSig();

    client.onUiRequest = (req) => void this.handleUiRequest(req);
    client.onExit = (code, detail) => {
      // 刀6：进程没了 isStreaming 必为 false，busy 派生即假，无需清镜像；事件照发（webview 收尾）
      this.compacting = false; // 压缩状态随进程消亡（重连后 compaction_end 不再来，不重置标签会永久卡住）
      this.post({ type: "busy", value: false });
      this.post({ type: "compacting", value: false });
      this.dbg("busy=false (pi_exit)");
      this.post({ type: "status", text: this.L.piExitedPre + code + this.L.piExitedSuf + (detail ? this.L.seeNotify : "") });
      // 下一条消息前会自动重启 pi；把 stderr 尾巴透出，崩溃原因不再靠猜
      if (detail) this.post({ type: "notice", text: this.L.piExitedNotice + code + this.L.piExitedSuf + String.fromCharCode(10) + detail });
    };
    client.onError = (err) => this.ui.startError(err);
    client.onDebug = (s: string) => this.dbg(s); // N 刀：init 分段计时经此落盘
    client.events.on("event", (e: PiEvent) => void this.onPiEvent(e));

    this.post({ type: "status", text: this.L.startingPi });
    // 公司网络下模型接口需要走代理：pi 子进程不会继承 shell 里的代理变量，
    // 这里把 VSCode 内置 http.proxy 设置透传给 pi（HTTP_PROXY/HTTPS_PROXY）
    const proxyUrl = this.caps.getConfig("http", "proxy", "").trim();
    // R 刀（2026-09-23）：有记忆会话就直连其文件（open），不再「先接历史最近一条再换」
    const openTarget = mem; // 单一决策点：mem 已含 freshTab/存在性/被占三重裁决，不再重算记忆
    client.start(cwd, args, proxyUrl || undefined, openTarget && fs.existsSync(openTarget) ? openTarget : undefined);

    // 插话送达方式（默认逐条，CC 风格：排队消息一条条处理）
    const steerMode = this.caps.getConfig("piChat", "steeringMode", "one-at-a-time");
    // 模型请求失败自动重试（默认开启，Z.ai 免费档超时/过载常见）
    const autoRetry = this.caps.getConfig("piChat", "autoRetry", true);
    void (async () => {
      try {
        await client.setSteeringMode(steerMode as "all" | "one-at-a-time");
        await client.setAutoRetry(autoRetry);
      } catch {
        // 应用失败不影响使用
      }
    })();

    // 恢复上次使用的模型/思考等级（每标签记忆，工单十五刀3）：不再与 switchSession 并行赛跑
    // （原 fire-and-forget 补回实测会被恢复流程的 switchSession 冲掉——pi 切会话会把模型
    // 重置为会话文件里存的值），改由 restore 流程在 switchSession 之后统一补回，见下

    // 初始化状态和已有会话内容：按项目恢复上次使用的会话文件（免重选，且不串项目）。
    // 注意顺序：先等恢复（可能 switchSession）完成再刷新状态/重绘，
    // 否则标题是 -c 恢复的会话、内容却是记住的会话，两边对不上
    this.restoringSession = (async () => {
      // A 刀诊断日志：boot 链三埋点（start/done/FAIL）。此前 catch 全静默是 P0 排查
      // 最大盲区——applyModelMemory 迁移这类早期一炸整链死，零痕迹（空白视图/页脚「—」
      // 全对不上号）。吞掉语义不变：这里只加留痕，不改任何行为。
      this.dbg("boot start tab=" + this.tabKey + (this.freshTab ? " freshTab" : ""));
      // N 刀分段计时（2026-09-23 慢启动定位器）：phase 标记钉运行时各跳——
      // switch(=SDK init+历史加载，细分见 piClient [boot] 标记)/model-mem/state/render，
      // 与 webview 启动秒表互为印证；探针层见 scripts/probe-boot-timing.mjs
      const t0 = Date.now();
      const mark = (ph: string) =>
        this.dbg("boot phase=" + ph + " tab=" + this.tabKey + " +" + (Date.now() - t0) + "ms");
      try {
        // 工单十五刀4：freshTab 跳过按工作区恢复——新标签的会话记忆由它自己首次会话写入，
        // 不能把别的标签存的会话文件抢过来当恢复目标（同根因：写冲突）
        const last = this.freshTab || this.restoreBlocked ? undefined : this.getSessionForWs(cwd);
        // R 刀快路径（2026-09-23 用户方案）：历史渲染不等 pi——会话文件就是记录本身
        // （jsonl 的 type:"message" entry.message {role,content,timestamp} 与
        // session.messages 同形，探针实测核对过；扩展注入的 custom_message 条目也在其中
        // 映射成 role:"custom"，见 fastRenderMessagesFromJsonl，工单43 遗留 3a）。先把记忆会话的消息读出来画上，
        // pi 就绪后由链路 render 覆盖为权威版本——services 全树扫描（6s 级）从此不挡显示
        try {
          if (last && fs.existsSync(last)) {
            // jsonl 读法单拎成 fastRenderMessagesFromJsonl（工单43 遗留 3a）：原先只认
            // type:"message"，扩展注入的 custom_message（压缩指针）在权威 render 到之前的
            // 2~7s 窗口里整条缺失，提示晚到=闪烁。挑选口径不在这里判——快路径与权威 render
            // 共用同一个出口 webviewMessages（domain/customMessage.ts），两处不得分裂。
            // 过滤后再存成 fastRenderMsgs：启动期 uiState 快照拿的就是这份基线（同口径）。
            const msgs = this.webviewMessages(
              fastRenderMessagesFromJsonl(fs.readFileSync(last, "utf8"))
            );
            if (msgs.length) {
              this.fastRenderMsgs = msgs;
              this.fastRenderFile = last; // 工单44：只有「同一会话文件」的那份才能当折叠区数据源
              this.post({ type: "render", messages: msgs });
              mark("fast-render");
            }
          }
        } catch { /* 快路径失败不挡 boot，正常链路兜底 */ }
        if (last && fs.existsSync(last)) {
          try {
            await client.switchSession(last);
            mark("switch");
          } catch {
            // 文件失效则退回 -c 恢复的最近会话；认领回滚（文件已不可用，别处也打不开）
            this.releaseSessionClaim();
          }
        }
        mark("ready");
        // 模型/思考记忆补回必须在 switchSession **之后**（顺序即正确性），随后的
        // refreshState 把补回结果同步到页脚（用户报「一切会话模型就变了」的修复）
        await this.applyModelMemory();
        mark("model-mem");
        await this.refreshState();
        mark("state");
        const d = await client.getMessages();
        this.post({ type: "render", messages: this.webviewMessages(d?.messages ?? []) });
        mark("render");
        this.replaySubagentRuns(d?.messages ?? []);
        // 工单44 刀B：压缩过的会话——快路径那段历史还在 webview 里就让前端自己折（刀A），
        // 不在才按需补读（不阻塞 boot：void，读完发 preCompact 帧）
        void this.maybePushPreCompact(d?.messages ?? []);
        // F′ 刀：boot 链尾终值快照（0.1.42 修法取回）——真值必达兕底：中途丢的 state/render
        // 由这次原子 uiState 一次补齐（含页脚模型/思考/会话名），此后不再「无人再刷」
        void this.postUiState();
        this.dbg("boot done tab=" + this.tabKey + " total=" + (Date.now() - t0) + "ms");
        void this.refreshModelPricing(); // 启动自动查一次价目（写日志 + 供弹层展示）
      } catch (err: any) {
        // 吞掉语义保留（不重抛，async 链无人接 reject）；但失败必弹错（F′，拍板 4）——
        // 静默整链死是 P0 的隐身衣：留痕（A 刀）+ 用户可见 notice 双保险
        // boot 失败连带回滚认领：进程没起来 = 实际没持有该文件，不许把会话锁死在这里
        this.releaseSessionClaim();
        this.dbg("boot FAIL tab=" + this.tabKey + ": " + ((err && err.message) || String(err)));
        this.post({ type: "notice", text: this.L.opFail + ((err && err.message) || String(err)) });
      } finally {
        this.restoringSession = null;
      }
    })();
    return client;
  }

  /** 强制关闭当前 pi 进程（/reload 重建运行时等场景） */
  disposeClient(): void {
    this.client?.dispose();
    this.client = undefined;
  }

  /** 释放全部资源（面板销毁/扩展卸载） */
  dispose(): void {
    this.client?.dispose();
    this.client = undefined;
  }

  /** 读取当前项目对应的“上次会话”——每标签一份（工单十五刀3）：
   *  新 key value 形状 {工作区: {tabKey: 会话文件}}；旧 key（{工作区: 文件} 单值）
   *  只读迁移不回写——t1 兑底沿用存量记忆（首条 switchSession 后 setSessionForWs
   *  自然写入新 key），其余标签不抢旧值（避免多标签启动互相踩同一恢复目标） */
  private getSessionForWs(cwd: string): string | undefined {
    const key = cwd.replace(/\\+$/, "").toLowerCase();
    return sessionMemoryFor(
      <T>(key2: string, defaultValue: T): T => this.caps.getPersist<T>(key2, defaultValue),
      key,
      this.tabKey
    );
  }

  /** 写入当前项目对应的“上次会话”（每标签一份，工单十五刀3；旧 key 不再写，可回滚） */
  private setSessionForWs(file: string): void {
    const cwd = this.caps.getCwd();
    if (!cwd) return;
    const key = cwd.replace(/\\+$/, "").toLowerCase();
    const tabMap = this.caps.getPersist<Record<string, Record<string, string>>>("piChat.lastSessionByWs2", {});
    (tabMap[key] ??= {})[this.tabKey] = file;
    this.caps.setPersist("piChat.lastSessionByWs2", tabMap);
  }

  /** pickModeMenu（adapter）写入新徽标文本；webview 重建补发用（modeBadgeText 兑底） */
  setModeText(text: string): void {
    this.lastModeText = text;
  }

  /** adapter 的 deleteSessionPick 守卫 / 跨实例 findHolder 读取：认领优先，真值兜底 */
  get currentSessionFile(): string | null {
    return this.claimedFile ?? this.lastSessionFile;
  }

  /** 打开会话文件前的统一过闸（宿主闸 + 提前认领）：被别的实例/页签持有 → false，
   *  调用方放弃并聚焦持有者；通过 → 认领立刻对 findHolder 可见（不等真值回填），返回 true */
  claimSession(file: string): boolean {
    if (this.caps.isSessionHeld?.(file, this.tabKey)) return false;
    this.claimedFile = file;
    return true;
  }

  /** 回滚认领（切换失败/取消时调用，否则会话被永久锁在本页签、别处打不开） */
  releaseSessionClaim(): void {
    this.claimedFile = null;
  }

  /** adapter 的 pushCodeContext 判断「无编辑器且无上下文」时是否需要发清理消息 */
  get hasCodeContext(): boolean {
    return this.codeCtx !== null;
  }

  /** webview 消息路由入口（adapter 的 onDidReceiveMessage 直连本方法） */
  async onWebviewMessage(m: WebviewToHost): Promise<void> {
    // A 刀诊断日志：in 落盘——消息进核心的到达证明（「消息到 webview 一跳」断链排查的
    // 对向锚点：in 有痕 out 无痕 = 断在核心之后；in 无痕 = 断在 webview/路由）
    this.dbg("in " + msgBrief(m) + " core=" + this.tabKey);
    // 兜底 catch：case 内未自行接住的抛错不得静默蒸发（async 方法无人接 reject，
    // compactSession 抛错零反馈事故的类级修复，2026-09-09）；各 case 自身的
    // try/catch 优先生效，此处只接漏网之鱼
    try {
      await this.dispatchWebviewMessage(m);
    } catch (err: any) {
      this.post({ type: "notice", text: this.L.opFail + (err?.message ?? err) });
    }
  }

  /** 工单43：送 webview 的消息流派生——只剔「不该给用户看的 custom 消息」
   *  （display 非真、subagent 专属通道类型、无文本），其余角色逐条原样、顺序不动。
   *  为什么要有这道口：`role:"custom"` 消息此前要么被 webview 静默穿落（渲染侧没有分支），
   *  要么得靠一次性重绘才可能露面；口径本身（display 语义、黑名单）全在
   *  domain/customMessage.ts，这里只是把它套在每个出 webview 的 render 口上——
   *  四处（快路径/启动/切会话/收工重绘）同一口径，禁止各写一份。 */
  private webviewMessages(msgs: SessionMessage[]): SessionMessage[] {
    return filterCustomMessagesForWebview(msgs);
  }

  /** 工单44 刀B：重开已压缩会话时，把「压缩点之前那段」补给 webview 的折叠区。
   *
   *  背景：压缩后 `session.messages` 只剩「摘要 + 压缩点之后」（pi 的 buildSessionProjection
   *  按 firstKeptEntryId 过滤），那段历史只存在于 jsonl 里。两条数据源，优先级固定：
   *  ① **快路径**（boot 时 `fastRenderMessagesFromJsonl` 整读）：它已经把全量历史画进 webview，
   *     前端只需「折起来」（刀A 的零 I/O 路径）——这里直接 return，不再读盘；
   *  ② **按需前缀读**（domain/jsonlPrefix.ts）：快路径没跑/失败（freshTab、restoreBlocked、
   *     700MB 撞 readFileSync 字符串上限）或换了会话（webview 里那份 DOM 属于别的会话）时，
   *     流式读到 firstKeptEntryId 那一行即停，封顶 30MB / 5000 条。
   *
   *  三处不能忘的红线：① 只发 preCompact 帧，不碰 state.messages 语义、不改 render 载荷；
   *  ② 不 await（boot/切会话主链路不许被读盘挡住）；③ 失败一律静默退化——折叠区是补偿，
   *  不是链路必需品。 */
  private async maybePushPreCompact(msgs: any[]): Promise<void> {
    try {
      if (!msgs.some((m) => m && m.role === "compactionSummary")) return;
      const file = this.currentSessionFile;
      const cmp = this.client?.lastCompaction();
      if (!file || !cmp || !cmp.firstKeptEntryId) return;
      // 消息区条数 = 最后一条摘要之后的条数（pi 的 compaction 带 systemMessage 时，摘要前
      // 还挂一条合成前言，不能直接拿「非摘要条数」当消息区条数）
      const kept = msgs.length - keptStartIndex(msgs);
      // ① 快路径就位且是同一个会话：那段历史就在 webview 的 DOM 里，前端自己折（刀A）
      if (this.fastRenderFile === file && this.fastRenderMsgs && this.fastRenderMsgs.length > kept) return;
      const key = file + "|" + cmp.firstKeptEntryId;
      const cached = this.preCompactCache.get(key);
      if (cached) {
        this.post({
          type: "preCompact",
          messages: cached.skip ? [] : this.webviewMessages(cached.messages),
          omitted: cached.omitted,
          sessionFile: file,
          ...(cached.skip ? { skip: cached.skip } : {}),
        });
        return;
      }
      if (this.preCompactInflight.has(key)) return;
      this.preCompactInflight.add(key);
      try {
        const res = await scanJsonlPrefix(file, cmp.firstKeptEntryId);
        this.dbg(
          "pre-compact scan stop=" + res.stop + " msgs=" + res.messages.length +
            " omitted=" + res.omitted + " key=" + key
        );
        // 只有读到边界才可信（撞上限/读失败 = 不知道边界在哪，宁可不折也不错标）。
        // P2-1（返修）：撞 30MB 上限时不许静默——user 看不到折叠区又不知道原因，
        // 与最初的「记录没了」困惑同构。发一个带 skip 原因码的空帧，webview 在
        // 消息流顶部给一行「压缩前历史过大（>30MB），未载入」（文案两侧 i18n）。
        if (res.stop === "budget") {
          this.preCompactCache.set(key, { messages: [], omitted: 0, skip: "budget" });
          while (this.preCompactCache.size > 2) {
            const oldest = this.preCompactCache.keys().next().value;
            if (oldest === undefined) break;
            this.preCompactCache.delete(oldest);
          }
          this.post({
            type: "preCompact",
            messages: [],
            omitted: 0,
            sessionFile: file,
            skip: "budget",
          });
          return;
        }
        if (res.stop !== "boundary" || !res.messages.length) return;
        const row = { messages: res.messages, omitted: res.omitted };
        this.preCompactCache.set(key, row);
        while (this.preCompactCache.size > 2) {
          const oldest = this.preCompactCache.keys().next().value;
          if (oldest === undefined) break;
          this.preCompactCache.delete(oldest);
        }
        this.post({
          type: "preCompact",
          messages: this.webviewMessages(res.messages),
          omitted: res.omitted,
          sessionFile: file,
        });
      } finally {
        this.preCompactInflight.delete(key);
      }
    } catch {
      /* 静默：折叠区缺失不影响任何主链路 */
    }
  }

  /** UI 真相全量重发（工单十五刀5）：webview 不自养影子状态，页签切回/重建时由核心把
   *  pi 会话真相一次推齐——消息重绘（session.messages）+ busy（真实耗时）+ 排队（queued
   *  数组）+ 权限模式 + 压缩横幅。webviewReady 与页签切换共用。
   *
   *  【工单24 实证重写（推翻首版回放实现）】探针 scripts/probe-inflight.mjs 实测：
   *  在途 assistant 消息在 message_start/update 期间**不在 session.messages 里**
   *  （state 尾条仍是上一条已完成消息），直到 message_end 才入 state——刀5b 注释
   *  「message_start 起就在 agent.state.messages 里」是错的。后果：任何「剥末条+live
   *  重定基」的方案，剥掉的都是上一条**已完成**消息（内容凭空消失），首版按工单字面做的
   *  「T0 基线+全量回放」实测丢得更狠（20ms yield 被长会话重绘顶穿，回放事件先落地
   *  再被 renderAll 冲掉）。正确形状：
   *   ① 历史 = session.messages 全量（零剥离，天然不含在途消息）；
   *   ② live = 在途消息全量深拷贝（事件对象 in-place 更新，实测内容递增）；
   *   ③ ①②在**同一个同步块**里取（无 await，事件插不进来）→ 天然不重不漏；
   *   ④ 快照窗口内到达的事件一律丢弃——全部 ≤ 快照时刻，已被①②覆盖，重放=同段两遍；
   *   ⑤ 快照之后到达的事件由 webview 侧「重绘期流式事件延后一拍」兑底（main.ts
   *      pendingStream），顺序保证落在消费端，不再赌宿主侧 sleep。
   *  单飞保留：窗口期再入标重跑（最新真相重拉），连切页签重叠快照互冲消失 */
  async postUiState(): Promise<void> {
    if (this.uiStateRunning) {
      this.uiStateRerun = true;
      return;
    }
    this.uiStateRunning = true;
    // 关闸（两跳 await 之前）：窗口内流式事件不直达 webview——直达会先画、再被快照重绘冲掉
    this.gateOpen = true;
    const gateT0 = Date.now();
    try {
      // A 刀（2026-09-23 用户拍板「启动不等 pi」）：启动期（client 已建但 init 未翻真）不等
      // restoringSession/collectState——旧闸把整条 pi init（services 全树扫描 2~7s）压在
      // webview 首帧上，用户看到的「启动中 Ns」就是这一等。启动期用快路径缓存直接出帧，
      // 页脚留占位（E 刀「双空=启动中」语义正好接管）；boot 链尾的 F′ 刀终值快照仍以权威
      // 真相覆盖（占位不会钉死，「无人再刷」的老 bug 不会回归）。
      // 细节：collectState 内部 getState 会 await init（F′ 刀注释），启动期绕开它才是真解闸。
      // Z 刀教训记账：这刀只动时序不动语义，装机前过 scripts/smoke-boot.mjs 主链路冒烟。
      const booting = !!this.client && !this.client.running;
      if (!booting && this.restoringSession) await this.restoringSession.catch(() => {});
      // 页脚数据（含既有副作用：会话记账/横幅 re-arm）先拉——它有 await，快照必须在其后取。
      // 启动期占位不再留空（2026-10-19 状态栏 bug 修复）：优先上次真值，再退模型/思考记忆——
      // 记忆正是 applyModelMemory 随后要恢复的值，提前显示它才是真话；都没有才 null（—）
      const foot = booting ? (this.lastFoot ?? this.footFromMemory()) : await this.collectState();
      // ——同步快照块（无 await，事件插不进来）：历史全量 + 在途消息深拷贝同拍取——
      // tabId 戳：webview 收到非活动页签快照直接丢弃（连切竞态：慢到的旧快照覆盖新页签内容）
      const msgs = booting
        ? (this.fastRenderMsgs ?? [])
        : this.client
          ? this.client.messagesSync()
          : [];
      const live = this.busy && this.liveStreaming && this.liveMessage
        ? JSON.parse(JSON.stringify(this.liveMessage))
        : null;
      this.post({
        type: "uiState",
        tabId: this.tabKey,
        messages: this.webviewMessages(msgs),
        ...(live ? { live } : {}),
        busy: this.busy,
        compacting: this.compacting,
        ...(this.busy && this.runStartTs > 0 ? { elapsedMs: Date.now() - this.runStartTs } : {}),
        modeText: this.modeBadgeText(),
        banner: this.banner,
        queued: this.queued.map((q) => ({
          qid: q.qid,
          text: q.text,
          imageCount: q.imageCount,
          ...(q.codeInfo !== undefined ? { codeInfo: q.codeInfo } : {}),
        })),
        ver: foot?.ver,
        model: foot?.model ?? null,
        thinkingLevel: foot?.thinkingLevel ?? null,
        sessionName: foot?.sessionName ?? null,
        sessionFile: foot?.sessionFile ?? null,
        stats: foot?.stats ?? null,
        // B 刀（2026-11-04 用户报「提示消失后是灰状态，等一会模型才有」）：占位帧必须自带
        // 「还不是真值」标记——上面 foot 走的是 lastFoot/模型记忆，msg 走的是快路径缓存，
        // pi init 未翻真。webview 见到 booting 就不收启动秒表、不清「pi 后台启动中…」。
        // 事故背景：占位帧无条件擦状态行 = boot 空窗（真机日志 6.4s，mr-create 单项 5.3s）
        // 全空页脚零反馈，用户以为插件挂了。
        ...(booting ? { booting: true } : {}),
      });
      // 浮窗历史重放（债务④）：webview 重载后内存账本清零，从会话文件回填——
      // 空闲时才放：busy 说明 live 事件正在流，重放帧可能用旧纪元同句柄的终态覆写运行中行。
      // subagentUpdate 走闸门直发（GATE_PASS_TYPES），不会被丢
      // 台账推送（段 3）：全局台账与 busy 无关（它是状态真值不是帧流）——全新页签
      // 无会话文件也要看得见历史（「新开项目就找不到子 agent」治本）
      this.pushLedger();
      if (!this.busy) void this.replaySubagentHistory();
    } catch {
      // ignore
    }
    // 释放闸门：窗口内事件全部 ≤ 同步快照时刻，已被快照（历史+live）覆盖——丢弃不重放
    // （重放=同段内容两遍）。快照之后到达的事件由 webview 重绘期延后一拍兑底。
    // 丢弃清单进 dbg（实证留痕：窗口接住了什么、丢了什么一目了然）
    const dropped = this.gateQueue;
    this.gateQueue = [];
    this.gateOpen = false;
    if (dropped.length) {
      this.dbg(
        `gate drop: window=${Date.now() - gateT0}ms dropped=${dropped.length}` +
          ` types=[${dropped.map((m) => m.type).join(",")}]`
      );
    }
    this.uiStateRunning = false;
    if (this.uiStateRerun) {
      this.uiStateRerun = false;
      void this.postUiState();
    }
  }

  /**
   * 浮窗历史重放（债务④，2026-09-18）：subRunsByTab 只吃实时事件，重载即清——消息流
   * 从 jsonl 重放、浮窗不翻旧账。数据源 = 会话文件里 subagent-async 自定义 entry 帧
   * （detail 带全量 messages/startedAt/endedAt，实测持久）；**不能用 toolResult.details**——
   * 异步场景它是工具返回瞬间冻结的空壳（messages 0、usage 全 0，当日实捞验证）。
   * 只读尾部 2MB（会话文件可能很大，帧频率低尾部足够）；首行可能截断半条 JSON，丢弃。
   * 同句柄跨纪元重用（扩展进程重启后 handle 从 sa-1 重计、同一 jsonl 追加）：取终态帧
   * 优先于末帧。重放失败静默——这是增强不是链路必需。
   * 【0.0.126 修订】尾窗作废：长会话（大截图/长文本）尾部 2MB 只够装最后一个纪元，
   * 历史运行被拦腰截断（用户实测「列表里只有一个调用记录」）。改全文件扫描——
   * subagent-async 行稀疏，只 parse 命中行，一次性成本可接受。
   */
  /** 子 agent 台账推送（2026-10-30 段 3 刀 1）：全局列表的跨会话/跨重启真值是 harness
   *  台账（runs/<handle>.json），本方法读盘转发，与浮窗直播（subagentUpdate）双源并存。
   *  读盘失败/宿主无 agentDir 静默退化——观测面不阻主链路。 */
  private pushLedger(): void {
    try {
      const dir = this.caps.getAgentDir?.();
      if (!dir) return;
      // 台账是全局的，展示必须跟会话走（2026-11 用户实测反馈）：按本会话 handle 集过滤
      const rows = readLedgerRows(dir).filter((r) => this.subagentHandles.has(r.handle));
      this.post({ type: "subagentLedger", rows });
    } catch {
      /* ignore */
    }
  }

  /* 【2026-11-18 删除 5s 台账心跳】施工方 t35 加过 setInterval(pushLedger, 5000) 轮询探活，
   * 被总监按用户拍板否掉（交接文档「踩过的坑 2」：不许用定时器兜底状态，2026-11-19 用户原话
   * 「不是他妈的立刻吗？还加 sleep」）。状态真值已由写者保证：harness v26 的 proc.close 无条件
   * 补终态帧，v25 kill 也补帧——正常结束/崩溃/被 kill 都有事件来触发重推。唯一无帧的剩余场景是
   * SIGKILL/宿主崩溃，此时下次面板加载（重放路径）会重新探活一次，不需要后台空转。 */

  /** 重放重入锁（2026-11-03 真机日志发现）：0.1.110 把「落标记」从函数开头挪到扫完之后，
   *  顺手丢了它原来的隐式重入保护——`postUiState` 会在 4ms 内连发两次，第二次在第一次
   *  `await stat` 期间溜进去，同一份会话文件被扫两遍（日志里 start 两条、scanned/done 成对）。
   *  后果轻微（多付 ~50ms 扫描 + 重复 post，webview 按 id 幂等），但白干活就是债。
   *  并发合并：第一次在飞时第二次直接返回——失败不落标记，下一次 postUiState 仍会重试。 */
  private subagentReplayInflight = false;
  private async replaySubagentHistory(): Promise<void> {
    if (this.subagentReplayInflight) return;
    this.subagentReplayInflight = true;
    try {
      await this.replaySubagentHistoryInner();
    } finally {
      this.subagentReplayInflight = false;
    }
  }

  private async replaySubagentHistoryInner(): Promise<void> {
    // 【候选源 2026-11-03 实测】关标签重开时 pi 会先建一个**新会话文件**（只登记、不写盘），
    // switchSession 之后 `getState().sessionFile` 仍可能报那个幽灵文件（日志铁证：
    // `stat-FAIL ENOENT file=<幽灵> cur=<真文件>`，两者长度同为 144 字符——所以之前一直没发现）。
    // 真文件就是打开时认领的那个（claimedFile）——候选按「认领优先、lastSessionFile 兜底」
    // 逐个 stat，第一个真落盘的就用它；否则浮窗整块空（重启 VSC 走恢复链，lastSessionFile
    // 就是真文件，所以那条链一直是好的）。
    const cands: string[] = [];
    if (this.claimedFile) cands.push(this.claimedFile);
    if (this.lastSessionFile && this.lastSessionFile !== this.claimedFile) cands.push(this.lastSessionFile);
    // [replay 埋点 2026-11-03] 这条链静默返回的地方太多，先留痕再定位（命中哪个 guard、stat 结果、读到几条帧）
    if (!cands.length) {
      this.dbg(`[subagent-replay] skip 无会话文件（boot 空窗，等 refreshState 回填后重试） tab=${this.tabKey}`);
      return;
    }
    const undone = cands.filter((c) => c !== this.subagentHistoryReplayedFor);
    if (!undone.length) {
      this.dbg(`[subagent-replay] skip 已重放过 handles=${this.subagentHandles.size} tab=${this.tabKey}`);
      return;
    }
    // 【台账索引 = 主源 2026-11-03 债2】本会话该有哪些 handle，真值是 harness 亲手写的台账
    // （runs/<handle>.json 的 parentSession）——会话文件可能还没落盘/是幽灵/读不出，台账不会。
    // 路径比较必走 pathKey：台账里是小写 `--d--`、磁盘是 `--D--`，严格相等命中 0 条。
    // pi 内核没有任何「父会话 → 子会话」查询（子 agent 在 pi 侧就是个示例扩展，CLI 也没
    // --parent-session），所以这张索引只能我们自己维护——那就用最不脆的那份数据。
    const agentDir = this.caps.getAgentDir?.();
    const ledgerHit = new Set<string>(); // 本会话的 handle 集（台账 parentSession 命中）
    if (agentDir) {
      try {
        for (const row of readLedgerRows(agentDir)) {
          if (undone.some((c) => samePath(row.parentSession, c))) ledgerHit.add(row.handle);
        }
      } catch {
        /* 台账不可读：退回会话文件扫描 */
      }
      for (const h of ledgerHit) this.subagentHandles.add(h);
    }
    // 落盘状态先探清：失败/空文件**不落标记**（0.1.107 的教训：标记提前落地 = 一次空窗
    // 把本会话的重放机会永久烧掉）。stat 错误不再 .catch 吞掉——留 code + 全路径取证。
    let file: string | null = null;
    let size = 0;
    for (const c of undone) {
      try {
        const st = await fs.promises.stat(c);
        if (st.size > 0) {
          file = c;
          size = st.size;
          break;
        }
        this.dbg(`[subagent-replay] stat-空文件 size=${st.size} file=${c} cur=${this.currentSessionFile ?? "-"} tab=${this.tabKey}`);
      } catch (err: any) {
        this.dbg(`[subagent-replay] stat-FAIL ${err?.code ?? err?.message ?? err} file=${c} cur=${this.currentSessionFile ?? "-"} tab=${this.tabKey}`);
      }
    }
    if (!file) {
      // 会话文件读不到（幽灵路径/0 字节/空窗）——台账命中就把台账行推出去（agent/任务/
      // 状态/时间全在台账磁盘真值里，左列与浮窗照样看得见），会话文件真落盘后下一次
      // refreshState 会重试并补上帧快照。
      // 【v27 删 frames.jsonl 双写后没有第二真值（2026-11-18）】原来这条路读 harness 亲写的
      // frames.jsonl 补快照，现在帧真值只有父会话的 custom:subagent-async 帧——文件读不到就
      // 拿不到，不许再自己造一个帧源。
      if (agentDir && ledgerHit.size) {
        this.dbg(`[subagent-replay] 会话文件不可读→只推台账行 handles=${ledgerHit.size} tab=${this.tabKey}`);
        this.pushLedger();
        this.subagentHistoryReplayedFor = undone[0];
        this.dbg(`[subagent-replay] done(台账路) handles=${this.subagentHandles.size} tab=${this.tabKey}`);
      }
      return;
    }
    this.dbg(`[subagent-replay] start size=${size} handles=${this.subagentHandles.size} file=${file} tab=${this.tabKey}`);
    // 台账推送（段 3）：重放即同步全局台账（跨会话历史 + 在册状态）
    this.pushLedger();
    try {
      const buf = await fs.promises.readFile(file);
      const lines = buf.toString("utf8").split("\n");
        const finals = new Map<string, { frame: { detail: unknown; final: boolean; startAt?: number; endAt?: number }; order: number }>();
        let order = 0;
        for (const line of lines) {
          let o: unknown;
          let isAsyncEntry = false;
          if (line.includes("subagent-async")) {
            isAsyncEntry = true;
            try { o = JSON.parse(line); } catch { continue; } // 截断半条/非 JSON 行跳过
          } else if (line.includes("toolResult") && line.includes('"details"')) {
            try { o = JSON.parse(line); } catch { continue; }
          } else {
            continue;
          }
          const rec = o as Record<string, unknown> | null;
          if (!rec) continue;
          let h: string | null = null;
          let frame: { detail: unknown; final: boolean; startAt?: number; endAt?: number } | null = null;
          if (isAsyncEntry) {
            if (rec.type !== "custom" || rec.customType !== "subagent-async") continue;
            const d = rec.data as Record<string, unknown> | undefined;
            h = typeof d?.handle === "string" ? d.handle : null;
            if (!h || !d) continue;
            frame = {
              detail: d.detail,
              final: d.status !== "running",
              ...(typeof d.startedAt === "number" ? { startAt: d.startedAt as number } : {}),
              ...(typeof d.endedAt === "number" ? { endAt: d.endedAt as number } : {}),
            };
          } else {
            // 同步调用（工单26验收后续缺口，自然语言分流下同步才是默认）：toolResult.details
            // 是全量正本。空壳防御：results 空或首任务 messages 为 0 = 异步返回值的冻结壳，跳过
            const m = rec.message as Record<string, unknown> | undefined;
            if (!m || m.role !== "toolResult") continue;
            // 【只认派单回执 2026-11-03】list/collect/steer/kill 的回执也带 runs 形状的 details，
            // 全当运行回放就会凭空长行（老单 call_xxx 双胞胎的元凶）
            if (m.toolName !== "subagent") continue;
            // 段 3 修正（2026-11-02）：subagent 工具回执里的句柄 = 本会话的运行——
            // 台账行收口与 frames 重放都靠它（entry 帧 SDK 宿下不落盘，见 harness 注）
            let hm: RegExpMatchArray | null = null;
            if (m.toolName === "subagent") {
              hm = extractText(m.content).match(/\bsa-(?:\d+|[0-9a-f]{8})\b/g);
              if (hm) for (const x of hm) this.subagentHandles.add(x);
            }
            const det = m.details as Record<string, unknown> | undefined;
            if (!det) continue;
            const mode = det.mode;
            if (mode !== "single" && mode !== "parallel" && mode !== "chain") continue;
            const results = det.results as Record<string, unknown>[] | undefined;
            if (!results || results.length === 0) continue;
            const msgs = results[0]?.messages as unknown[] | undefined;
            if (!msgs || msgs.length === 0) continue;
            // 【行键取句柄 2026-11-03】原来拿 m.id（entry 的随机 id）当键——同一单在浮窗里
            // 必然多出一行（和 sa-N 实时行/台账行对不上）。v11 起 details 里带 handle，优先它；
            // 老数据（v11 前派发，载荷没句柄）退到回执正文里的 sa-N（单任务才无歧义），
            // 最后才 toolCallId / entry id——不这样的话历史单重放又会在浮窗里长回双胞胎
            const hInDetail = results[0]?.handle;
            const hInText = results.length === 1 && hm?.length === 1 ? hm[0] : null;
            h =
              typeof hInDetail === "string" && /^sa-(?:\d+|[0-9a-f]{8})$/.test(hInDetail)
                ? hInDetail
                : hInText ?? (typeof m.toolCallId === "string" ? m.toolCallId : typeof m.id === "string" ? m.id : null);
            if (!h) continue;
            frame = { detail: det, final: true, ...(rec.timestamp ? { endAt: Date.parse(rec.timestamp as string) || undefined } : {}) };
          }
          this.subagentHandles.add(h); // 台账收口：本会话 handle 集
          // 只回填 task（v23 帧不带 messages；明细一律点进子会话看）
          if (isAsyncEntry) this.fillFrameTask(h, frame.detail);
          order++;
          const prev = finals.get(h);
          if (!prev || frame.final) finals.set(h, { frame, order });
        }
        this.dbg(`[subagent-replay] scanned handles=${this.subagentHandles.size} entryFrames=${finals.size}`);
        this.pushLedger(); // 台账推送（收口版）：handle 集收齐后推，非空才见历史
        const ordered = [...finals.entries()].sort((a, b) => a[1].order - b[1].order);
        for (const [h, { frame }] of ordered) {
          const snap = subagentSnapshot(this.fillFrameTask(h, frame.detail));
          if (!snap) continue;
          // 快照里还有 running 任务的帧不投（异步壳冻结态/口径异常），防水久「处理中」假行
          if (snap.tasks.some((t) => t.status === "running")) continue;
          const rec = this.trackSubagentRun(h, frame.detail);
          if (frame.startAt !== undefined) rec.startAt = frame.startAt;
          if (frame.endAt !== undefined) rec.endAt = frame.endAt;
          this.post({
            type: "subagentUpdate",
            id: h,
            snapshot: snap,
            final: frame.final,
            startAt: rec.startAt,
            endAt: rec.endAt,
          });
        }
        // 收口：扫完才落标记（失败不落，下一拍 refreshState 自然重试）
        this.subagentHistoryReplayedFor = file;
        this.dbg(`[subagent-replay] done handles=${this.subagentHandles.size} entryFrames=${finals.size}`);
    } catch (err: any) {
      // 会话文件不可读（新建未落盘/切换中）静默——但留痕（replay 静默返回是「面板消失」的头号嫌疑）
      this.dbg(`[subagent-replay] FAIL ${err?.message ?? err}`);
    }
  }

  private async dispatchWebviewMessage(m: WebviewToHost): Promise<void> {
    switch (m.type) {
      case "webviewReady": {
        // webview（重）加载完成：无条件拉一次会话重绘。重开插件/窗口重载/临时切走后回来，
        // 历史聊天都在——这是「聊天记录丢了」事故的第一道保险（真相重发已抽成 postUiState，刀5）
        void this.postUiState();
        break;
      }
      case "prompt": {
        // 斜杠命令拦截（必须在乐观置 busy 之前）：
        // - 面板原生命令 → 本地执行，不碰 prompt（原因见 nativeSlashCommands 注释）
        // - 终端专用命令 → 提示去终端，同样不能漏给模型
        // - 技能/模板（/skill:xx、/模板名）不在表里 → 正常走 prompt，pi 展开后是真任务，busy 合理
        // 按首 token 匹配：/compact xxx、/model gpt 这类带参数写法也能命中（参数忽略，
        // 需要参数的原生命令自己弹输入框）
        const trimmed = String(m.text ?? "").trim().toLowerCase();
        const firstTok = trimmed.split(/\s+/)[0];
        const native = this.nativeSlashCommands().find((c) => "/" + c.name === firstTok);
        if (native) {
          void native.run();
          break;
        }
        const tuiOnly: Record<string, string> = {
          // /login 是终端 TUI 专属（OAuth 需要真 CLI）——在输入框里敲它不该漏给模型，
          // 直接指路齿轮菜单（2026-11-05：内置 pi 后该菜单不再要求用户装 pi）
          "/login": this.L.tuiLogin,
          "/hotkeys": this.L.tuiHotkeys,
          "/help": this.L.tuiHelp,
          "/copy": this.L.tuiCopy,
          "/quit": this.L.tuiQuit,
          "/logout": this.L.tuiOnly,
          "/name": this.L.tuiOnly,
          "/session": this.L.tuiOnly,
          "/scoped-models": this.L.tuiOnly,
          "/trust": this.L.tuiOnly,
          "/changelog": this.L.tuiOnly,
          "/debug": this.L.tuiOnly,
        };
        if (tuiOnly[firstTok]) {
          this.post({ type: "notice", text: tuiOnly[firstTok] });
          break;
        }
        this.dbg("prompt: textLen=" + String(m.text || "").length + " busy=" + this.busy);
        let text = m.text;
        const codeInfo = m.attachCode && this.codeCtx ? this.codeCtx.name + " " + this.codeCtx.range : undefined;
        // 文件附件不再有独立头部块（2026-11-19 用户裁决）：输入框里就插在正文中的 token 已在
        // webview 侧还原成绝对路径，模型看到的就是「句子里一段路径」，与 pi TUI 粘贴文件一致。
        // 故这里只剩代码上下文一种前置注入。
        if (m.attachCode && this.codeCtx) {
          const c = this.codeCtx;
          text = "--- 代码上下文: " + c.rel + " (" + c.range + ") ---\n" + c.text + "\n--- 代码上下文结束 ---\n\n" + text;
        }
        // 气泡显示实际发送的内容：**优先用 webview 给的原文**（带附件 token），否则会甩一条
        // `C:\...\Temp\pi-attach-<时间戳>-xxx.md` 给用户看；只有代码上下文附带时再退到占位语
        // 工单45（2026-11-25）：图片不再是 images[] base64，而是正文里的一条临时文件路径
        //（与 pi CLI 的剪贴板粘贴同形）；m.images 可能被旧客户端带上来，一律丢弃不透传。
        // 这样 jsonl 只存路径、图像块不再常驻上下文，模型要看图自己 read（pi 原生支持）。
        const shown = typeof m.displayText === "string" && m.displayText ? m.displayText : m.text;
        const displayText = shown || (codeInfo ? this.L.seeCode : shown);
        // 工单十六：发送核心抽成 sendPromptCore（乐观 busy/4s 兜底/steer 自愈/自动命名全套语义），
        // 本 case 只留斜杠拦截与附件组装——取回重排队（retrieveQueued）的 idle 首项复用同一链路。
        // titleText（自动命名）也给原文：用路径当会话名毫无意义
        await this.sendPromptCore(text, displayText, shown, { codeInfo, attachNames: m.attachNames, attachPaths: m.attachPaths });
        break;
      }
      case "abort":
        try {
          if (this.client?.running) {
            // pi 不把中断时的部分内容写进会话文件（content 为空），
            // 下次 agent_settled 的整页重绘会把已显示的思考/工具行抹掉——跳过那一次重绘，保留现场。
            // 守卫必须在 abort() **之前**立：abort() 内部 await waitForIdle()，agent_settled 就在
            // 这个等待窗口里被处理完（实测日志 2026-09-22 10:39:05：settled 的重绘 .422 先跑、
            // abort 分支 .431 才续），事后补标记永远迟到——旧写法这守卫从未生效过。
            // 只在 busy 时立：空闲 abort 没有 run 可断，立了会变成吞下一次重绘的哑弹
            //（agent_start 清标只是兑底，命令式应答不触发 agent_start）
            if (this.busy) this.abortSkipRender = true;
            await this.client.abort();
            if (this.busy && this.pendingPrompt) {
              // 命令式应答（如 /llama，无 agent 运行）：没有可中断的东西，直接清掉乐观 busy，不弹中断提示
              this.abortSkipRender = false; // 没有 run 被中断，没有该跳的重绘，别反过来吞掉下一次
              this.pendingPrompt = false;
              this.post({ type: "busy", value: false });
              this.dbg("busy=false (abort_while_pendingPrompt)");
              break;
            }
            this.post({ type: "notice", text: this.L.aborted });
          }
        } catch {
          // abort 失败 = run 还在跑，之后的 settled 该正常重绘，不能被守卫吞掉
          this.abortSkipRender = false;
        }
        break;
      case "retryFromLast": {
        // 模型请求失败后的重试入口（错误气泡「↺ 修改后重试」）。
        // 事故教训（2026-09-20 用户拍板）：旧实现走 client.fork 回退到最近一条用户消息，
        // 会把该轮 assistant 已完成的全部工作（思考/几十个工具调用）从活跃分支裁掉——
        // 网络断一下也得从头再来。pi 原生 TUI 遇错从不删东西：错误消息留在分支里，
        // 用户直接再发消息（如「继续」）就能接着干。故改为纯回填：只把上一条用户消息
        // 原文填回输入框供修改重发，会话零改动、工作全保留。
        try {
          const fm = await this.client?.getForkMessages();
          const list: any[] = fm?.messages ?? [];
          const last = list[list.length - 1];
          if (!last) {
            this.post({ type: "notice", text: this.L.noMsgToFork });
            break;
          }
          let text = String(last.text ?? "");
          // 剥离头部块：新格式（结束行分界）为主，老格式（围栏）兜底
          const hdr = text.match(/^--- 代码上下文: .+? \((.+?)\) ---\n/);
          if (hdr) {
            const term = "\n--- 代码上下文结束 ---\n";
            const ei = text.indexOf(term);
            if (ei > 0) {
              text = text.slice(ei + term.length);
              if (text.startsWith("\n")) text = text.slice(1);
            } else {
              const ci = text.lastIndexOf("\n```\n\n");
              text = ci > hdr[0].length ? text.slice(ci + 6) : text.slice(hdr[0].length);
            }
          }
          let am: RegExpMatchArray | null;
          while ((am = text.match(/^--- 附件: ([^\n]*) ---\n/))) {
            const term2 = "\n--- 附件结束: " + am[1] + " ---\n";
            const ei2 = text.indexOf(term2);
            if (ei2 < 0) break;
            text = text.slice(ei2 + term2.length);
            if (text.startsWith("\n")) text = text.slice(1);
          }
          this.post({ type: "fillInput", text });
          this.post({ type: "notice", text: this.L.retryFilled });
        } catch (err) {
          this.post({ type: "notice", text: this.L.forkFail + (err as Error).message });
        }
        break;
      }
      case "pickSession":
        await this.ui.pickSession("project");
        break;
      case "treeFork":
        await this.ui.treeFork();
        break;
      case "importSession":
        await this.ui.importSession();
        break;
      case "shareSession":
        await this.ui.shareSession();
        break;
      case "newSession":
        await this.newSession();
        break;
      case "uploadImage":
        await this.ui.uploadImage();
        break;
      case "attachFile":
        // 非图片文件 → 顶部附件行胶囊（与拖拽/粘贴/上传同一模型）
        if (typeof m.data === "string" && m.data.length) {
          // 路径兑底字节通道：OS 拖入/剪贴板拿不到绝对路径（新版 Electron 移除 File.path），
          // 宿主落临时文件再把路径交给 pi。临时名带时间戳每次都不同 → webview 按路径去重
          // 对它失效（同一文件拖三次进来三份的事故），所以按内容 hash 复用临时文件：
          // 同样字节永远落同一路径，去重回到路径层天然成立；也顺带治好浏览器
          // 「a(1).txt」改名的绕名重复。发重复文件时 pi 收到的是同一路径，等于零成本
          const buf = Buffer.from(m.data, "base64");
          const digest = createHash("md5").update(buf).digest("hex");
          const dup = this.byteAttachCache.get(digest);
          if (dup) {
            this.vouchAttachPaths([dup]);
            this.post({ type: "addFiles", files: [{ name: String(m.name || "file"), path: dup }] });
            break;
          }
          const safeName = String(m.name || "file").replace(/[\\/:*?"<>|]/g, "_");
          const tmp = path.join(os.tmpdir(), "pi-attach-" + Date.now() + "-" + safeName);
          try {
            fs.writeFileSync(tmp, buf);
            // 只缓存本面板生命周期内的映射；缓存上限兑底防长会话内存增长
            this.byteAttachCache.set(digest, tmp);
            if (this.byteAttachCache.size > 50) {
              const first = this.byteAttachCache.keys().next().value;
              if (first !== undefined) this.byteAttachCache.delete(first);
            }
            this.vouchAttachPaths([tmp]);
            this.post({ type: "addFiles", files: [{ name: safeName, path: tmp }] });
          } catch (err: any) {
            this.post({ type: "notice", text: this.L.attachTempFail + String(err?.message ?? err).slice(0, 120) });
          }
        } else if (typeof m.text === "string" && m.text.length) {
          // 纯文本通道已废弃（2026-11-19）：附件一律落成带路径的条目（上面两条），webview 侧
          // 只认 path。旧客户端若真发来纯文本，这里直接落临时文件给路径，统一走路径语义
          const buf = Buffer.from(m.text, "utf8");
          const safeName = String(m.name || "file").replace(/[\\/:*?"<>|]/g, "_");
          const tmp = path.join(os.tmpdir(), "pi-attach-" + Date.now() + "-" + safeName);
          try {
            fs.writeFileSync(tmp, buf);
            this.vouchAttachPaths([tmp]);
            this.post({ type: "addFiles", files: [{ name: safeName, path: tmp }] });
          } catch (err: any) {
            this.post({ type: "notice", text: this.L.attachTempFail + String(err?.message ?? err).slice(0, 120) });
          }
        }
        break;
      case "attachUri":
        // VS Code 资源管理器拖入：URI 转 fsPath 后走同一条 addFiles 回发
        if (Array.isArray(m.uris) && m.uris.length) {
          const files = await this.ui.resolveUris(m.uris);
          if (files.length) {
            // 宿主亲手把路径下发给 webview → 登记进「按路径取图」放行集（否则这些工作区
            // 图片气泡永远只有胶囊）。必须在下发之前登记：webview 收到后可能立刻发 getImage
            this.vouchAttachPaths(files.map((f) => f.path));
            this.post({ type: "addFiles", files });
          }
        }
        break;
      case "pickMode":
        await this.ui.pickMode();
        break;
      case "getSlash":
        await this.sendSlashCommands();
        break;
      case "openSession":
        await this.openSessionFile(m.file);
        break;
      case "subagentOpenLabel": {
        // 无句柄的存量行（v6 之前的同步单，runId 是 call_*，没有独立目录指针）：
        // 按显示名回找子会话文件——名字是「职务 · 代号：任务」（--name 写的），
        // 扫 subagents/ 与当前项目会话目录的 session_info.name，前缀命中即开页签。
        // 找不到就安静（不弹错：老数据不可点属预期）
        const label = String((m as { label?: string }).label ?? "").trim();
        if (!label) break;
        const prefix = label.endsWith("：") ? label : label + "：";
        const dirs: string[] = [];
        const agentDir2 = this.caps.getAgentDir?.();
        if (agentDir2) {
          const base = path.join(agentDir2, "sessions", "subagents");
          try {
            for (const h of fs.readdirSync(base)) if (/^sa-(?:\d+|[0-9a-f]{8})$/.test(h)) dirs.push(path.join(base, h));
          } catch { /* 无子会话 */ }
        }
        if (this.lastSessionFile) dirs.push(path.dirname(this.lastSessionFile));
        let hit: string | undefined;
        for (const d of dirs) {
          let files: string[];
          try {
            files = fs.readdirSync(d).filter((f) => f.endsWith(".jsonl") && f !== "frames.jsonl");
          } catch { continue; }
          for (const f of files) {
            const full = path.join(d, f);
            try {
              const buf = fs.readFileSync(full);
              const head = buf.subarray(0, Math.min(buf.length, 256 * 1024)).toString("utf8");
              for (const ln of head.split("\n")) {
                if (!ln.includes("session_info")) continue;
                const e = JSON.parse(ln) as { type?: string; name?: unknown };
                if (e.type === "session_info" && typeof e.name === "string" && e.name.startsWith(prefix)) {
                  hit = full;
                  break;
                }
              }
            } catch { /* 半行/烂文件跳过 */ }
            if (hit) break;
          }
          if (hit) break;
        }
        if (hit) this.caps.openSessionInTab?.(hit, label);
        break;
      }
      case "subagentOpenHandle": {
        // 概览行点开子会话（2026-11-02）：webview 只传句柄，目录在这里拼（agentDir 是宿主能力）。
        // 复用 subagentOpenSession 的落点：<agentDir>/sessions/subagents/<handle>/ → 最新 jsonl →
        // 另开页签（绝不 openSessionFile——那是就地换会话，会顶掉当前面板）。
        // running/orphaned 禁点由 webview 把关（双写者红线：写者只有子进程）
        const dir = this.caps.getAgentDir?.();
        if (!dir) {
          this.post({ type: "notice", text: this.L.openSessionFileFail + "(no agentDir)" });
          break;
        }
        const h = String(m.handle ?? "");
        if (!/^sa-(?:\d+|[0-9a-f]{8})$/.test(h)) break; // 只认句柄（call_* 是同步调用，无独立子会话）
        // 目录优先取台账 sessionDir（2026-11-02 按项目分桶后不再能拼死路径：
        // 新单在 subagents/<项目slug>/<handle>/，老单在 subagents/<handle>/）；
        // 台账读不到才退回旧平铺布局（兑底，不让无台账的边角直接失效）
        let ledgerRow: ReturnType<typeof readLedgerRows>[number] | undefined;
        try {
          ledgerRow = readLedgerRows(dir).find((r) => r.handle === h);
        } catch { /* 台账不可读 */ }
        const subDir = ledgerRow?.sessionDir || path.join(dir, "sessions", "subagents", h);
        // 可读标题（2026-11-02 用户实测「标签只有 11-02 11:54，认不出是哪个任务」）：
        // 子会话 jsonl 里 name 为空 → 面板标题 fallback 成文件名时间戳。台账有 agent+task，
        // 拼成「worker · 只回复两个字：完成」当标签题——与浮窗行同口径，一眼能对上。
        // 台账读不到就不传（面板照旧 fallback，不阻主链路）
        let tabTitle: string | undefined;
        try {
          const row = ledgerRow;
          const task = String(row?.task ?? "").replace(/\s+/g, " ").trim();
          const agent = String(row?.agent ?? "");
          if (agent || task) {
            const snip = Array.from(task).slice(0, 20).join("");
            tabTitle = [agent || h, snip && (Array.from(task).length > 20 ? snip + "…" : snip)]
              .filter(Boolean).join(" · ");
          }
        } catch { /* 台账不可读则不传标题 */ }
        try {
          const cands = fs
            .readdirSync(subDir)
            .filter((f) => f.endsWith(".jsonl") && f !== "frames.jsonl")
            .map((f) => ({ f, t: fs.statSync(path.join(subDir, f)).mtimeMs }))
            .sort((a, b) => b.t - a.t);
          if (!cands.length) {
            this.post({ type: "notice", text: this.L.openSessionFileFail + "(no session file)" });
            break;
          }
          const live = path.join(subDir, cands[0].f);
          // 子会话一律走单独页面（2026-11-03 用户拍板「页面也分开」）：只读 Markdown 预览，
          // 不建 SessionManager、不写会话文件、与主会话聊天页零共享。运行中由页面自己跟随刷新
          // （台账翻终态自动停）。宿主没接这个能力才退回「另开页签」老路
          const running = ledgerRow?.status === "running";
          if (this.caps.openSubagentTranscript) {
            this.caps.openSubagentTranscript(live, tabTitle, running);
          } else {
            this.caps.openSessionInTab?.(live, tabTitle);
          }
        } catch (err) {
          this.post({ type: "notice", text: this.L.openSessionFileFail + String((err as Error)?.message ?? err) });
        }
        break;
      }
      case "subagentOpenSession": {
        // 台账行展开回看（段 3 刀 3）：子会话目录 → 里面的 jsonl → openSessionFile
        // （pi 原生渲染，不自绘转录）。目录里多个 jsonl（跨纪元）取 mtime 最新。
        // running/orphaned 禁点由 webview 把关（本层只管开文件）
        try {
          const dir = m.sessionDir;
          const cands = fs
            .readdirSync(dir)
            .filter((f) => f.endsWith(".jsonl"))
            .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
            .sort((a, b) => b.t - a.t);
          if (cands.length) {
            // 另开页签（2026-11 用户反馈「打开应该另开一个 tab」）：绝不走 openSessionFile——
            // 那是就地换会话，会顶掉当前面板。标题同理从台账拿可读题（子会话 name 空）
            const row = readLedgerRows(dir).find((r) => r.handle === String(m.sessionDir).split(/[\\/]/).pop());
            const task = String(row?.task ?? "").replace(/\s+/g, " ").trim();
            const snip = Array.from(task).slice(0, 20).join("");
            const t = (row?.agent || "") + (snip ? " · " + (Array.from(task).length > 20 ? snip + "…" : snip) : "");
            // 子会话统一走单独页面（同 subagentOpenHandle 口径）：台账行也不套主会话聊天页。
            // 运行中/孤儿行 webview 不会点过来，这里 runStatus 仅用于跟随开关
            if (this.caps.openSubagentTranscript) {
              this.caps.openSubagentTranscript(path.join(dir, cands[0].f), t || undefined, true);
            } else {
              this.caps.openSessionInTab?.(path.join(dir, cands[0].f), t || undefined);
            }
          }
          else this.post({ type: "notice", text: this.L.openSessionFileFail + "(no session file)" });
        } catch (err) {
          this.post({ type: "notice", text: this.L.openSessionFileFail + String((err as Error)?.message ?? err) });
        }
        break;
      }
      case "revealSessionFile":
        await this.ui.revealSessionFile(m.file);
        break;
      case "openPath":
        await this.ui.openPath(m.path);
        break;
      case "openImage": {
        // 工单31：点击缩略图看原图——md5 去重写临时文件后走 openPath，VS Code 内置图片预览器
        // 打开（自带缩放/原尺寸），不造 lightbox。字节通道同口径：同字节永远同路径（缓存命中
        // 复用，未命中写入即入缓存，FIFO 50 兑底防长会话内存增长）；20MB 上限与字节通道一致
        const buf = Buffer.from(m.data || "", "base64");
        if (!buf.length) {
          this.post({ type: "notice", text: this.L.attachTempFail });
          break;
        }
        if (buf.length > 20 * 1024 * 1024) {
          this.post({ type: "notice", text: this.L.attachTooBig });
          break;
        }
        const digest = createHash("md5").update(buf).digest("hex");
        const dup = this.byteAttachCache.get(digest);
        if (dup) {
          await this.ui.openPath(dup);
          break;
        }
        // mimeType 映射扩展名（VS Code 预览器按扩展名选编辑器，不能省）；未知类型兑 png——
        // 图片入 pi 走的都是这几种，兑底只是为了不裂文件名
        const MIME_EXT: Record<string, string> = {
          "image/png": "png",
          "image/jpeg": "jpg",
          "image/gif": "gif",
          "image/webp": "webp",
          "image/bmp": "bmp",
        };
        const ext = MIME_EXT[m.mimeType] || "png";
        const tmp = path.join(os.tmpdir(), "pi-img-" + Date.now() + "-" + digest.slice(0, 8) + "." + ext);
        try {
          fs.writeFileSync(tmp, buf);
          this.byteAttachCache.set(digest, tmp);
          if (this.byteAttachCache.size > 50) {
            const first = this.byteAttachCache.keys().next().value;
            if (first !== undefined) this.byteAttachCache.delete(first);
          }
          await this.ui.openPath(tmp);
        } catch (err: any) {
          this.post({ type: "notice", text: this.L.attachTempFail + String(err?.message ?? err).slice(0, 120) });
        }
        break;
      }
      case "getImage": {
        // 工单45：气泡缩略图按路径取图（jsonl 里只存路径，图在宿主读盘后才到 webview）。
        // ★ 安全白名单（硬约束，三道闸见 domain/attachDisplay.ts 的 isAllowedImagePath）：
        //   ① 扩展名必须是图片；② 以下三条任一成立：
        //      (a) `os.tmpdir()` 下 `pi-attach-` 开头的自己落的临时文件；
        //      (b) 「宿主亲手发给 webview 的附件路径」放行集（上传菜单/资源管理器拖入给的是
        //          真实工作区 fsPath，不在 tmp 下，不放开就永远没有缩略图）；
        //      (c) 工作区根之下（工单45 返修2）：工作区根本来就完全信任，且**不靠内存状态**，
        //          重启后由 getCwd() 当场重判——放行集只在内存，只能供当次会话。
        //   三条都是宿主侧信息：webview 传来的路径既进不了 vetted，也不能改 getCwd()。
        //   不解释拒因（白名单是边界，回原因=给探测者一份地图），webview 降级成胶囊
        const reqId = String(m.reqId || "");
        const raw = String(m.path || "");
        let resolved = "";
        try { resolved = raw ? path.resolve(raw) : ""; } catch { resolved = ""; }
        const tmpRoot = path.resolve(os.tmpdir());
        const workspaceRoot = this.caps.getCwd();
        if (!isAllowedImagePath(resolved, tmpRoot, this.vettedAttachPaths, workspaceRoot)) {
          this.post({ type: "imageData", reqId, path: raw, ok: false });
          break;
        }
        const hit = this.imageDataCache.get(resolved);
        if (hit) { this.post({ type: "imageData", reqId, path: raw, dataUri: hit }); break; }
        try {
          const st = fs.statSync(resolved);
          // >4MB 不取：缩略图用不着原图那么大，大文件读成 base64 只会把消息通道堵住
          if (!st.isFile() || st.size > 4 * 1024 * 1024) {
            this.post({ type: "imageData", reqId, path: raw, ok: false });
            break;
          }
          const buf = fs.readFileSync(resolved);
          const MIME_BY_EXT: Record<string, string> = {
            ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
            ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
          };
          const mime = MIME_BY_EXT[path.extname(resolved).toLowerCase()] || "image/png";
          const dataUri = "data:" + mime + ";base64," + buf.toString("base64");
          this.imageDataCache.set(resolved, dataUri);
          if (this.imageDataCache.size > 30) {
            const first = this.imageDataCache.keys().next().value;
            if (first !== undefined) this.imageDataCache.delete(first);
          }
          this.post({ type: "imageData", reqId, path: raw, dataUri });
        } catch {
          this.post({ type: "imageData", reqId, path: raw, ok: false });
        }
        break;
      }
      case "getFiles":
        await this.sendWorkspaceFiles();
        break;
      case "more":
        await this.ui.more();
        break;
      case "settings":
        await this.ui.settings();
        break;
      case "pickModel":
        await this.ui.pickModel();
        break;
      case "pickThinking":
        await this.ui.pickThinking();
        break;
      case "pickTheme":
        await this.ui.pickTheme();
        break;
      case "pickLang":
        await this.ui.pickLang();
        break;
      case "authOpen":
        this.ui.authOpen();
        break;
      case "authSave":
        this.ui.authSave(m.provider, m.key);
        break;
      case "authDelete":
        this.ui.authDelete(m.provider);
        break;
      case "authLogin":
        // 订阅登录只在终端做（TUI 专属），这里直接委托宿主开终端
        this.ui.openTerminalLogin();
        break;
      case "bannerClose":
        // 用户手动关横幅：宿主状态机收口，webview 重建后也不会重发
        this.setBanner(null);
        break;
      case "compactSession":
        // 横幅「一键压缩」：直压语义（810f39c 口径）；带指令入口在 ⚡ 菜单，归 adapter
        await this.ui.compactSession();
        break;
      case "showChanges":
        // 工单七：「查看本次改动」→ adapter 的 QuickPick/diff/还原全链路
        await this.ui.showChanges();
        break;
      case "changesDismiss":
        await this.ui.dismissChanges();
        break;
      case "changesPageOpen":
        // 变更页（2026-11-05）：adapter 算 hunk，webview 只做渲染
        await this.ui.openChangesPage();
        break;
      case "changesNativeDiff":
        await this.ui.openChangesNativeDiff(m.path);
        break;
      case "changesRevert":
        await this.ui.revertChange(m.path);
        break;
      case "queuedRetrieve":
        // 工单十六：queuebar 条目「取回」→ 文本回编辑框（pi 原生 dequeue 语义的单条版）
        await this.retrieveQueued(m.qid);
        break;
      case "ctxQuery":
        // 上下文用量弹层（2026-11-05）：字段全在宿主算，webview 只渲染。
        // light = 弹层开着时的 1s 心跳（只刷总量/花费，不重算分类明细）
        await this.sendContextDetail(m.light === true);
        break;
      case "ctxSetReserve":
        await this.setCompactionReserve(m.reserveTokens);
        break;
    }
  }

  /** prompt 发送核心（工单十六自 prompt case 抽出，方法体逐字符移植，仅 m.images/m.files 换成参数）：
   *  乐观 busy → 气泡/排队镜像 → 4s pendingPrompt 兜底 → 发送 + steer 自愈 → 自动命名。
   *  取回重排队（retrieveQueued）的 idle 首项复用这里，保证 streamingBehavior/兜底/自愈
   *  语义全插件只有一份。titleText：自动命名用的文本（原 prompt case 的 m.text——
   *  不复用 displayText 是为保留「纯代码上下文占位语不参与命名」的原行为）
   *
   *  工单45：图片不再走 `images[]` base64（路径已在正文里，`client.prompt` 只给文本）。
   *  `imageCount` 字段保留但恒 0——排队条/气泡的 dom 渲染还在引用它，删字段是另一件事。 */
  private async sendPromptCore(
    text: string,
    displayText: string,
    titleText: string,
    opts?: { fileCount?: number; codeInfo?: string; attachNames?: string[]; attachPaths?: { name: string; path: string }[] }
  ): Promise<void> {
    const client = this.ensureClient();
    const codeInfo = opts?.codeInfo;
    const attachNames = opts?.attachNames;
    const attachPaths = opts?.attachPaths;
    // 乐观反馈：立刻显示工作状态，不等 agent_start 事件（省掉 1~2s 的无反馈空窗）
    const wasBusy = this.busy;
    // 刀6：乐观置位由下方 pendingPrompt 承担（isStreaming 尚未翻转的空窗），不再写镜像
    // 插话（wasBusy=true）时 run 仍在跑：必须带上真实已过时长，否则 webview 计时起点
    // 被重置——「一排队 Working 就重新计时」的根源；新消息（空闲）不带=从现在起算
    this.post({
      type: "busy",
      value: true,
      ...(wasBusy && this.runStartTs > 0 ? { elapsedMs: Date.now() - this.runStartTs } : {}),
    });
    this.dbg("busy=true (prompt_optimistic, wasBusy=" + wasBusy + ")");
    // 气泡先行：pi 启动/发送可能要几秒，等 await 完才画会让用户以为消息丢了
    let queuedQid: string | null = null;
    if (wasBusy) {
      // 插队消息：只显示「排队中」气泡，等 queue_update 报告被取走后再转正为正式气泡（避免重复）
      const qid = "q" + Date.now();
      queuedQid = qid; // 工单十八补刀：失败回滚要定位本条（乐观入队 pi 侧可能没收到）
      // kind 记账（工单十六）：插件链路插队一律走 streamingBehavior:"steer"（见下方 client.prompt），
      // 归属发送时即知，不靠 queue_update 对账猜
      this.queued.push({ qid, sentText: text, text: displayText, imageCount: 0, codeInfo, kind: "steer", attachNames, attachPaths });
      this.post({ type: "queuedAdd", qid, text: displayText, imageCount: 0, fileCount: opts?.fileCount ?? 0, codeInfo, attachNames, attachPaths });
    } else {
      // 工单31：乐观回显（webview→宿主同回合二次传递，本地 postMessage 非网络通道）。
      // 工单45：不再传 base64（images），改传图片附件的 名字→路径（attachPaths）——
      // 气泡当场就能发 getImage 画缩略图；agent_settled 后的整页重绘走正文里的路径，两路一致
      this.post({ type: "user", text: displayText, imageCount: 0, fileCount: opts?.fileCount ?? 0, codeInfo, attachNames, attachPaths });
    }
    let steered = false;
    // 4s 兜底必须在 await 之前武装：agent_start 事件可能比 prompt 的 RPC 响应先到
    //（实录 07:30:16.357 事件 vs ~16.358 响应，1ms 反转）。若在响应回来后才置
    // pendingPrompt=true，会把事件刚清掉的标志覆写回 true → 4s 后误清运行中的 busy
    //（「Working 中途消失」的原始触发源）。定时器触发时再查 steered：被拒收转 steer
    // 的 prompt 不会有 agent_start，busy 已在 catch 里纠回 true，不能被兜底清掉
    // 工单五-2 重审结论（直连）：兜底保留。正常 prompt 的 agent_start 毫秒级到达，
    // 兜底唯一日常触发场景是「不产生 agent 运行的命令式 prompt」（扩展 registerCommand
    // 集合开放无法枚举拦截，b040fb2 只拦了 /mode）——撤掉兜底这类 prompt 的 busy
    // 将永久卡死。事件管线整体停摆 >4s 也会触发，那本身就是必须暴露的故障
    if (!wasBusy) {
      this.pendingPrompt = true;
      // A′刀：本轮计时起点 = 发送时刻（webview 从此刻开表）——agent_start 处「无才记」保连续，
      // 计时跨过 pi 验收窗口不归零（用户实测「Working 2s 后归零重算」的修法）
      this.runStartTs = Date.now();
      setTimeout(() => {
        // 刀6：agent_start 已清 pendingPrompt 的话本条件不成立；isStreaming 真跑起来时
        // busy 恒真——4s 兜底只清乐观窗口，不再有镜像可清
        if (!steered && this.pendingPrompt) {
          this.pendingPrompt = false;
          this.dbg("busy=false (4s_pendingPrompt_fallback: no agent_start within 4s)");
          this.post({ type: "busy", value: false });
        }
      }, 4000);
    }
    try {
      try {
        await client.prompt(text, wasBusy);
      } catch (e: any) {
        // busy 标志与 pi 真实状态错位时（如 agent_start 晚于 4s 兜底，busy 已被清），
        // pi 会拒收不带 streamingBehavior 的 prompt → 自动转 steer 重发，消息照常排队
        // 工单五-3 可达性结论（直连）：自愈保留。刀6 后镜像已死（busy=isStreaming 派生），
        // 「镜像漂移撞运行中 session.prompt」的场景在架构上不存在，自愈纯兜底
        const msg = String(e?.message ?? e);
        if (!/already processing|streamingBehavior/i.test(msg)) throw e;
        this.post({ type: "notice", text: this.L.autoQueued });
        steered = true;
        // pi 拒收 = 它一定正在跑上一个 run：isStreaming 必为 true，busy（派生，刀6）恒真，
        // 无镜像可纠；busy:true 事件重发是给 webview 的——4s 兜底可能刚发过 busy:false，
        // 若不重发：steer 不触发 agent_start，webview 的 Working 会消失（排队气泡丢失的根源）
        this.post({ type: "busy", value: true, elapsedMs: this.runStartTs > 0 ? Date.now() - this.runStartTs : 0 });
        this.dbg("busy event (steer_resend: pi rejected prompt as already processing)");
        // 工单十八补刀2（用户实测：每条插队切页签后变两条，用户气泡也成对）：
        // 拒收 ≠ 未入队——被拒的 prompt 可能已以某种方式入队，盲目重发 = 双入队。
        // 重发前先对账 pi 队列现状：同文本已在队列则跳过重发（镜像/queuebar 本就乐观画了一条，正好对应）
        try {
          const q = await client.getQueuedMessages();
          const dup = [...(q?.steering ?? []), ...(q?.followUp ?? [])].some((t: unknown) => t === text);
          if (dup) {
            this.dbg("steer_resend_skipped (already queued: pi has same text)");
            return;
          }
        } catch { /* 对账失败按原路径重发（宁可信没入，双条总比丟条好——丢条消息真没了） */ }
        await client.prompt(text, true);
      }
      // 新会话首条真实文字消息 → 自动命名会话（CC 风格，历史列表/头部都能显示标题）
      if (!wasBusy && titleText) void this.autoTitleSession(titleText);
    } catch (err: any) {
      // 刀6：清乐观窗口（isStreaming 本就 false——发送失败不会有 run 在跑）
      this.pendingPrompt = false;
      this.post({ type: "busy", value: false });
      this.dbg("busy=false (prompt_send_fail: " + String(err?.message ?? err).slice(0, 120) + ")");
      // 真错误透传（piClient 不再吞成通用文案）后的友好映射：压缩中拒收是日常操作，
      // pi 原文是英文长句，直接给结论
      const raw = String(err?.message ?? err);
      const failMsg = /compaction is in progress/i.test(raw) ? this.L.rejectedCompacting : raw;
      this.post({ type: "notice", text: this.L.sendFail + failMsg });
      // 工单十八补刀（用户实测「queuebar 2 条 vs 排队 1 条」）：乐观入队失败必须回滚——
      // 镜像/queuebar 是先画的（气泡先行），prompt/steer 失败时 pi 队列里根本没有这条，
      // 不回滚就是幽灵项：计数与 queuebar 永久分叉（镜像只增不减病灶的最后一处）
      if (queuedQid) {
        const existed = this.queued.some((q) => q.qid === queuedQid);
        this.queued = this.queued.filter((q) => q.qid !== queuedQid);
        if (existed) {
          this.post({ type: "queuedRemove", qid: queuedQid });
          this.dbg("queued_rollback (send_fail: qid=" + queuedQid + ")");
        }
      }
    }
  }

  /** 工单十六：排队消息「取回到编辑框」——pi 原生语义的单条版（TUI alt+up dequeue：
   *  clearQueue 全部取回编辑器，删改发生在编辑器里；pi 无单条删除 API，签单三处查
   *  留证见 DIRECTOR.md）。对齐范式不造第二种：clearQueue 全清 → 被取回项文本合入
   *  编辑框 → 保留集按原类型重排队。
   *  图片项已知局限：queued 只存 imageCount 不存原图，取回仅还原文本（sentText，含
   *  附件胶囊块——文件附件本就拼在文本里所以不丢），图片丢失；本工单不做附件数据回传 */
  private async retrieveQueued(qid: string): Promise<void> {
    const client = this.ensureClient();
    const q = this.queued.find((x) => x.qid === qid);
    if (!q) return;
    this.retrieving = true;
    try {
      // pi 真相快照：clearQueue 返回清空前的全部队列内容。保留集以它为准——镜像可能滞后
      //（agent 刚取走的项还在镜像里，但已不在 pi 队列）
      const r = await client.clearQueue();
      const snap: { text: string; kind: "steer" | "followUp" }[] = [
        ...(Array.isArray(r?.steering) ? r.steering : []).map((t: unknown) => ({ text: String(t), kind: "steer" as const })),
        ...(Array.isArray(r?.followUp) ? r.followUp : []).map((t: unknown) => ({ text: String(t), kind: "followUp" as const })),
      ];
      this.lastQueueTotal = 0; // pi 真相：队列已清空（抑制期事件只记账，这里直接落真相）
      // 竞态：取回前 agent 刚把这条取走 → 回填编辑框必造成重复发送，不回填（内容见消息流）。
      // 但本条必须从镜像/队列条撤下：转正链路（queue_update 变短 / agent_start 的
      // deliverQueuedInHistory）不是必来——插话→点暂停→点取回的复现（用户实测）里 steer 文本
      // 落进历史但 pi 队列已丢这条，settled 又走 abortSkipRender 跳过 syncRenderKeepQueued，
      // 两道收口都不会再来，旧写法早退留 pill 成幽灵（消息流一份+队列条一份），每点一次取回
      // 叠一条同文提示。也不能早退：clearQueue 已清空 pi 队列，事务不走完，其余保留项
      //（kept 重排队）全部死在队列外，永不再投递
      const takenByAgent = !snap.some((x) => x.text === q.sentText);
      if (takenByAgent) {
        this.post({ type: "queuedRemove", qid: q.qid });
        this.post({ type: "notice", text: this.L.retrieveTaken });
      }
      // 被 agent 取走的（镜像有、pi 快照没有）：保留在镜像与队列条，等既有转正链路收口
      const taken = this.queued.filter((y) => y.qid !== q.qid && !snap.some((x) => x.text === y.sentText));
      // 保留集 = pi 快照 − 被取回项；qid/气泡文案从镜像找回，镜像没有的项（扩展直入 pi
      // 队列等）用原文兑底自建镜像
      const kept = snap
        .filter((x) => x.text !== q.sentText)
        .map((x) => {
          const mirror = this.queued.find((y) => y.qid !== q.qid && y.sentText === x.text);
          return mirror
            ? { ...mirror, kind: x.kind }
            : { qid: "q" + Date.now() + "-" + Math.floor(Math.random() * 10000), sentText: x.text, text: x.text, imageCount: 0, kind: x.kind };
        });
      this.queued = [...taken, ...kept];
      // 被取回项文本回填编辑框（webview 合入：编辑框非空时换行追加，不覆盖正在输入的内容）；
      // 被 agent 取走的那条（takenByAgent）不回填——回填再发就是重复发送
      if (!takenByAgent) {
        this.post({ type: "queuedRetrieved", qid: q.qid, text: q.sentText });
      }
      // 重排队：busy → 按原类型直入 pi 队列（steering 先于 followUp 送达的语义由 pi 队列
      // 结构保证，各队列内部保序）；idle → 第一项走 prompt 链路（乐观 busy/4s 兜底/steer
      // 自愈全套语义），其余照常排队——session.steer/followUp 对 idle 只入队不下跑
      //（agent.steer = steeringQueue.enqueue，下一轮 run 消费），不会开出第二个 run
      if (kept.length) {
        const requeue = async (items: typeof kept) => {
          for (const k of items) {
            try {
              if (k.kind === "followUp") await client.followUp(k.sentText);
              else await client.steer(k.sentText);
            } catch (err: any) {
              // 单条重排队失败不中断其余项：该项留在镜像/队列条，pi 侧缺位由 dbg 留痕
              this.dbg("retrieve_requeue_fail: " + String(err?.message ?? err).slice(0, 120));
            }
          }
        };
        if (this.busy) {
          await requeue(kept);
        } else {
          const first = kept[0];
          // 先把首项从镜像摘掉再发：它走正式 prompt 链路（乐观 user 气泡已发），留在镜像里
          // 会被 agent_start 的 deliverQueuedInHistory 再转正一次（重复气泡）
          this.queued = this.queued.filter((y) => y.qid !== first.qid);
          // 工单45 返修4：重发必须带附件快照，否则 user 帧气泡又退回 @名 胶囊，要等整页重绘才出缩略图
          await this.sendPromptCore(first.sentText, first.text, first.text, {
            codeInfo: first.codeInfo,
            attachNames: first.attachNames,
            attachPaths: first.attachPaths,
          });
          await requeue(kept.slice(1));
        }
      }
      // 收口对账（工单十六·竞态验收条）：重排队与 queuebar 重建之间 agent 可能已把 steer
      // 取走——steer 送达不触发 agent_start，错过 queue_update 就没有下一个事件可依赖，
      // 队列条会永久残留。以 pi 队列现状为准逐条核对：已不在队列的项，进历史才转正
      //（与既有 queue_update/deliverQueuedInHistory 口径一致，防误报），否则留在队列条
      try {
        const now = await client.getQueuedMessages();
        const stillQueued = [...(now?.steering ?? []), ...(now?.followUp ?? [])];
        this.lastQueueTotal = stillQueued.length;
        if (this.queued.some((y) => !stillQueued.includes(y.sentText))) {
          const d = await client.getMessages();
          const histTexts = (d?.messages ?? []).filter((mm: any) => mm.role === "user").map((mm: any) => extractText(mm.content));
          const waiting: typeof this.queued = [];
          for (const item of this.queued) {
            if (stillQueued.includes(item.sentText) || !histTexts.some((t: string) => t.includes(item.sentText))) {
              waiting.push(item);
            } else {
              this.post({ type: "queuedDelivered", qid: item.qid, show: true, text: item.text, imageCount: item.imageCount, codeInfo: item.codeInfo, attachNames: item.attachNames, attachPaths: item.attachPaths });
            }
          }
          this.queued = waiting;
        }
      } catch {
        // 对账失败不影响主流程（既有事件链路仍会兜底）
      }
      // 重建 queuebar（先清后发，同 postUiState 款；不做整页重绘——busy 红线）
      this.post({ type: "queuedClear" });
      for (const item of this.queued) {
        this.post({ type: "queuedAdd", qid: item.qid, text: item.text, imageCount: item.imageCount, codeInfo: item.codeInfo });
      }
    } finally {
      this.retrieving = false;
    }
  }

  /** 面板原生斜杠命令表：输入框拦截、/ 补全两处共用一份（ce8521b，自 panel.ts 对账移植）。
   *  这些命令绝不能走 client.prompt——pi SDK 对未注册的 /xxx 会把字面文本发给模型
   *  （用户消息变成 "/compact"），对已注册扩展命令则立即返回且零 agent 事件
   *  （面板乐观 busy → 假忙 4s），两条路都不对。
   *  run 目标：纯 UI 流程经 UiActions 住 adapter，会话编排（newSession）留在本类 */
  private nativeSlashCommands(): { name: string; desc: string; run: () => Promise<void> }[] {
    return [
      { name: "model", desc: this.L.natModel, run: () => this.ui.pickModel() },
      { name: "thinking", desc: this.L.natThinking, run: () => this.ui.pickThinking() },
      { name: "theme", desc: this.L.natTheme, run: () => this.ui.pickTheme() },
      { name: "mode", desc: this.L.natMode, run: () => this.ui.pickMode() },
      { name: "new", desc: this.L.natNew, run: () => this.newSession() },
      { name: "resume", desc: this.L.natResume, run: () => this.ui.pickSession("project") },
      { name: "fork", desc: this.L.natFork, run: () => this.ui.treeFork() },
      { name: "tree", desc: this.L.natFork, run: () => this.ui.treeFork() },
      { name: "import", desc: this.L.natImport, run: () => this.ui.importSession() },
      { name: "share", desc: this.L.natShare, run: () => this.ui.shareSession() },
      { name: "export", desc: this.L.natExport, run: () => this.ui.exportSession() },
      { name: "compact", desc: this.L.natCompact, run: () => this.ui.compactSession() },
      { name: "clone", desc: this.L.natClone, run: () => this.ui.cloneSession() },
      { name: "login", desc: this.L.natLogin, run: async () => this.ui.openTerminalLogin() },
      { name: "settings", desc: this.L.natSettings, run: () => this.ui.settings() },
      { name: "reload", desc: this.L.natReload, run: () => this.reloadBackend() },
    ];
  }

  /** 每标签记忆的模型/思考等级补回（工单十五刀3 语义补全，2026-09-18）：pi 的 switchSession
   *  会把模型重置为会话文件里存的值（用户实测：切老会话后页脚显示该会话的 Free Models
   *  Router，页签上自选的模型被顶掉）。补回必须在**每次 switchSession 之后**——启动恢复/
   *  切历史/新建/重载四条链路统一走这里；原先与 switchSession 并行的补回是竞态（谁后到谁赢）。
   *  panel 切历史链路用 reapplyModelMemory */
  private async applyModelMemory(): Promise<void> {
    await this.applyReserveMemory(); // 阈值与会话绑定，与模型/思考记忆无关，早退之前先灌
    const lastModel = this.lastModelFor();
    const lastThinking = this.lastThinkingFor();
    if (!lastModel && !lastThinking) return;
    try {
      if (lastModel) await this.client?.setModel(lastModel.provider, lastModel.id);
      if (lastThinking) await this.client?.setThinkingLevel(lastThinking);
    } catch {
      // 补回失败不影响使用
    }
  }

  /** 记忆键的工作区维度（与 getSessionForWs 同口径：去尾反斜杠 + 小写）。事故教训（2026-09-22
   *  用户实测）：旧键 piChat.lastModel.<tabKey> 只按页签维度存，而 globalState 机器级共享、
   *  tabId 每个窗口都从 t1 起算——A 窗口切的模型成了 B 窗口的「记忆」，跨窗口/跨项目必串；
   *  全局兑底键 piChat.lastModel 同病。改二维键 {工作区: {tabKey: 值}}（与 lastSessionByWs2
   *  同构）；同工作区影子兑底用 "_"（【已废弃，C 刀 2026-09-22 拍板 1】影子 = 页签间串扰源：
   *  任一页签选模型即污染全工作区兑底，重启 applyModelMemory 把无记忆页签的会话模型覆写——
   *  实锤：t57 选 Free Models Router 经影子污染 t55，会话自带的 MiMo 被覆写，上下文被重算
   *  124% 触发压缩建议，差点压缩长会话）。旧扁平键**不读**——
   *  读一次就把泄漏搬运进新键，等于没修；存量记忆作废一次可接受 */
  private wsKey(): string {
    return this.caps.getCwd().replace(/\\+$/, "").toLowerCase();
  }
  /** 写入本页签的模型记忆（panel pickModel 调用）：只写本页签。C 刀（2026-09-22 拍板 1）
   *  起不写影子 "_"（「新页签跟随最近选择」废弃），并顺手清掉遗留影子条目——记忆只认
   *  本页签，无记忆不动手（串扰实锤见上方二维键注释） */
  rememberModel(m: { provider: string; id: string }): void {
    const ws = this.wsKey();
    const tabMap = this.caps.getPersist<Record<string, Record<string, { provider: string; id: string } | undefined>>>("piChat.lastModelByWs2", {});
    (tabMap[ws] ??= {})[this.tabKey] = m;
    delete tabMap[ws]["_"];
    this.caps.setPersist("piChat.lastModelByWs2", tabMap);
  }
  /** 写入本页签的思考等级记忆（panel pickThinking 调用）：只写本页签，同 C 刀口径 */
  rememberThinking(level: string): void {
    const ws = this.wsKey();
    const tabMap = this.caps.getPersist<Record<string, Record<string, string | undefined>>>("piChat.lastThinkingByWs2", {});
    (tabMap[ws] ??= {})[this.tabKey] = level;
    delete tabMap[ws]["_"];
    this.caps.setPersist("piChat.lastThinkingByWs2", tabMap);
  }
  /** 本页签的压缩阈值记忆（token 数）。与模型/思考记忆同款二维键：globalState 是机器级
   *  共享、tabId 每窗口从 t1 起算，不用工作区维度会跨项目串。 */
  private rememberReserve(reserveTokens: number): void {
    const ws = this.wsKey();
    const tabMap = this.caps.getPersist<Record<string, Record<string, number | undefined>>>("piChat.compactReserveByWs2", {});
    (tabMap[ws] ??= {})[this.tabKey] = reserveTokens;
    this.caps.setPersist("piChat.compactReserveByWs2", tabMap);
  }
  private lastReserveFor(): number | undefined {
    const tabMap = this.caps.getPersist<Record<string, Record<string, number | undefined>>>("piChat.compactReserveByWs2", {});
    const v = tabMap[this.wsKey()]?.[this.tabKey];
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  }
  /** 把本页签记忆的阈值灌回当前 session（设置只活在会话内存里，重启/换会话后必须重灌）。
   *  失败静默：回灌不上就用 pi 的全局默认，不影响对话。 */
  private async applyReserveMemory(): Promise<void> {
    const v = this.lastReserveFor();
    if (v === undefined || !this.client) return;
    try {
      await this.client.setCompactionReserve(v);
      this.compactCache = null; // 让 compactInfo 重读（新增阈值会改变预算分母）
    } catch {
      // ignore
    }
  }
  private lastModelFor(): { provider: string; id: string } | undefined {
    const tabMap = this.caps.getPersist<Record<string, Record<string, { provider: string; id: string } | undefined>>>("piChat.lastModelByWs2", {});
    return tabMap[this.wsKey()]?.[this.tabKey];
  }
  /** 每标签的思考等级记忆（同上口径）。C 刀：无影子兑底——无记忆返回 undefined，
   *  applyModelMemory 不动手，会话自带的模型/思考等级原样保留（启动期不引入默认值） */
  private lastThinkingFor(): string | undefined {
    const tabMap = this.caps.getPersist<Record<string, Record<string, string | undefined>>>("piChat.lastThinkingByWs2", {});
    return tabMap[this.wsKey()]?.[this.tabKey];
  }
  /** 启动占位页脚（无 lastFoot 时）：用本标签的模型/思考记忆合成——记忆正是 applyModelMemory
   *  随后要恢复的值，boot 期先显示它才是真话；boot 完成后真值（含友好名）覆盖。
   *
   *  【2026-11-04 改正：半真值禁止】原条件 `!mem && !think` 放行「只有模型记忆、没有思考记忆」的
   *  合成——真机启动 5.6s 空窗里用户看到的是「⚡ deepseek-flash / 思考 —」（模型是 id 不是显示名，
   *  思考档空着），一眼就是坏数据（用户原话「这他妈啥」）。两条记忆必须**都齐**才出合成，缺一就
   *  整块退占位（— / 思考 —），让状态行的「启动中 Ns」当唯一信息源；真值一次填满。
   *  注：思考记忆只在用户手动改过档位时才写，默认会话往往两条不齐 → 占位多走「整块 —」分支
   *  （这正是想要的：宁可不显，不显假的）。lastFoot（同进程上次真值）优先于本函数，不受影响。 */
  private footFromMemory(): FootData | null {
    const mem = this.lastModelFor();
    const think = this.lastThinkingFor();
    if (!mem || !think) return null;
    return {
      ver: this.version,
      model: mem ? { name: mem.id, provider: mem.provider, id: mem.id } : null,
      // 思考档位记忆是字符串（pi get_state 同口径；协议字段历史上写作 number，不动它）
      thinkingLevel: (think as unknown as number) ?? null,
      sessionName: null,
      sessionFile: null,
      stats: null,
    };
  }
  /** panel 切历史会话后的补回入口（含页脚同步） */
  async reapplyModelMemory(): Promise<void> {
    await this.applyModelMemory();
    await this.refreshState();
  }

  /** 面板版 /reload：重建 pi 运行时，让新装的包/技能/扩展立即生效（pi 原生 /reload 的
   *  等价物）。此前被误归 tuiOnly 挡掉——装个技能就得重启插件，不合理（2026-09-18
   *  用户指出）。持久会话从文件恢复、聊天不丢（会话文件就是真相）；busy 时拒绝（重建
   *  运行时会把在途流拦腰截断）。-c 兑底：文件失效则停在 -c 恢复的最近会话。
   *  （原 ephemeral 拒绝分支随判死清点回收——一切会话都落盘，必有真相可恢复） */
  private async reloadBackend(): Promise<void> {
    if (this.busy) {
      this.post({ type: "notice", text: this.L.reloadBusy });
      return;
    }
    const st = await this.client?.getState().catch(() => null);
    const file = st?.sessionFile ?? null;
    this.dbg("reload: begin file=" + (file ?? "(none)"));
    this.disposeClient();
    const client = this.ensureClient();
    if (file) {
      try {
        await client.switchSession(file);
      } catch {
        // 会话文件失效则停在 -c 恢复的最近会话，不阻断重载
      }
    }
    // switchSession 会把模型重置为会话文件里存的值——记忆补回（每标签，刀3）
    await this.applyModelMemory();
    this.dbg("reload: runtime rebuilt, refetching commands");
    await this.refreshState();
    this.syncRenderKeepQueued();
    // 重载后重发命令列表：webview 里的 slashCmds 是一次性懒加载缓存，不重发则
    // 菜单里看不到新装的技能/命令（2026-09-18 实测尾巴）
    await this.sendSlashCommands();
    this.post({ type: "notice", text: this.L.reloadDone });
  }

  /** ⚙ 新建会话（⚡ /commands、webview、以及 adapter 的「副栏让位」皆可触发——
   *  让位见 panel.releaseSessionForEditor：切到新会话 = 释放旧 jsonl 的唯一正路，
   *  别在 adapter 里自己拼 newSession 半链）：会话恢复编排的一部分 */
  async newSession(): Promise<void> {
    const client = this.ensureClient();
    // 防误触：agent 正在干活时，新会话会终止当前任务，先确认
    if (this.busy) {
      const ok = await this.caps.showConfirm(this.L.nsConfirm, {
        confirmText: this.L.nsAbortAndNew,
        cancelText: this.L.cancel,
      });
      if (!ok) return;
      try {
        await client.abort();
      } catch {
        // ignore
      }
    }
    try {
      const result = await client.newSession();
      if (result?.cancelled) {
        this.post({ type: "notice", text: this.L.nsCancelled });
        return;
      }
      this.post({ type: "render", messages: [] });
      this.queued = [];
      this.post({ type: "queuedClear" });
      // 不再发「已开始新会话」通知：欢迎页本身就是反馈，多余通知会挂在欢迎页下面
      // pi 的 new_session 会把模型重置为默认值 → 把记住的模型/思考等级补回去（每标签，刀3，
      // 统一走 applyModelMemory——switchSession/newSession/reset 同口径）
      await this.applyModelMemory();
      await this.refreshState();
    } catch (err: any) {
      this.post({ type: "notice", text: this.L.nsFail + (err?.message ?? err) });
    }
  }

  /** 给 webview 提供 /命令列表（懒加载一次） */
  private async sendSlashCommands(): Promise<void> {
    // 打开菜单时对比包签名：settings.json 的 packages 变了=有新装/卸载的包，自动重建
    // 运行时让技能/扩展即时生效（2026-09-18 用户诉求「打开界面新装的技能就在里面」）。
    // busy 时不自动重建（截断在途流），列表照发并提示用 /reload；reloadBackend 内部
    // ensureClient 会刷新签名，此处不会死循环（原 ephemeral 分支随判死清点回收）
    const sig = this.readPkgsSig();
    this.dbg("slash: getSlash sig=" + sig + " cached=" + this.pkgsSig);
    if (sig !== null && this.pkgsSig !== null && sig !== this.pkgsSig) {
      if (!this.busy) {
        this.post({ type: "notice", text: this.L.reloadAuto });
        await this.reloadBackend();
        return; // reloadBackend 内部已重发 slashList
      }
      this.post({ type: "notice", text: this.L.reloadHint });
    }
    let cmds: any[] = [];
    try {
      const client = this.ensureClient();
      const d = await client.getCommands();
      cmds = d?.commands ?? [];
      this.dbg("slash: commands=" + cmds.length + " probe=" + cmds.some((c: { name?: string }) => c.name === "skill:probe-skill"));
    } catch {
      // pi 未就绪时给空列表
    }
    const builtin: any[] = [
      // 上下文
      { group: this.L.grpContext, label: this.L.slashUpload, description: this.L.slashUploadDesc, builtin: "uploadImage" },
      { group: this.L.grpContext, label: this.L.slashMention, description: this.L.slashMentionDesc, builtin: "mentionFile" },
      // 会话
      { group: this.L.grpSession, label: this.L.slashNew, description: this.L.slashNewDesc, builtin: "newSession" },
      { group: this.L.grpSession, label: this.L.slashResume, description: this.L.slashResumeDesc, builtin: "pickSession" },
      { group: this.L.grpSession, label: this.L.slashTree, description: this.L.slashTreeDesc, builtin: "treeFork" },
      { group: this.L.grpSession, label: this.L.slashImport, description: this.L.slashImportDesc, builtin: "importSession" },
      { group: this.L.grpSession, label: this.L.slashShare, description: this.L.slashShareDesc, builtin: "shareSession" },
      { group: this.L.grpSession, label: this.L.slashMore, description: this.L.slashMoreDesc, builtin: "more" },
      // 模型
      { group: this.L.grpModel, label: this.L.slashModel, description: this.L.slashModelDesc, builtin: "pickModel" },
      { group: this.L.grpModel, label: this.L.slashThinking, description: this.L.slashThinkingDesc, builtin: "pickThinking" },
      { group: this.L.grpModel, label: this.L.slashMode, description: this.L.slashModeDesc, builtin: "pickMode" },
      // 配置（已合并进操作命令菜单，条目在菜单里分组展示）
      { group: this.L.grpConfig, label: this.L.slashSettings, description: this.L.slashSettingsDesc, builtin: "settings" },
    ];
    // 面板原生命令与 pi 扩展命令并列展示；同名（如 /mode 两边都有）以原生为准去重，
    // 否则补全面板出现两条 /mode，一条走本地一条走扩展
    const nat = this.nativeSlashCommands();
    const nativeNames = new Set(nat.map((c) => c.name));
    const native = nat.map((c) => ({
      group: this.L.grpCmds,
      label: "/" + c.name,
      description: c.desc,
      name: c.name,
    }));
    // 技能的内部名是 "skill:xxx"（pi 展开用），列表标签剥前缀只显示技能短名——
    // 长名被右侧长描述挤成 "/skill..." 啥也看不见（2026-09-18 用户实测）；
    // item.name 保持原样，applySuggest 照旧填入完整 /skill:xxx，pi 识别不受影响
    const ext = cmds
      .filter((c: any) => !nativeNames.has(String(c.name)))
      .map((c: any) => ({
        group: this.L.grpCmds,
        label: "/" + String(c.name).replace(/^skill:/, ""),
        description: c.description || c.source || "",
        name: c.name,
      }));
    this.post({ type: "slashList", commands: [...builtin, ...native, ...ext] });
  }

  /** settings.json 的 packages 签名：打开菜单时对比，变了=有新装/卸载的包。
   *  读不到（文件缺失/解析失败）返回 null，调用方视为「无签名」跳过对比 */
  private readPkgsSig(): string | null {
    try {
      const raw = fs.readFileSync(path.join(os.homedir(), ".pi", "agent", "settings.json"), "utf8");
      return JSON.stringify(JSON.parse(raw).packages ?? []);
    } catch {
      return null;
    }
  }

  /** 包签名缓存：运行时创建时定格，菜单打开时对比 detect 新装/卸载 */
  private pkgsSig: string | null = null;

  /** 给 webview 提供工作区文件列表（相对路径 + 所在目录），供 @ 补全 */
  private async sendWorkspaceFiles(): Promise<void> {
    const root = this.caps.getCwd();
    const files: { rel: string; dir: string }[] = [];
    if (root) {
      const walk = (dir: string, depth: number) => {
        if (depth > 6 || files.length > 2000) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          if (ent.name.startsWith(".") || ent.name === "node_modules" || ent.name === "out") continue;
          const full = path.join(dir, ent.name);
          const rel = path.relative(root, full).replace(/\\/g, "/");
          if (ent.isDirectory()) {
            files.push({ rel: rel + "/", dir: "" });
            walk(full, depth + 1);
          } else {
            files.push({ rel, dir: path.dirname(rel) });
          }
        }
      };
      walk(root, 0);
    }
    this.post({ type: "fileList", files, root: root || "" });
  }

  /** 从历史面板点击某条会话 → 切换过去 */
  private async openSessionFile(file: string): Promise<void> {
    try {
      const client = this.ensureClient();
      if (!this.claimSession(file)) {
        this.post({ type: "notice", text: this.L.sessionOpenElsewhere });
        return;
      }
      const r = await client.switchSession(file);
      if (r?.cancelled) { this.releaseSessionClaim(); return; }
      const d = await client.getMessages();
      this.post({ type: "render", messages: this.webviewMessages(d?.messages ?? []) });
      this.replaySubagentRuns(d?.messages ?? []);
      // 工单44 刀B：切到已压缩会话——webview 里那份 DOM 属于上一个会话，刀A 无从折叠，
      // 只能宿主按需补读（不 await：切会话不能被读盘挡住）
      void this.maybePushPreCompact(d?.messages ?? []);
      this.post({ type: "notice", text: this.L.sessionRestored });
      await this.refreshState();
    } catch (err: any) {
      this.releaseSessionClaim();
      this.post({ type: "notice", text: this.L.sessionOpFail + (err?.message ?? err) });
    }
  }

  /** 扩展的 UI 请求 → 宿主原生对话框（能力经 HostCapabilities 注入，本文件不碰 vscode）；
   *  public：adapter 的 caps.uiRequest 也委托到这里 */
  async handleUiRequest(req: any): Promise<void> {
    const client = this.client;
    if (!client) return;
    const respond = (resp: Record<string, unknown>) =>
      client.respondUi({ type: "extension_ui_response", id: req.id, ...resp });
    try {
      switch (req.method) {
        case "select": {
          // pi 推来的是字符串选项，包一层 label 以适配通用 QuickPick 形状
          const options = ((req.options ?? []) as string[]).map((o) => ({ label: String(o) }));
          const pick = await this.caps.showQuickPick(options, req.title ?? this.L.pleaseSelect);
          if (pick === undefined) respond({ cancelled: true });
          else respond({ value: pick.label });
          break;
        }
        case "confirm": {
          const confirmed = await this.caps.showConfirm(req.title ?? this.L.confirm, {
            detail: req.message ?? "",
            confirmText: this.L.confirm,
            cancelText: this.L.cancel,
          });
          if (!confirmed) respond({ cancelled: true });
          else respond({ confirmed: true });
          break;
        }
        case "input":
        case "editor": {
          // editor（多行编辑）降级为单行输入框
          const val = await this.caps.showInputBox({
            prompt: req.title ?? this.L.pleaseInput,
            placeHolder: req.placeholder,
            value: req.prefill,
          });
          if (val === undefined) respond({ cancelled: true });
          else respond({ value: val });
          break;
        }
        case "notify": {
          // fire-and-forget，无需应答
          this.post({
            type: "notice",
            text: (req.title ? req.title + ": " : "") + (req.message ?? ""),
          });
          break;
        }
        case "setStatus": {
          // 模式扩展用 statusKey="mode" 推送当前权限模式，显示在底部状态栏
          if (req.statusKey === "mode") {
            this.lastModeText = req.statusText ?? "";
            this.post({ type: "mode", text: this.lastModeText });
          }
          break;
        }
        default:
          // setStatus/setWidget/setTitle 等忽略
          break;
      }
    } catch {
      respond({ cancelled: true });
    }
  }

  /** CC 风格自动命名：未命名会话收到首条真实用户消息后，用消息前 40 字做会话标题 */
  private async autoTitleSession(text: string): Promise<void> {
    try {
      const client = this.client;
      if (!client?.running) return;
      if (this.lastSessionName) return; // 已有名字，不覆盖
      const st = await client.getState().catch(() => null);
      if (!st?.sessionFile || st.sessionName) return;
      if (this.autoTitledFor === st.sessionFile) return;
      const title = text.replace(/\s+/g, " ").trim().slice(0, 40);
      if (!title) return;
      await client.setSessionName(title);
      this.autoTitledFor = st.sessionFile;
      this.lastSessionName = title;
      void this.refreshState(); // 头部「会话: …」立即更新
    } catch {
      // ignore
    }
  }

  /** 拉取当前模型/思考等级/token 用量并更新头部状态栏；
   *  public：adapter 的 webview 重建恢复路径（resolveWebviewView）也调用 */
  async refreshState(): Promise<void> {
    const foot = await this.collectState();
    if (!foot) return;
    this.post({
      type: "state",
      ver: foot.ver,
      model: foot.model,
      thinkingLevel: foot.thinkingLevel,
      sessionName: foot.sessionName,
      sessionFile: foot.sessionFile,
      stats: foot.stats,
    });
  }

  /** 工单十八：拉取页脚数据 + 既有副作用（会话记账/横幅 re-arm）。从 refreshState 抽出——
   *  postUiState 原子化后 uiState 需同源页脚数据，不再靠单独 state 消息拼 */
  private async collectState(): Promise<FootData | null> {
    const client = this.client;
    // F′ 刀（2026-09-22 启动态收口·根因）：只判「client 在不在」，不判 running——running 是
    // init 翻真标志，旧守卫「不等就回 null」让 boot 链 refreshState 撞上 init 未完成时静默
    // 跳过 state 真值（日志实锤 t24/25/26 只有 render 无 state → 页脚永久「— 思考 —」/
    // 页头永久「临时(未保存)」，且无人再刷）。piClient 全部方法内部 await ready()，getState
    // 会等 init 完成；未建/已 dispose 的 client 都是 undefined（dispose 均置空），仍回 null。
    if (!client) return null;
    try {
      const st = await client.getState();
      let stats: GetSessionStatsResult | null = null;
      try {
        stats = await client.getSessionStats();
      } catch {
        // ignore
      }
      // compaction 设置（载入缓存，供 limitFrom 算预算分母）；首次读一次，之后走实例缓存
      await this.compactInfo();
      // 刀6：原「get_state 真相对账 + 工单五-1 观察断言」整块删除——busy=isStreaming 派生后
      // 镜像不存在，对账无从谈起（工单五-1 的观察期到此期满结案）
      // 按项目记住当前会话文件，下次启动自动恢复（切走/重启不用重选会话）
      if (st?.sessionFile) this.setSessionForWs(st.sessionFile);
      // 换会话（切换/新会话/分叉都会换 sessionFile）：阈值预警 re-arm + 清会话域横幅（工单六）
      if ((st?.sessionFile ?? null) !== this.lastSessionFile) {
        this.contextWarnArmed = true;
        if (this.banner) this.setBanner(null);
        // 工单七：变更清单同样是会话域信息，不残留到别的会话
        this.runChangedFiles.clear();
        this.toolCallPaths.clear();
        this.toolCallDetails.clear();
        this.resetCtxBreakCache(); // 换会话 = 换消息树，分类估算缓不作数
      }
      this.lastSessionName = st?.sessionName ?? null;
      this.lastSessionFile = st?.sessionFile ?? null;
      // 真值非空即交棒认领（claim 只活在「真值未回填」的空窗里）：同值 = 真值接管，
      // 异值 = pi 实际已落在别处、认领作废；真值为空（新会话尚未落盘）则保留认领
      if (this.lastSessionFile) this.claimedFile = null;
      // 上下文阈值预警（工单六）：涨破阈值提醒一次，占比回落（压缩后）re-arm 并收预警横幅。
      // 阈值走 VS Code 设置 piChat.contextWarnPercent（默认 70），经 caps 读取不碰 vscode
      const pct = stats?.contextUsage?.percent ?? null;
      if (typeof pct === "number") {
        const warnAt = this.caps.getConfig("piChat", "contextWarnPercent", 70);
        if (pct >= warnAt) {
          if (this.contextWarnArmed) {
            this.contextWarnArmed = false;
            this.setBanner({
              kind: "contextWarning",
              text: fmt(this.L.bannerContextWarn, Math.round(pct)),
              actionLabel: this.L.bannerCompactBtn,
            });
            this.dbg("banner: contextWarning (pct=" + Math.round(pct) + ")");
          }
        } else {
          this.contextWarnArmed = true;
          if (this.banner?.kind === "contextWarning") this.setBanner(null);
        }
      }
      const foot: FootData = {
        ver: this.version,
        model: st?.model
          ? { name: st.model.name, provider: st.model.provider, id: st.model.id }
          : null,
        thinkingLevel: st?.thinkingLevel ?? null,
        sessionName: st?.sessionName ?? null,
        sessionFile: st?.sessionFile ?? null,
        stats: stats
          ? {
              contextPercent: stats?.contextUsage?.percent ?? null,
              cost: stats?.cost ?? 0,
              // 预算口径（见 FootData.stats 注释）：limit = 窗口 - reserveTokens，
              // 压缩关闭时等于窗口。compaction 设置走实例缓存（不每次 state 都跨边界读）
              contextTokens: stats?.contextUsage?.tokens ?? null,
              contextWindow: stats?.contextUsage?.contextWindow ?? null,
              contextLimit: this.limitFrom(stats?.contextUsage?.contextWindow ?? null),
            }
          : null,
      };
      // 真值缓存（2026-10-19 状态栏 bug）：启动期（running 未翻真）postUiState 发的空 foot 帧
      // 会把页脚钉成「— 思考 —」，而 services 全树扫描实测 2~29s，用户截图实锤「装好了还一直空」。
      // 缓存后启动占位带已知真值，不再靠 boot 链尾一次性补齐（丢了就永久空的老路）
      this.lastFoot = foot;
      return foot;
    } catch {
      // ignore
      return null;
    }
  }

  /* ── 上下文用量弹层（2026-11-05 用户工单：对齐截图「上下文用量」面板）──────────────
   * 数据分三层，全部来自 pi 原生结构，不自己发明口径：   * ① 总量真值：getSessionStats().contextUsage = {tokens, contextWindow, percent}。压缩后
   *    首个 LLM 响应之前 tokens 为 null（pi 语义），照实透传让 webview 显示「—」。
   * ② 分类明细：pi 没有现成分类，但系统提示词是分节结构、工具声明在 toolsAdded——
   *    拆分规则全在 domain/ctxBreakdown.ts（纯函数零 import，有独立用例），这里只负责
   *    取真值 + 组装消息。
   * ③ 压缩阈值：settingsManager.getCompactionSettings(model) 原生 getter。触发点 =
   *    contextWindow - reserveTokens（compaction.js:173 的 shouldCompact 判据）。
   * 绝对 token 数 = 真值总量 × 估算占比（见下方 scale 注释），只有真值缺失时才纯估算。
   * 百分比分母 = **压缩预算**（compactAt），不是模型窗口：拖阈值滑块时上面所有数字
   * 应当一起变（用户 2026-11-05 指出「拖了阈值数字不动」——窗口口径下它们数学上不可能变）。
   */
  /** compaction 设置缓存：collectState 是高频路径（每次 refreshState），没必要每次都跨
   *  client 边界读；键带模型（pi 允许 per-model 覆写 compaction.modelOverrides）。
   *  失效点：模型切换（键变）、滑块写盘（写完主动回填）、外部改 settings.json（不追）。 */
  private compactCache: { key: string; enabled: boolean; reserveTokens: number; keepRecentTokens: number } | null = null;

  private modelKey(): string {
    const m = this.lastModelFor();
    return (m?.provider ?? "") + "/" + (m?.id ?? "");
  }

  private async compactInfo(): Promise<{ enabled: boolean; reserveTokens: number; keepRecentTokens: number } | null> {
    const client = this.client;
    if (!client) return null;
    const key = this.modelKey();
    if (this.compactCache && this.compactCache.key === key) return this.compactCache;
    try {
      const s = await client.getCompactionInfo();
      this.compactCache = { key, ...s };
      return this.compactCache;
    } catch {
      return this.compactCache;
    }
  }

  /** 预算分母：窗口 − reserveTokens；压缩关闭/设置未知时退窗口口径（= 没有预算概念） */
  private limitFrom(window: number | null | undefined): number | null {
    if (!window || window <= 0) return null;
    const c = this.compactCache;
    if (!c || !c.enabled) return window;
    const lim = window - c.reserveTokens;
    return lim > 0 ? lim : window;
  }

  /** 当前模型价目缓存（2026-11-05）：换模型才重新查（价目只跟模型走） */
  private modelPricing: { provider: string; id: string; name: string; input: number; output: number; cacheRead: number; cacheWrite: number } | null = null;
  private pricingLoggedFor = "";

  /** 当前模型**目录价**（pi 的 model.cost，含用户在 pi 配置里的覆盖；零网络）。
   *  2026-11-16 起身份变了：弹层价目行改为「按本会话用量反推」（见 deriveUnitPrices），
   *  本方法只在会话还没有任何用法时当兜底，以及在诊断日志里留一行「pi 现在按多少钱在算」。 */
  async refreshModelPricing(): Promise<void> {
    const client = this.client;
    if (!client) return;
    try {
      const p = await client.getModelPricing();
      this.modelPricing = p;
      const key = p ? p.provider + "/" + p.id : "";
      if (p && key !== this.pricingLoggedFor) {
        this.pricingLoggedFor = key;
        this.dbg(
          "price: " + key + " input=" + p.input + " cacheRead=" + p.cacheRead +
            " cacheWrite=" + p.cacheWrite + " output=" + p.output + " USD/M (pi catalog)"
        );
      }
    } catch {
      // 拿不到就不展示，不编
    }
  }

  /** 分类明细缓存（2026-11-05）：light 心跳复用上一次的估算结果，只有全量帧才重算 */
  private ctxBreakCache: ReturnType<typeof estimateContextBreakdown> | null = null;

  /** @param light 弹层开着时的 1s 心跳（用户口径「百分比不是实时的，pi 本身是实时的」）：
   *   只重算总量/花费/阈值（getSessionStats + usage 遍历 entries，都很便宜），分类明细复用
   *   上一次的 bd 再按新总量缩放——跳过 getMessages 的整树 JSON 克隆（大会话每秒一次会卡壳）。 */
  async collectContextDetail(light = false): Promise<CtxDetailMsg | null> {
    const client = this.client;
    if (!client) return null;
    let stats: GetSessionStatsResult | null = null;
    try {
      stats = await client.getSessionStats();
    } catch {
      // ignore
    }
    const comp = (await this.compactInfo()) ?? (await client.getCompactionInfo().catch(() => null));
    // 价目只在「还没有用法可以反推」时才当兜底；但兜底本身也不能是旧模型的：
    // 启动期模型切换事件可能赶在宿主接线之前（用户实测 3 秒内切过一次），
    // 所以这里比一次 modelKey，不一致就重查（零网络、只读 pi 自己的 model.cost）。
    const pricingKey = this.modelPricing ? this.modelPricing.provider + "/" + this.modelPricing.id : "";
    if (!this.modelPricing || pricingKey !== this.modelKey()) await this.refreshModelPricing();
    let bd = this.ctxBreakCache;
    if (!light || !bd) {
      const d = await client.getMessages().catch(() => null);
      bd = estimateContextBreakdown(d?.messages ?? []);
      this.ctxBreakCache = bd;
    }

    const used = stats?.contextUsage?.tokens ?? null;
    const window = stats?.contextUsage?.contextWindow ?? null;
    // 分类的**绝对** token 数用真值总量 × 估算占比换算，而不是直接上报 chars/3.5 的估算：
    // pi 的估算假设 3.5 字符/token（英文口径），中文实际≈1 字符/token，直接上报的话
    // 中文会话会凭空多出 50% 的「其他」（实测样本：真值 316K，估算只算出 158K），
    // 图上看就是一半不明分类。比例本身是可信的，总量有真值——两者相乘才两边都对。
    // 真值缺失（压缩后首个 LLM 响应之前 pi 返回 null）时只能退估，不缩放。
    const scale = used != null && bd.estimated > 0 ? used / bd.estimated : 1;
    const tk = (n: number): number => Math.round(n * scale);
    const sumScaled = tk(bd.prompt) + tk(bd.tools) + tk(bd.messages) + tk(bd.mcp + bd.extSections) + tk(bd.skills) + tk(bd.project);
    const total = used ?? bd.estimated;
    // 缩放后的四舍五入零头归 other（通常 0~5 token，显示层自动隐藏 0 值分类）
    const other = Math.max(0, total - sumScaled);
    const mcpAll = tk(bd.mcp + bd.extSections);
    const compactAt = window != null && comp ? Math.max(0, window - comp.reserveTokens) : null;
    // 分母 = 压缩预算（compactAt）：拖滑块时上面所有百分比跟着变。压缩启用且阈值有效才用预算，
    // 否则退回窗口口径（没有预算概念时窗口就是全部空间）。
    const budget = comp?.enabled && compactAt != null && compactAt > 0 ? compactAt : window;
    const pct = (n: number): number | null => (budget && budget > 0 ? (n / budget) * 100 : null);
    // 用量/花费（2026-11-05）：**pi 算的，壳只搬**（用户三次纠偏的口径）。
    // tokens 与合计都取 pi 的 getSessionStats()（= 页脚那个 $，遍历全部 session entries，
    // 压缩不丢账）；分项金额是 pi 逐条 usage.cost 的累加。壳只乘汇率，不定价、不归一。
    // 从 getMessages() 累加是错的：压缩后旧消息被摘要替代、usage 条目不在 messages 里。
    let usageDetail: Awaited<ReturnType<typeof client.getUsageDetail>> | null = null;
    try {
      usageDetail = await client.getUsageDetail();
    } catch {
      usageDetail = null; // pi 侧异常就整段隐藏，宁缺勿造
    }
    const fxRaw = Number(this.caps.getConfig("piChat", "usdCnyRate", 7.2));
    // 货币口径（2026-11-16 用户拍板）：**弹层恒为人民币估算**（页脚另行：恒美元，见 webview
    // paintUsage）。piChat.costCurrency 退役——页脚跟 pi 原生 TUI 的 $ 对齐，弹层里折成元并
    // 标注「估算」，两处不再跟随一个开关各自漂移。
    const usage = usageDetail
      ? buildUsage({
          tokens: usageDetail.tokens,
          costTotal: usageDetail.costTotal,
          costSplit: usageDetail.costSplit,
          currency: "cny",
          fx: Number.isFinite(fxRaw) && fxRaw > 0 ? fxRaw : 7.2,
        })
      : undefined;
    // 价目行（2026-11-16 修 bug）：**从本会话实际用量反推**，而不是读当前模型的目录价。
    // 理由见 domain/usageTotals.deriveUnitPrices 的注释：标签与金额必须同源，否则换过模型
    // 的会话会自相矛盾（用户实测：标签 MiMo ¥1.01/M，金额只有按 deepseek ¥2.16/M 才算得出）。
    // 无用法记录时（新会话）才退回目录价，此时金额本来就是 0，不会撒谎。
    const unit = usageDetail ? deriveUnitPrices(usageDetail.tokens, usageDetail.costSplit) : null;
    const usedModels = usageDetail?.models ?? [];
    const pricing: CtxPricingMsg | null = unit
      ? {
          provider: this.modelPricing?.provider ?? "",
          id: usedModels.join(",") || (this.modelPricing?.id ?? ""),
          name: this.modelPricing?.name ?? usedModels.join(" + "),
          input: unit.input,
          output: unit.output,
          cacheRead: unit.cacheRead,
          cacheWrite: unit.cacheWrite,
          derived: true,
          models: usedModels.length ? usedModels : undefined,
        }
      : this.modelPricing
        ? { ...this.modelPricing, derived: false }
        : null;
    const segments: CtxSegment[] = [
      { key: "prompt", tokens: tk(bd.prompt), percent: pct(tk(bd.prompt)) },
      { key: "tools", tokens: tk(bd.tools), percent: pct(tk(bd.tools)) },
      { key: "messages", tokens: tk(bd.messages), percent: pct(tk(bd.messages)) },
      { key: "mcp", tokens: mcpAll, percent: pct(mcpAll) },
      { key: "skills", tokens: tk(bd.skills), percent: pct(tk(bd.skills)) },
      { key: "project", tokens: tk(bd.project), percent: pct(tk(bd.project)) },
      { key: "other", tokens: other, percent: pct(other) },
    ];
    // 分时段估算（2026-11-17 方案 A）：厂商高峰/空闲两档价，pi 目录只有一套（≈高峰价）。
    // 价目表优先读宿主文件（用户/agent 可直接编辑；坏文件逐项回落内置），缺省用内置 deepseek 官方价。
    // 表里查不到的模型不猜价——只算 token，界面标「无价目」。
    const est = usageDetail
      ? estimateCost(usageDetail.buckets, this.priceTable(), Date.now())
      : null;
    const estimate: CtxEstimateMsg | null = est
      ? {
          cny: est.cny,
          usd: est.cny / (Number.isFinite(fxRaw) && fxRaw > 0 ? fxRaw : 7.2),
          band: est.currentBand,
          peakCny: est.peak.cny,
          offpeakCny: est.offpeak.cny,
          unpriced: est.unpriced,
        }
      : null;
    return {
      type: "ctxDetail",
      percent: used != null ? pct(used) : null,
      used,
      window,
      budget,
      compactAt,
      reserveTokens: comp?.reserveTokens ?? 0,
      keepRecentTokens: comp?.keepRecentTokens ?? 0,
      compactEnabled: comp?.enabled ?? false,
      segments,
      estimated: bd.estimated,
      ...(usage ? { usage } : {}),
      ...(pricing ? { pricing } : {}),
      ...(estimate ? { estimate } : {}),
    };
  }

  /** 价目表（文件优先，内置兜底）：按文件原文缓存，已解析就不重复 JSON.parse。
   *  文件是用户/agent 手写的（内置技能会写它）：改完不必重载窗口——下一次 1s 心跳就读到新表。 */
  private priceTableCache: { raw: string; table: PriceTable } | null = null;
  priceTable(): PriceTable {
    const raw = this.caps.getPricingTableJson?.() ?? "";
    if (this.priceTableCache && this.priceTableCache.raw === raw) return this.priceTableCache.table;
    const table = parsePriceTable(raw);
    this.priceTableCache = { raw, table };
    return table;
  }

  /** ⚙ 菜单/命令入口：打开（不存在则建模板）价目表文件。
   *  写盘/建文件是宿主的事（核心不碰 fs）；写完不用推帧——心跳下一轮就拿到新表 */
  openPriceTable(): void {
    this.caps.openPricingTable?.();
  }

  /** 弹层查询入口：算好就回一条 ctxDetail（拿不到 client 时回空segments，不让弹层永久转圈） */
  /** 换会话/压缩后分类缓存作废（消息树变了，估算是按旧树算的） */
  private resetCtxBreakCache(): void {
    this.ctxBreakCache = null;
  }

  /** 设置项改完立刻重发一次弹层数据（货币/汇率变了，界面得跟着变） */
  pushContextDetail(): void {
    void this.sendContextDetail();
  }

  /** 同上，但可 await（价目刷新后要等新数据落到页面上再提示用户） */
  async pushContextDetailNow(): Promise<void> {
    await this.sendContextDetail();
  }

  private async sendContextDetail(light = false): Promise<void> {
    const detail = await this.collectContextDetail(light);
    if (detail) this.post(detail);
  }

  /** 阈值写入（弹层档位的唯一写入口）：**只改本会话**的 pi 设置内存态，
   *  绝不写全局 settings.json（2026-11-05 用户否决：「还会影响其他会话？那可不行」）。
   *  隔离原理见 piClient.setCompactionReserve 头注释；持久化走本页签记忆
   *  （piChat.compactReserveByWs2），重启后由 applyReserveMemory 回灌。
   *  上限夹到「窗口 − 4096」：reserveTokens ≥ contextWindow 时压缩永远不触发（pi 不校验），
   *  等于用户把自动压缩关掉了却看不出来。 */
  private async setCompactionReserve(n: number): Promise<void> {
    const client = this.client;
    if (!client) return;
    let window: number | null = null;
    try {
      window = (await client.getSessionStats())?.contextUsage?.contextWindow ?? null;
    } catch {
      // ignore
    }
    const min = 1024;
    const max = window && window > 8192 ? window - 4096 : 1024 * 1024;
    const next = Math.min(max, Math.max(min, Math.round(n)));
    try {
      const res = await client.setCompactionReserve(next);
      // 写完立即回填缓存：页脚圆环的分母（预算）也要跟着变，否则要等下一次 refreshState
      // 才追——用户改完档位看一眼页脚，两个数不一致就是 bug 观感
      this.compactCache = { key: this.modelKey(), ...res };
      this.rememberReserve(next); // 本页签记忆（重启后回灌的唯一来源）
      this.dbg("ctx: reserveTokens=" + next + " (session-scoped)");
    } catch (e: any) {
      this.post({ type: "notice", text: fmt(this.L.ctxSaveFail, String(e?.message ?? e)) });
    }
    await this.sendContextDetail();
    void this.refreshState(); // 页脚圆环同分母重算（不 await：不影响弹层回包）
  }

  /** agent_start 时把已被 pi 取走的排队气泡原地转正为普通气泡（不做整页重绘，避免打断流式渲染顺序） */
  private async deliverQueuedInHistory(): Promise<void> {
    try {
      const d = await this.client?.getMessages();
      const histTexts = (d?.messages ?? [])
        .filter((m) => m.role === "user")
        .map((m) => extractText(m.content));
      const remaining: typeof this.queued = [];
      for (const q of this.queued) {
        if (histTexts.some((t: string) => t.includes(q.sentText))) {
          // 已进历史 → 转正（webview 移除 ⏳ 行并追加普通用户气泡）
          this.post({
            type: "queuedDelivered",
            qid: q.qid,
            show: true,
            text: q.text,
            imageCount: q.imageCount,
            codeInfo: q.codeInfo,
            // 工单45 返修3：附件随队列记录透传，气泡当场出缩略图（不靠 70s 后整页重绘）
            attachNames: q.attachNames,
            attachPaths: q.attachPaths,
          });
        } else {
          remaining.push(q);
        }
      }
      this.queued = remaining;
    } catch {
      // ignore
    }
  }

  /** 拉取会话历史重绘；逐条送达模式下排队会分多次取走，尚未进历史的排队项保留在 queuebar */
  syncRenderKeepQueued(): void {
    void (async () => {
      try {
        const d = await this.client?.getMessages();
        const msgs = d?.messages ?? [];
        const histTexts = msgs
          .filter((m) => m.role === "user")
          .map((m) => extractText(m.content));
        this.queued = this.queued.filter(
          (q) => !histTexts.some((t: string) => t.includes(q.sentText))
        );
        // 先清后发原子重建（同 retrieveQueued「重建 queuebar」款）：queuedClear 连 webview 的
        // 账本（queuedItems）一起清空，不回灌就是「镜像留着、界面蒸发」——点暂停清掉排队消息
        // 的事故根源（实测日志 2026-09-22 10:39:05：中断的 settle 走到这里，刚经输入框发进去的
        // 排队内容整条消失；pi 侧队列其实没清，下次发送还会幽灵投递）。方法名/上注释的
        // 「尚未进历史的排队项保留在 queuebar」由下面的回灌兑现
        this.post({ type: "queuedClear" });
        for (const item of this.queued) {
          this.post({
            type: "queuedAdd",
            qid: item.qid,
            text: item.text,
            imageCount: item.imageCount,
            codeInfo: item.codeInfo,
          });
        }
        this.post({ type: "render", messages: this.webviewMessages(msgs) });
        this.replaySubagentRuns(msgs);
        // 工单44 刀B：收工重绘也会带着压缩摘要（自动压缩刚跑完就是这一跳）。
        // 快路径同文件且盖住边界时内部直接 return（刀A 折叠），否则按需补读。
        void this.maybePushPreCompact(msgs);
      } catch {
        // ignore
      }
    })();
  }

  private async onPiEvent(e: PiEvent): Promise<void> {
    // 刀6：原「事件流对账纠偏」块整块删除——busy=isStreaming 派生后漂移在架构上不可能，
    // 「镜像空闲却收到运行中事件」不存在（isStreaming 为真则 busy 恒真）
    switch (e.type) {
      case "agent_start":
        // 刀6：busy=isStreaming 派生，无需置位；pendingPrompt 清掉（乐观窗口结束）
        this.pendingPrompt = false;
        this.liveMessage = null; // 刀5b：新 run 无在途消息，防陈旧 liveSync
        this.liveStreaming = false; // 工单24：新 run 无在途
        // A′刀（2026-09-23 用户实测「Working 2s 后归零重算」）：原代码在此把 run 起点重置为
        // 「现在」并硬编码 post busy elapsedMs:0——发送时已开的表被归零。起点改「无才记」：
        // 发送时记下的保留，计时跨过 pi 验收窗口连续走——与 sendPromptCore 头注释「计时起点
        // 被重置是 bug」的既有契约一致；settled 的「本轮耗时」口径同步为「发送→完成」，
        // 与用户眼睛看到的表对得上（旧口径「agent_start→完成」比回合中显示的数短一截）
        if (!this.runStartTs) this.runStartTs = Date.now();
        // 工单七：新 run 开始——上一轮清单作废，通知 adapter 做 git 快照（baseline 用）
        this.runChangedFiles.clear();
        this.toolCallPaths.clear();
        this.toolCallDetails.clear();
        try { this.onRunStart?.(); } catch { /* 快照失败不阻断 agent 运行 */ }
        // 空闲时的 abort 会遗留 skipRender 标记，新运行开始时清掉，避免吞掉下次 settled 重绘
        this.abortSkipRender = false;
        this.post({ type: "busy", value: true, elapsedMs: Date.now() - this.runStartTs });
        this.dbg("busy=true (agent_start)");
        if (this.queued.length) void this.deliverQueuedInHistory();
        break;

      case "message_start": {
        // 每条新的助手消息（含插话后继续生成的下一条）都开新气泡，避免增量拼进上一条导致错位
        if ((e.message?.role ?? "assistant") === "assistant") {
          this.liveMessage = e.message; // 刀5b：新在途消息开始
          this.liveStreaming = true; // 工单24：真在途标记（stale liveMessage 不是凭证）
          this.post({ type: "newLive" });
        } else if (e.message?.role === "user") {
          // 子 agent 回报实时上屏（2026-09-18 用户实测「先思考后卡片」倒序）：回报消息的
          // message_start 此前被无视，卡片要等 settled 重绘才补，而思考是实时流——观感顺序
          // 反了。只认回报前缀：面板自己发的消息在 sendPromptCore 已乐观上屏（displayText
          // 与会话原文不含代码上下文块而不等），不能在这里重复渲染
          const text = extractText((e.message as Record<string, unknown>).content);
          // 三态（2026-11-13 补「已终止」）：用户 kill 的 async 单也会回传，否则主 agent 还以为在跑
          if (/^\[子 agent \S+ (完成|失败|已终止)\]/.test(text)) this.post({ type: "user", text });
        } else if (e.message?.role === "custom") {
          // 工单43：扩展注入的 custom 消息（pi.sendMessage，display 为真的才给人看）实时上屏。
          // 对齐 pi TUI（interactive-mode.js message_start：role==="custom" 直接 addMessageToChat，
          // 内部 if (message.display) 才画）——壳此前只认 assistant/user，压缩指针这类注入
          // “模型看得见、用户看不见”直到下一次整树重绘才可能露面（display:false 的则永远不该露面）。
          // 重绘路径同一条消息在 messages 里带 role:"custom"，renderAll 整树重建后由快照接管，不重复。
          const cm = e.message as Record<string, unknown>;
          if (isRenderableCustomMessage(cm)) {
            this.post({
              type: "customNote",
              customType: String(cm.customType ?? "custom"),
              text: customMessageText(cm.content),
              ...(typeof cm.timestamp === "number" ? { timestamp: cm.timestamp } : {}),
            });
          }
        }
        break;
      }

      case "message_end": {
        // 工单24：pi 在 finalized 消息入 state 之后才发（agent-session.js:454）——此刻消息
        // 完整且不再变，在途标记清除。基线冻结/回放机制靠它区分「真在途」与「stale 引用」
        if ((e.message?.role ?? "assistant") === "assistant") this.liveStreaming = false;
        break;
      }

      case "message_update": {
        if (e.message) this.liveMessage = e.message; // 刀5b：全量在途消息（同一对象 in-place 更新）
        const d = e.assistantMessageEvent;
        if (d?.type === "text_delta" && d.delta) {
          this.post({ type: "delta", text: d.delta, ci: d.contentIndex ?? 0 });
        } else if (d?.type === "thinking_delta" && d.delta) {
          this.post({ type: "thinking", text: d.delta, ci: d.contentIndex ?? 0 });
        } else if (d?.type === "toolcall_start") {
          // 大参数工具（如 write 整个文件）光生成参数就要几十秒：转发开始事件，面板显示呼吸工具行
          this.post({ type: "toolCallStart", ci: d.contentIndex ?? 0, id: d.id, name: d.toolName });
        } else if (d?.type === "toolcall_delta") {
          this.post({ type: "toolCallDelta", ci: d.contentIndex ?? 0, chunk: d.delta ?? "" });
        }
        break;
      }

      case "tool_execution_start":
        // 工单七：edit/write 自带 args.path（schema 强制 string），流式期间即可归因。
        // 裁决 4：pi 未保证非空，一律保守检查；工具名以 pi 工具定义实查为准（edit/write）
        if ((e.toolName === "edit" || e.toolName === "write") && e.args && typeof e.args === "object"
            && typeof (e.args as Record<string, unknown>).path === "string") {
          const p = (e.args as Record<string, string>).path;
          if (!this.runChangedFiles.has(p)) this.runChangedFiles.set(p, { path: p, tool: e.toolName, patches: [] });
          // end 事件无 args，靠 toolCallId 找回文件（patch 归档必需）
          this.toolCallPaths.set(e.toolCallId, p);
        }
        const startDetail = toolDetail(e.args);
        this.toolCallDetails.set(e.toolCallId, startDetail);
        this.post({
          type: "toolStart",
          id: e.toolCallId,
          name: e.toolName,
          detail: startDetail,
        });
        break;

      case "tool_execution_update":
        // 子 agent 监控：subagent 扩展经 onUpdate 上报流式进度（partialResult.details.results），
        // pi 原生事件零轮询；非 subagent 工具无此需求，静默丢弃。快照构建失败（非本扩展
        // 的 details 形状）静默跳过，不许弄崩面板（subagentSnapshot.ts 头注释）
        if (e.toolName === "subagent") {
          // 异步壳的后台 onUpdate：工具已 end，行已关——别复活幽灵
          if (this.subagentEndedCalls.has(e.toolCallId)) break;
          const snap = subagentSnapshot(e.partialResult?.details);
          if (snap) {
            // 句柄优先（2026-11-02：同步单也落独立会话后，快照带 sa-N）：行 id 与台账行同键，
            // 否则浮窗会同时出现 call_xxx（实时）+ sa-N（台账）两条双胞胎
            const rid = snap.tasks.find((t) => t.handle)?.handle ?? e.toolCallId;
            const rec = this.trackSubagentRun(rid, e.partialResult?.details);
            this.post({ type: "subagentUpdate", id: rid, snapshot: snap, final: false, startAt: rec.startAt });
            this.caps.pushSubagentTranscriptReload?.(rid); // 转录页自己去读子会话文件增量
          }
        }
        break;

      case "entry_appended":
        // A2+B：异步子 agent 后台进度——subagent 扩展 appendEntry("subagent-async") 推送，
        // 不进 LLM 上下文的旁路事件流；异步工具已返回，没有 tool_execution_update 可蹭，
        // 浮窗直播全靠这条。id 用句柄（sa-n）非 toolCallId——浮窗按 tab 缓存单例，无需对齐
        // delta 级流式（2026-11-03）：与主会话 message_update 同口径，只在插件宿主才有
        // （harness 侧 PI_HOST 门控）。直接转给转录页，不进快照/不落状态
        if (e.entry?.type === "custom" && e.entry?.customType === "subagent-async-stream") {
          const sd = e.entry.data as { handle?: string; kind?: string; text?: string } | undefined;
          if (sd?.handle && sd.text && (sd.kind === "text" || sd.kind === "thinking")) {
            this.caps.pushSubagentStream?.(sd.handle, sd.kind, sd.text);
          }
          break;
        }
        if (e.entry?.type === "custom" && e.entry?.customType === "subagent-async") {
          const data = e.entry.data as
            | { handle?: string; status?: string; detail?: unknown; startedAt?: number; endedAt?: number }
          | undefined;
          // v22：帧是增量的，先在入口拼回累计再喂下游（见 mergeSubagentFrame）
          const frameDetail = data?.handle ? this.fillFrameTask(data.handle, data.detail) : data?.detail;
          const asyncSnap = data?.handle ? subagentSnapshot(frameDetail) : null;
          if (asyncSnap && data!.handle) {
            this.subagentHandles.add(data!.handle); // 台账收口：实时 handle 也入集
            // 异步运行计时由扩展随 entry 带来（扩展侧 spawn 时起表，比宿主首见准）
            const rec = this.trackSubagentRun(data!.handle, frameDetail);
            if (typeof data!.startedAt === "number") rec.startAt = data!.startedAt;
            if (typeof data!.endedAt === "number") rec.endAt = data!.endedAt;
            this.post({
              type: "subagentUpdate",
              id: data!.handle,
              snapshot: asyncSnap,
              final: data!.status !== "running",
              startAt: rec.startAt,
              endAt: rec.endAt,
            });
            this.caps.pushSubagentTranscriptReload?.(data!.handle); // 转录页自己去读子会话文件增量
            // 终态 → 左侧列表刷新（2026-11-02：主会话下多一行子会话，不刷就看不见）
            if (data!.status !== "running") this.caps.onSubagentSettled?.();
          }
          // 台账刷新（段 3）：entry 帧后同步状态真值（读盘极轻）；kill 不发 entry，由
          // tool_execution_end 兜底
          this.pushLedger();
        }
        break;

      case "tool_execution_end": {
        if (e.toolName === "subagent_kill") this.pushLedger(); // 段 3：kill 无 entry，台账在此刷新
        // 工单七：edit 的 result.details.patch（jsdiff unified）按时间序累积——
        // 未跟踪文件逆序逆向还原的唯一依据（裁决 11③）；write 无 details，不可还原
        const patch = e.result?.details?.patch;
        // end 事件不带 args（见 toolCallPaths 注释），按 toolCallId 找回路径再归档 patch
        const callPath = this.toolCallPaths.get(e.toolCallId);
        const known = callPath ? this.runChangedFiles.get(callPath) : undefined;
        if (e.toolName === "edit" && known && typeof patch === "string" && patch) known.patches.push(patch);
        const text = extractText(e.result?.content);
        this.post({
          type: "toolEnd",
          id: e.toolCallId,
          name: e.toolName,
          isError: !!e.isError,
          text,
          // 不带 detail 的话，webview 重建工具行时命令摘要会蒸发，直到 settled 全量重绘才回来。
          // pi 的 end 事件不带 args（agent-session.js:547 只转发 toolCallId/toolName/result/isError），
          // toolDetail(e.args) 恒空——必须用 start 时缓存的摘要兜底，否则这个修复等于没修
          detail: toolDetail(e.args) || this.toolCallDetails.get(e.toolCallId) || "",
        });
        // 子 agent 监控收尾：最终 details.results 快照（含各任务最终输出/状态），
        // 先于 toolEnd 语义无差别——webview 两条都消费，顺序不敏感
        if (e.toolName === "subagent") {
          this.subagentEndedCalls.add(e.toolCallId);
          if (this.subagentEndedCalls.size > 500) {
            // 有界防泄漏：Set 迭代序即插入序，删最旧
            const oldest = this.subagentEndedCalls.values().next().value;
            if (oldest !== undefined) this.subagentEndedCalls.delete(oldest);
          }
          const finalSnap = subagentSnapshot(e.result?.details);
          // 异步壳判定（工单25，2026-09-18）：异步派发的返回值自带 asyncDetails(run)
          // （扩展 index.ts:909，SubagentDetails 兼容、状态 running）——end 时快照里还有
          // running 任务就是异步壳，伪装成最终结果；真进度走 sa-n 句柄行，壳行必须删。
          // 同步调用 end 时不可能有 running，零回归。首版幽灵修复只拦「end 后无收尾」，
          // 没验返回值载荷形状，故有第二轮（教训：归因不停在机制第一层）
          // 句柄收口（2026-11-02 双胞胎行/疑似失联双案同根）：冻结壳自带 exitCode:0，
          // 「快照里有 running 任务」判壳被它骗过（任务误判完成 → 壳行不删，与 sa-n 句柄行
          // 同单双影；壳快照冻结在派发瞬间 → 下钻详情拿它构建 → running+超时翻「疑似失联」）。
          // 改吃回执句柄：抓到 sa-n = 异步派发（真进度/终态都归句柄行），壳行无条件关；
          // 终态归位句柄行仅在句柄行尚无留存时——entry 终帧是真值，不许壳快照幂等覆盖它。
          // 抓不到句柄 = 同步调用，旧行为零改动（判壳旧式保留为兑底）
          const hm = extractText(e.result?.content).match(/\bsa-(?:\d+|[0-9a-f]{8})\b/);
          const isAsyncShell = !!hm || (!!finalSnap && finalSnap.tasks.some((t) => t.status === "running"));
          if (finalSnap && !isAsyncShell) {
            // 同步单落盘后快照带 sa-N（2026-11-02）：行 id 用句柄——与台账行同键，
            // 否则浮窗同时出现 call_xxx（实时）+ sa-N（台账）两条双胞胎
            const rid = finalSnap.tasks.find((t) => t.handle)?.handle ?? e.toolCallId;
            const rec = this.trackSubagentRun(rid, e.result?.details);
            rec.endAt = Date.now();
            this.post({
              type: "subagentUpdate",
              id: rid,
              snapshot: finalSnap,
              final: true,
              startAt: rec.startAt,
              endAt: rec.endAt,
            });
            // 终态 → 左侧列表刷新（同步单同口径，2026-11-02）
            this.caps.onSubagentSettled?.();
          } else {
            if (finalSnap && hm && !this.subagentRuns.has(hm[0])) {
              // entry 帧没来的边角：终态归位句柄行（有 entry 留存时不动，终帧是真值）
              // 【2026-11-18 实测事故】这里拿到的是**异步壳的冻结快照**（任务 status 还是 running）。
              // 以前不看状态就 final:true + endAt=now，一旦实时帧通道断了（当时是 services 复用
              // 导致扩展 runtime stale），这行就永远是「处理中 + 跑表一直涨」，既不降级也不报错——
              // 用户看到的就是「子 agent 干完活，面板还一直处理中」。仍跑的壳只表明「已派出」，
              // 不算终态：不盖 endAt、不标 final，交给实时帧收尾（断了 30 分钟后会降级「疑似失联」）
              const shellRunning = finalSnap.tasks.some((t) => t.status === "running");
              const rec = this.trackSubagentRun(hm[0], e.result?.details);
              if (!shellRunning) rec.endAt = Date.now();
              this.post({
                type: "subagentUpdate",
                id: hm[0],
                snapshot: finalSnap,
                final: !shellRunning,
                startAt: rec.startAt,
                endAt: rec.endAt,
              });
            }
            // 异步派发壳：无 details，或 details 全 running（异步返回值载荷）——壳行关掉
            this.post({
              type: "subagentUpdate",
              id: e.toolCallId,
              snapshot: { mode: "single", tasks: [] },
              final: true,
              closed: true,
            });
          }
        }
        break;
      }

      case "model_select":
        // 换模型后重灌阈值：pi 的 modelOverrides 优先级高于普通设置，不重灌会被新模型的
        // per-model 值压回去（用户设定看起来「自己变了」）
        await this.applyReserveMemory();
        await this.refreshModelPricing(); // 换模型 = 换价目，重查一次
        await this.refreshState();
        break;
      case "thinking_level_select":
        await this.refreshState();
        break;

      case "auto_retry_start": {
        // 模型请求失败（超时/过载/限流）自动重试：面板必须可见
        const why =
          typeof e.errorMessage === "string"
            ? e.errorMessage
            : typeof e.error === "string"
              ? e.error
              : "";
        this.post({
          type: "notice",
          text:
            fmt2(this.L.retryAttempt, e.attempt ?? "?", e.maxAttempts ?? "?") +
            (why ? ": " + why.slice(0, 120) : ""),
        });
        this.post({
          type: "status",
          text: fmt2(this.L.retrying, e.attempt ?? "?", e.maxAttempts ?? "?"),
        });
        break;
      }
      case "auto_retry_end": {
        this.post({ type: "status", text: "" });
        if (e.success === false) {
          this.post({
            type: "notice",
            text:
              fmt(this.L.retryFailPre, e.attempt ?? "?") +
              (e.finalError ? String(e.finalError).slice(0, 150) : this.L.netErr) +
              this.L.resendHint,
          });
        } else if (e.attempt && e.attempt > 1) {
          this.post({ type: "notice", text: fmt(this.L.retryOk, e.attempt) });
        }
        break;
      }

      case "compaction_start":
        // 压缩进行中状态标签：手动压缩是空闲会话里的 RPC 调用，全程无 agent_start/settled 事件，
        // 没有它压缩期间状态栏零反馈；压缩中发消息被 preflight 拒收时 busy:false 也会把面板
        // 的一次性 status 抹掉（用户实测「正在压缩」提示消失事故）。webview 用它压过 Working
        // 并在 busy:false 时保住标签。start 事件的显性化横幅仍不做（工单六只显性化 end，
        // 缺此 case 时会落 default 被当未知事件透传「⚠ compaction_start: manual」假警告）
        this.compacting = true;
        this.post({ type: "compacting", value: true });
        break;

      case "compaction_end": {
        // 压缩窗口关闭：先落状态再走显性化，busy:false/settled 重绘按非压缩真相清标签
        this.compacting = false;
        this.post({ type: "compacting", value: false });
        this.resetCtxBreakCache(); // 压缩重写了消息树（摘要顶掉旧消息），分类估算必须重算
        // 压缩后占比大降 + 折叠块已入消息数组（pi 压缩完成即重建 agent.state.messages，
        // agent-session.js: buildSessionContext 合成 compactionSummary）——postUiState 整体
        // 重拉消息让折叠块立即上屏。事故教训：原先只 refreshState 刷页脚，DOM 留在压缩前，
        // 折叠块不切页签不出现（BUILDER 报告「settled 重绘出折叠块」被实测证伪，settled 不重拉消息）
        await this.postUiState();
        // 压缩反馈统一发在 postUiState 之后——notice 是 root 一次性 DOM，postUiState 的
        // 整体重绘（renderAll 清 root）会把先发的通知冲掉。事故教训：折叠块修复挂上
        // postUiState 后，panel 的 compactDone/错误 notice 被这次重绘冲掉（用户实测
        // /compact 压缩完零反馈，2026-09-18）；自动压缩失败提示同样中招。反馈从 panel
        // 收敛到此（pi 侧保证：compact() 全部失败路径都会 emit compaction_end，
        // agent-session.js compact() catch，aborted 时静默是有意为之）
        if (e.aborted !== true && e.willRetry !== true) {
          const err = typeof e.errorMessage === "string" ? e.errorMessage : "";
          if (err) {
            if (/Nothing to compact/i.test(err)) this.post({ type: "notice", text: this.L.compactTooSmall });
            else if (/Already compacted/i.test(err)) this.post({ type: "notice", text: this.L.compactAlready });
            // 压缩失败不可见，后续请求会莫名超限——透传面板
            else this.post({ type: "notice", text: this.L.compactionFail + err.slice(0, 150) });
          } else if (e.reason === "manual") {
            const r = e.result as { tokensBefore?: unknown; estimatedTokensAfter?: unknown } | undefined;
            this.post({
              type: "notice",
              text: r ? this.L.compactDone + (r.tokensBefore ?? "?") + " → ≈ " + (r.estimatedTokensAfter ?? "?") + " tokens" : this.L.compactEnded,
            });
          } else {
            const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
            this.setBanner({ kind: "compacted", text: fmt(this.L.bannerCompacted, time) });
            this.dbg("banner: compacted (reason=" + (e.reason ?? "?") + ")");
          }
        }
        break;
      }

      case "queue_update": {
        const steering = e.steering ?? [];
        const followUp = e.followUp ?? [];
        const total = steering.length + followUp.length;
        // 工单十六：取回事务期间只记账不转正（否则 clearQueue 清空队列会被当成「全部被取走」，
        // 保留集还没重排队就被转正成用户气泡）。收口对账在 retrieveQueued 内完成
        if (this.retrieving) {
          this.lastQueueTotal = total;
          this.post({ type: "queue", steering, followUp });
          break;
        }
        // 关键：steering 是插进当前运行，不会触发 agent_start；只能靠队列变短感知插话已被取走
        if (total < this.lastQueueTotal && this.queued.length) {
          let n = Math.min(this.lastQueueTotal - total, this.queued.length);
          while (n-- > 0) {
            const q = this.queued.shift()!;
            this.post({
              type: "queuedDelivered",
              qid: q.qid,
              show: true,
              text: q.text,
              imageCount: q.imageCount,
              codeInfo: q.codeInfo,
              // 工单45 返修3：同上——steer 被取走时也要带上附件快照
              attachNames: q.attachNames,
              attachPaths: q.attachPaths,
            });
          }
        }
        this.lastQueueTotal = total;
        this.post({ type: "queue", steering, followUp });
        break;
      }

      case "extension_error":
        this.post({
          type: "notice",
          text: this.L.extErr + e.event + "): " + e.error,
        });
        break;

      case "agent_settled": {
        // 刀6：isStreaming 已翻 false，busy 派生即假，无需清镜像
        this.liveStreaming = false; // 工单24：settled 即无在途（中断路径 message_end 可能不发）
        // 本轮实测耗时随 busy:false 下发（中断也算一轮，时长到中断为止）；
        // 无 agent 运行（命令式应答）不带字段，webview 不显示耗时
        this.post({
          type: "busy",
          value: false,
          ...(this.runStartTs > 0 ? { elapsedMs: Date.now() - this.runStartTs } : {}),
        });
        this.dbg("busy=false (agent_settled, elapsedMs=" + (this.runStartTs > 0 ? Date.now() - this.runStartTs : "n/a") + ")");
        this.runStartTs = 0;
        this.lastQueueTotal = 0;
        // 工单七：run 结束——把工具命中清单交给 adapter（git 比对合并 + UI 出口都在那边）；
        // 清单本体保留到下次 agent_start/换会话，会话域持有（多标签预留）
        if (this.runChangedFiles.size) {
          try { this.onRunSettled?.([...this.runChangedFiles.values()]); } catch (err) { this.dbg("runChanges callback failed: " + err); }
        }
        if (this.abortSkipRender) {
          // 中断后的重绘会抹掉现场（会话文件里被中断的消息是空的），跳过
          this.abortSkipRender = false;
          await this.refreshState();
          break;
        }
        // 用完整会话消息重绘，纠正流式过程中的偏差；尚未送达的排队项保留气泡
        this.syncRenderKeepQueued();
        await this.refreshState();
        break;
      }

      default: {
        // 其余事件若携带错误信息（如模型请求超时），透传到面板，避免报错无反馈
        const u = e as PiUnknownEvent;
        const err = u.error ?? u.errorMessage ?? u.reason;
        if (typeof err === "string" && err) {
          this.post({ type: "notice", text: "⚠ " + u.type + ": " + err.slice(0, 200) });
        }
        break;
      }
    }
  }
}

/** 工单24 闸门直发类型：uiState 本身（回放触发器，闸门解除前必须先到 webview）+ 非流式/
 *  交互应答类（notice/status/fillInput、下钻、斜杠菜单、文件附加等——与快照无序依赖，
 *  直发不被 renderAll 冲掉）。其余（流式 delta/thinking/toolCall*、newLive、toolStart/End、
 *  busy、render、user、queued*、subagentUpdate）入队保序回放 */
const GATE_PASS_TYPES = new Set<string>([
  "uiState",
  "notice",
  "status",
  "fillInput",
  "slashList",
  "fileList",
  "addFiles",
  "queuedRetrieved",
  "state",
  "mode",
  "banner",
  "queue",
  "compacting",
  "subagentUpdate",
  "subagentLedger",
  // 上下文用量弹层（2026-11-05）：交互应答类，与快照无顺序依赖。不在这张表里会被闸门
  // 扣住，用户在快照窗口内点开弹层就转圈等下一次 flush
  "ctxDetail",
  // 工单44 刀B：压缩前历史是「另一次读盘的结果」，与 uiState 快照无顺序依赖（不是帧流），
  // 被闸门扣住就直接丢了（闸门只标重跑 uiState，不重放其余帧）——补读就白读了
  "preCompact",
  // 工单45：按路径取图是「请求-应答」，没有顺序依赖；被闸口扣住就直接丢失（闸门不重放
  // 其余帧）→ 气泡缩略图永久空白
  "imageData",
]);

/** 从消息 content 里抽纯文本（核心与 adapter 共用；adapter 的会话预览读取也用它） */
/** 诊断日志行摘要（A 刀）：任意跨边界消息 → 一行紧凑线索（type + 字段形状）。
 *  「out 过滤落盘」就是指这里：render/uiState 整包可达 MB 级，全量 JSON 落盘会瞬间
 *  打穿 5MB 轮转、把真正要看的线索冲掉——字符串只留头 60 字 + 长度，数组留条数，
 *  嵌套对象留键名。纯函数零副作用，out（panel.post）/ in（onWebviewMessage）共用。 */
/** 会话记忆查询（H 刀抽出的单一事实源）：{工作区: {tabKey: 会话文件}} 二维键 + t1 的
 *  旧全局键兑底（只读迁移不回写）。piCore（boot 恢复/启动参数判定）与 panel（页签持久化
 *  过滤）同口径消费——同一查询双实现必漂移（bindViewEvents 教训：两处不一致编译器不报）。 */
export function sessionMemoryFor(
  getPersist: <T>(key: string, defaultValue: T) => T,
  wsKey: string,
  tabKey: string
): string | undefined {
  const tabMap = getPersist<Record<string, Record<string, string>>>("piChat.lastSessionByWs2", {});
  const hit = tabMap[wsKey]?.[tabKey];
  if (hit) return hit;
  const legacy = getPersist<Record<string, string>>("piChat.lastSessionByWs", {});
  return tabKey === "t1" ? legacy[wsKey] : undefined;
}

/** 诊断日志落盘（PiCore.dbg 与 panel.dbgLog 共用一份实现——同一查询双实现必漂移，
 *  bindViewEvents 教训）。路径可被 PI_CHAT_DEBUG_LOG 覆盖：测试必须写临时目录，
 *  不许污染用户目录（2026-10-19 用户「不脏吗」拍板）。
 *  【容量铁律】上限 2MB 只留一代（原 5MB×2，实测 8.5MB 常驻 C 盘）；高频流式帧不落盘
 *  （见 panel.post 的 noisy 过滤：delta/thinking/toolCallDelta 占行数 96%，全是碎片）。 */
const DBG_LOG_PATH = process.env.PI_CHAT_DEBUG_LOG || path.join(os.homedir(), ".pi", "agent", "pi-chat-debug.log");
const DBG_LOG_MAX = 2 * 1024 * 1024;
/** 日志文件句柄常驻（B2 刀）：null = 未开口；size 自记（不每条 stat） */
let dbgFd: number | null = null;
let dbgSize = 0;
export function dbgAppend(msg: string): void {
  const line = new Date().toISOString() + " " + msg + String.fromCharCode(10);
  // 【B2 刀（2026-11-04 启动慢战役）：fd 常驻 + 自记 size】旧实现每条日志 = statSync +
  // appendFileSync 两次同步 syscall，且流式/工具事件一轮能刷上千条——这些同步小 IO
  // 全压在扩展宿主主线程上，正是「异步链（mr-create/createServices）莫名其妙 10s」的
  // 一类候选（实测：离线下同一调用 21ms vs 宿主 3506ms）。语义完全等价：
  // 超限轮转一次、轮转后 size 归零、任何异常关 fd 走旧路兜底（不递归、不丢行）。
  try {
    if (dbgFd === null) {
      dbgFd = fs.openSync(DBG_LOG_PATH, "a");
      try { dbgSize = fs.statSync(DBG_LOG_PATH).size; } catch { dbgSize = 0; }
    }
    if (dbgSize > DBG_LOG_MAX) {
      // 轮转：超限改名保留一代（rename 比截断简单，不用读盘）
      try { fs.closeSync(dbgFd); } catch { /* ignore */ }
      dbgFd = null;
      fs.renameSync(DBG_LOG_PATH, DBG_LOG_PATH + ".1");
      dbgFd = fs.openSync(DBG_LOG_PATH, "a");
      dbgSize = 0;
    }
    fs.writeSync(dbgFd, line);
    dbgSize += Buffer.byteLength(line);
  } catch {
    try { if (dbgFd !== null) fs.closeSync(dbgFd); } catch { /* ignore */ }
    dbgFd = null;
    dbgSize = 0;
    try { fs.appendFileSync(DBG_LOG_PATH, line); } catch { /* ignore */ }
  }
}

export function msgBrief(m: unknown): string {
  const o = m as Record<string, unknown> | null | undefined;
  if (!o || typeof o !== "object") return String(m);
  const parts: string[] = [];
  for (const k of Object.keys(o)) {
    if (k === "type" || k === "tabId") continue;
    const v = o[k];
    if (v === undefined || v === null) continue;
    if (typeof v === "string")
      parts.push(k + "=" + (v.length > 60 ? JSON.stringify(v.slice(0, 60)) + "…" + v.length : JSON.stringify(v)));
    else if (Array.isArray(v)) parts.push(k + "=arr(" + v.length + ")");
    else if (typeof v === "object") parts.push(k + "={" + Object.keys(v).join(",") + "}");
    else parts.push(k + "=" + String(v));
  }
  const t = (o as { type?: unknown }).type;
  const head = (typeof t === "string" ? t : "?") + (o.tabId != null ? " tab=" + String(o.tabId) : "");
  return head + (parts.length ? " " + parts.join(" ") : "");
}

export function extractText(content: any): string {
  if (typeof content === "string") return content;
  let out = "";
  if (Array.isArray(content)) {
    for (const c of content) {
      if (c?.type === "text" && c.text) out += c.text;
    }
  }
  return out;
}
