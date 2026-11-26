/**
 * 跨边界消息协议：宿主↔webview、pi RPC→宿主 的全部消息判别联合。
 *
 * 唯一事实来源：
 * - WebviewToHost 以 panel.ts onWebviewMessage 的 case 为准
 * - HostToWebview 以 webview/main.ts message 监听分发的 case 为准
 * - PiEvent 以 panel.ts onPiEvent 的 case + piClient.ts 转发为准
 *
 * 本文件只含类型与纯类型辅助，零运行时逻辑（webview 产物可安全 type-only 导入）。
 * 新增/修改消息时三处同步：发送方、接收方、本文件。
 */

import type { SubagentSnapshot } from "../domain/subagentSnapshot";

/* ══════════════ webview → 宿主 ══════════════ */

export interface WvReadyMsg {
  type: "webviewReady";
}
export interface WvPromptMsg {
  type: "prompt";
  /** 真正发给模型的正文（附件 token 已还原：文件 → 绝对路径） */
  text: string;
  /** 给用户看的正文（带 `@文件名` / `[图片N]` token）。气泡、排队条、会话自动命名用它，
   *  否则界面上甩一条 `C:\...\Temp\pi-attach-<时间戳>-xxx.md` 给用户看。
   *  不给则回落 text（旧客户端） */
  displayText?: string;
  /** 本次发送里**文件附件**的原始文件名（不带路径）。气泡把 `@名字` 渲染成胶囊靠它：
   *  displayText 里的 `@rules.md` 与用户手打的 @ 提示无法区分，只有宿主／webview 知道
   *  哪几个是真附件。重开会话时没有它，改由 messageList 从 `pi-attach-*` 路径反推 */
  attachNames?: string[];
  /** 本次发送里**图片附件**的 名字 → 绝对路径（工单45）。气泡要在发送瞬间就画出缩略图，
   *  而缩略图走 getImage 按路径取图（宿主白名单只认临时文件），没有路径就画不出来——
   *  displayText 里的 `@名` 只有名字。重开会话不需要它：那时 text 里就是完整路径，
   *  messageList 从 `pi-attach-*` / 工作区根反推。 */
  attachPaths?: { name: string; path: string }[];
  /** @deprecated 工单45（2026-11-25）：图片改「落临时文件 + 正文绝对路径」，与 pi CLI 一致，
   *  prompt 不再带 base64。字段保留防旧客户端崩（宿主已不透传）。 */
  images?: { data: string; mimeType: string }[];
  /** @deprecated 2026-11-19：文件附件改成正文里的路径，宿主不再收 files */
  files?: { name: string; text?: string; path?: string }[];
  attachCode?: boolean;
}
export interface WvAbortMsg {
  type: "abort";
}
export interface WvRetryFromLastMsg {
  type: "retryFromLast";
}
export interface WvPickSessionMsg {
  type: "pickSession";
}
export interface WvTreeForkMsg {
  type: "treeFork";
}
export interface WvImportSessionMsg {
  type: "importSession";
}
export interface WvShareSessionMsg {
  type: "shareSession";
}
export interface WvNewSessionMsg {
  type: "newSession";
}
export interface WvUploadImageMsg {
  type: "uploadImage";
}
export interface WvAttachFileMsg {
  type: "attachFile";
  name?: string;
  text?: string;
  /** 路径兑底字节通道：webview 拿不到绝对路径时（OS 拖入/剪贴板），base64 交宿主落临时文件 */
  data?: string;
  path?: string;
}
/** VS Code 资源管理器拖入：webview 拿不到 File.path，但 dataTransfer 带资源 URI，宿主转 fsPath */
export interface WvAttachUriMsg {
  type: "attachUri";
  uris: string[];
}
export interface WvPickModeMsg {
  type: "pickMode";
}
export interface WvGetSlashMsg {
  type: "getSlash";
}
export interface WvOpenSessionMsg {
  type: "openSession";
  file: string;
}
export interface WvRevealSessionFileMsg {
  type: "revealSessionFile";
  file: string;
}
export interface WvOpenPathMsg {
  type: "openPath";
  path: string;
}
/** 工单45：气泡缩略图的「按路径取图」通道——webview 只给路径，宿主读盘回 data URI。
 *  为什么不让 webview 自己读：webview 拿不到 fs。为什么不回 base64 塞进消息正文：
 *  jsonl 里只该存路径（用户裁决），气泡要图才按需取。宿主侧有安全白名单（只认
 *  `os.tmpdir()` 下 `pi-attach-` 开头的临时文件），否则 webview 可任意读盘。 */
export interface WvGetImageMsg {
  type: "getImage";
  /** 绝对路径（`pi-attach-*` 临时文件） */
  path: string;
  /** 请求号：回包原样带回，webview 据此认领在途请求（同一 path 只请求一次） */
  reqId: string;
}
/** 点击缩略图请求打开原图（工单31）：宿主 md5 去重写临时文件后走 openPath → VS Code 内置图片预览 */
export interface WvOpenImageMsg {
  type: "openImage";
  data: string;
  mimeType: string;
}
// WvDeleteSessionMsg 已删（工单四-3 死链清理）：webview 从无发送端，宿主 case 曾是裸 rmSync。
// 删除走宿主 QuickPick deleteSessionPick 路径（4781f78），webview 直删不再提供
export interface WvGetFilesMsg {
  type: "getFiles";
}
export interface WvMoreMsg {
  type: "more";
}
export interface WvSettingsMsg {
  type: "settings";
}
export interface WvPickModelMsg {
  type: "pickModel";
}
export interface WvPickThinkingMsg {
  type: "pickThinking";
}
export interface WvPickThemeMsg {
  type: "pickTheme";
}
export interface WvPickLangMsg {
  type: "pickLang";
}
/* ── 凭证配置界面（2026-11-05）───────────────────────────────────────────────
 * 动机：新用户首屏只看到「先 /login 或 API key 配置」一行字，入口藏在齿轮菜单
 * 的 QuickPick 链里（选服务商 → 粘 key），关掉就找不回来。改成面板内的常驻配置页：
 * 一次看全部服务商、像表格一样填/存/删，订阅登录也在同一页。
 * 职责划分：webview 只负责渲染与收集输入，读写 auth.json 全在宿主（piSetup）。 */
/** 打开配置页（webview 点击按钮 → 宿主回 authState 真值） */
export interface WvAuthOpenMsg {
  type: "authOpen";
}
/** 保存某服务商的 API key（明文只走这一次消息，不落 webview 状态） */
export interface WvAuthSaveMsg {
  type: "authSave";
  provider: string;
  key: string;
}
/** 删除某服务商已存凭证 */
export interface WvAuthDeleteMsg {
  type: "authDelete";
  provider: string;
}
/** 订阅登录（TUI /login）：宿主开集成终端跑内置 pi */
export interface WvAuthLoginMsg {
  type: "authLogin";
}

/** 横幅关闭按钮（工单六）：webview 只上报，横幅状态机在 piCore，宿主回发 banner:null 收口 */
export interface WvBannerCloseMsg {
  type: "bannerClose";
}
/** 横幅「一键压缩」按钮：宿主走 ui.compactSession() 直压语义（同 810f39c 口径） */
export interface WvCompactSessionMsg {
  type: "compactSession";
}
/** 工单七：点击「查看本次改动」入口，宿主出 QuickPick 文件清单 */
export interface WvShowChangesMsg {
  type: "showChanges";
}
/** 工单七：关闭「本次改动」条；宿主状态收口（webview 重建不重发） */
export interface WvChangesDismissMsg {
  type: "changesDismiss";
}
/** 变更页入口（2026-11-05）：打开面板内变更页，宿主算好每个文件的 hunk 后回发 changesPage */
export interface WvChangesPageMsg {
  type: "changesPageOpen";
}
/** 工单十六：queuebar 条目「取回」→ 文本回编辑框（pi 原生 dequeue 语义的单条版） */
export interface WvQueuedRetrieveMsg {
  type: "queuedRetrieve";
  qid: string;
}
/* ── 上下文用量弹层（2026-11-05 用户工单：对齐截图「上下文用量」面板）─────────────
 * 数据全在宿主：总 token/窗口走 pi 原生 getSessionStats().contextUsage，分类明细由
 * piCore 按 system 消息的分节结构自己拆（见 piCore.collectContextDetail 头注释），
 * 压缩阈值走 settingsManager.getCompactionSettings（pi 原生 getter）。webview 只渲染。 */
/** 打开/刷新上下文用量弹层（webview 点页脚百分比）。
 *  light=true = 弹层开着时的 1s 心跳（2026-11-05 用户「百分比不是实时的，pi 本身是实时的」）：
 *  只重算总量/花费（getSessionStats 很便宜），分类明细复用上一次的估算结果按新总量缩放，
 *  跳过 getMessages 的全量快照（大会话每秒克隆一次会卡）。 */
export interface WvCtxQueryMsg {
  type: "ctxQuery";
  light?: boolean;
}
/** 拖动压缩阈值滑块：宿主写 pi settings.json 的 compaction.reserveTokens（pi 自己的
 *  FileSettingsStorage 锁），回 ctxDetail 刷新 */
export interface WvCtxSetReserveMsg {
  type: "ctxSetReserve";
  reserveTokens: number;
}
/** webview 未捕获异常/未处理 rejection 上报（2026-10-19）：VS Code 的 webview 控制台要走
 *  命令面板 Developer: Open Webview Developer Tools（不是 F12），不能让用户为查 bug 开调试器。
 *  红字直接回传宿主落 pi-chat-debug.log，排查者自己看（诊断文化：A 刀同款「看得见」） */
export interface WvErrorMsg {
  type: "wvError";
  kind: string;
  message: string;
  file?: string;
  line?: number;
  stack?: string;
}
export type WebviewToHost =
  | WvReadyMsg
  | WvPromptMsg
  | WvAbortMsg
  | WvRetryFromLastMsg
  | WvPickSessionMsg
  | WvTreeForkMsg
  | WvImportSessionMsg
  | WvShareSessionMsg
  | WvNewSessionMsg
  | WvUploadImageMsg
  | WvAttachFileMsg
  | WvAttachUriMsg
  | WvPickModeMsg
  | WvGetSlashMsg
  | WvOpenSessionMsg
  | WvSubagentOpenSessionMsg
  | WvSubagentOpenHandleMsg
  | WvSubagentOpenLabelMsg
  | WvRevealSessionFileMsg
  | WvOpenPathMsg
  | WvOpenImageMsg
  | WvGetImageMsg
  | WvGetFilesMsg
  | WvMoreMsg
  | WvSettingsMsg
  | WvPickModelMsg
  | WvPickThinkingMsg
  | WvPickThemeMsg
  | WvPickLangMsg
  | WvAuthOpenMsg
  | WvAuthSaveMsg
  | WvAuthDeleteMsg
  | WvAuthLoginMsg
  | WvBannerCloseMsg
  | WvCompactSessionMsg
  | WvShowChangesMsg
  | WvChangesDismissMsg
  | WvChangesPageMsg
  | WvChangesNativeDiffMsg
  | WvChangesRevertMsg
  | WvQueuedRetrieveMsg
  | WvCtxQueryMsg
  | WvCtxSetReserveMsg
  | WvErrorMsg
  | WvTabSwitchMsg
  | WvTabNewMsg
  | WvTabCloseMsg;

/* 工单十五刀2：标签栏控制消息（panel 级，不过核心——panel.ts onDidReceiveMessage 在路由核心前拦截） */
export interface WvTabSwitchMsg {
  type: "tabSwitch";
  tabId: string;
  /** 工单24 架构归位：webview 该页签未建树时向宿主要一次快照（切页签零重拉的唯一例外路径） */
  needState?: boolean;
}
export interface WvTabNewMsg {
  type: "tabNew";
}
export interface WvTabCloseMsg {
  type: "tabClose";
  tabId: string;
}

/* ══════════════ 宿主 → webview ══════════════ */

/** 渲染用会话消息：结构由 pi 落盘格式决定，这里保持宽松 */
export interface SessionMessage {
  role: string;
  content?: unknown;
  stopReason?: string;
  errorMessage?: string;
  attachments?: unknown[];
  toolCallId?: string;
  isError?: boolean;
  [k: string]: unknown;
}

export interface UserMsg {
  type: "user";
  text: string;
  /** 命令式应答的乐观回显（如 /login）可无图片 */
  imageCount?: number;
  fileCount?: number;
  codeInfo?: string;
  /** @deprecated 工单45：图片不再走 base64 视觉通道（改按路径 getImage），宿主恒不发本字段。
   *  老会话的 base64 在 RenderMsg 的消息 content 里（imgsOf 老路），不在此。 */
  images?: { data: string; mimeType: string }[];
  /** 本条消息的文件附件名（气泡把 `@名字` 画成胶囊用） */
  attachNames?: string[];
  /** 本条消息的图片附件 名字 → 绝对路径（工单45）：气泡据此发 getImage 取缩略图。
   *  重开会话无此字段，改由 messageList 从正文路径反推。 */
  attachPaths?: { name: string; path: string }[];
}
export interface NewLiveMsg {
  type: "newLive";
}
export interface DeltaMsg {
  type: "delta";
  text: string;
  ci: number;
}
export interface ThinkingMsg {
  type: "thinking";
  text: string;
  ci: number;
}
export interface ToolStartMsg {
  type: "toolStart";
  id: string;
  name: string;
  detail?: string;
}
export interface ToolCallStartMsg {
  type: "toolCallStart";
  ci: number;
  id?: string;
  name?: string;
}
export interface ToolCallDeltaMsg {
  type: "toolCallDelta";
  ci: number;
  chunk: string;
}
export interface ToolEndMsg {
  type: "toolEnd";
  id: string;
  name: string;
  isError: boolean;
  text: string;
  detail?: string;
}
/** 子 agent 监控快照（流式 update 与最终 end 共用同一条消息，final 区分） */
export interface SubagentUpdateMsg {
  type: "subagentUpdate";
  /** toolCallId（同步）或异步句柄 sa-n：webview 靠它定位监控运行 */
  id: string;
  snapshot: SubagentSnapshot;
  final: boolean;
  /** 宿主关闭该运行：异步派发的同步壳行应删除（真进度走 sa-n 句柄行，别双份） */
  closed?: boolean;
  /** 运行计时（宿主测量，概览用时列显示用）；异步路径来自扩展 entry */
  startAt?: number;
  endAt?: number;
}
// 【下钻协议 2026-11-19 删除】WvSubagentDetailRequestMsg / SubagentDetailMsg：
// 浮窗不再画活动流与产出（帧也不再带 messages），明细一律点进子会话转录页看。
// 旧页面发来的 subagentDetailRequest 落到 default 分支静默丢弃，不报错。
export interface BusyMsg {
  type: "busy";
  value: boolean;
  /** agent 本轮实测耗时 ms（agent_start→agent_settled，宿主测量）；
   *  命令式应答/pi 退出等无 agent 运行的 busy:false 不带此字段，webview 不显示耗时 */
  elapsedMs?: number;
}
export interface RenderMsg {
  type: "render";
  messages: SessionMessage[];
}
export interface QueueMsg {
  type: "queue";
  steering: unknown[];
  followUp: unknown[];
}
export interface NoticeMsg {
  type: "notice";
  text: string;
}
export interface FillInputMsg {
  type: "fillInput";
  text: string;
}
export interface StatusMsg {
  type: "status";
  text: string;
}
/** 压缩进行中（compaction_start→compaction_end 窗口）：webview 用 ⏳ 压缩标签压过 Working，
 *  且 busy:false 不再清它——手动压缩不走 agent_start（空闲会话无 agent 事件），没有这条
 *  消息压缩期间状态栏零反馈；用户实测压缩中发消息被 preflight 拒收，busy:false 连面板
 *  的一次性 status 也一并抹掉，「正在压缩」提示消失事故的根治 */
export interface CompactingMsg {
  type: "compacting";
  value: boolean;
}
export interface ModeMsg {
  type: "mode";
  text: string;
}
export interface QueuedAddMsg {
  type: "queuedAdd";
  qid: string;
  text: string;
  imageCount: number;
  fileCount?: number;
  codeInfo?: string;
  /** 工单45 返修3：插队气泡要按路径取图，否则只能画名字胶囊（排队条不用，随帧透传备查） */
  attachNames?: string[];
  /** 工单45 返修3：同上——只增不改，老 webview 忽略未知字段 */
  attachPaths?: { name: string; path: string }[];
}
/** 工单十八：uiState.queued 的项 payload（同 QueuedAddMsg 形状但无判别 type——
 *  原子快照里它是嵌套数据不是独立消息） */
export interface QueuedItemPayload {
  qid: string;
  text: string;
  imageCount: number;
  fileCount?: number;
  codeInfo?: string;
}
export interface QueuedDeliveredMsg {
  type: "queuedDelivered";
  qid: string;
  show: boolean;
  text: string;
  imageCount: number;
  codeInfo?: string;
  /** 工单45 返修3：插队气泡要按路径取图，否则只能画名字胶囊。
   *  值取自队列记录（入队时记下的附件快照），不现取发送参数 */
  attachNames?: string[];
  /** 工单45 返修3：同上——webview 按 name→path 发 getImage 画缩略图 */
  attachPaths?: { name: string; path: string }[];
}
export interface QueuedClearMsg {
  type: "queuedClear";
}
/** 工单十八补刀：乐观入队失败回滚——单条移除（sendPromptCore 先画后发，prompt/steer 失败时
 *  pi 队列无此条，不回滚则计数与 queuebar 永久分叉） */
export interface QueuedRemoveMsg {
  type: "queuedRemove";
  qid: string;
}
/** 工单十六：取回完成——qid 项出队，text 合入编辑框。
 *  与 queuedDelivered 的区别：不进气泡流，只回编辑框（用户在编辑框里删改，同 TUI alt+up）。
 *  text 已剥离代码上下文包装（上下文经 codeCtx 消息还原成 chip）；附件胶囊块仍拼在文本里 */
export interface QueuedRetrievedMsg {
  type: "queuedRetrieved";
  qid: string;
  text: string;
}
export interface CodeCtxInfo {
  name: string;
  rel: string;
  range: string;
  lines: number;
}
export interface CodeCtxMsg {
  type: "codeCtx";
  ctx: CodeCtxInfo | null;
}
/** 宿主探测合格的待发图片（base64） */
export interface PendingImage {
  data: string;
  mimeType: string;
  name: string;
  w?: number;
  h?: number;
}
/** @deprecated 工单45：图片附件改「落临时文件 + 正文绝对路径」（同非图片文件），宿主不再发
 *  本消息；webview 侧的分发已删。类型保留（protocol 三处同步铁律：删字段是另一件事）。 */
export interface AddImagesMsg {
  type: "addImages";
  images: PendingImage[];
}
export interface AddFilesMsg {
  type: "addFiles";
  files: { name: string; text?: string; path?: string }[];
}
export interface SlashCommand {
  name: string;
  label?: string;
  description?: string;
  group?: string;
  builtin?: string;
}
export interface SlashListMsg {
  type: "slashList";
  commands: SlashCommand[];
}
export interface WorkspaceFile {
  rel: string;
  dir: string;
}
export interface FileListMsg {
  type: "fileList";
  files: WorkspaceFile[];
  /** 工作区根（绝对路径）：webview 靠它把 rel 拼成绝对路径——@ 选中的文件按真附件处理
   *  （胶囊 + 发给模型的是绝对路径），不带上它就只能当纯文本提及 */
  root?: string;
}
export interface StateMsg {
  type: "state";
  ver?: string;
  model?: { id: string; name?: string; provider?: string } | null;
  thinkingLevel?: number | null;
  sessionFile?: string | null;
  sessionName?: string | null;
  /** 页脚用量（2026-11-05 预算口径）：contextPercent 是 pi 原生的「占模型窗口」百分比，
   *  contextTokens/contextWindow/contextLimit 供 webview 换算「占压缩预算」百分比——
   *  自动压缩就在 limit 处触发，页脚圆环与弹层必须同一分母，否则两个数永远对不上。
   *  limit = contextWindow - compaction.reserveTokens（压缩关闭时等于 window）。 */
  stats?: {
    contextPercent?: number | null;
    /** 会话累计花费，USD 原值（页脚恒用美元显示，与 pi 原生 TUI 状态行同一个数） */
    cost?: number;
    contextTokens?: number | null;
    contextWindow?: number | null;
    contextLimit?: number | null;
  } | null;
}
export interface ThemeMsg {
  type: "theme";
  name: string;
}
/** 欢迎页/头部鸭子换图（2026-10-19）：原实现「空 render → applyHtml 整页重载」只为换张图，
 *  把整个 webview 炸掉重建（丢滚动/流式/焦点，在途消息 Canceled），是「一堆问题」的主根因。
 *  改为轻量消息就地换 src。【协议同步】发送方 panel.post、接收方 webview main.ts handleMsg */
export interface DuckMsg {
  type: "duck";
  uri: string;
}
/** 刀3 编辑器面板：宿主把面板 tabKey 交给 webview 存进 getState/setState 快照——
 *  VS Code 序列化面板时捕获，重启后 serializer 传回 resolveWebviewPanel 的 state，
 *  面板实例按原 tabKey 恢复原会话（新面板 = 开新会话）。
 *  【协议同步】发送方 panel.attachEditorPanel 面板分支、接收方 webview main.ts（
 *  仅 setState 不渲染） */
export interface PanelInfoMsg {
  type: "panelInfo";
  tabKey: string;
}
/** 心跳 ping/pong 已退役（2026-11-02 用户拍板）：判定分不清「对面死了」与「我自己刚醒」，
 *  实测被 webview 自身卡顿刷成假阳性，用户看到红条以为插件炸了。幽灵面板回到「关标签重开」
 *  处置（会话已落盘）；退役说明见 webview/main.ts 文件尾。 */
/** 工单十五刀2：标签栏全量状态（宿主是唯一事实源，webview 只渲染；标题/busy 由宿主从
 *  各核心的 state/busy 消息记账）。webview 本地另叠 dirty 未读点（后台标签完成亮提示） */
export interface TabInfo {
  id: string;
  title: string;
  busy: boolean;
  /** 工单十五刀5：后台页签跑完亮未读点（宿主记账——webview 零影子状态，切回即清） */
  unread?: boolean;
}
export interface TabsMsg {
  type: "tabs";
  tabs: TabInfo[];
  activeTabId: string;
}
/** 工单十五刀5b：流式续接重定基（pi 原生姿势——TUI 的 message_update 就是拿全量在途
 *  消息 updateContent，从不攒增量）。切回 busy 页签时，快照剥掉在途消息后由本消息
 *  携带全量在途消息重建 live 气泡，后续 delta 在正确基础上续接——
 *  「切回去一直重新开始思考/内容重复」的根治 */
export interface LiveSyncMsg {
  type: "liveSync";
  message: SessionMessage;
}
/** 面板顶部横幅（工单六：压缩显性化/阈值预警）。文案由宿主组装（含时间戳/占比，
 *  随宿主 i18n 走），webview 只负责渲染；actionLabel 有值时带操作按钮 */
export interface BannerPayload {
  kind: "compacted" | "contextWarning";
  text: string;
  actionLabel?: string;
}
export interface BannerMsg {
  type: "banner";
  /** null = 收起横幅 */
  banner: BannerPayload | null;
}
/** 上下文用量弹层数据（2026-11-05）：一条消息带全部字段，webview 原子渲染。
 *  tokens 口径：used/window/segments.tokens 均为 token 数；percent 由宿主算好（避免两处
 *  四舍五入不一致）。used 缺失（压缩后首个 LLM 响应之前 pi 也返回 null）时 webview 显示
 *  「—」，segments 退回未缩放的估算值。 */
export interface CtxSegment {
  /** prompt=系统提示词 / project=项目上下文 / tools=工具定义 / mcp=连接器及MCP /
   *  messages=对话消息 / skills=技能 / other=其他（估算与真值的差额） */
  key: "prompt" | "project" | "tools" | "mcp" | "messages" | "skills" | "other";
  tokens: number;
  /** 相对 contextWindow 的百分比（窗口未知时 null） */
  percent: number | null;
}
export interface CtxDetailMsg {
  type: "ctxDetail";
  /** 主占比：相对于**压缩预算**（budget）而非模型窗口——拖阈值滑块时全部数字一起变，
   *  这正是用户要看的东西（「离自动压缩还有多远」）。压缩关闭时 budget = window */
  percent: number | null;
  used: number | null;
  /** 模型窗口（原值，不变） */
  window: number | null;
  /** 百分比分母：压缩启用时 = compactAt，否则 = window */
  budget: number | null;
  /** 自动压缩触发点（window - reserveTokens，pi 的 shouldCompact 判据） */
  compactAt: number | null;
  reserveTokens: number;
  keepRecentTokens: number;
  compactEnabled: boolean;
  /** 分类明细（已含 other；顺序由宿主固定）。tokens 已按真值总量缩放（见 piCore.collectContextDetail
   *  的 scale 注释）——分段之和 ≈ used，不是 chars/3.5 的原始估算值 */
  segments: CtxSegment[];
  /** 缩放前的估算合计（诊断用：only 用于算 scale，不必展示） */
  estimated: number;
  /** 价目行（驱动弹层那一行字）：derived 时是**本会话实际用量反推**的成交单价，
   *  否则是新会话尚无用法时的当前模型目录价。用途：让用户一眼判断 pi 算的钱是不是老价
   *  ——壳只显示，不参与计算。字段为 USD/百万 token（展示时再乘汇率）。 */
  pricing?: CtxPricingMsg;
  /** 会话用量与花费（2026-11-05：缓存/非缓存分开 + 各自金额）。数据源是 pi 每条 assistant
   *  消息的 usage（含 pi 按价目表算好的分项 cost），宿主只做加法（domain/usageTotals.ts）；
   *  拿不到消息时缺省，webview 隐藏这一段 */
  usage?: CtxUsageMsg;
  /** 按时段价估算（2026-11-17 方案 A）：与平台账单同口径的那份钱。
   *  拿不到用量桶（老 pi / 无价目）时缺省，界面不显示这一行 */
  estimate?: CtxEstimateMsg;
}
/** 分时段价估算（2026-11-17 方案 A）：厂商高峰/空闲两档价，pi 目录只有一套（≈高峰价），
 *  所以壳另外算一份「对齐账单口径」的钱。**不替掉** pi 记的账：两个数在弹层里都摆着。 */
export interface CtxEstimateMsg {
  /** 估算总额（元） */
  cny: number;
  /** 同一笔换算成美元（页脚恒美元显示；用弹层的汇率反算） */
  usd: number;
  /** 此刻落在哪一档（一句话标注） */
  band: "peak" | "offpeak";
  peakCny: number;
  offpeakCny: number;
  /** 价目表里没有的模型（没算钱，界面标一句） */
  unpriced: string[];
}

/** 价目行（`pi 价目` / `估算单价`）。
 *  - derived=true：**由本会话实际用量反推**的成交单价（USD/百万 token）。这是常态，
 *    标签与金额同源，换过模型的会话也不会自相矛盾（2026-11-16 修）。
 *  - derived=false：新会话还没有用法时退回当前模型的目录价（pi 的 model.cost）。 */
export interface CtxPricingMsg {
  provider: string;
  id: string;
  name: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** true = 按本会话用量反推（非目录价） */
  derived?: boolean;
  /** 本会话实际产生过用量的模型 id（derived 时用于展示） */
  models?: string[];
}
/** 会话用量/花费（对应 domain/usageTotals.ts 的 UsageSummary）。
 *  **全部来自 pi**：tokens/cost = getSessionStats()；分项金额 = pi 逐条 usage.cost 累加。
 *  壳只做货币换算（cny 时乘用户设置的汇率），不做定价、不做归一。 */
export interface CtxUsageMsg {
  /** 非缓存输入 token（pi 已归一化，不含缓存读写） */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tokens: number;
  costInput: number;
  costOutput: number;
  costCacheRead: number;
  costCacheWrite: number;
  /** 合计金额 = pi 的 cost（已按 currency 换算） */
  cost: number;
  currency: "usd" | "cny";
  /** 实际使用的汇率（usd 时 1；cny 时 = 用户设置/默认 7.2） */
  fx: number;
  /** false = pi 没算出钱（界面只显 token，不显 ¥0 的假账） */
  priced: boolean;
  /** false = pi 的分项成本全零（只有总额，界面隐藏分项金额） */
  splitKnown: boolean;
  /** 缓存命中率（0~1）= cacheRead / (cacheRead + cacheWrite + input)；null = 还没有输入 */
  cacheHitRate: number | null;
}
/** 工单十八：切页签/真相重拉的原子快照——postUiState 原先连发 render/liveSync/busy/mode/
 *  banner/queuedClear/queuedAdd 七条消息，webview 各区域各自更新，中间态混搭（消息区 B、
 *  排队条/Working 还是 A）被切页签空分支漏发固化成永久态（用户实测「两个 DOM 结构」/串显）。
 *  一条消息打包全部区域，webview 原子应用；tabId 戳根治连切竞态（快照无戳时慢到的旧页签
 *  快照会覆盖新活动页签内容）——webview 收到非活动页签的快照直接丢弃 */
export interface UiStateMsg {
  type: "uiState";
  tabId: string;
  /** 全量消息快照（busy 且有在途消息时已剥尾部在途消息，刀 5b 同款保守条件） */
  messages: SessionMessage[];
  /** busy 时的全量在途消息（liveSync 同款数据，webview 复用重定基逻辑） */
  live?: SessionMessage;
  busy: boolean;
  /** 压缩进行中（同 CompactingMsg 真相；切回页签快照恢复压缩标签） */
  compacting: boolean;
  /** busy 本轮实测耗时（同 BusyMsg.elapsedMs 口径） */
  elapsedMs?: number;
  modeText: string;
  banner: BannerPayload | null;
  /** 排队项（镜像 payload，同 QueuedAddMsg 形状；webview 原子重建 queuebar） */
  queued: QueuedItemPayload[];
  /** 页脚（同 StateMsg 字段口径；client 未 running 时 model 等为 null） */
  ver?: string;
  model?: { id: string; name?: string; provider?: string } | null;
  thinkingLevel?: number | null;
  sessionFile?: string | null;
  sessionName?: string | null;
  /** 页脚用量（2026-11-05 预算口径）：contextPercent 是 pi 原生的「占模型窗口」百分比，
   *  contextTokens/contextWindow/contextLimit 供 webview 换算「占压缩预算」百分比——
   *  自动压缩就在 limit 处触发，页脚圆环与弹层必须同一分母，否则两个数永远对不上。
   *  limit = contextWindow - compaction.reserveTokens（压缩关闭时等于 window）。 */
  stats?: {
    contextPercent?: number | null;
    cost?: number;
    contextTokens?: number | null;
    contextWindow?: number | null;
    contextLimit?: number | null;
  } | null;
  /** B 刀（2026-11-04）：**启动期占位帧**标记——页脚/历史来自快路径缓存或模型记忆，
   *  pi 内核（services/modelRuntime）还没 init 完，model/标题都还不是真值。
   *  webview 见 true 不收启动秒表、不清「pi 后台启动中…」提示（真值帧才收）。
   *  缺省/undefined = 真值帧（老 webview 兼容：undefined 走原行为）。 */
  booting?: boolean;
}
/** 工单七：单个变更文件的 webview 展示信息（还原/diff 所需细节留在宿主，不进 webview） */
export interface ChangesFileInfo {
  /** 绝对路径（webview 只取 basename 显示，tooltip 用全路径） */
  path: string;
  /** tool = pi 工具命中（edit/write 归因）；git = 仅 git 比对命中（可能是用户 WIP，只展示不可还原，裁决 11②） */
  source: "tool" | "git";
}
/** 工单七：本轮变更文件条。文案宿主组装，webview 只渲染；files 为空 = 收条 */
export interface ChangesListMsg {
  type: "changesList";
  files: ChangesFileInfo[];
}
/** 变更页（2026-11-05）：单个文件的对比数据。**diff 恒为 hunk-only**（首个 @@ 之后，
 *  头部 `diff --git`/`index`/`---`/`+++` 已在宿主侧剥掉）——git 与 patch 逆向两路
 *  头部形态不同，剥干净后 webview 只认一种文法，不自造 diff 算法（hunk 由 pi
 *  generateUnifiedPatch / git diff 产出）。note 非空 = 无可对比内容，宿主组装文案。 */
export interface ChangesDiffFile {
  /** 绝对路径（选中/动作寻址用，与 ChangesFileInfo.path 对齐） */
  path: string;
  /** 展示用相对路径（正斜杠；工作区外回退绝对路径） */
  rel: string;
  adds: number;
  dels: number;
  diff: string;
  note?: string;
  /** 可开原生 diff / 可还原（裁决 11 的资格判定在宿主算，webview 只决定显不显示按钮） */
  canDiff: boolean;
  canRevert: boolean;
  /** 运行前已 dirty（仅提示，不影响动作） */
  preexisting?: boolean;
}
/** 变更页单文件动作：在 VS Code 中打开原生 diff（tracked 走 HEAD，其余走 patch 逆向基线） */
export interface WvChangesNativeDiffMsg {
  type: "changesNativeDiff";
  path: string;
}
/** 变更页单文件还原（破坏性：宿主侧模态二次确认 + 全部还原守卫；资格不足只报不做） */
export interface WvChangesRevertMsg {
  type: "changesRevert";
  path: string;
}
/** 宿主 → webview：变更页全量数据（页面级，一次发齐；切文件是 webview 内部选择，不再回宿主） */
export interface ChangesPageMsg {
  type: "changesPage";
  files: ChangesDiffFile[];
  totalAdds: number;
  totalDels: number;
}
/* ── 凭证配置页（2026-11-05）── */
/** 单个服务商在配置页的展示/状态：kind = auth.json 里的凭证类型（api_key / oauth），
 *  空字符串 = 还没配置。id 是 auth.json 的键（zai/openrouter/…），与 pi 一致。 */
export interface AuthProviderState {
  id: string;
  label: string;
  kind: string;
}
/** 宿主 → webview：配置页的凭证真相（打开/保存/删除后都重发一次，webview 无本地状态） */
export interface AuthStateMsg {
  type: "authState";
  providers: AuthProviderState[];
}
/** 宿主 → webview：打开配置页（齿轮菜单 / 首屏提示按钮共用此入口） */
export interface AuthPanelOpenMsg {
  type: "authPanelOpen";
}
/** 工单七：piCore→adapter 的 run 边界回调负载（不经 webview；git/还原语义全在 adapter）。
 *  tool 取 pi 工具名（edit/write）；patches 是同一文件本次 run 内按时间序累积的
 *  edit result.details.patch（未跟踪文件逆序逆向还原用，裁决 11③） */
export interface ToolChangedFile {
  path: string;
  tool: string;
  patches: string[];
}
// sessionList / listSessions 死链已删除（工单二b）：webview 从无该消息处理器（会话切换走宿主 QuickPick），
// 面板内历史列表若重做再按需重建

/* ══════════════ 工单十五：tabId 附加字段 ══════════════ */

/** 面板内多标签（工单十五刀1）：宿主↔webview 双向消息的 tabId 附加字段。
 *  以交叉类型附加而不并入各判别联合成员（✅活 2 约定照守——逐成员加公共字段改动面大且
 *  有毒化字面量收窄的前科；交叉类型附加零成员改动，两侧按需读写 tabId）。
 *  tabId 缺省 = 未标归属（webview 启动握手期等），宿主按活动标签兑底路由。 */
export interface TabTag {
  tabId?: string;
}
export type HostToWebviewTagged = HostToWebview & TabTag;
export type WebviewToHostTagged = WebviewToHost & TabTag;

export type HostToWebview =
  | UserMsg
  | NewLiveMsg
  | DeltaMsg
  | ThinkingMsg
  | ToolStartMsg
  | ToolCallStartMsg
  | ToolCallDeltaMsg
  | ToolEndMsg
  | SubagentUpdateMsg
  | SubagentLedgerMsg
  | BusyMsg
  | RenderMsg
  | QueueMsg
  | NoticeMsg
  | FillInputMsg
  | StatusMsg
  | CompactingMsg
  | ModeMsg
  | QueuedAddMsg
  | QueuedDeliveredMsg
  | QueuedClearMsg
  | QueuedRemoveMsg
  | QueuedRetrievedMsg
  | CodeCtxMsg
  | AddImagesMsg
  | AddFilesMsg
  | SlashListMsg
  | FileListMsg
  | StateMsg
  | ThemeMsg
  | DuckMsg
  | PanelInfoMsg
  | BannerMsg
  | ChangesListMsg
  | ChangesPageMsg
  | AuthStateMsg
  | AuthPanelOpenMsg
  | TabsMsg
  | LiveSyncMsg
  | CtxDetailMsg
  | UiStateMsg
  | CustomNoteMsg
  | PreCompactMsg
  | ImageDataMsg;

/* ══════════════ pi RPC 命令响应（宿主 ← pi） ══════════════ */

/** get_messages 响应：当前会话消息列表（复用渲染用 SessionMessage） */
export interface GetMessagesResult {
  messages: SessionMessage[];
  [k: string]: unknown;
}
/** get_state 响应：会话/模型/思考等级等当前状态（pi 未保证的字段一律保守可选） */
export interface GetStateResult {
  /** pi 权限运行状态（rpc.md get_state）：busy 镜像漂移时的对账真相源 */
  isStreaming?: boolean;
  sessionFile?: string;
  sessionName?: string;
  model?: { id: string; name?: string; provider?: string } | null;
  thinkingLevel?: number | null;
  steeringMode?: string;
  followUpMode?: string;
  autoCompactionEnabled?: boolean;
  [k: string]: unknown;
}
/** get_session_stats 响应：token 用量与花费 */
export interface GetSessionStatsResult {
  /** 上下文用量（2026-11-05）：pi 原生 ContextUsage（extensions/types.d.ts:216）——tokens
   *  在压缩后首个 LLM 响应之前为 null，percent 同源派生，contextWindow 是模型窗口。
   *  上下文用量弹层的总量真值就取这三个字段，别处不要再自算一套 */
  contextUsage?: { tokens?: number | null; contextWindow?: number; percent?: number | null } | null;
  cost?: number;
  [k: string]: unknown;
}

/* ══════════════ pi RPC 事件 → 宿主 ══════════════ */

/** message_update 携带的助手消息增量事件 */
export interface AssistantMessageEvent {
  type: string;
  delta?: string;
  contentIndex?: number;
  id?: string;
  toolName?: string;
}

export interface PiAgentStartEvent {
  type: "agent_start";
}
export interface PiMessageStartEvent {
  type: "message_start";
  message?: { role: string };
}
/** 消息终结（工单24）：pi 在 finalized 消息入 state 之后才发（agent-session.js:454 注释）——
 *  此刻起该消息完整且不再变，piCore 用它清在途标记（liveStreaming） */
export interface PiMessageEndEvent {
  type: "message_end";
  message?: { role: string };
}
export interface PiMessageUpdateEvent {
  type: "message_update";
  assistantMessageEvent?: AssistantMessageEvent;
  /** 全量在途消息（pi 源码验证：agent-session.js:501 _emit 携带 event.message，
   *  同一对象 in-place 更新）——续接重定基（刀5b liveSync）的真相源 */
  message?: { role: string; content?: unknown[] };
}
export interface PiToolExecutionStartEvent {
  type: "tool_execution_start";
  toolCallId: string;
  toolName: string;
  args?: unknown;
}
export interface PiToolExecutionEndEvent {
  type: "tool_execution_end";
  toolCallId: string;
  toolName: string;
  isError?: boolean;
  args?: unknown;
  result?: {
    content?: unknown;
    /** edit 工具的 EditToolDetails（pi 未保证非空，裁决 4 保守可选；write 恒 undefined） */
    details?: { patch?: string; diff?: string; firstChangedLine?: number } | null;
  };
}
/** 工具执行中的流式部分结果（pi extensions/types.d.ts:615）——subagent 监控的数据源 */
export interface PiToolExecutionUpdateEvent {
  type: "tool_execution_update";
  toolCallId: string;
  toolName: string;
  args?: unknown;
  /** subagent 扩展在 onUpdate 里上报 AgentToolResult，进度在 .details.results（保守可选） */
  partialResult?: { details?: unknown } | null;
}
/** 异步子 agent 后台进度（A2+B：subagent 扩展 appendEntry("subagent-async")，不进 LLM 上下文的旁路） */
export interface PiEntryAppendedEvent {
  type: "entry_appended";
  entry?: { type?: string; customType?: string; data?: unknown } | null;
}
export interface PiModelSelectEvent {
  type: "model_select";
}
export interface PiThinkingLevelSelectEvent {
  type: "thinking_level_select";
}
export interface PiAutoRetryStartEvent {
  type: "auto_retry_start";
  attempt?: number;
  maxAttempts?: number;
  errorMessage?: unknown;
  error?: unknown;
}
export interface PiAutoRetryEndEvent {
  type: "auto_retry_end";
  success?: boolean;
  attempt?: number;
  finalError?: unknown;
}
export interface PiQueueUpdateEvent {
  type: "queue_update";
  steering?: unknown[];
  followUp?: unknown[];
}
export interface PiExtensionErrorEvent {
  type: "extension_error";
  event: string;
  error: unknown;
}
export interface PiAgentSettledEvent {
  type: "agent_settled";
}
/** 压缩开始（工单六）：手动压缩已有 compactDone 通知，start 事件本单不消费 */
export interface PiCompactionStartEvent {
  type: "compaction_start";
  reason?: "manual" | "threshold" | "overflow";
}
/** 压缩结束：threshold/overflow=自动压缩（显性化横幅）；result 是 pi CompactionResult，
 *  形状未逐字段验证，保守 unknown（裁决 4） */
export interface PiCompactionEndEvent {
  type: "compaction_end";
  reason?: "manual" | "threshold" | "overflow";
  result?: unknown;
  aborted?: boolean;
  willRetry?: boolean;
  errorMessage?: unknown;
}
/** 未识别事件：仅透传可能的错误信息（panel.ts onPiEvent default 分支，用显式断言取值）。
 *  不并入 PiEvent 联合——type: string 会毒化判别联合的字面量收窄 */
export interface PiUnknownEvent {
  type: string;
  error?: unknown;
  errorMessage?: unknown;
  reason?: unknown;
  [k: string]: unknown;
}

export type PiEvent =
  | PiAgentStartEvent
  | PiMessageStartEvent
  | PiMessageUpdateEvent
  | PiMessageEndEvent
  | PiToolExecutionStartEvent
  | PiToolExecutionUpdateEvent
  | PiEntryAppendedEvent
  | PiToolExecutionEndEvent
  | PiModelSelectEvent
  | PiThinkingLevelSelectEvent
  | PiAutoRetryStartEvent
  | PiAutoRetryEndEvent
  | PiQueueUpdateEvent
  | PiExtensionErrorEvent
  | PiAgentSettledEvent
  | PiCompactionStartEvent
  | PiCompactionEndEvent;

/** 子 agent 台账行（跨会话/跨重启全局列表，2026-10-30 段 3 刀 1）：wire 形状定义在
 *  protocol（webview 共享编译无 node 类型，别 import 读盘模块）；数据源是 harness
 *  runsLedger 的 runs/<handle>.json（状态唯一真值，形状与 RunRecord 对齐），piCore
 *  经 core/subagentLedger.ts 读盘转发，webview 只展示。与浮窗直播（subagentUpdate）
 *  双源并存：直播带活动流，台账管历史/死因/全局可见。 */
export interface SubagentLedgerRow {
  handle: string;
  agent: string;
  task: string;
  status: "running" | "completed" | "failed" | "killed" | "orphaned";
  deathReason?: string;
  startedAt: number;
  endedAt?: number;
  model?: string;
  /** 子会话落盘目录（subagents/<handle>/）——展开回看/接管的入口 */
  sessionDir?: string;
  /** 派单方会话文件（2026-11-02）：左侧列表把子会话挂在对应主会话下面用它，
   *  缺省 = v6 之前的老记录（落到「未归属」堆） */
  parentSession?: string;
  /** 回传主会话是否已发（false = 「回传未达」，对账补送的依据） */
  reported?: boolean;
  /** 子进程此刻是否还活（2026-11-18 失联判定改 pid）：宿主读台账时做一次 process.kill(pid,0)
   *  探活，**只在 status==="running" 的行上有值**——false 表示子进程已经死了、台账还没来得及
   *  收尸（宿主崩溃/回传断链），面板立即按终态画，不再等 SUB_STALE_MS 的 30 分钟。
   *  缺省（老台账没 pid / 非 running 行）= 探活结论无效，按原状态 + 时间兜底。 */
  procAlive?: boolean;
}

export interface SubagentLedgerMsg {
  type: "subagentLedger";
  rows: SubagentLedgerRow[];
}

/** 台账行「展开回看」（2026-10-30 段 3 刀 3）：webview 传子会话目录，宿主解析出里面的
 *  jsonl 走 openSession 打开（pi 原生渲染，不自绘转录）。running/orphaned 行禁点
 *（写者只有子进程，运行中禁接管写——需求文档 P0-2 双写者红线）。 */
export interface WvSubagentOpenSessionMsg {
  type: "subagentOpenSession";
  sessionDir: string;
}
/** 概览行点开子会话（2026-11-02 用户拍板「列表点一下应该在会话页面打开，不该停在浮窗下钻」）：
 *  webview 只知句柄，目录由宿主拼 <agentDir>/sessions/subagents/<handle>——agentDir 是宿主
 *  能力，webview 拿不到也不该拿 */
export interface WvSubagentOpenHandleMsg {
  type: "subagentOpenHandle";
  handle: string;
}
/** 无句柄存量行的回看口（2026-11-02）：v6 之前的同步单没独立目录指针，按显示名
 *  （「职务 · 代号：任务」）回找 session_info.name 前缀命中的文件，再开页签 */
export interface WvSubagentOpenLabelMsg {
  type: "subagentOpenLabel";
  label: string;
}

/** 工单43：扩展注入的 custom 消息**实时**上屏（`role:"custom"`，判定口径见
 *  domain/customMessage.ts——display 为真、非 subagent 专属通道、有文本）。
 *  历史/重绘路径不走这里：同一条消息在 RenderMsg / UiStateMsg 的 SessionMessage 里
 *  带 `role:"custom"` 出现，renderAll 整树重建后由快照接管（不重复）。
 *  本帧只解决「本轮立刻可见」——此前 message_start 只认 user/assistant，
 *  注入消息要等下一次整树重绘才可能露面的问题。 */
export interface CustomNoteMsg {
  type: "customNote";
  /** 注入方标识（memory-pointer / 别的扩展自定义类型），webview 作角标 + title */
  customType: string;
  /** 纯文本正文（content 里的 text 项拼起来，图片项不画） */
  text: string;
  /** pi 的 message.timestamp（ms）；缺省 = 老数据没带，webview 不显示时间 */
  timestamp?: number;
}

/** 工单44 刀B：压缩前历史（重开已压缩会话、且快路径没把那段画进 DOM 时的**按需补齐**）。
 *
 *  为什么是独立消息而不是往 render/uiState 里塞字段：`render.messages` / `uiState.messages`
 *  是「活上下文投影」（pi 的 session.messages，以 firstKeptEntryId 为界过滤过），语义不许改；
 *  折叠区是纯展示补偿，**不进** LLM 上下文、不进 token/花费统计、不参与还原守卫。
 *  两份数据分开走，边界才不会被后来的「顺手优化」糊掉。
 *
 *  载荷约定：messages 是 firstKeptEntryId **之前**的历史（文件顺序 = 时间顺序），
 *  与消息区绝不重叠；webview 侧还会用时间戳锚点再截一次（domain/preCompaction.ts）。
 *  omitted > 0 表示更早的条数因上限没读进来（折叠区脚注显示）。 */
export interface PreCompactMsg {
  type: "preCompact";
  messages: SessionMessage[];
  /** 因上限被省略的更早条数（0 = 一条没省） */
  omitted: number;
  /** 会话文件（返修 2026-11-24 追加的归属绑定）：webview 用它证明这份折叠区属于哪个会话。
   *  缺省 = 老宿主不带，前端退化为「prev→next 链条锚点」判定（宁缺不错）。
   *  取值与 `uiState.sessionFile` 同源（piCore.currentSessionFile）。 */
  sessionFile?: string;
  /** 不建折叠区的原因码（有值时 messages 必为空）：
   *  `budget` = 前缀超过 30MB 扫描上限（domain/jsonlPrefix.ts 的 MAX_SCAN_BYTES）。
   *  webview 据它在消息流顶部给一行可见说明（P2-1：不许静默消失）。 */
  skip?: "budget";
}

/** 工单45：`getImage` 的回包（宿主读盘 → data URI）。
 *  失败（不在白名单 / >4MB / 读盘炸弹）只回 `ok:false`，**不解释原因**：白名单是安全边界，
 *  把「为什么拒」回给 webview 等于给探测者一份地图；webview 侧降级成胶囊即可。 */
export interface ImageDataMsg {
  type: "imageData";
  /** 原样带回请求号（认领在途请求） */
  reqId: string;
  /** 请求的路径（webview 按 path 入缓存，同一路径后续重绘直接复用） */
  path: string;
  /** `data:<mime>;base64,...`；失败时缺省 */
  dataUri?: string;
  /** 取图失败（白名单拒 / 超 4MB / 读失败） */
  ok?: boolean;
}
