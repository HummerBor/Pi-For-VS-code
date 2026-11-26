# BUILDER.md — 工作记录与请示（pi 维护，总监/后任必读）

> AGENTS.md 只写职责；本文件是**活动工作记录**：开工必读、待实测尾巴、技术债、待决请示、直令留痕。
> 已完结的施工回报 / 交接 / 活动记录全部在 [归档.md](归档.md)：第九节（工单存档）+ **第十节
> （2026-10-22 BUILDER 瘦身整体迁入：2026-09-15~10-22 的各刀、交接、工单回报，原文原貌）**。
> 复盘历史去归档.md，本文件只留未完结项；✅活 14 的直令/施工留痕仍写本文件，验收完结后随下次瘦身迁归档。
> 随台账入库（与 DIRECTOR.md 同，94ff28d 起）。
>
> 最后更新：2026-10-22 整体瘦身——用户拍板「待用户实测都测试通过了，都可以归档了」，
> 活动记录原 L9–L1637（1612 行）迁 归档.md 十，本文件 1637 行 → 百行内；当前无未完结施工项。
> 2026-11-25 追加：工单45（图片附件改落临时文件 + 按路径取图）施工回报见文末，**待总监验收**。

# 开工必读（摘自交接 6/7「关键证据」，全文在归档.md 十 10.1）

- **回归面（每刀固定）**：`npm run compile` + `test:detail / test:subagent / test:revert /
  test:migration / test:linkify`；webview 改动另过 `scripts/test/smoke-boot.mjs` 与
  `scripts/probe/probe-live-merge.mjs`（变更前后输出逐字节 diff）+ **用户实测通过才下一刀**
  （版本号只增不复用，同号覆盖事故不重演）。
- **诊断日志** `~/.pi/agent/pi-chat-debug.log`：三埋点 in/out/boot（`in … core=` /
  `out … [DROP no-view|FAIL]` / `boot start|done|FAIL tab=`，另有 `gate drop: window=…`）。
  判读口诀：**in 有痕 out 无痕 = 断在核心后；in 无痕 = 断 webview/路由**。
  msgBrief 摘要口径：字符串头 60 字+长度、数组条数、嵌套对象键名。
- **state.vscdb 读取**：`%APPDATA%\Code\User\globalStorage\state.vscdb{,-wal,-shm}`
  **三件一起复制**（缺 -wal/-shm，sqlite 读出空库——踩过两次），python sqlite3 读 ItemTable /
  HummerBor.pi-for-vscode（值为 JSON 包 piChat.* 键）。
- **会话文件语义**：文件名=创建时刻 **UTC**（显示一律经 Date 转本地，裸读差 8 小时）；
  内容**首条消息才落盘**；**文件在 ⇔ 有内容**（pi -r 同口径）。
- **探针**：`scripts/probe/probe-boot-timing.mjs`（加载层，判读 `[boot] bench/…`、
  `boot phase=`、`boot done total=`）；`scripts/probe-list-timing.mjs`（列表首批/全量分段计时，
  PI_ROOT 可切包——**量 pi 行为必须拿运行时那个版本量**，devDep 旧版曾致误判）。
- **复盘入口**：归档.md 9.8（关键决策与教训）、直令施工账（bindViewEvents、渲染点计数对账
  两类「编译器不报」事故）、十（本次迁入的全部活动记录）。

## 一、待实测尾巴（合并清单，全部实测通过才可全结）

- **（空）**：2026-09-14 清账（工单六/七/十一/十三含二刀重做/九/十四/附件路径全部结单）之后的
  实测尾巴，已由用户 2026-10-22 拍板全部销账（「待用户实测 都测试通过了 都可以归档了」）——
  10-19~10-22 各刀（列表接管中间区 / 列表点击交互 / 刀6 B webview 列表 / CC 布局 /
  双开守卫 / 列表 22~30s 渐进消费）的活动记录见 归档.md 十。

## 二、技术债（未排期；已排队项在 归档.md「八、后续排队」，不在此重复立账）

**在册（活；自 2026-10-22 迁出段摘出的挂账）**

1. sv* 上行消息（svOpen/svDelete/svNew/svRefresh）未进 protocol.ts（刀6B 遗留）；
   双 webview 协议是否归主 protocol 待总监定口径
2. 会话列表只列当前项目——「浏览全部项目会话」入口在编辑器实例侧已失（10-20 挂账 ⓐ），
   若要保留该能力需挂进列表齿轮菜单
3. 认领/闸逻辑（claimSession/isSessionHeld）无零依赖用例覆盖（宿主胶水需 vscode，
   panel-load 桩缺 TreeItem）——再出双开事故先补桩再上用例（10-22 双开守卫挂账）
4. sessions.js 打包 i18n 字典 37KB、两 bundle 各一份运行时（抠体积时抽共享 chunk；刀6B 挂账）
5. 环境差跳蚤（启动慢残债1）：①③背后共用的间歇性多秒等待未归案，现藏后台预热、共享后只付一次；
   触发判据=启动秒表再现 >5s 即回挖（下钻 SettingsManager/ModelConfig.load 共用 IO）
6. 「启动中发消息被挡」未复测（启动慢残债2；U 刀后启动仅 2s，可能已自然消失）——复发归案 UI/路由守卫
7. G 闸门观察项：debug log 再现 `gate drop types=[render]` 或视图空白复发 → 立即切闸门时序刀
   （开闸移到两跳 await 后）；msgBrief 嵌套标量显值一并排（取证教训）
8. devDep pi 0.85.1 vs 运行时 1.3.0 版本错位（类型参考面落后两个大版本），建议升 devDep（列表定案挂账）
9. 副栏 webview 内部页签栏与编辑器标签两套并行入口，是否退役待产品定夺（CC 布局「未动」）
10. i18n `smClose` 死键、style.css `.submon` 死样式段（子 agent 内联卡片退役残留，顺手清）

**已销（2026-10-22 清账，留证防翻案）**

- ~~renderAll queuebar 重建死循环（工单十六发现、待裁决）~~ → 工单十八补刀3 已修（先清再建幂等；
  现码 main.ts:1059/1498 循环体是 addQueuedDom 不回推，回推只在 addQueued 且不入该循环）
- ~~.vscodeignore 核查收录完整性（0.0.81 事故，test*.txt 清理随 0.0.87 攒包）~~ → 已清理；
  媒体白名单 10-20 改 `media/**` 逐个放行（vsce ls 实测恰 3 个，白名单口径入 AGENTS）
- ~~会话列表「Loading sessions」全量读慢~~ → 22~30s 定案（归档 十 10.2）：全量读是 pi 原生成本
  （305MB 全文解析、零缓存、每次重扫），用户口径「不需要比 pi -r 快」，**别再自研浅读**

## 三、待总监回复的请示（当前无待决，全部裁决完毕；历史存档见 归档.md 9.9）

## 四、给总监的提醒

- ship 由用户手动发：施工/打包会话**别再跑 ship/bump 脚本**（2026-10-20 用户拍板，原话见归档 十 10.1 刀6 B 挂账）
- 发版若 publish 撞 ECONNRESET：`HTTPS_PROXY=http://127.0.0.1:10801 npx @vscode/vsce publish`
  （0.1.0 发版教训，归档「七」账目）


## 五、工单33 让位交接（2026-10-30 直令留痕 ✅活14）

**背景**：用户发「开工」接手工单33 新增段（交接-工单33-runPrompt.md 口径），开工 25 分钟内
发现**并行会话同场施工**（文件 mtime 16:20-16:23 实时写盘 + ddbaad5/9b9693f/039ee7b 连提交，
撞车面=同一批文件），用户拍板「你让位吧先」——本会话停手，剩余段归并行会话。全程按裁决 9
逐 hunk 归属暂存，零互扫（对方提交排除了我的 hunks，我提交只带自己的 2 个文件）。

**已入库（本会话唯一一刀。⚠️ 刀号勿混：本刀「刀1=工具策略」与并行会话「刀1=授权层」
是两套编号）**：
- `5006bb2` 工具策略透传：piClient.ts 加 `ToolPolicy`/`toolPolicyFields()`（纯函数）/
  `setToolPolicy()`，init 的 createAgentSessionFromServices 展开 tools/excludeTools/noTools
  ——runPrompt tools/noTools 的落点（契约 §六能力裁剪硬防线）。
- 验证凭据：compile 全绿；`scripts/probe/tools-probe.mjs` 12/12（白名单裁剪
  active=[read,grep,ls] / noTools:"all" 全关 / createReadOnlyTools=[read,grep,find,ls]，
  四工具全不在 bash/write/edit/powerShell）；全套回归 detail 27/27、subagent 46、
  migration、linkify 22、errclass、html 全过；test:revert 预存红（diff 包被 npm 提升到
  顶层，用例 require pi 树内嵌套路径失效——工单32 已挂账，与本刀无关）。

**交接注记（摸底到函数级，接任直接用勿重查；行号按 a28746a 基线，piCore/panel 未再动）**：
1. settle 桥先例：piCore.ts `onRunStart/onRunSettled` 字段（:229-230）、panel.ts ensureCore
   赋值（:282-283）；`agent_settled` 分支 piCore.ts:2152——注意 onRunSettled 仅
   runChangedFiles 非空调用，新 `onRunEnd` 须**无条件**触发并带 error 归因
   （default 错误分支收 error/errorMessage/reason 记入 runError，agent_start 清空）。
2. adopt 不新建 core（单写者铁律）：piCore 构造器 `this.rawPost = post` + 闸门包装
   `this.post`（:254-259）——加 `setPost` 换 rawPost 即重绑（panel.ts:275 构造闭包是现役
   post 桥）；panel 三处对齐：openOrFocusSession(:293)、findHolder(:315)、
   buildCaps.isSessionHeld(:368)；webviewReady 的 pendingSessionFile 分支（:598-631）
   采纳路径**绝不能 switchSession**——那就是双写者（上周事故本源）。
3. 无头 core 记忆劫持坑：refreshState 的 `setSessionForWs`（piCore.ts:1712 附近）按工作区
   写「上次会话」记忆——无头 core 必须跳过，否则 t1 恢复链会盯上无头会话文件，而
   isSessionHeld 看不到无头持有（headlessRuns 不在 panel.cores）→ 双写；tabKey 别留默认
   "t1"（applyModelMemory 按 tabKey 读记忆会串台），建议 `headless:<name>`，adopt 时改
   tabId 并置 headless=false。
4. 命名/复用：`piClient.setSessionName` 已有（→ session.setSessionName）；名字→文件解析
   走会话列表 SessionInfo.name；switchSession 同目标短路返回 {cancelled:false}——比对只
   能比 session.sessionFile，不能比 boot 的 openPath（piClient.switchSession 注释的坑）。
   创建新会话走 SessionManager.create（freshTab 语义同款），复用走 openPath→open 直挂。
5. SDK 证据（勿重查）：tools/excludeTools/noTools 在 agent-session-services.d.ts:53-55；
   断言用 `session.getActiveToolNames()`；createReadOnlyTools(cwd)=[read,grep,find,ls]。
   runPrompt 返回形状以**契约 v2.1** 为准（增 model/onEvent、返回 text——039ee7b 裁决回写）。
6. 探针姿势（scripts/probe/，follow-probe 假对象裸跑风）：
   `PiCore.prototype.onPiEvent.call(fake, {type:"agent_settled"})` 打 settle 桥；
   假 core 工厂打 runPrompt 三态（settle resolve / busy 拒收 / timeout 自动 abort）；
   授权探针打 clientAuth 的 deps 注入面（未注册/令牌错拒收零副作用、重调不静默重发、
   过期续权）。
7. 不变式四条（错一条翻车）：单写者 adopt 不新建 / settle 桥 / 同名拒收 / 会话落盘审计
   红线（--no-session 焊死在 piClient）。验证 gate：compile 全绿 + 全套 test:* 回归 +
   三探针 + 拆除零残留 grep。

## 六、待签发需求（用户直令留痕，等总监立单）

### 需求：气泡级「↺ 回到这里」按钮（2026-11-04 用户原话「在上下文把这段删除」）

- **诉求**：误发/聊茬的消息希望能从上下文里去掉。用户提出「做一个在上下文把这段删除的按钮」。
- **结论（先查 pi 原生 → 不做自研删除）**：不做「删中间一条」，做「从这条分叉」。
  `vendor/pi/dist/bundle` 实查：只有 `runtime.fork(entryId)`，**没有** deleteEntry /
  removeEntry / truncateAfter / rewindTo / editMessage。会话是 append-only 树（entry 带
  parent 链），中间删一条会断开 tool_call ↔ tool_result 配对、破坏回放与审计红线
  （AGENTS.md「会话必须落盘」）。pi 原生 fork 的语义正好是「这点之后从活跃链上丢弃」，
  旧分支仍留在 jsonl 里可审计。
- **现状已通**：`panel.forkToMessage()` = `getForkMessages()` → `client.fork(entryId)` →
  `render` 重绘 + notice 提示；入口只有命令面板 `pi: 从历史消息分叉 (fork)…` / `/fork`
  外加一个 QuickPick。本需求 = 把入口搬到气泡上。
- **实现要点（待施工时核对）**：
  1. webview：user 气泡 hover 出「↺ 回到这里」，确认文案必须写清「将丢弃该条之后的 N 条」；
  2. 气泡→entryId 映射：`getUserMessagesForForking()` 返回顺序与渲染的 user 气泡同序，
     渲染时把 index 存进 dataset，回宿主取同列表 entryId 并比文本防错位；
  3. 新协议 `forkTo{ index }` 三处同步（发送方 / 接收方 / protocol.ts）；
  4. 复用 `panel.forkToMessage()` 的既有链路，仅去掉 QuickPick 分支。
- **注**：DIRECTOR.md 当前是只读（r--r--r--，工单区归总监），故本需求记在此处，待总监立单/裁决。

## 变更页（2026-11-05 用户拍板 A 方案：截图那种「左清单 + 右并排 diff」）

- **来源**：用户贴了别的产品的「变更」页截图（左文件清单每行 `+N -M`、顶部合计相加，右侧并排逐行红绿），
  问「这种也相加」→ 选 A = 面板内自建变更页。原「查看改动」只是 改动条 → QuickPick → VS Code 原生 diff。
- **壳原则三处查**：① pi 公开 API `dist/index.d.ts:25` 导出 `generateUnifiedPatch`（hunk 直接复用，不自写
  Myers）；② pi TUI 的 `renderDiff` 是 ANSI 终端组件，webview 用不上（只作语义参照）；③ 无现成 diff 面板扩展，
  面板内自绘属壳的合理自研（VS Code 原生 diff 是编辑器，不是面板）。
- **落地面**：
  - 宿主 `src/vscode/changes.ts` 新增 `openPage/buildPage/fileDiff`：逐文件产出 **hunk-only** diff
    （tracked 走 `git diff HEAD -- rel`，其余走 patch 逆向 + pi `generateUnifiedPatch`；pi 不可用退化为
    「整文件替换」单 hunk）+ `+N/-M` 与合计，按页签缓存、清单/还原一变作废。二进制/无基线/已删除给 `note`
    文案，不硬猜（还原守卫的 `prerunContent` 与原生 diff 提供者共用一处，两路逆向行为永不分裂）。
  - 协议两消息（`changesPageOpen` / `changesPage`）+ piCore 的 `ui.openChangesPage` 委托，三处同步。
  - webview：`#chgpage` 页级覆盖层（随 session-view 克隆 = per-tab）、左清单 + 顶部合计、右并排渲染；
    行配对/行号抽成纯逻辑叶 `src/domain/diffView.ts`（`parseUnifiedDiff`，零 import）。改动条主按钮进变更页，
    次按钮「清单」保留原 QuickPick（还原/原生 diff 的入口没丢）。
- **验证**：`npm run compile` 绿；新增 `test:diffview`（7 例）与 `test:changespage`（7 例，桩 vscode + 临时
  git 仓库真跑：tracked/未跟踪 patch/汇总/二进制/已删除/缓存六路）；存量 8 支回归全绿（含此前预存红的
  `test:revert`）；无头 Chrome 截图 `scripts/probe/make-changes-preview.mjs` 生成 dist/webview/preview-chgpage.html
  实测三态（并排对齐/切换文件/note 占位）。
- **滚动模型（2026-11-05 用户实测两追刀）**：① 省略号裁断把行尾吃掉 → 先改成单一滚动层 + `--chg-col`
  撑宽两列；② 用户随后指出「vsc 有两个横向滚动条，一个动另一个也跟着动」→ **推倒重来对齐 VS Code 原版**：
  左右各一格（`.chg-pane`）各自 `overflow:auto`、各有一条自己的横滚条，长行只撑开自己那格，另一侧不会
  跑出屏幕；两格 `scrollTop/scrollLeft` 双向同步（scroll 监听，赋值同值不重触发）。hunk 头两格各画一份
  以保等高，行高等高靠同一 line-height + 单行 pre。`--chg-col` 那套随之删除（不留双机制）。
  已知轻微不对称：一侧没有可滚内容时 sync 会把它夹在 0（VS Code 同款行为，实测无回弹）。
- **左清单可拖（2026-11-05 用户「这块不能拉动吗」）**：`#chg-split` 4px 拖拽条，夹在 140px ~
  (页宽-160px)；mousemove/mouseup 只在拖动期间挂 document，松手即摘（常驻会随页签视图泄漏）。
  宽度只存内联 style（不落盘，重载回默认 236px）。
- **刀4（2026-11-05 用户口径「两种效果其实都不错」→ 两种都留）**：变更页文件标题栏加「在 VS Code 中对比」
  与「还原此文件」两个按钮——**复用**原 QuickPick 链路（`openChangesDiff` / `revertFile`，含模态二次确认与
  全部还原守卫），资格（`canDiff`/`canRevert`）由宿主按裁决 11 算好下发，webview 不自己判；「清单」按钮
  **保留**（用户要留老路径），三层并存：页内扫全量 → 页内按钮细看/还原 → QuickPick 老入口。
  用例追加 3 条（资格下发、还原落盘+清单重生、无资格拒收不动盘），`test:changespage` 10/10。
- **未做（记债）**：不做行内词级高亮（pi 的 renderDiff 有，逐词 diff 值不值另议）；Bar 上
  「查看改动 / 清单」两按钮在窄面板可能挤（未实测）；清单宽度不持久化（刷新回默认 236px）。
- **待用户实测**：真实面板里开一轮改动 → 改动条「查看改动」→ 核对计数/并排色块/中文路径。

## 上下文用量弹层·用量与花费（2026-11-05 用户三轮纠偏后定稿：**pi 算的，壳只搬**）

- **踩过的两个坑（记档防复蹈）**
  1. 第一版从 `getMessages()` 累加 usage → 压缩后旧消息被摘要顶掉、`usage` 类型条目压根不在
     messages 里、toolResult 的 usage 也漏 → 会话一压缩账就少一截（用户当场看出「瞎算」）。
  2. 第二版按模型价目表重算分项并「归一」到总额 → 壳在自己造钱，必然与 pi 分叉（用户否掉）。
- **定稿口径**（用户原话「能复用就复用呗，为啥要自己搞一套」）
  - 合计金额 = `getSessionStats().cost` —— pi 遍历**全部 session entries**（message / usage /
    compaction / branch_summary / toolResult 五类）累加的 usage.cost.total，**就是页脚那个 $**。
  - 四类 token = `getSessionStats().tokens`（input 非缓存 / cacheRead / cacheWrite / output）。
  - 分项金额 = pi 逐条 `usage.cost.{input,output,cacheRead,cacheWrite}` 的累加（piClient.getUsageDetail：
    与 getSessionStats 同一批 entries、同一份 pi 结果，pi 只是没把它汇总成分类；壳只做加法）。
  - 壳唯二的动作：**货币换算**（× 汇率）与空值兜底。不定价、不归一、不缩放。
  - 缺省语义：`priced=false`（pi 没算出钱/免费模型）→ 只显 token；`splitKnown=false`（分项全零）
    → 隐藏分项金额。
- **货币（用户：国内用 DeepSeek，账单是元）**：默认 `cny`，按**用户可改汇率**折算（`piChat.usdCnyRate`，
  默认 7.2），弹层右上明写「按 1 USD = 7.2 CNY 折算」；设置菜单新增「花费显示货币 / USD→CNY 汇率」两项，
  改完即时重发弹层数据（`piCore.pushContextDetail`）。pi 目录价是 USD（docs/models-configuration.md 明写），
  换算只是显示层，不改 pi 的数。
- **pi 数字偏小的可能原因（不改壳）**：pi 的模型目录价可能落后于服务商现行价（尤其国内 provider）。
  我们照搬 pi 的数；发现对不上账单应报 pi / 改 pi 的 models 配置，壳不擅自修正。
- **价目自检（2026-11-05 用户「不应该只是改一个 ds，启动插件后可以自动查一次」）**：piClient
  `getModelPricing()` 读 pi 的 `model.cost`（目录价 + 用户在 pi 配置里的覆盖，USD/百万 token，零网络）；
  piCore 在 **boot done 之后**与 **model_select** 各查一次（`refreshModelPricing`），结果写诊断日志
  `price: <provider>/<id> input=… cacheRead=… cacheWrite=… output=… USD/M (pi catalog)`，并随 ctxDetail
  下发，弹层底部常驻一行「pi 价目 · <模型>: 输入 … · 缓存命中 … · 输出 …」（按弹层货币换算）——
  对账锚点：pi 算的钱对不对，先看它用的是哪套价。
- **联网那一半（2026-11-05 用户「加」）**：不抓 provider 价目页（改版即崩、代理/离线报错），改走
  **pi 自己的目录刷新**——`pi update --models`（docs/models.md:15 官方入口，远端 pi.dev 目录）。
  `piSetup.refreshModelCatalog()`：真 node + 内置 cli 跑一次（无 node 退 PATH pi），90s 超时，回报输出；
  设置菜单新增「检查模型价目更新（联网，走 pi 的 pi.dev 目录）」，**只在用户点它时联网**，不静默。
  实测：`node vendor/pi/dist/bundle/cli.js update --models` → `Model catalogs refreshed`（exit 0）。
  边界：进程内 runtime 是启动时载入的目录，**不会热重读**——文案明说「新价从下个会话/重载起生效，
  当前会话仍按旧目录价算」，不假装立刻生效（试过在 panel 里比对 before/after，结果是永远相等 = 死路径，已删）。
- **实时性（2026-11-05 用户：「这个百分比不是实时的，pi 本身好像是实时的」）**：根因是弹层只靠 `state`
  帧刷新，而 state 只在轮次边界发（refreshState 挂在 agent_settled / model_select），流式期间数字冻住。
  修法：弹层开着时 webview 每 1s 发一次 `ctxQuery{light:true}` 心跳；宿主 light 分支只重算
  总量/花费/阈值（getSessionStats + usage entries 遍历，都便宜），分类明细复用上次 `bd` 按新总量缩放
  ——跳过 `getMessages()` 的整树 JSON 克隆（大会话每秒一次会卡）。心跳随弹层关闭/视图 dispose 停；
  换会话与 compaction_end 会作废 `ctxBreakCache`（消息树变了，旧估算不作数）。
  验证：无头探针数消息流（#ctx-tick → ctxQuery=3 light=2，1s 节奏正确）。
- **验证**：`test:usage` 9 例（透传不重算、分项和≠总额也照原样、汇率换算与兜底、priced/splitKnown、
  脏数据），全套 12 支回归绿；无头截图核对（`make-changes-preview.mjs#ctx`，分项和 == 合计）。


- **背景**：弹层原有的「分类百分比」（系统提示词/工具定义/对话消息…）是**积分式**读法，答不了
  「这次花了多少钱、缓存省了多少」；用户口径「现在这种比较适合积分统计方式，不适合我们这种 api 的」。
- **数据面零自研定价**：pi 每条 assistant 消息的 `usage` 已带四类 token（`input` 非缓存 /
  `cacheRead` / `cacheWrite` / `output`）**和 pi 按模型价目表算好的分项成本**
  （`usage.cost.{input,cacheRead,cacheWrite,output,total}`，供应商回传实付时 `totalFromProvider=true`）。
  新增纯函数叶 `src/domain/usageTotals.ts`（`sumUsage`，零 import）：只做加法，总额优先取
  `cost.total`（实付）而非分项和——两者相加就是重复计费。
- **落地**：`CtxDetailMsg.usage`（protocol 新字段）+ piCore 复用它已经取到的消息 → `sumUsage`；
  webview 弹层在分类图例下方新增「用量与花费」：缓存命中 / 缓存写入 / 非缓存输入 / 输出
  （token + 金额），末行合计 + 「估算/实付」标；无价目模型只显 token（不显假 $0）。
- **验证**：`test:usage` 8 例（累加、total 优先不重复、分项兜底、totalTokens 兜底、实付标记、
  脏数据、无价目）；全套 12 支回归绿；无头截图核对排版（`make-changes-preview.mjs#ctx`）。
- **思考项（等用户拍板）**：分类百分比要不要降级/去掉——现在两段并列，若用户只要花费视角，
  可把分类折进「对话消息」明细或做成折叠。

## 技能调用规则注入·切掉「全盘搜 SKILL.md」（2026-11-12 用户拍板：不修上游，只管装本插件的人）

- **现象**：装了 `superpowers` 包的会话，agent 每个新会话 / 每次上下文压缩后都先去 `find` /
  `grep` 全盘搜 SKILL.md，卡在 bash 上不干活（面板显示「已中断当前任务」）。用户原话：
  「superpowers 这垃圾玩意在哪个 agent 都会掉」/「就管使用这个插件的，把我们的完善好吧」。
- **根因（实测，不是措辞问题）**——两条叠加：
  1. `~/.pi/agent/git/github.com/obra/superpowers/.pi/extensions/superpowers.ts` 在
     `session_start` / `session_compact` 往消息最前面**伪造一条 user 消息**（using-superpowers 全文），
     要求「任何回复、任何行动（含澄清问题、翻代码）之前必须先调技能，1% 可能适用也必须调」，
     还配 Red Flags 表封杀「我先干活」；`agent_end` 才关闭 → 每轮新会话重置，所以「不止一次」。
  2. 它 **14/14** 个技能的 frontmatter 全标了 `disable-model-invocation: true`，而 pi 的
     `formatSkillsForPrompt` 会用该字段过滤 → 系统提示 `<available_skills>` 里一条 superpowers
     技能都没有（实测 `getSkills()` 15 条 → 提示里只剩 1 条项目技能）。模型既被要求必须调技能、
     又看不到技能名和路径，唯一出路就是扫盘。Claude Code 有 `Skill` 工具兜底，搬到 pi 就露馅。
- **修法（插件层，对所有用户生效）**：pi 原生宿主钩子 `resourceLoaderOptions.appendSystemPromptOverride`
  （与既有 `extensionFactories` 同一处口子，SDK 给宿主用，pi 内核零改动、superpowers 包零改动 ——
  它更新也不会冲掉）。新文件 `src/pi/skillInvocationRules.ts` 放规则文本 + 完整根因注释
  （含「别改回去的理由」）；`piClient.createServices` 里 `appendSystemPromptOverride: (base) => [...base, SKILL_INVOCATION_RULES]`。
  规则要点：只能人工触发的技能不在清单里是正常的 / 禁止 find·grep 全盘搜 SKILL.md / 清单里有的直接
  read `<location>` / 技能失败就跳过继续干活 / 用户说「直接干活」跳过一切技能前置流程 / **与任何
  「必须调用技能」「1% 可能就要调用」的注入冲突时以本节为准**。
- **为什么不只靠用户 AGENTS.md**：那只是我的个人补丁，别的装本插件的人没有。同理没删 superpowers
  的注入消息——它是别人的扩展，我们只压优先级（system 层 > 伪造的 user 消息）。
- **验证**：`npm run compile` 绿（typecheck:webview + tsc 零报错）；冒烟脚本用真实
  `DefaultResourceLoader` + 同名 override 确认 `appendSystemPrompt` 段数 1 且含规则全文；源头核对
  bundle 里 `this.appendSystemPrompt = this.appendSystemPromptOverride ? override(baseAppend) : baseAppend`
  链路，`appendSystemPrompt` 进 system prompt 的 `addendum` 段。
- **边界 / 未做**：只对**新会话**生效（已在跑的面板要重开）；若下一轮发现 system 层仍压不住
  （模型偶尔更听伪造的 user 消息），再加一道 `context` 事件钩子直接改写那条消息 —— 先观察，别一次上两层。
  用户机器的 `~/.pi/agent/AGENTS.md` 另加了「技能调用」三条做个人双保险（不进仓库）。

## 工单45 施工回报·图片附件改「落临时文件 + 正文路径」（2026-11-25，待总监验收）

- **改动面**：`composer.ts` 删图片专用分支与 `images[]` 组包（图片与文件同一三级兜底，发送只给路径）/
  `panel.pickLocalFiles` 图片不再读字节只给 `fsPath` / `piCore` prompt 不透传 `images`、新增 `getImage`
  （白名单：`os.tmpdir()` 下且 basename 以 `pi-attach-` 开头，>4MB 或读失败回 `ok:false`，缓存 30 FIFO）/
  `protocol` 追加 `WvGetImageMsg`+`ImageDataMsg`、三处 `images` 标 deprecated 不删 / 新 domain
  `attachDisplay.ts`（`isImageName`、`shortenName` 20 字规则）/ `messageList` 气泡三态渲染（`data-path`
  占位按路径取图、`@shortenName` 胶囊、老 `[图片N]`+`data-ix` 原样）/ 新 `test:attach` 22 例。
- **验证**：`npm run compile` 绿（typecheck:webview + vite×2 + tsc）；`test:attach` 22/22、
  `test:html` / `test:prefolddom` 52/0 / `test:changespage` 10 / `test:detail` 27/27 全绿；grep 守卫
  `pushImage|hasImg` 零命中、prompt 构造处无 `images:`；气泡链路假 DOM 探针 13/13（发送瞬间 `data-path`
  → getImage → `<img>`、同 path 只请求一次、长名缩写、老 base64 走 data-ix 不变）。详见
  `.pi/reports/REPORT-t45.md`（不入库）。
- **⚠️ 待总监裁定（产品级）**：上传菜单/资源管理器拖入的图片是工作区 fsPath，不在 `%TEMP%\pi-attach-*`
  白名单内 → 气泡里降级成 `@文件名` 胶囊、**无缩略图**（粘贴/OS 拖入走字节通道的图正常出缩略图）。
  最保守方案已选（白名单一字不动 + 优美降级），要补缩略图需新单（① pickLocalFiles 顺手落一份 tmp
  副本，代价=清理策略；② 白名单加宿主 vetted 集合，等于放宽安全边界）。
- **实现级自裁（已记录）**：protocol 追加最小必要字段 `attachPaths`（发送瞬间气泡要路径才能取图）；
  输入框胶囊 hover 图片不再出大图（无 base64），改显全路径；webview 侧 `imgCache` 加 30 FIFO 上限。
- **待真机**：工单验证 ①-⑤ 原样交用户（③ jsonl 里应是路径无 base64；④ 见上面⚠️）。

### 工单45 返修（2026-11-25，P1：上传菜单/资源管理器拖入的图片无缩略图）✅ 已修

- **改动面（只 4 个文件）**：`attachDisplay.ts` 新增 `isAllowedImagePath`（两道闸：扩展名必图 + tmp
  `pi-attach-*` 或宿主放行集命中；vetted 也要过扩展名） / `piCore` 加 `vettedAttachPaths`
  +`vouchAttachPaths`（resolve 后登记、200 FIFO），`attachUri`/`attachFile` 三处回发点登记，`getImage`
  改调纯函数（4MB/缓存/不解释拒因一字未动） / `panel.pickLocalFiles` 下发前登记 / `test:attach` 22→32 例。
- **验证**：compile 绿（EXIT=0）、`test:attach` 32/32、`test:html` OK、`test:changespage` 10 passed；
  白名单探针直 import 生产实现，15 例 ALLOW 5 / DENY 10（前缀陷阱、未 vetted、vetted 但 `.md`、`..`
  折到 tmp 外全部拒）。详见 `.pi/reports/REPORT-t45.md` 第九节。
- **⚠️ 新增遗留（需总监知悉）**：放行集只在内存、重启即空 → 重启后上传菜单选的图片仍降级成胶囊
  （粘贴/OS 拖入不受影响，落 tmp 走闸②(a)）；补法属新单，两条路都要拍板（会话加载时登记 user 消息里
  的图片路径 / 只放行「当前工作区根之下」的图片路径）。

### 工单45 返修2（2026-11-25，裁决：白名单增闸②(c)「工作区根之下」）✅ 已修

- **改动面（严格 3 个文件）**：`attachDisplay.isAllowedImagePath` 加第 4 参 `workspaceRoot?`，闸② 改
  「tmp `pi-attach-*` / vetted / 工作区根之下」三条并集（闸① 扩展名对三条一律不豁免；`underRoot` 比
  **带分隔符**的前缀，`proj2` 不算在 `proj` 内） / `piCore.getImage` 调用处传 `this.caps.getCwd()`
  （读盘/4MB/缓存一字未动） / `test:attach` 32→**42 例**（只增不减）+ 探针增工作区分支（23 例）。未动
  `panel.ts` / `messageList.ts` / `composer.ts` / `protocol.ts`。
- **验证**：`npm run compile` EXIT=0；`test:attach` 42/42、`test:html` OK、`test:changespage` 10 passed；
  探针 ALLOW 8 / DENY 15（`proj` vs `proj2` 陷阱、区内 `.md`、区外图、`workspaceRoot` 空串=旧行为全部钉死）。
- **真机项②改判**：重开会话仍出缩略图——粘贴/OS 拖入 + **上传菜单选的工作区内图片**两类成立。
- **残留（可接受，无需拍板，写明即可）**：**工作区之外**的图片（如桌面截图经上传菜单选的）在重启后仍
  只有胶囊，当次会话内正常。详见 `.pi/reports/REPORT-t45.md` 第十节。

### 工单45 返修3（插队气泡丢缩略图）✅ 已修 — `7ccc595`

- **改动面（3 个文件，只增不改）**：`protocol.ts` 给 `QueuedAddMsg`/`QueuedDeliveredMsg` 增可选
  `attachNames`/`attachPaths`；`piCore.ts` 的 `queued` 记录入队时快照这两字段，三处 `queuedDelivered`
  post（历史转正 / 队列变短转正 / 取回收口）与 `queuedAdd` post 从记录透传；`sessionView.ts`
  `queuedDelivered` 分支 `addUser` 补第 6/7 参（与 `user` 帧同形）。排队条 UI、`user` 帧、
  `queuedRetrieved` 语义均未动。
- **验证**：`npm run compile` EXIT=0；`test:attach` 42/42、`test:html` OK、`test:changespage` 10 passed；
  两条 grep 守卫（三处 `queuedDelivered` 带 `attachPaths`、`sessionView` 的 `addUser(` 7 实参）已贴报告。
- **只报不修（请裁决）**：`retrieveQueued` 重投首项走 `sendPromptCore(first.sentText, …)` 未传
  `attachNames/attachPaths`（记录里已有，透传一行即可）——同款病灶，属取回语义边界。
  `retryFromLast` 只填编辑框、整页重绘走正文路径反推，均非病灶。详见 `.pi/reports/REPORT-t45.md` 返修3 节。
- **返修4（工单45 返修4，已修）**：`piCore.ts:1889` `retrieveQueued` 空闲重投首项补传 `attachNames/attachPaths`，
  修「取回→重投」气泡退回 `@名` 胶囊。compile EXIT=0、`test:attach` 42/42、`test:changespage` 10 passed、
  grep 守卫含 `attachPaths`。禁 `git add -A`，paths 直提。
