# PROGRESS.md — 交接卡

> 只回答「新会话怎么接上」，不记动作流水（那些在 `git log`）。
> 接任顺序：本篇 → `AGENTS.md`（铁律 + 工作方法）→ 按待办找对应文档。

## 在做

**无在施工工单**：工单45（图片附件改「落临时文件 + 正文路径」+ 气泡缩略图按路径取图）已收单（2026-11-25，施工 `b615283` + 返修 `e7a74f7`/`7e1be8d`，账在 `归档.md`；总监直验 compile 绿 + `test:attach` 42/42 + 4 支回归零回退）。
**上一单已收**：工单44（压缩前历史折叠区，施工 `b42a9c0`/`49c3cd7` + 返修 `bb23374`，账在 `归档.md`）。
**上一批已收**：记忆接力一期 + 数据安全 + 归档瘦身七单（2026-11-19，账在 `归档.md`）。
**本次发版**：0.1.48 已发市场（commit `6645640`）——会话行右键换自绘菜单「复制 jsonl 路径」；**工单44 未发包，折叠区装机后才能看到**。
**工作区**：HEAD 见 `git log -1`；`package.json`/`package-lock.json` 有**并行会话**未提交改动（不碰）。

## 待办（按优先级）

1. **工单45 真机 5 项未跑**（粘贴图→胶囊→缩略图→模型能描述 / 重开会话仍出图 / jsonl 无 base64 / 上传菜单选图同前 / 老会话缩略图不变），清单在 `.pi/reports/REPORT-t45.md` §六；测完即可抛该报告。
2. **记忆二期未开**：接管摘要（`session_before_compact` 返回 `{compaction}`）需另立单；开口前先调预算（样本已到 3993/4000）。
3. **真机验收 9 个域**：清单在 `docs/history/交接-webview拆分完成.md` §七，每域对应一个 `git revert <commit>`。
4. **6b 页面级 chrome** 未搬（≈230 行，可选；不做 `main.ts` 368 行也可维护）。
5. 小债：`DIRECTOR.md` 只读属性已去掉、未设回；全局 `~/.pi/agent/AGENTS.md` 不加「边干边记」（已商量）。
6. 工单45 小债：i18n 死键 `seeImage`/`imgTooSmall*`/`imgReadFail*` 待清；输入框胶囊 hover 不再出图片大图（无 base64 了）；工作区外的图重启后只出胶囊。
7. 工单44 两个遗留（见 `归档.md` 同条目）：webview **重载**后可能没折叠区；`pendingHost` 只存一份、两帧交错会覆盖。

> 已销：`applyState` 只认 `⏱` 前缀（state 帧清掉冻结用时）——`177f9cf`+`ffc99f0` 改显式 `statusKind` 修好，2026-11-23 复核撤下。

## 风险

- **12 个拆分单未逐域真机验过**（只到 compile + 回归 + 逐字核对 + headless 探针）；口径按 DIRECTOR：用户持续使用无异常 → 判事实通过，出问题按 §七 表逐域 revert。
- **harness 运行副本版本只升不降**：回退插件版本不会自动降级，需把 `<agentDir>/extensions/subagent`（及 `memory`）改名或删掉才会重同步。
- **近期定的文档/流程规则未经实战检验**（AGENTS 瘦身、docs 分层、PROGRESS 滚动窗口），不好用直接改，不要因为「文档写了」就硬守。

## 关键位置

| 东西 | 位置 |
|---|---|
| 回滚锚点 | tag `baseline-before-split` = `9530019`（单刀 `git revert <commit>`） |
| 安装包 | **不存**，`npm run package` 现打（任意 commit 都能重建） |
| 拆分总账 | `docs/history/交接-webview拆分完成.md`（12 刀 commit 表 + 待验清单） |
| 架构与事故 | `docs/decisions.md`（19 节；§十七 压缩机制 = 本次工单44 的事实基础，§十八 记忆分层，§十九 并发 git index） |
| 记忆机制 | `harness/memory/{index.ts,digest.ts}` + `harness/memory/harness.json` v1 |
| 工单索引 | `归档.md`（只存结论 + commit） |
| 交接会话 jsonl | `~/.pi/agent/sessions/--D--work-docs-pi test-pi-vscode--/2026-11-18T08-29-53-267Z_01a1edc6-d4f3-75ed-8bf3-21e0eb1ca403.jsonl` |
2026-11-26 ✅ 工单46 subagent resumeHandle + harness 语法守卫 → 下一步：面板「失败行继续」按钮另开单
