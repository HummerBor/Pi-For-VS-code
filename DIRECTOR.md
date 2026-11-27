# DIRECTOR.md — 总监文档（pi 的施工依据）

> **总目标：让这个插件不断进化。** 每张工单都要服务这个目标——工程债是进化的地基，
> 产品能力是进化的方向，两者交替推进，不允许长期偏科。
>
> **产品论点（一句话）：把 agent 当组件嵌进老应用，让老产品自己长出 agent 能力。**
> 不做平台、不做生态、不当 DSH/skill 市场的插件——小而美，进谁家门都不装修。
>
> **卖点表述（对外）：「让老应用焕发新生」**——不重写、不迁移、不换生态，
> 存量软件直接长出 agent 能力。对老系统的主人卖焕新结果（省掉的重建成本），
> 不卖 agent 技术（没人关心 harness 是什么）。
>
> **插件就是壳（用户拍板 2026-09-14，原话）：能用 pi 原生能力的就用 pi；任何新功能都
> 要先查清楚 pi 原本有没有这个能力，而不是自己造。** 工单签发前必过查：① pi 公开 API
> （SessionManager 等）② pi TUI 已有行为 ③ pi 扩展生态（官方/第三方）——三处都没有
> 才轮到壳自己写。壳自研的东西与 pi 原生能力重复 = 浪费 + 双份维护 + 行为分裂。
> 本条与架构铁律合起来才是完整的壳：不绑 VS Code、不重造 pi。
>
> **架构铁律（用户拍板）：核心功能不与 VS Code 深度绑定。** 核心逻辑只依赖接口
> （HostCapabilities），不 import vscode；VS Code 特定能力全部住进 adapter/集成模块。
> 一切新功能按此审查。
>
> 本文件由总监维护，是给 pi 的工作指令，**不要合并进 HANDOVER.md**。git 侧 2026-09-11
> 起经 94ff28d 用户拍板入库（台账同步进版本管理），vsix 仍排除（.vscodeignore）。
> 协作流水：pi 施工 → 用户发 `1`/`111` 给总监 → 总监 review 并更新本文件。
> 已完成工单、验收历史、账目/排队/守则等回顾性内容见 [归档.md](归档.md)（只留施工指令）；
> 角色职责见 [总监.md](总监.md) / [施工方.md](施工方.md)；插件通用约定见 [AGENTS.md](AGENTS.md)。
> 最后更新：2026-11-19 **记忆接力一期 + 数据安全 + 文档瘦身七单收官**（34/36/37/38/39/40/41，账在 归档.md 同日条目；此前 webview/main.ts 拆分战役 3269→368 行亦已收官，详表 `docs/history/交接-webview拆分完成.md`）。当前无待施工工单。真机验收判定事实通过（用户持续使用无异常，9 个域不再逐项跑）；`slim-subagent-frames.mjs` 债已还清（36 `3dce0de` 修六条 + 40 `f52b4b3` 加 `--force-real` 二次确认），禁 `--apply` 的口径撤销。仍遗留：6b 页面 chrome 可跳（可选）。**2026-11-23 复核清账**：`applyState` 冻结用时口径已修（`177f9cf`+`ffc99f0`，工单42 残留3b，改显式 `statusKind`）、压缩指针 `role:"custom"` 面板已渲染（`bb66b35` 工单43 + `edd1f22` 快路径补刀）——两条自本行撤销，其余状态未变。
> **2026-11-25 收单**：工单45（图片附件改「落临时文件 + 正文路径」，施工 `b615283` + 返修 `e7a74f7`/`7e1be8d`）全文已迁 `归档.md`；待用户真机 5 项（清单在 `.pi/reports/REPORT-t45.md` §六，测完即抛）。当前无待施工工单。
> 前情：2026-11-16 用户拍板「ops-panel 驱动接入这个需求整个砍掉」→ 工单33 判死（全文已迁 归档.md），控制面命令与授权层代码同批删除；契约文档《交接-ops-panel-驱动接入.md》《交接-工单33-runPrompt.md》已删。前情：工单32 全链收单（964d92c/c5fd56b/86e67a7/7070a48/热修三连，见工单区注记）；用户拍板放宽 webview/main.ts ES5 var 限制。
> 前情：09-20 验收循环（五）：工单30 拆除验收通过结单（grep 零命中/compile 绿/逐 hunk 归属干净/原生 APPEND_SYSTEM.md 未误伤，纯拆除无实测项）；工单27 回收全链路闭环。

## 施工工单（待施工）

> ⚠️ **状态标记约定**（用户三次纠偏后钉死）：结单工单**全文迁 归档.md，DIRECTOR.md 零残留**——
> 不留指针行、不留 ✅ 标题、不留「待实测」尾巴；判死单同样原样迁归档（工单八/22 先例）。
> 工单区只存在待施工项。已完成与否以 归档.md 为准，勿信 commit message。
> 做新单前若与旧单边界相关先查归档，勿凭记忆执行旧单条目。
> **工单号一律阿拉伯数字**（工单23 起，用户拍板 2026-09-15；存量编号不改）

> 历史：工单33 判死、工单32 收单存查（两单全文均已迁 归档.md）。

## 工单46：子 agent 中断后能「接着跑」（resume），不再重开

> **状态：已验收（`676e3f0`）+ 返修1（`7ebfbc4`）**（2026-11-26）。用户实报原话：「每次子agent中断好像都是重开继续啊？不能接着了吗？」
> → 追问后拍板：「A 肯定他妈的得能『继续』啊，重开多费钱」。

**背景**：派单每次 `newHandle()` + 新 `--session-dir`，402/断线/被杀之后没有任何入口能挂回那条子会话，
只能新开一单、靠 worktree + REPORT 人肉补上下文——代码不用重做，但否决过的方案/踩过的坑/边界全丢（白烧一份 token）。
转录其实没丢：`<agentDir>/sessions/subagents/<项目slug>/<handle>/*.jsonl`，台账 `RunRecord.sessionDir` 存着指针。

**范围（已完成）**：

1. **探针先行** `scripts/probe/probe-subagent-resume.mjs`：json 与 rpc 两种模式都实测。结论：
   续跑用 `--session <旧 jsonl 绝对路径>`（同一文件变长、两轮消息都在、rpc 下 `agent_settled` 正常）；
   **不用 `-c`**——实测 cwd 不一致或目录为空时 `-c` 会**静默新建一条会话**，正是要禁的。证据见 `.pi/reports/REPORT-t46.md`。
2. **`subagent` 工具加 `resumeHandle`**（async single）：复用旧 handle + 旧 sessionDir，忽略 agent/name，
   沿用旧单的 agent 定义/model/displayName/label；prompt 只发本轮新 task（旧 task 已在会话里）。
   硬错误（handle 不存在 / 还在跑 / 转录 pruned / 目录没了 / 目录里无 jsonl）直接返回错误文本，不落新单。
3. **台账** `RunRecord` 只增 `resumeCount`/`resumedAt`；保留原 `task`/`startedAt`/`parentSession`，终态字段清掉。
4. **harness.json 30 → 31**；顺带修掉 v30 里 `subagent_prune` 的两处语法错误（缺逗号 + 单引号内未转义 `pi's`，
   v30 的 harness 根本解析不了——账单见 REPORT-t46 §四）。
5. **回归** `npm run test:resume`（12 项：cliArgs 不含 `--name`、四类硬错误、resumeCount 递增、源码断言不换 handle）。
6. 工具描述补一句：中断的单传 `resumeHandle`，不要重派新 agent。

**边界（明确排除）**：同步路（`runSingleAgent`）不接 resumeHandle（>10 行改动）；面板「失败行加继续按钮」另开单；
不加自动重试/自动 resume（content_filter 越续越脏，必须人工决定）；不动 `--no-session` 禁令 / `CHILD_EXCLUDE_TOOLS` /
steer/kill/collect 语义；不删任何子会话 jsonl。

**验证**：`npm run compile` 全绿；`test:harness` 15/15、`test:resume` 12/12、`subagentLedger` 4/4、`test:liveness` 10/10；
探针实测 json 7→9 行、rpc 9→11 行且是同一个 jsonl（REPORT-t46 §二）。

**待验收（真机）**：① 故意 kill 一单后 `subagent({resumeHandle, task})`，面板同一行继续、转录接上上下文；
② 续跑后 `subagent_collect` 能取到本轮结果；③ 台账 `resumeCount` 递增且 `task`/`startedAt` 没被覆盖。

**注记（收单，2026-11-26）**：

1. **评定**：compile 绿、`test:resume` 12/12、`test:harness` 15/15、`subagentLedger` 4/4，file set 与声称一致，源码走查通过。
2. **部署断层是真实风险（真机踩过，白烧一单）**：仓库 v31、运行副本还是 v30 时，`resumeHandle` 被工具 schema
   **静默丢弃**（pi 不报未知参数），直接退化成新派一单。harness 同步只比 `harness.json` version——**版本相同永不重拷**，
   所以行为变更必须 bump version 并重启面板。判别真假续跑只看返回台词：「已续跑 <旧 handle>」= 真续跑，「已派出 <新 handle>」= 退化成新单。
3. **遗留债**：同步路（`runSingleAgent`）不接 resumeHandle；面板「失败行继续按钮」另开单；`agentName` 字段缺失靠展示名反推；未真机续跑一次（只到探针 + 单元 + 源码断言）。
4. **返修1**（`7ebfbc4`）：补 harness 语法守卫 `scripts/test/harnessParse.test.mjs`（带反向用例）、挂进 `npm run compile` 的 `check:harness`；
   修 `resume.ts` sessionFile 过期注释；decisions 补 §二十。


## 攒包小刀（随下一版，可与任意工单顺带，不许混笔）

> 2026-11-19 攒包：① `slim-subagent-frames.mjs` 干跑默认扫 4.1GB 真实会话根，无进度提示会像卡死 → 加一行进度（已扫 N/M）；
> ② `AGENTS.md` 补一条工作口径「改动一律派单施工，包括文档与流程，总监不自己动手改文件」。

> 本节暂空：QuickPick 热路径慢观察项已销（2026-09-15 用户确认无复现，账目见 归档.md 七）；
> renderAll 死循环隐患已吸收进工单十八（P0 越序）。
>
> - ~~BUILDER.md 头注释过时~~ **✅ 已销（120e324，2026-09-20）**

## 排队（未签发，勿提前施工）

> 完整清单见 归档.md「八、后续排队」。子 agent 面板视图为潜在产品线项（pi 本体无子 agent，
> 官方 subagent 扩展示例可直装，暂不立项）；多标签并行会话已结（工单15，归档 9.10），非排队项。

- **子 agent 回报时序 UX（2026-09-18 用户实测反馈，产品线打磨项）**：① 迟到回报卡片无
  「迟到交付」标识，与对话先后关系不可辨；② 每条回报独立触发一回合，收工后仍被单个
  「已知悉」回合追尾——扩展侧评估多条回报合并投递（攒批一次交）的可行性；③ 迟到投递
  的根源是 followUp 只能在回合边界投（pi 原生语义，不改，只做可见性补偿）；④ 浮窗历史
  重放：subRunsByTab 是内存账本只吃实时事件，重载即清（消息流从 jsonl 重放、浮窗不翻旧账），
  修法 = 历史重绘时回填，**数据源是 jsonl 里的 subagent-async 自定义 entry 帧（detail 带全量
  messages/startedAt/endedAt，实测持久）**，不是 toolResult.details——后者在异步场景是空壳
  （工具返回瞬间冻结，messages 0、usage 全 0，2026-09-18 实捞验证）；同步调用的
  toolResult.details 才是全量。含头部指示按钮，Codex 同款「完成·N 小时前」列表依赖此项

- **模型报错自动 fork 回退的分支展示（待用户定夺，原事故修复账连带观察迁入）**：回退会在会话
  列表产生分支副本（104→145→151 链，pi 原生 Threaded 展示）——用户困惑「这段会话有两个」。
  是否要在回退 notice 里说明「已另存分支」或在列表标注分支来源，等产品口径。

## 请示裁决（✅活；史条目在 归档.md「六、pi 请示裁决」）

- ✅活 14 **直令修复留痕硬要求**（三犯升格，09-15）：此后一切用户直令修复，提交同时必须在
  BUILDER.md 留痕（一句改动面+一句验证即可），总监验收时无留痕一律记违规并打回补痕——
  这不是文牍主义，是验收对账的唯一入口
- ✅活 15 **工单24 执行偏差裁定（T0 基线冻结，接受，09-18）**：修法原文未指明 live 取
  时刻；T1 取法必双画踩工单十八红线，T0 冻结+基线计数截断使剥离区恰=窗口影响区
  （不重不漏），FIFO 保序逐字满足。同批追认直令工单25/26（7466f9c，✅活 6）。
  **注（09-18 终版追加）：✅活 15 的 T0 剥离口径已被探针实证推翻**——在途消息本就不在
  session.messages，无需剥离；现行为 ✅史，有效口径见 ✅活 16
- ✅活 16 **每页签一棵 DOM 为既定架构 + 快照语义定稿**（09-18 追认用户直令「推翻刀5 切回
  即重拉」，用户实测通过）：切页签=换可见性 O(1) 零重拉，后台页签流式照常累加；**禁止
  退回「单一 root + 切回 postUiState 重拉」设计**（同坑四摔：刀5 丢现场/工单十八×2/
  工单24 丢内容）。快照语义定稿口径：历史=session.messages 零剥离 + live=在途深拷贝
  同步块取 + 窗口内事件丢弃 + 快照后事件消费端延后一拍（pendingStream）。跨页签 UI
  新工单按此对齐

> 机制：pi 请示写在 BUILDER.md → 总监在此裁决 → pi 以此为准执行并从请示区清除。
> 标记：✅活 = 仍约束后续施工；✅史 = 已执行完（存 归档.md）。

- ✅活 2 **PiUnknownEvent 不并入 PiEvent**：`{type: string}` 成员会毒化判别联合的字面量收窄，
  独立接口是正确的 TS 处理——永久 TS 约定，后续消息建型照此办理
- ✅活 4 **未验证的 pi 保证一律保守可选**：跨边界字段不臆测非空（ToolCallStartMsg / args? 先例）
- ✅活 6 **用户直令可越过工单队列**，但需 BUILDER.md 留痕 + 总监追认
- ✅活 7 **scripts/toolDetail.test.mts 不进 tsc 门禁**：tsconfig include src/ 是有意边界
- ✅活 8 **rpc-subprocess 分支保留**：直连版回滚方案，保留至直连稳定一个发布周期再议
- ✅活 9 **git 单写方**：同一工作区同时只允许一个施工方动 git（详见 施工方.md）
- ✅活 11 **还原安全边界**（工单七选型，BUILDER.md 请示 9）：还原只对「工具清单命中」的文件提供；
  git-only 只展示；edit 碰过的未跟踪文件可逆序逆向还原，write 一律不可还原；逆任一步不符即拒打不落盘
  （详见 归档.md 工单七 + AGENTS.md 还原边界）

## 施工守则（要点）

- **开工前重读本文件工单区**——本文件是唯一事实来源，BUILDER.md 请示一旦此处有裁决以裁决为准
- 每张工单独立提交，提交信息写清「改了什么、为什么」；禁止搬运与修 bug 混在一笔
- 改完必须 `npm run compile` 全绿才算完；涉及 webview 行为的改动要构建 vsix 实测
- 事实声明必须可查证——AGENTS.md 里每条不变量都要能逐一 grep 验证
- 铁律继承自 HANDOVER.md：JSONL 只按 \n 分帧；steering 不触发 agent_start（转正靠 queue_update
  队列变短）；message_start 必须 newLive（contentIndex 每条重计）；busy 中严禁整页重绘；
  new_session 会重置模型；sessionMode 回退值必须与 package.json default 一致