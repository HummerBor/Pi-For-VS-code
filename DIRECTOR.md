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
> 前情：2026-11-16 用户拍板「ops-panel 驱动接入这个需求整个砍掉」→ 工单33 判死（全文已迁 归档.md），控制面命令与授权层代码同批删除；契约文档《交接-ops-panel-驱动接入.md》《交接-工单33-runPrompt.md》已删。前情：工单32 全链收单（964d92c/c5fd56b/86e67a7/7070a48/热修三连，见工单区注记）；用户拍板放宽 webview/main.ts ES5 var 限制。
> 前情：09-20 验收循环（五）：工单30 拆除验收通过结单（grep 零命中/compile 绿/逐 hunk 归属干净/原生 APPEND_SYSTEM.md 未误伤，纯拆除无实测项）；工单27 回收全链路闭环。

## 施工工单（待施工）

> ⚠️ **状态标记约定**（用户三次纠偏后钉死）：结单工单**全文迁 归档.md，DIRECTOR.md 零残留**——
> 不留指针行、不留 ✅ 标题、不留「待实测」尾巴；判死单同样原样迁归档（工单八/22 先例）。
> 工单区只存在待施工项。已完成与否以 归档.md 为准，勿信 commit message。
> 做新单前若与旧单边界相关先查归档，勿凭记忆执行旧单条目。
> **工单号一律阿拉伯数字**（工单23 起，用户拍板 2026-09-15；存量编号不改）

> 历史：工单33 判死、工单32 收单存查（两单全文均已迁 归档.md）。

### 工单45 图片附件改「落临时文件 + 正文路径」，气泡缩略图走按路径取图（2026-11-25 签发）

**背景（用户逐条拍板）**
图片当前走 `prompt.images[]`（base64）：jsonl 存 base64（磁盘 1.33 倍）、图像块常驻上下文（每轮重复付图像 token，压缩后模型再也看不到）、且与 pi CLI 不一致。pi CLI 的做法是「剪贴板图写 `os.tmpdir()/pi-clipboard-<uuid>.ext`，把**路径字符串**插进正文」（实证 `node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js:2551-2587`）。pi 的 read 工具原生支持看图并自动 resize（`dist/core/tools/read.js:53`、`dist/core/agent-session.js:2982-2993`）。

裁决（2026-11-25）：
1. 图片与文件附件统一——落临时文件 + 正文写绝对路径；**发给模型的与 pi 本身一致 = 路径，不带 images[]**
2. **jsonl 里保存图片路径**；老会话已有的 base64 原样保留（不迁移、不清理、渲染照旧）
3. **气泡仍要缩略图** → 新增「按路径取图」通道（宿主读盘回 data URI；`webview/index.html:5` 的 `img-src data:` 已允许，**不改 HTML/CSP**）
4. **输入框 token 保持 `@全名`**（发送瞬间才换路径，机制已存在：`composer.ts` 的 `resolveTokens`）
5. 名字显示规则：超 20 字 → 头 10 + `…` + 尾 9（扩展名必保）

**三处查（结论，勿重查）**
- pi 公开 API：`session.prompt(text, opts.images)` 仍支持 ImageContent（`piClient.ts` 现状在用）；我们只是**不再使用**它，不删参数
- pi TUI 行为：剪贴板图落临时文件 + 正文路径（上引 interactive-mode.js）
- 壳自研：缩略图不需要图像库——宿主 `fs.readFileSync` 回 data URI，缩略由 `.ap-thumb` 的 CSS 高度 26px 控制（`webview/style.css:1515`）

**范围（P0，按序）**
1. `webview/features/composer.ts`
   - `handleFiles`：删图片专用分支（FileReader → `Image` probe → `pushImage`）；图片与非图片统一走三级兜底（`f.path` → `attachUri` → `attachFile` 字节通道）
   - 删 `pushImage` / `hasImg` / `addImages` / `imgSeq` 及 `attaches[kind:'image']` 语义；`resolveTokens` 删图片分支，不再产出 `images`
   - `send()`：`prompt` 不带 `images`；空正文时不再用 `L.seeImage` 兜底（路径已在正文里）
   - 头注释「图片走 images[] base64，是插件比 TUI 多出来的能力」的旧口径必须改写
2. `src/vscode/panel.ts` `pickLocalFiles`：图片**不再 `readFileSync` 转 base64**，与非图片一样 `path` 进 `addFiles`（图片不限量、非图片保留 5 个上限的现有规则）
3. `src/core/piCore.ts`
   - prompt case 不透传 `images`；`sendPromptCore` 删 `opts.images`，`queued.push`/`post` 的 `imageCount` 恒 0（字段保留）；`client.prompt(text, …)` 不再给第三参
   - 新增 `getImage` 处理：收 `{type:'getImage', path, reqId}` → **安全白名单**（`path.resolve` 后必须落在 `os.tmpdir()` 之下且 basename 以 `pi-attach-` 开头，否则拒）→ `fs.readFileSync` → >4MB 或失败回 `{ok:false}` → 成功回 `{type:'imageData', reqId, path, dataUri}`
   - 缓存 `Map<path, dataUri>`，上限 30 条 FIFO（整页重绘会重复请求，必须缓存）
4. `src/core/protocol.ts`：文末追加 `GetImageMsg` / `ImageDataMsg`；`PromptMsg.images`、`AddImagesMsg`、`UserMsg.images` 加 `@deprecated 工单45`（**字段不删**）
5. `webview/features/messageList.ts`
   - 新建 `src/domain/attachDisplay.ts` 纯函数（进 tsc、可单测）：`isImageName(name)`、`shortenName(name)`（>20 → `slice(0,10)+'…'+slice(-9)`）
   - `renderUserText`：`@名` 且是图片 → 占位 `<span class="ap-thumb" data-path="…">`；否则 `@shortenName(名)` 胶囊。**老 `[图片N]` / `[xxx.png]` token 渲染逻辑一律保留**（老会话靠它）
   - `fillThumbSlots` 两路源：`data-ix`（老 base64 原样）与 `data-path`（发 `getImage` → `imageData` 回填，同一 path 只请求一次）；点击老路 `openImage`、新路 `vpost({type:'openPath', path})`
   - hover 大图两路都要能用：把「取 data URI」抽成统一 getter，别复制两份
6. `webview/features/sessionView.ts`：删 `addImages` 分发（消息类型在 protocol 保留）
7. `scripts/test/imageAttach.test.mts` + `package.json` 加 `test:attach`：`shortenName` 边界（20 不截、21 截成 10+…+9、扩展名保留、长度按 UTF-16 口径写死）、`isImageName` 大小写与 `.jpeg/.webp/.bmp`

**边界（不许顺手做）**
- 不改 `attachFile` 的 md5 去重、不改 `safeName`（空格不换 `_`，另立单）
- 不迁移/不清理老会话 jsonl，不动 `imgsOf` 老路
- 不改 CSP / `webview/index.html`
- 不动 `piClient.prompt` 的 `images` 参数（pi 原生接口）
- 不做临时文件清理策略（独立话题）
- 不新增 CSS 类（沿用 `.ap-thumb`）；不改 hover 浮层观感
- 提交用 `git commit -- <显式路径>`，禁 `git add -A`（工作区可能有并行会话改动）

**验证**
- `npm run compile` 全绿（typecheck:webview + vite + tsc）
- 回归 `test:html` / `test:prefolddom` / `test:changespage` / `test:detail` / `test:attach` 全绿，无回退
- grep 守卫：`composer.ts` 里 `pushImage|hasImg` 零命中；`prompt` 构造处无 `images:`
- 真机项（写进 REPORT 交用户）：① 粘贴图 → `@名` 胶囊 → 发送后气泡出缩略图 → 模型 `read` 能看图 ② 重开会话仍出缩略图 ③ jsonl 里 text 是路径、无 base64 ④ 上传菜单选图同 ① ⑤ 老会话（带 base64）重开缩略图不变

**交接**：报告写 `.pi/reports/REPORT-t45.md`，单笔 commit，改动面与工单范围一一对应。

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