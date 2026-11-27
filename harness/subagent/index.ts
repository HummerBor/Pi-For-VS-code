/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports three modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *
 * Uses JSON mode to capture structured output from subagents.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	getAgentDir,
	getMarkdownTheme,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";
import { cleanDisplayName, resolveRunNames } from "./names.ts";
import { inferAgentName, planResume, resumeCliArgs } from "./resume.ts";
import {
	classifyDeath,
	markRun,
	pruneRuns,
	readAllRuns,
	readRecord,
	reconcileRuns,
	runDirFor,
	writeRecord,
	type RunRecord,
} from "./runsLedger.ts";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const COLLAPSED_ITEM_COUNT = 10;
const PER_TASK_OUTPUT_CAP = 50 * 1024;

/** 【子 agent 禁用孙 agent 2026-11-03 用户拍板：只有主会话能操作子 agent】
 *  做法走 pi 原生 --exclude-tools，而不是在扩展里跑时判断/摘工具：子进程从启动起
 *  就没有这几只工具，与主会话零共享逻辑——主会话那条路一行都没动，不存在「改这里
 *  把主会话写坏」的面。清单要跟本扩展注册的五个工具名同步（改名就改这里）。
 *  （pi 文档 cli.md：--exclude-tools 对内置与扩展工具一视同仁） */
const CHILD_EXCLUDE_TOOLS =
	"subagent,subagent_list,subagent_collect,subagent_steer,subagent_kill,subagent_prune";

/** 职务中文名 / 随机代号池 / 名字合成全在 `names.ts`（纯函数，可单测）。
 *  2026-11-26 用户实报「子agent原来都有名字 现在为啥没了」的修法：
 *  代号永不由调用方决定，调用方传的 `name` 只当 label（见 names.ts 头三条契约）。 */
/** 句柄（v24，2026-11-19 用户拍板「之后的都换 uuid」）：sa-<8 位十六进制>（uuid 前 8 位）。
 *  不再自增序号——序号在双开 VS Code / 多机合并时会撞号（历史症状：浮窗双胞胎行、台账串档）。
 *  保留 `sa-` 前缀是为了目录可读（subagents/<slug>/sa-3f9a2c71）与人能照抄；
 *  老会话的 sa-12 照旧有效：宿主侧正则两种都认，无需迁移。 */
function newHandle(): string {
	return `sa-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
}


/** 子会话可读名（展示名：任务摘要）：写进 pi 的 session_info.name（CLI --name）。
 *  2026-11-02 用户实测痛点：子会话没有名字时，面板标签只能 fallback 成文件名时间戳
 *  「11-02 11:54」，pi 原生 Resume 列表也只能显示首条消息——认不出是哪个任务。
 *  名里不许有换行/控制字符（pi 把它当单行标题渲染），超长截断。 */
function sessionLabel(displayName: string, task: string): string {
	const flat = String(task ?? "").replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
	const chars = Array.from(flat);
	const snip = chars.slice(0, 40).join("") + (chars.length > 40 ? "…" : "");
	return snip ? `${displayName}：${snip}` : displayName;
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
	},
	model?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	}
	if (model) parts.push(model);
	return parts.join(" ");
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const offset = args.offset as number | undefined;
			const limit = args.limit as number | undefined;
			let text = themeFg("accent", filePath);
			if (offset !== undefined || limit !== undefined) {
				const startLine = offset ?? 1;
				const endLine = limit !== undefined ? startLine + limit - 1 : "";
				text += themeFg("warning", `:${startLine}${endLine ? `-${endLine}` : ""}`);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "built-in" | "unknown";
	/** 本单句柄（sa-N，2026-11-02）：同步单也落独立会话目录后，面板靠它把行点开页签
	 *  （与异步单同一条路）。缺省 = 早期记录/无子会话 */
	handle?: string;
	task: string;
	exitCode: number;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	step?: number;
	/** 显式生命周期真值（2026-10-23 实测事故「跑着的子 agent 浮窗显示 ✓」）：真实状态随载荷
	 *  走，快照/回放不再靠 stopReason 启发式猜——每回合结束 stopReason 都会更新成正常值，
	 *  回合收尾 ≠ 任务收尾。2026-11-13 同步单也补上（见 runSingleAgent 处注释） */
	running?: boolean;
	status?: "running" | "completed" | "failed" | "killed";
}

interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

function isFailedResult(result: SingleResult): boolean {
	return result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted";
}

function getResultOutput(result: SingleResult): string {
	if (isFailedResult(result)) {
		return result.errorMessage || result.stderr || getFinalOutput(result.messages) || "(no output)";
	}
	return getFinalOutput(result.messages) || "(no output)";
}

function truncateParallelOutput(output: string): string {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= PER_TASK_OUTPUT_CAP) return output;

	let truncated = output.slice(0, PER_TASK_OUTPUT_CAP);
	while (Buffer.byteLength(truncated, "utf8") > PER_TASK_OUTPUT_CAP) {
		truncated = truncated.slice(0, -1);
	}
	return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, "utf8")} bytes omitted. Full output preserved in tool details.]`;
}

type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall") items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}

async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

function getPiInvocation(args: string[], startDir: string): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	// 【spawn 修复 2026-09-18】argv[1] 必须长得像 pi 入口才可信：进程内直连宿主（VS Code
	// 扩展宿主）里 argv[1] 是宿主引导脚本，文件存在但不是 pi——原逻辑误 spawn 宿主自身，
	// 子进程静默退出 0 零输出（"(no output)" 事故根因，会话 details 死据：exitCode 0 /
	// messages 0 / usage 全零 / stderr 空）。TUI 里 argv[1] 是 pi 包内 cli.js，含
	// pi-coding-agent 路径段，此守卫不伤 TUI
	const looksLikePiEntry = !!currentScript && /[\\/]pi-coding-agent[\\/]/.test(currentScript);
	if (currentScript && !isBunVirtualScript && looksLikePiEntry && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	// 【宿主指路契约 2026-11-03】插件宿主已经定位到包根，用 env 把内置 pi 的 cli 入口递下来
	// （piSdk.ts「宿主指路契约」那一半，此前只有写没有读：约定成了死线）。必须排在下面的
	// 向上找 / PATH 兜底之前——宿主内置就是「用户免装 pi」的那一份，优先级高于全局安装；
	// 宿主里 execPath 是 VS Code 的 Code.exe，不能拿去跑 cli.js，只有 node/bun 才是真运行时
	const envEntry = process.env.PI_CLI_ENTRY;
	if (envEntry && fs.existsSync(envEntry)) {
		const execName = path.basename(process.execPath).toLowerCase();
		const command = /^(node|bun)(\.exe)?$/.test(execName) ? process.execPath : "node";
		return { command, args: [envEntry, ...args] };
	}

	// bun 单文件编译产物：execPath 本身就是 pi 二进制（argv[1] 指向虚拟 FS 时才成立）
	if (isBunVirtualScript) {
		const execName = path.basename(process.execPath).toLowerCase();
		const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
		if (!isGenericRuntime) {
			return { command: process.execPath, args };
		}
	}

	// 宿主既没给 pi 入口、execPath 也不是 pi 二进制（插件/桌面宿主）：从工作目录向上找
	// 项目内安装的 pi 包入口（di-duck devDependencies 里有 pi-coding-agent）
	for (let dir = path.resolve(startDir); ; dir = path.dirname(dir)) {
		const cli = path.join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
		if (fs.existsSync(cli)) {
			// Electron 宿主的 execPath 不是 node，不能拿去跑 cli.js；PATH 上的 node.exe 是真
			// 可执行文件，spawn 无需 shell（task 文本含空格/换行，绝不能 shell:true）
			const execName = path.basename(process.execPath).toLowerCase();
			const command = /^(node|bun)(\.exe)?$/.test(execName) ? process.execPath : "node";
			return { command, args: [cli, ...args] };
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
	}

	// 兜底：PATH 上的 pi（Windows spawn 无 shell 下 .cmd shim 会 ENOENT，尽力而为）
	return { command: "pi", args };
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

interface DispatchDefaults {
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

async function runSingleAgent(
	defaultCwd: string,
	dispatchDefaults: DispatchDefaults,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	parentSession?: string,
	/** 父给的单名（v24）：有则直用，空则回落「职务 · 随机代号」 */
	preferredName?: string,
): Promise<SingleResult> {
	const registered = agents.find((a) => a.name === agentName);
	const agent = registered ?? agents.find((a) => a.name === "worker");
	// 名字（2026-11-26 改契约，见 names.ts 头）：`codeName`=「职务 · 代号」永不由调用方决定；
	// 调用方传的 name 只当 label（任务名），显示为「代号 — 任务名」。
	// 旧行为（传了 name 就顶掉代号）导致同职务多单全叫「施工 · 工单45 返修N」，用户认不出。
	const names = resolveRunNames(agentName, preferredName);
	const displayName = names.codeName;

	if (!agent) {
		const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
		return {
			agent: agentName,
			agentSource: "unknown",
			task,
			exitCode: 1,
			messages: [],
			stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			step,
		};
	}

	// 🚫 永不传 --no-session（审计红线，2026-10-30 用户拍板「子 agent 一定不能用 --no-session
	// 一定要落盘」）：会话文件是审计/恢复/展示的唯一真值；与 piClient 同款禁令。历史教训：
	// 硬编码 --no-session 导致子 agent 转录只活在内存注册表，重启全蒸发、断线不可续跑。
	const args: string[] = ["--mode", "json", "-p"];
	// 可读会话名（2026-11-02 用户实测「子会话点开标题只有 11-02 11:54，认不出是哪个任务」）：
	// pi 的会话名住 session_info.name，CLI 原生 --name 写它；面板标题与 pi 原生 Resume 列表
	// 都优先显示 name（session.name ?? firstMessage），不写就只剩首条消息/文件名时间戳。
	// 格式与浮窗行同口径：agent · 任务摘要——一眼能对上哪一行
	args.push("--name", sessionLabel(displayName, task));
	// 同步单也落独立会话（2026-11-02 用户实测两个病：①同步单没 --session-dir → 落在
	// 项目会话目录 → 混进左侧主列表 ②没有子会话文件 → 点行只能浮窗下钻，跟异步单
	// 行为分裂）。分配同一个 sa-N 序号池 + 每单独立目录，与异步单同构。
	const handle = newHandle();
	const runDir = runDirFor(handle, cwd ?? defaultCwd); // 按项目分桶（2026-11-02）
	try { fs.mkdirSync(runDir, { recursive: true }); } catch { /* 目录失败在 spawn 侧会暴露 */ }
	args.push("--session-dir", runDir);
	const inheritsDispatchConfig = !agent.model;
	const model = agent.model ?? dispatchDefaults.model;
	if (model) args.push("--model", model);
	if (inheritsDispatchConfig && dispatchDefaults.thinkingLevel) {
		args.push("--thinking", dispatchDefaults.thinkingLevel);
	}
	if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));
	args.push("--exclude-tools", CHILD_EXCLUDE_TOOLS); // 孙 agent 封禁（见 CHILD_EXCLUDE_TOOLS 注释）

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;

	const currentResult: SingleResult = {
		agent: displayName,
		agentSource: agent.source,
		handle,
		task,
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model,
		step,
		// 显式生命周期真值（2026-11-13 用户实测事故「浮窗说完成、主 agent 半天没回复」）：
		// 同步单此前不带 running/status，展示层只能吃 stopReason 启发式——而那份启发式把
		// "toolUse" 当成了收尾值（写错枚举），于是每隔回合结束就翻一次 ✓ 完成。现在与异步单
		// 同口径：开跑即 running，close 后改 completed/failed，展示层不再猜。
		status: "running",
	};

	const emitUpdate = () => {
		if (onUpdate) {
			onUpdate({
				content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
				details: makeDetails([currentResult]),
			});
		}
	};

	try {
		if (agent.systemPrompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		args.push(`Task: ${task}`);
		let wasAborted = false;

		const exitCode = await new Promise<number>((resolve) => {
			const invocation = getPiInvocation(args, cwd ?? defaultCwd);
			const proc = spawn(invocation.command, invocation.args, {
				cwd: cwd ?? defaultCwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
			// 台账首写（2026-11-02）：同步单也进台账——左侧「子智能体」折叠组与浮窗历史
			// 都读 runs/<handle>.json，不写就只剩实时流，重载即消失
			try {
				writeRecord({
					handle,
					agent: displayName,
					codeName: names.codeName,
					label: names.label,
					model,
					task,
					cwd: cwd ?? defaultCwd,
					sessionDir: runDir,
					parentSession,
					pid: proc.pid,
					ownerPid: process.pid,
					startedAt: Date.now(),
					status: "running",
					reported: false,
				});
			} catch {
				/* 台账失败不阻派单 */
			}
			let buffer = "";

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: any;
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}

				if (event.type === "message_end" && event.message) {
					const msg = event.message as Message;
					pushDisplayMessage(currentResult.messages, msg);

					if (msg.role === "assistant") {
						currentResult.usage.turns++;
						const usage = msg.usage;
						if (usage) {
							currentResult.usage.input += usage.input || 0;
							currentResult.usage.output += usage.output || 0;
							currentResult.usage.cacheRead += usage.cacheRead || 0;
							currentResult.usage.cacheWrite += usage.cacheWrite || 0;
							currentResult.usage.cost += usage.cost?.total || 0;
							currentResult.usage.contextTokens = usage.totalTokens || 0;
						}
						if (!currentResult.model && msg.model) currentResult.model = msg.model;
						if (msg.stopReason) currentResult.stopReason = msg.stopReason;
						if (msg.errorMessage) currentResult.errorMessage = msg.errorMessage;
					}
					emitUpdate();
				}

				if (event.type === "tool_result_end" && event.message) {
					pushDisplayMessage(currentResult.messages, event.message as Message);
					emitUpdate();
				}
			};

			proc.stdout.on("data", (data) => {
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});

			proc.stderr.on("data", (data) => {
				currentResult.stderr += data.toString();
			});

			proc.on("close", (code) => {
				if (buffer.trim()) processLine(buffer);
				resolve(code ?? 0);
			});

			proc.on("error", (e) => {
				resolve(1);
			});

			if (signal) {
				const killProc = () => {
					wasAborted = true;
					proc.kill("SIGTERM");
					setTimeout(() => {
						if (!proc.killed) proc.kill("SIGKILL");
					}, 5000);
				};
				if (signal.aborted) killProc();
				else signal.addEventListener("abort", killProc, { once: true });
			}
		});

		currentResult.exitCode = exitCode;
		// 终态真值（同上）：退出码 + 失败原因收口后改写——此后 emitUpdate / toolEnd 载荷都是终态
		currentResult.status = exitCode === 0 && !isFailedResult(currentResult) ? "completed" : "failed";
		// 台账收口（2026-11-02）：终态写回——左侧折叠组/浮窗历史的真值
		try {
			markRun(handle, {
				status: wasAborted ? "killed" : exitCode === 0 ? "completed" : "failed",
				endedAt: Date.now(),
				exitCode,
				...(currentResult.stderr ? { error: currentResult.stderr.slice(0, 400) } : {}),
			});
		} catch {
			/* 台账失败不阻派单 */
		}
		if (wasAborted) throw new Error("Subagent was aborted");
		return currentResult;
	} finally {
		if (tmpPromptPath)
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		if (tmpPromptDir)
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// A2+B 改造（2026-09-18，用户裁决「按 A2+B 来」）：异步派发 + 中途递话
// 调研结论（dsv4 调研报告，源码级证据）在本文件历史版本 git 有全档，要点：
// - 同步工具阻塞主回合是 pi 工具调用同步的设计，非硬限制；502 连坐 = 子进程挂主回合
//   AbortSignal（runSingleAgent 的 killProc）。异步 = 解绑 signal + 立即返回句柄
// - json 模式无输入通道（stdin 被 stdio:["ignore"] 显式断开），中途递话必须 --mode rpc；
//   rpc 的 steer 同样只能回合间注入（打不断正在跑的工具），这是语义天花板不是 bug
// - Windows 可靠杀子通道 = stdin EOF（rpc 优雅 shutdown）；SIGTERM/SIGKILL 是尽力而为
// - 后台进度通道 = pi.appendEntry（不进 LLM 上下文）→ 会话发 entry_appended 事件 →
//   VS Code 面板 piCore 同进程订阅即得，零轮询零上下文污染
// - 同步路径（json 模式）一行不动：已验证的工作流零风险；async 分支才走 rpc
// ─────────────────────────────────────────────────────────────────────────────

interface AsyncRun {
	handle: string;
	agent: string;
	/** 代号（职务 · 代号，names.ts 决定）；台账里 `agent` 已等于它，本字段供显示层区分 */
	codeName?: string;
	/** 调用方传的 name（任务名等）；只做显示补充，不替代代号 */
	label?: string;
	agentSource: "user" | "project" | "built-in" | "unknown";
	agentScope: AgentScope;
	task: string;
	model?: string;
	/** 本单会话目录（按项目分桶后不能靠 runDirFor 重算——cwd 在 run 上不总齐备） */
	runDir?: string;
	/** 派单方会话文件（左侧列表父子分组用，2026-11-02） */
	parentSession?: string;
	startedAt: number;
	endedAt?: number;
	status: "running" | "completed" | "failed" | "killed";
	error?: string;
	result: SingleResult;
	/** v22 帧改增量：已随帧发出去的消息条数（下次 slice 的起点）。
	 *  只在 appendEntry 真送达后前移——送达失败还前移会把那段消息永久丢掉 */
	sentMsgs: number;
	/** 已发出去的帧数（只用来判「首帧」）。
	 *  【为何不能用 sentMsgs===0 判首帧】派单首帧发出时 messages 还是空的，sentMsgs 仍是 0；
	 *  拿它当判据，下一条消息到时会被误判成首帧而发空数组 + 游标直接跳到 1 →
	 *  第一条消息永久丢失（自查捕到，2026-11-19） */
	sentFrames: number;
	proc: ChildProcess;
	/** 流式增量缓冲（2026-11-03：与主会话同口径的逐字体验）：子进程的 message_update 是
	 *  delta-only，攒 ~120ms 打一包推给宿主；只在插件宿主（PI_HOST=pi-vscode）下开——
	 *  这条通道走 appendEntry，CLI 宿主会把它落进父会话文件，逐 delta 会撑爆转录 */
	streamBuf?: { kind: "text" | "thinking"; text: string; timer: NodeJS.Timeout | null };
	/** rpc 请求通道（startAsyncRun 装配）：递话/查询走它；进程关闭后调用返回 success:false */
	request?: (cmd: Record<string, unknown>) => Promise<any>;
}

const asyncRuns = new Map<string, AsyncRun>();
// 启动对账（P0-3 台账，2026-10-30）：孤儿收尸。教训：内存注册表重启蒸发后「列表状态全没」，
// 台账是跨重启真值。（v24 起句柄是 uuid 派生，不再需要「序号续接」那一套）
reconcileRuns();
// 【不做自动清理 2026-11-26 用户明令】子 agent 的会话 jsonl 从来没允许删过：
// 那正是 pi「会话列表」里那几行的来源。清理只能是人工动作（subagent_prune，默认 dry-run）。
let reqSeq = 0;
const ASYNC_MESSAGE_TAIL = 20; // entry 落 session 文件，messages 只带尾窗防 O(n²) 膨胀（注册表保全量）

/**
 * 帧体积硬上限（2026-11-18 实测事故「子智能体状态更新慢，时间和状态都不更新」的根因）。
 *
 * 病灶：进度帧原样带尾窗 20 条消息，而工具输出里夹着 base64 截图（实测单条 380–600KB）——
 * 单帧中位 238KB、峰值 1.8MB。pi.appendEntry 的 custom 帧在本宿主是真落盘的，于是：
 * - 8.5 分钟一单（sa-103）写进 frames.jsonl **69.9MB**（该文件 v27 已删，剩下父会话帧同样受这些上限保护）；
 * - 父会话 jsonl 的 96% 是这些帧（273MB / 285MB；另一个会话 688MB / 713MB）；
 * - 会话文件一胖，pi 载入 + 面板重放（readFile 全文 → 逐行 JSON.parse）双双卡死（实测重放 5.3s），
 *   面板看起来就是「时间不动、状态不更新」。
 *
 * 口径：按展示层上限截断（对齐 src/domain/subagentSnapshot.ts 的 FULL_TEXT_MAX / FULL_RESULT_MAX，
 * 那里本来就只画前 8000 / 4000 字），图片只留占位符——真图在子会话文件里，转录页打开时读文件。
 * 实测同一单（sa-103 / 127 帧）：69.9MB → 5.9MB（-92%），单帧中位 238KB → 41KB，显示零差异。
 */
const FRAME_ASSISTANT_MAX = 8000;
const FRAME_TEXT_MAX = 4000; // toolResult / user 文本（= subagentSnapshot 的 FULL_RESULT_MAX）
const FRAME_THINKING_MAX = 2000;
const FRAME_ARG_MAX = 600; // 工具参数里的长字符串（write 整个文件、bash 长脚本…）
const FRAME_STDERR_MAX = 2000; // result.stderr 是逐行累积的，不掐会随每帧无限重复

function capStr(s: string, max: number): string {
	return s.length > max ? `${s.slice(0, max)} …(截断 ${s.length - max} 字)` : s;
}

/** 展示用消息副本：只掐内容长度，字段一个不丢（webview 渲染吃的是同一份结构） */
function compactMessage(msg: Message): Message {
	const content = (msg as any).content;
	if (!Array.isArray(content)) return msg;
	let changed = false;
	const out = content.map((raw: any) => {
		if (!raw || typeof raw !== "object") return raw;
		const part = raw as Record<string, any>;
		if (part.type === "image") {
			// 图只留占位（base64 是帧胖的元凶）：真图在子会话文件里，转录页打开时读文件
			changed = true;
			return { type: "text", text: "[图片已省略：帧不带图，完整图在子会话文件里]" };
		}
		if (part.type === "text" && typeof part.text === "string") {
			const max = (msg as any).role === "assistant" ? FRAME_ASSISTANT_MAX : FRAME_TEXT_MAX;
			if (part.text.length > max) {
				changed = true;
				return { ...part, text: capStr(part.text, max) };
			}
			return raw;
		}
		if (part.type === "thinking" && typeof part.thinking === "string" && part.thinking.length > FRAME_THINKING_MAX) {
			changed = true;
			return { ...part, thinking: capStr(part.thinking, FRAME_THINKING_MAX) };
		}
		if (part.type === "toolCall" && part.arguments && typeof part.arguments === "object") {
			const args = part.arguments as Record<string, unknown>;
			let touched = false;
			const next: Record<string, unknown> = {};
			for (const k of Object.keys(args)) {
				const v = args[k];
				if (typeof v === "string" && v.length > FRAME_ARG_MAX) {
					next[k] = capStr(v, FRAME_ARG_MAX);
					touched = true;
				} else {
					next[k] = v;
				}
			}
			if (touched) {
				changed = true;
				return { ...part, arguments: next };
			}
		}
		return raw;
	});
	return changed ? ({ ...(msg as any), content: out } as Message) : msg;
}

/** 累积展示用消息：脚本/同步两路都走它，压住帧与 toolResult details 的体积 */
function pushDisplayMessage(list: Message[], msg: Message): void {
	list.push(compactMessage(msg));
}

/**
 * 异步派发主引擎：rpc 子进程 + 注册表 + 进度推送。
 * 关键差异 vs runSingleAgent（同步 json 路径）：
 * - 不绑主回合 AbortSignal（502/中止不再连坐杀子进程）；kill 只走 subagent_kill
 * - stdin 保持打开：递话/优雅停止的通道；json 路径是 stdio:["ignore"] 没有这个能力
 * - prompt 经 rpc 协议发（非命令行拼接），长任务文本不进 argv
 */
function startAsyncRun(
	pi: ExtensionAPI,
	run: AsyncRun,
	opts: {
		cwd: string;
		cliArgs: string[];
		task: string;
		/** 续跑（工单46）：台账首写时追加 resumeCount/resumedAt；老 task/startedAt/parentSession
		 *  由 run 字段带过来（续跑不是新单，不覆盖）。终态字段（endedAt/error/deathReason/
		 *  exitCode/killRequested）不写 → 自然清掉，不会带着上一轮的“已完成”回来 */
		resume?: { count: number; resumedAt: number };
		onClosed?: () => void;
	},
): void {
	const invocation = getPiInvocation(opts.cliArgs, opts.cwd);
	const proc = spawn(invocation.command, invocation.args, {
		cwd: opts.cwd,
		shell: false,
		stdio: ["pipe", "pipe", "pipe"],
	});
	run.proc = proc;
	// 台账首写（P0-3）：dispatch 即留痕（子 pid/父 pid 落账），状态迁移逐次改写
	try {
		writeRecord({
			handle: run.handle,
			agent: run.agent,
			codeName: run.codeName,
			label: run.label,
			model: run.model,
			task: run.task,
			cwd: opts.cwd,
			sessionDir: run.runDir ?? runDirFor(run.handle),
			// 父会话路径（2026-11-02）：左侧列表按它把子会话挂到对应主会话下
			parentSession: run.parentSession,
			pid: proc.pid,
			ownerPid: process.pid,
			startedAt: run.startedAt,
			status: "running",
			reported: false,
			...(opts.resume ? { resumeCount: opts.resume.count, resumedAt: opts.resume.resumedAt } : {}),
		});
	} catch {
		/* 台账失败不阻派单 */
	}
	let buffer = "";
	const pending = new Map<string, (resp: any) => void>();

	// rpc 扩展 UI 子协议：对话型请求（select/confirm/input/editor）必须应答否则子进程永久阻塞；
	// 保守策略一律 cancelled——子 agent 不许代替人批准任何东西
	const answerDialog = (req: any) => {
		try {
			proc.stdin?.write(`${JSON.stringify({ type: "extension_ui_response", id: req.id, cancelled: true })}\n`);
		} catch {
			/* ignore */
		}
	};

	// rpc 严格 LF 分帧（docs/rpc.md Framing：readline 会吞 U+2028/2029，不能用）
	proc.stdout?.on("data", (data: Buffer) => {
		buffer += data.toString();
		const lines = buffer.split("\n");
		buffer = lines.pop() || "";
		for (const line of lines) {
			if (!line.trim()) continue;
			let evt: any;
			try {
				evt = JSON.parse(line);
			} catch {
				continue;
			}
			if (evt.type === "response") {
				const resolve = pending.get(evt.id);
				if (resolve) {
					pending.delete(evt.id);
					resolve(evt);
				}
				continue;
			}
			if (evt.type === "extension_ui_request") {
				answerDialog(evt);
				continue;
			}
			if (evt.type === "agent_settled" && run.status === "running") {
				// 完成信号：rpc 模式任务跑完子进程不退出（常驻等命令），等 close 会永远等不到——
				// settled = 回合结束且无排队消息，即任务终点。结算 + 推回 + 主动关停（实测事故：
				// 子 agent 早已答完 ok，宿主干等 160s 无终态，就是这里没接）
				run.endedAt = Date.now();
				run.status = isFailedResult(run.result) ? "failed" : "completed";
				markRun(run.handle, {
					status: run.status,
					endedAt: run.endedAt,
					exitCode: run.result.exitCode,
					error: run.error,
					deathReason:
						run.status === "failed"
							? classifyDeath({ killRequested: false, error: run.error, exitCode: run.result.exitCode } as RunRecord)
							: undefined,
				});
				if (run.status === "failed" && !run.error) {
					run.error = run.result.errorMessage || run.result.stderr || "(abnormal stop)";
				}
				emitAsyncProgress(pi, run);
				opts.onClosed?.();
				// 结果回传主会话（送达分档见 reportBackToMain：非完成态一律 steer 插队、完成 followUp 排队）
				reportBackToMain(pi, run);
				stopAsyncProc(run); // proc close 另行触发，那里只做 quiet 收尾防双重回传
				continue;
			}
			// 【心跳已删除 2026-11-03 用户拍板「多余」】原实现每隔 5 分钟往主会话注入一条
			// `[子 agent sa-N 进行中] …` 的 user 消息。实测：①终态本来就有 reportBackToMain
			// 自动回传（完成 followUp / 失败 steer），②实时进度看浮窗行与 subagent_list 就够，
			// ③它往会话里写 user 消息，既算 token 又污染转录（用户截图问「多余吧」）。
			// 别再加回轮询/心跳类机制——要状态就查台账/浮窗，不要往对话里灌。
			// 流式增量（2026-11-03）：与主会话同口径——子进程 message_update 是 delta-only，
			// 按 kind 攒批后走 appendEntry（只在插件宿主开，见 hostWantsStream 注释）
			if (evt.type === "message_update" && evt.assistantMessageEvent) {
				const ae = evt.assistantMessageEvent as { type?: string; delta?: string };
				if (typeof ae.delta === "string" && ae.delta) {
					if (ae.type === "text_delta") pushStreamDelta(pi, run, "text", ae.delta);
					else if (ae.type === "thinking_delta") pushStreamDelta(pi, run, "thinking", ae.delta);
				}
				continue;
			}
			if (evt.type === "message_end" && evt.message) {
				// 与同步 json 路径同一套累积口径（runSingleAgent processLine），面板快照形状一致
				const msg = evt.message as Message;
				pushDisplayMessage(run.result.messages, msg);
				if (msg.role === "assistant") {
					run.result.usage.turns++;
					const usage = msg.usage;
					if (usage) {
						run.result.usage.input += usage.input || 0;
						run.result.usage.output += usage.output || 0;
						run.result.usage.cacheRead += usage.cacheRead || 0;
						run.result.usage.cacheWrite += usage.cacheWrite || 0;
						run.result.usage.cost += usage.cost?.total || 0;
						run.result.usage.contextTokens = usage.totalTokens || 0;
					}
					if (!run.result.model && msg.model) run.result.model = msg.model;
					if (msg.stopReason) run.result.stopReason = msg.stopReason;
					if (msg.errorMessage) run.result.errorMessage = msg.errorMessage;
				}
				flushStream(pi, run); // 该条消息收尾：残余 delta 立刻冲掉
				emitAsyncProgress(pi, run);
			}
		}
	});
	proc.stderr?.on("data", (d: Buffer) => {
		run.result.stderr += d.toString();
	});
	proc.on("error", (e) => {
		run.error = e.message;
	});
	proc.on("close", (code) => {
		run.endedAt ??= Date.now();
		run.result.exitCode = code ?? 0;
		// 状态归 agent_settled 分支或 kill 管；这里是进程退出的 quiet 收尾（防双重结算/回传）
		if (run.status === "running") {
			run.status = code === 0 && !isFailedResult(run.result) ? "completed" : "failed";
			markRun(run.handle, {
				status: run.status,
				endedAt: run.endedAt,
				exitCode: run.result.exitCode,
				error: run.error,
				deathReason:
					run.status === "failed"
						? classifyDeath({ killRequested: false, error: run.error, exitCode: code ?? 0 } as RunRecord)
						: undefined,
				});
			if (run.status === "failed" && !run.error) {
				run.error = run.result.errorMessage || run.result.stderr || `(exit ${code})`;
			}
			emitAsyncProgress(pi, run);
			opts.onClosed?.();
			// 崩溃止损回灌（2026-10-23）：进程异常退出没人发 agent_settled，此前这路只置状态
			// 不回灌——402「27 轮就断」实测事故：主会话永远不知道 sa 挂了，用户问「好了吗」
			// 才发现。防双重回传由 run.status 守卫（settled 先到则这里已非 running）
			reportBackToMain(pi, run);
		}
		// 【写者必发终态帧 2026-11-19】进程退出是最后一道：不管状态是这一支定的（跑完/崩了）
		// 还是别处定的（settled / kill），退出时再推一帧终态。面板状态只该由写者驱动——
		// 读者去轮询或监听写者文件是错的方向（fs.watch 在 Windows 上还会 assert 崩）。
		// 幂等：同一 handle 重复帧只覆盖同一行，体积 ~200B。
		emitAsyncProgress(pi, run);
	});

	// 请求通道：递话/查询用；3s 无响应视为失败（不吊死调用方）
	run.request = (cmd: Record<string, unknown>) => {
		return new Promise((resolve) => {
			const id = `req-${++reqSeq}`;
			pending.set(id, resolve);
			try {
				proc.stdin?.write(`${JSON.stringify({ id, ...cmd })}\n`);
			} catch (e) {
				pending.delete(id);
				resolve({ success: false, error: String(e) });
				return;
			}
			setTimeout(() => {
				if (pending.has(id)) {
					pending.delete(id);
					resolve({ success: false, error: "timeout" });
				}
			}, 3000);
		});
	};

	emitAsyncProgress(pi, run); // 启动即推一帧（面板立刻出浮窗）
	const promptId = `prompt-${run.handle}`;
	pending.set(promptId, (resp: any) => {
		if (resp.success === false) {
			run.status = "failed";
			run.error = typeof resp.error === "string" ? resp.error : "prompt rejected";
			markRun(run.handle, { status: "failed", endedAt: Date.now(), error: run.error, deathReason: "error" });
			killAsyncRun(run);
			emitAsyncProgress(pi, run); // 终态帧：不发这一帧，面板那行就永远「处理中」（2026-11-19 实测幽灵行）
			// 派单即拒也要回灌（2026-10-23）：工具已返回「已派出 sa-N」，不回灌主会话永远
			// 不知道这单根本没起来。status 已非 running，close 收尾不会重复回灌
			reportBackToMain(pi, run);
		}
	});
	proc.stdin?.write(`${JSON.stringify({ id: promptId, type: "prompt", message: opts.task })}\n`);
}

/** 异步运行的 entry/details 载荷：形状兼容 SubagentDetails，面板 subagentSnapshot() 直接可吃。
 *
 *  【v23 帧只带「面板画一行」所需的最小集 2026-11-19】v22 已经把尾窗 20 条改成增量，
 *  但 4.7MB/会话 仍然全是消息正文——而消息正文的真值本来就在子会话 jsonl 里
 *  （转录页打开时读文件、运行中增量读尾部）。所以 v23 把 messages / usage 整块拿掉：
 *
 *  帧 = { handle, agent, status, running, startedAt, endedAt, task(首帧与终态帧),
 *          errorMessage/stderr(终态), msgCount, frameKind }
 *  单帧 ~200B → 一单 169 帧约 34KB（v21 是 69.6MB）。浮窗只画 名称/状态/任务/时间，
 *  明细一律点进子会话转录页——那里读的是文件真值，不经过帧。
 *
 *  msgCount 是给宿主的「有新消息了」信号（父会话里的 custom 帧是事后真值），
 *  frameKind 让重放区分首帧/增量/终态（老数据没这个字段 → 按快照语义处理）。
 */
function asyncDetails(run: AsyncRun): SubagentDetails {
	const first = run.sentFrames === 0;
	const final = run.status !== "running";
	const trimmed: SingleResult = {
		...run.result,
		// 生命周期真值随载荷走（2026-10-23）：run.status 是唯一事实源，落进 details 后
		// 快照、浮窗、会话回放吃同一真值（stopReason 启发式分不清回合收尾/任务收尾）
		running: run.status === "running",
		status: run.status,
		messages: [], // v23：正文不进帧（真值在子会话 jsonl）
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 }, // v23：用量不进浮窗
		stderr: final ? capStr(String(run.result.stderr ?? ""), FRAME_STDERR_MAX) : "",
		errorMessage: run.error ?? run.result.errorMessage,
	};
	if (!(first || final)) trimmed.task = ""; // 中间帧省掉 task 书（首帧/终态帧各带一次，宿主会缓存）
	return {
		mode: "single",
		agentScope: run.agentScope,
		projectAgentsDir: null,
		results: [trimmed],
		frameKind: final ? "final" : first ? "first" : "delta",
		/** 子会话里已有的消息条数：宿主拿它判断「有没有新内容」，转录页据此增量读文件 */
		msgCount: run.result.messages.length,
	} as SubagentDetails;
}

/** 结果回传主会话（2026-10-23 送达分档，用户拍板「失败插队、完成排队」；2026-11-13 用户
 *  又补一条「子 agent 不管因为什么结束都要给主 agent 一个回复」→ killed 也回传，
 *  不然主会话不知道那单已经死了，还以为在跑）——
 *  失败/已终止 → deliverAs:"steer"（回合边界插队，主会话忙也下一轮必见，不被排队压住）；
 *  完成 → deliverAs:"followUp"（排队不打断，完成是常态不抢跑）。
 *  失败文本带原因（error/errorMessage/stderr 截断）——主会话不用再 collect 就知道为什么挂。
 *  双重回传由 run.status 守卫与 reported 台账防住（close/拒单分支只在结算时进这里一次）。
 *
 *  ⚠️ followUp 的真实送达时机（pi-agent-core/dist/agent-loop.js:197）：**只有主 agent
 *  没有工具要调的那一刻**才取队列。所以主 agent 自己 sleep 轮询 = 把回传关在门外，
 *  越等越晚——禁轮询的硬拦截见 registerGuardToolCall。 */
function reportBackToMain(pi: ExtensionAPI, run: AsyncRun): void {
	if (run.status !== "completed" && run.status !== "failed" && run.status !== "killed") return;
	const output = truncateParallelOutput(getResultOutput(run.result));
	const head = run.status === "completed" ? "完成" : run.status === "killed" ? "已终止" : "失败";
	const reason =
		run.status === "failed"
			? String(run.error || run.result.errorMessage || run.result.stderr || "").trim()
			: run.status === "killed"
				? "用户主动终止（subagent_kill / 会话侧停止），已产生的文件改动不会自动撤销"
				: "";
	// 前缀契约（改格式必同步两处消费方）：piCore 的 message_start 实时上屏正则 +
	// webview 的 addUser / queue 回报卡片正则，三处一起改
	const text = `[子 agent ${run.handle} ${head}] ${run.agent}: ${reason ? reason.slice(0, 300) + " —— " : ""}${output.slice(0, 2000)}`;
	// 送达才算 reported（2026-11-18 事故）：扩展 runtime 失效时 sendUserMessage 直接抛错，
	// 而原来「发出即记 reported:true」会把这单写成已回传——排查时看不见真相（实测 sa-101~106
	// 全部丢了回传，台账却跟没事一样）。现在等 promise：成功才落 reported，失败大声喊
	// （台账 reported:false 就是面板的「回传未达」提示，这是唯一观测面）
	try {
		Promise.resolve(
			pi.sendUserMessage(text, {
				deliverAs: run.status === "completed" ? "followUp" : "steer",
			}),
		).then(
			() => markRun(run.handle, { reported: true }),
			(e: unknown) => console.error("[subagent-harness] 回传主会话失败:", (e as Error)?.stack ?? e),
		);
	} catch (e) {
		/* 主会话不可达（关闭中/扩展 runtime 已失效）时静默——但必须留痕 */
		console.error("[subagent-harness] 回传主会话抛错:", (e as Error)?.stack ?? e);
	}
}

/** 插件宿主标记（piSdk 加载时设）：只有插件里才转发 delta 级流式，CLI/TUI 保持按条——
 *  转发通道是 appendEntry，CLI 会落盘，逐 delta 会把父会话撑成几十 MB。 */
function hostWantsStream(): boolean {
	return process.env.PI_HOST === "pi-vscode";
}

/** 攒批转发子进程的 delta（与主会话 webview 的 'delta'/'thinking' 同一口径） */
function pushStreamDelta(pi: ExtensionAPI, run: AsyncRun, kind: "text" | "thinking", text: string): void {
	if (!text || !hostWantsStream()) return;
	if (!run.streamBuf) run.streamBuf = { kind, text: "", timer: null };
	const buf = run.streamBuf;
	// 换类型（text ↔ thinking）先把手里的冲掉，保证页面顺序不乱
	if (buf.kind !== kind && buf.text) flushStream(pi, run);
	buf.kind = kind;
	buf.text += text;
	if (buf.timer) return;
	buf.timer = setTimeout(() => flushStream(pi, run), 120);
	if (buf.timer.unref) buf.timer.unref();
}

function flushStream(pi: ExtensionAPI, run: AsyncRun): void {
	const buf = run.streamBuf;
	if (!buf) return;
	if (buf.timer) {
		clearTimeout(buf.timer);
		buf.timer = null;
	}
	const text = buf.text;
	buf.text = "";
	if (!text) return;
	try {
		pi.appendEntry("subagent-async-stream", { handle: run.handle, kind: buf.kind, text });
	} catch {
		/* 通道不可用时静默：流式只是体验，不许影响任务 */
	}
}

function emitAsyncProgress(pi: ExtensionAPI, run: AsyncRun) {
	const detail = asyncDetails(run); // 一次算好，两条通道吃同一份（别各算一次：帧是增量的，算两次就重发）
	let delivered = false;
	// appendEntry 发 entry_appended 事件给会话订阅者（面板 piCore 消费），不进 LLM 上下文；
	// 同时落 session 文件，会话恢复后可回看（renderEntryRenderer 未注册，TUI 不展示，无噪音）
	try {
		pi.appendEntry("subagent-async", {
			handle: run.handle,
			status: run.status,
			startedAt: run.startedAt,
			endedAt: run.endedAt,
			detail,
		});
		delivered = true;
	} catch (e) {
		// 🚨 不许静默（2026-11-02 事故教训：entry 不落盘排查盲了两天）——喊出来
		console.error("[subagent-harness] appendEntry 失败:", (e as Error)?.stack ?? e);
	}
	// 【v27 删掉 frames.jsonl 双写（2026-11-18）】原「帧真值自写（2026-11-02 段 3）」的
	// 理由是「SDK 宿主下 custom 帧不落盘」，但 2026-11-17 实测已推翻（299MB 父会话里
	// 266.7MB 全是 custom 帧）。既然是冗余备份就必须两条腿一起改：重放已收敛到
	// 「只读父会话 custom:subagent-async 帧」（piCore.replaySubagentHistoryInner），
	// 这里再写一份就是两份真值 + 每单多几十 MB 磁盘。别再把这行加回来——pi 落盘是唯一真值。
	// 游标前移只在真送达之后：送达失败还前移 → 那段消息永久消失（面板与重放都补不回来）
	if (delivered) {
		run.sentMsgs = run.result.messages.length;
		run.sentFrames++;
	}
}

/** 纯等待型命令识别（禁轮询硬拦截用）。只认「整条命令就是等」的几种写法：
 *  正常业务命令里夹 sleep（`npm test && sleep 1`）不命中，不干涉正经用途。 */
function isPureWaitCommand(cmd: string): boolean {
	const c = cmd.trim();
	return (
		/^sleep\s+\d+(?:\.\d+)?[smhd]?\s*;?$/i.test(c) || // sleep 150 / sleep 2.5s
		/^(?:ba)?sh\s+-c\s+['"]?sleep\s+\d+(?:\.\d+)?[smhd]?['"]?\s*;?$/i.test(c) || // bash -c "sleep 150"
		/^start-sleep\s+(?:-s(?:econds)?\s+)?\d+\s*;?$/i.test(c) || // PowerShell
		/^(?:while|until|for)\b[\s\S]*\bsleep\b[\s\S]*\bdone\s*$/i.test(c) // 轮询循环
	);
}

/** 停 rpc 子进程：stdin EOF（rpc 优雅 shutdown），5s 不退 SIGKILL 兕底；不改 status（调用方负责） */
function stopAsyncProc(run: AsyncRun) {
	try {
		run.proc.stdin?.end();
	} catch {
		/* ignore */
	}
	setTimeout(() => {
		try {
			if (!run.proc.killed) run.proc.kill("SIGKILL");
		} catch {
			/* ignore */
		}
	}, 5000);
}

/** 用户主动终止：置 killed 态 + 台账落死因，再停进程。**回传由调用方负责**（subagent_kill
 *  工具里调 reportBackToMain）——本函数保持单一职责，不动主会话 */
function killAsyncRun(run: AsyncRun) {
	if (run.status !== "running") return;
	run.status = "killed";
	markRun(run.handle, { status: "killed", endedAt: Date.now(), killRequested: true, deathReason: "killed" });
	stopAsyncProc(run);
}

/** 单名（v24，2026-11-19 用户拍板「父给子编个合适的职务·姓名」）：父 agent 自己取，
 *  显示在浮窗行 / 会话名 / 台账。不传 = 沿用随机「职务 · 代号」。 */
const NameSchema = Type.String({
	description: 'Display name for this run, e.g. "审阅者 · 微澜". Pick 职务 · 姓名 yourself so concurrent runs are distinguishable; omit to get a random codename.',
});

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	name: Type.Optional(NameSchema),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	name: Type.Optional(NameSchema),
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
	name: Type.Optional(NameSchema),
	resumeHandle: Type.Optional(
		Type.String({
			description:
				'中断后接着跑：传旧 run 的 handle（见 subagent_list），复用它的会话目录与会话文件（pi 原生 `-c`），不重读上下文、不新建一单。传了它 agent/name 一律忽略（沿用旧单的 agent 定义、model、展示名、label）；task 只写「接下来继续做什么」，旧 task 已在会话里，不要重发。只支持 single（后台）模式。',
		}),
	),
	async: Type.Optional(
		Type.Boolean({
			description:
				"Background dispatch (single mode only). **Default true** — the call returns a handle immediately, the agent runs in the background and reports back when done, so the main session is NOT blocked. Set async:false ONLY when the user is waiting for this one result inline. After dispatching, do NOT poll or wait (no sleep loops, no subagent_list loops) — end your turn and the completion message will start a new one.",
				default: true,
		}),
	),
});

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to specialized subagents with isolated context.",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			// v24（2026-11-19 用户拍板）：父给子取名——随机代号听着乱，父往往知道这单干什么
			"Each item accepts an optional name (e.g. \"审阅者 · 微澜\") shown in the run list, session title and ledger; pick a 职务 · 姓名 yourself so concurrent runs stay distinguishable. Omit it and a random codename is used.",
			"BLOCKING POLICY (user rule 2026-11-26: 使用子 agent 不能阻碍主 agent): single-mode dispatch is BACKGROUND BY DEFAULT — you get a handle back immediately and the main session keeps working. Only pass async:false when the user is sitting there waiting for this one result inside this turn. Parallel (tasks) and chain modes are inherently in-turn.",
			"`name` is a display hint only: every run always gets a 职务 · 代号 (e.g. 「施工 · 微澜」), and your name is shown as the task label (「施工 · 微澜 — 工单45 返修4」). Do not try to encode the role into name — omit it and the codename still appears.",
			"async (single mode only) returns a handle immediately — the main session stays free; progress auto-reports and results are pushed back when done. Manage with subagent_list / subagent_collect / subagent_steer / subagent_kill.",
			// 【不要轮询（2026-11-13 用户截图实测：主 agent 靠 `sleep 150` 硬等后台单）】
			// 完成回传走 followUp，而 followUp 只在**回合边界**送达：轮询不但不早，反而把回传
			// 押在队列里（用户看到的就是「Working… 排队 1 条」），比干完活就收手更慢。
			// 模型没这个先验就会自己发明 sleep 轮询，工具描述是唯一能说清的地方。
			"After an async dispatch: do NOT poll. No subagent_list loops, no `sleep N` / wait commands to \"check later\", no busy-waiting of any kind. Just finish what you were doing and end your turn — the completion/failure message is delivered automatically and starts a new turn. Polling keeps the turn busy, which holds that message in the queue (it is only delivered at a turn boundary), so waiting actively makes you later.",
			"To continue an interrupted run (402/断线/killed) pass resumeHandle — it reuses the same session, no re-reading. Do not re-dispatch a fresh agent for an interrupted run.",
			`Default agent scope is "user" (from ${path.join(getAgentDir(), "agents")}).`,
			`To enable project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
		].join(" "),
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const agentScope: AgentScope = params.agentScope ?? "user";
			const dispatchDefaults: DispatchDefaults = {
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
			};
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = discovery.agents;
			const confirmProjectAgents = params.confirmProjectAgents ?? true;

			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

			const makeDetails =
				(mode: "single" | "parallel" | "chain") =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					agentScope,
					projectAgentsDir: discovery.projectAgentsDir,
					results,
				});

			if (!params.resumeHandle && modeCount !== 1) {
				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [
						{
							type: "text",
							text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
						},
					],
					details: makeDetails("single")([]),
				};
			}

			if (
				(agentScope === "project" || agentScope === "both") &&
				confirmProjectAgents &&
				ctx.hasUI &&
				!ctx.isProjectTrusted()
			) {
				const requestedAgentNames = new Set<string>();
				if (params.chain) for (const step of params.chain) requestedAgentNames.add(step.agent);
				if (params.tasks) for (const t of params.tasks) requestedAgentNames.add(t.agent);
				if (params.agent) requestedAgentNames.add(params.agent);

				const projectAgentsRequested = Array.from(requestedAgentNames)
					.map((name) => agents.find((a) => a.name === name))
					.filter((a): a is AgentConfig => a?.source === "project");

				if (projectAgentsRequested.length > 0) {
					const names = projectAgentsRequested.map((a) => a.name).join(", ");
					const dir = discovery.projectAgentsDir ?? "(unknown)";
					const ok = await ctx.ui.confirm(
						"Run project-local agents?",
						`Agents: ${names}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
					);
					if (!ok)
						return {
							content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
							details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						};
				}
			}

			// ── A3：续跑（工单46，2026-11-26）——复用旧 handle + 旧 sessionDir，`-c` 接着上下文跑 ──
			// 用户拍板口径：「A 肯定他妈的得能『继续』啊，重开多费钱」。派单本来的做法是每次
			// newHandle()+新目录，于是 402/断线/被杀之后只能新开一单、靠 worktree+REPORT 人肉补上下文：
			// 代码不用重做，但否决过的方案/踩过的坑/边界全丢（= 白烧一份 token）。
			// 这里不换 handle（面板/浮窗按 handle 打开转录，换 handle 就指不到旧转录了）。
			// 只做 async single：同步路要同时改 runSingleAgent 的 handle/台账/参数三处，超过 10 行，
			// 按工单口径明确排除（见 REPORT-t46 遗留）。
			if (params.resumeHandle) {
				const resumeHandle = params.resumeHandle;
				if (hasChain || hasTasks) {
					return {
						content: [{ type: "text", text: "resumeHandle 只支持 single 模式（续一场已有的子会话）。" }],
						details: makeDetails("single")([]),
					};
				}
				if (params.async === false) {
					return {
						content: [
							{
								type: "text",
								text: "resumeHandle 只支持后台(async)模式：续跑是长任务，同步续跑会把主回合占满。",
							},
						],
						details: makeDetails("single")([]),
					};
				}
				if (!params.task) {
					return {
						content: [
							{
								type: "text",
								// 旧 task 已经在那条会话里了：再发一遍既费 token 又会把上下文弄重复
								text: `续跑 ${resumeHandle} 需要 task：写明「接下来继续做什么」（旧 task 已在会话里，不要重发）。`,
							},
						],
						details: makeDetails("single")([]),
					};
				}
				// 硬错误一律拒（不许静默落成新单）：handle 不存在 / 还在跑 / 转录已清 / 目录没了 / 没 jsonl
				const plan = planResume(resumeHandle, {
					readRecord,
					isLive: (h) => asyncRuns.get(h)?.status === "running",
				});
				if (!plan.ok) {
					return { content: [{ type: "text", text: plan.error }], details: makeDetails("single")([]) };
				}
				const rec = plan.record;
				// 沿用旧单的 agent 定义（台账只存了展示名，反推回注册名再查一次）
				const resumeAgentName = inferAgentName(rec);
				const agent =
					agents.find((a) => a.name === resumeAgentName) ?? agents.find((a) => a.name === "worker");
				if (!agent) {
					const available = agents.map((a) => a.name).join(", ") || "none";
					return {
						content: [
							{
								type: "text",
								text: `不能续跑 ${rec.handle}：找不到原 agent 定义「${resumeAgentName}」（现有：${available}）`,
							},
						],
						details: makeDetails("single")([]),
					};
				}
				const resumeModel = agent.model ?? dispatchDefaults.model;
				const run: AsyncRun = {
					// 不换 handle、不换目录：面板/浮窗按 handle 打开转录，换了就指不到旧转录
					handle: rec.handle,
					agent: rec.agent, // 沿用旧展示名（「职务 · 代号」）
					codeName: rec.codeName,
					label: rec.label,
					agentSource: agent.source,
					agentScope,
					// 台账保留原 task：这单的「历史任务」没变，新指令只喂给子进程（另传 opts.task）
					task: rec.task,
					model: resumeModel,
					runDir: rec.sessionDir,
					parentSession: rec.parentSession,
					startedAt: rec.startedAt, // 续跑不是新单：原 startedAt 不覆盖
					status: "running",
					result: {
						agent: rec.agent,
						agentSource: agent.source,
						handle: rec.handle,
						task: rec.task,
						exitCode: 0,
						messages: [], // 本轮新消息：历史正文真值在子会话 jsonl 里（转录页读文件）
						stderr: "",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
						model: resumeModel,
					},
					sentMsgs: 0,
					sentFrames: 0,
					proc: undefined as unknown as ChildProcess,
				};
				asyncRuns.set(rec.handle, run);
				const cliArgs = resumeCliArgs({
					sessionDir: rec.sessionDir,
					sessionFile: plan.sessionFile, // 指哪打哪：-c 会按 cwd 找、找不到就静默新建
					model: resumeModel,
					tools: agent.tools,
					excludeTools: CHILD_EXCLUDE_TOOLS, // 孙 agent 封禁（同派单路）
					thinking: agent.model ? undefined : dispatchDefaults.thinkingLevel,
				});
				let tmpPromptDir: string | null = null;
				let tmpPromptPath: string | null = null;
				if (agent.systemPrompt?.trim()) {
					const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
					tmpPromptDir = tmp.dir;
					tmpPromptPath = tmp.filePath;
					cliArgs.push("--append-system-prompt", tmpPromptPath);
				}
				startAsyncRun(pi, run, {
					// 用旧记录的 cwd：会话记录的 working directory 是派单那刻的，别拿现在的主 cwd 去猜
					cwd: rec.cwd || params.cwd || ctx.cwd,
					cliArgs,
					task: params.task,
					resume: { count: plan.resumeCount, resumedAt: Date.now() },
					onClosed: () => {
						if (tmpPromptPath)
							try {
								fs.unlinkSync(tmpPromptPath);
							} catch {
								/* ignore */
							}
						if (tmpPromptDir)
							try {
								fs.rmdirSync(tmpPromptDir);
							} catch {
								/* ignore */
							}
					},
				});
				return {
					content: [
						{
							type: "text",
							text: `已续跑 ${rec.handle}（${rec.agent}）：复用旧会话目录（第 ${plan.resumeCount} 次续跑），不重读上下文。\nsubagent_list 查进度 / subagent_collect ${rec.handle} 取结果 / subagent_steer ${rec.handle} 递话 / subagent_kill ${rec.handle} 终止。`,
						},
					],
					details: asyncDetails(run),
				};
			}

			// ── A2：异步派发（single 模式专用）——立即返回句柄，子进程后台跑，不绑主回合 signal ──
			// 【2026-11-26 用户实报「使用子 agent 不能阻碍主 agent」】默认改成**后台**：
			// 之前 default:false = 同步等，只要忘传 async 就把主会话占满一整个回合。
			// 现在：single 模式不传 async → 后台；只有显式 async:false 才同步。
			const wantAsync = params.async === undefined ? hasSingle && !hasChain && !hasTasks : params.async === true;
			if (wantAsync) {
				if (hasChain || hasTasks || !hasSingle) {
					return {
						content: [{ type: "text", text: "async: true 仅支持 single 模式（agent + task）。" }],
						details: makeDetails("single")([]),
					};
				}
				// 名字随便取的异步半边（同 runSingleAgent 处注释）：未注册名按 worker 定义跑，
				// 但 handle/会话名/展示名都用调用方给的原名——面板侧 guard 只归位调用参数，
				// 子进程这边不兜底就 Unknown agent
				const requestedName = String(params.agent);
				const agent = agents.find((a) => a.name === requestedName) ?? agents.find((a) => a.name === "worker");
				if (!agent) {
					const available = agents.map((a) => a.name).join(", ") || "none";
					return {
						content: [{ type: "text", text: `Unknown agent: "${params.agent}". Available: ${available}` }],
						details: makeDetails("single")([]),
					};
				}
				// 展示名 = 职务 · 随机代号（同 runSingleAgent 处注释）：本单派发时取一次，
				// 写进 run/result/会话名——台账与帧都落这个值，重载后不会变
				const names = resolveRunNames(requestedName, params.name);
				const displayName = names.codeName;
				const handle = newHandle();
				// 【TDZ 修复 2026-11-03】本单会话目录必须在下面 run 字面量之前算：v8 按项目分桶重构
				// 把 `const runDir` 挪到了字面量之后，而字面量里要 `runDir`——async 派单 100% 抛
				// "Cannot access 'runDir' before initialization"（同步单走另一个函数，不受影响；
				// harness 不在 tsc 工程里，编译器也看不见这个错，只能等运行时爆）
				const runDir = runDirFor(handle, params.cwd ?? ctx.cwd); // 按项目分桶（2026-11-02）
				try { fs.mkdirSync(runDir, { recursive: true }); } catch { /* 目录失败在 spawn 侧暴露 */ }
				const run: AsyncRun = {
					handle,
					agent: displayName,
					codeName: names.codeName,
					label: names.label,
					agentSource: agent.source,
					agentScope,
					task: params.task!,
					model: agent.model,
					runDir,
					parentSession: ctx.sessionManager?.getSessionFile?.(),
					startedAt: Date.now(),
					status: "running",
					result: {
						agent: displayName,
						agentSource: agent.source,
						// 【句柄随载荷走 2026-11-03】同步单从 v6 就带 handle，异步单漏了：快照没有句柄，
						// 面板三条上报路就全退回 toolCallId 当行 id（带 sa-N 的 entry 帧另算一个）——
						// 一次 async 派单在浮窗里变成两行，会话重载回放 toolResult.details 时再各造一行
						// （实测 3 行同单，pi-chat-debug.log 05:22:18 三条 call_00_ET_* 铁证）
						handle,
						task: params.task!,
						exitCode: 0,
						messages: [],
						stderr: "",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
						model: agent.model,
					},
					sentMsgs: 0,
					sentFrames: 0,
					proc: undefined as unknown as ChildProcess,
				};
				asyncRuns.set(handle, run);

				// rpc 子进程：递话/优雅停止都靠 stdin 通道（json 模式没有）
				// 🚫 永不传 --no-session（审计红线，同 runSingleAgent 处注释）：子 agent 会话必须落盘，
				// 落盘即审计、即恢复、即展示（需求文档 P0-1）。
				const cliArgs: string[] = ["--mode", "rpc"];
				const inheritsDispatchConfig = !agent.model;
				if (agent.model) cliArgs.push("--model", agent.model);
				else {
					if (dispatchDefaults.model) cliArgs.push("--model", dispatchDefaults.model);
					if (inheritsDispatchConfig && dispatchDefaults.thinkingLevel)
						cliArgs.push("--thinking", dispatchDefaults.thinkingLevel);
				}
				if (agent.tools && agent.tools.length > 0) cliArgs.push("--tools", agent.tools.join(","));
				cliArgs.push("--exclude-tools", CHILD_EXCLUDE_TOOLS); // 孙 agent 封禁（同同步路）
				// 可读会话名（同 runSingleAgent 处注释）：异步单同样要能在面板/pi Resume 里认出任务
				cliArgs.push("--name", sessionLabel(displayName, params.task ?? ""));
				// 会话落盘（P0-1，2026-10-30）：每单独立 --session-dir，handle ↔ 子会话目录
				// 一一对应（台账记指针）——子 agent 记录不再绑父会话，「新开项目找不到
				// 子 agent」的治本。禁 --no-session 红线见 runSingleAgent 处注释。
				cliArgs.push("--session-dir", runDir);
				let tmpPromptDir: string | null = null;
				let tmpPromptPath: string | null = null;
				if (agent.systemPrompt?.trim()) {
					const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
					tmpPromptDir = tmp.dir;
					tmpPromptPath = tmp.filePath;
					cliArgs.push("--append-system-prompt", tmpPromptPath);
				}
				startAsyncRun(pi, run, {
					cwd: params.cwd ?? ctx.cwd,
					cliArgs,
					task: params.task!,
					onClosed: () => {
						// 子进程读完 system prompt 临时文件才安全；挂 close 兜底清理（同步路径在 finally 删，异步没那个时机）
						if (tmpPromptPath)
							try {
								fs.unlinkSync(tmpPromptPath);
							} catch {
								/* ignore */
							}
						if (tmpPromptDir)
							try {
								fs.rmdirSync(tmpPromptDir);
							} catch {
								/* ignore */
							}
					},
				});
				return {
					content: [
						{
							type: "text",
							text: `已派出 ${handle}（${agent.name}）后台执行，主会话不阻塞。\nsubagent_list 查进度 / subagent_collect ${handle} 取结果 / subagent_steer ${handle} 递话 / subagent_kill ${handle} 终止。完成、失败、被终止都会自动回传一条消息——不要自己 sleep 轮询。`,
						},
					],
					details: asyncDetails(run),
				};
			}

			if (params.chain && params.chain.length > 0) {
				const results: SingleResult[] = [];
				let previousOutput = "";

				for (let i = 0; i < params.chain.length; i++) {
					const step = params.chain[i];
					const taskWithContext = step.task.replace(/\{previous\}/g, previousOutput);

					// Create update callback that includes all previous results
					const chainUpdate: OnUpdateCallback | undefined = onUpdate
						? (partial) => {
								// Combine completed results with current streaming result
								const currentResult = partial.details?.results[0];
								if (currentResult) {
									const allResults = [...results, currentResult];
									onUpdate({
										content: partial.content,
										details: makeDetails("chain")(allResults),
									});
								}
							}
						: undefined;

					const result = await runSingleAgent(
						ctx.cwd,
						dispatchDefaults,
						agents,
						step.agent,
						taskWithContext,
						step.cwd,
						i + 1,
						signal,
						chainUpdate,
						makeDetails("chain"),
						ctx.sessionManager?.getSessionFile?.(),
						step.name,
					);
					results.push(result);

					const isError = isFailedResult(result);
					if (isError) {
						const errorMsg = getResultOutput(result);
						return {
							content: [{ type: "text", text: `Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}` }],
							details: makeDetails("chain")(results),
							isError: true,
						};
					}
					previousOutput = getFinalOutput(result.messages);
				}
				return {
					content: [{ type: "text", text: getFinalOutput(results[results.length - 1].messages) || "(no output)" }],
					details: makeDetails("chain")(results),
				};
			}

			if (params.tasks && params.tasks.length > 0) {
				if (params.tasks.length > MAX_PARALLEL_TASKS)
					return {
						content: [
							{
								type: "text",
								text: `Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
							},
						],
						details: makeDetails("parallel")([]),
					};

				// Track all results for streaming updates
				const allResults: SingleResult[] = new Array(params.tasks.length);

				// Initialize placeholder results
				for (let i = 0; i < params.tasks.length; i++) {
					allResults[i] = {
						agent: params.tasks[i].agent,
						agentSource: "unknown",
						task: params.tasks[i].task,
						exitCode: -1, // -1 = still running
						messages: [],
						stderr: "",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
					};
				}

				const emitParallelUpdate = () => {
					if (onUpdate) {
						const running = allResults.filter((r) => r.exitCode === -1).length;
						const done = allResults.filter((r) => r.exitCode !== -1).length;
						onUpdate({
							content: [
								{ type: "text", text: `Parallel: ${done}/${allResults.length} done, ${running} running...` },
							],
							details: makeDetails("parallel")([...allResults]),
						});
					}
				};

				const results = await mapWithConcurrencyLimit(params.tasks, MAX_CONCURRENCY, async (t, index) => {
					const result = await runSingleAgent(
						ctx.cwd,
						dispatchDefaults,
						agents,
						t.agent,
						t.task,
						t.cwd,
						undefined,
						signal,
						// Per-task update callback
						(partial) => {
							if (partial.details?.results[0]) {
								allResults[index] = partial.details.results[0];
								emitParallelUpdate();
							}
						},
						makeDetails("parallel"),
						ctx.sessionManager?.getSessionFile?.(),
						t.name,
					);
					allResults[index] = result;
					emitParallelUpdate();
					return result;
				});

				const successCount = results.filter((r) => !isFailedResult(r)).length;
				const summaries = results.map((r) => {
					const output = truncateParallelOutput(getResultOutput(r));
					const status = isFailedResult(r)
						? `failed${r.stopReason && r.stopReason !== "end" ? ` (${r.stopReason})` : ""}`
						: "completed";
					return `### [${r.agent}] ${status}\n\n${output}`;
				});
				return {
					content: [
						{
							type: "text",
							text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
						},
					],
					details: makeDetails("parallel")(results),
				};
			}

			if (params.agent && params.task) {
				const result = await runSingleAgent(
					ctx.cwd,
					dispatchDefaults,
					agents,
					params.agent,
					params.task,
					params.cwd,
					undefined,
					signal,
					onUpdate,
					makeDetails("single"),
					ctx.sessionManager?.getSessionFile?.(),
					params.name,
				);
				const isError = isFailedResult(result);
				if (isError) {
					const errorMsg = getResultOutput(result);
					return {
						content: [{ type: "text", text: `Agent ${result.stopReason || "failed"}: ${errorMsg}` }],
						details: makeDetails("single")([result]),
						isError: true,
					};
				}
				return {
					content: [{ type: "text", text: getFinalOutput(result.messages) || "(no output)" }],
					details: makeDetails("single")([result]),
				};
			}

			const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
			return {
				content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
				details: makeDetails("single")([]),
			};
		},

		renderCall(args, theme, _context) {
			const scope: AgentScope = args.agentScope ?? "user";
			if (args.chain && args.chain.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `chain (${args.chain.length} steps)`) +
					theme.fg("muted", ` [${scope}]`);
				for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
					const step = args.chain[i];
					// Clean up {previous} placeholder for display
					const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
					const preview = cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
					text +=
						"\n  " +
						theme.fg("muted", `${i + 1}.`) +
						" " +
						theme.fg("accent", step.agent) +
						theme.fg("dim", ` ${preview}`);
				}
				if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			if (args.tasks && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const t of args.tasks.slice(0, 3)) {
					const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
					text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = args.agent || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				theme.fg("accent", agentName) +
				theme.fg("muted", ` [${scope}]`);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const details = result.details as SubagentDetails | undefined;
			if (!details || details.results.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}

			const mdTheme = getMarkdownTheme();

			const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
				const toShow = limit ? items.slice(-limit) : items;
				const skipped = limit && items.length > limit ? items.length - limit : 0;
				let text = "";
				if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
				for (const item of toShow) {
					if (item.type === "text") {
						const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
						text += `${theme.fg("toolOutput", preview)}\n`;
					} else {
						text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
					}
				}
				return text.trimEnd();
			};

			if (details.mode === "single" && details.results.length === 1) {
				const r = details.results[0];
				const isError = isFailedResult(r);
				const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = getFinalOutput(r.messages);

				if (expanded) {
					const container = new Container();
					let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
					if (isError && r.stopReason) header += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
					container.addChild(new Text(header, 0, 0));
					if (isError && r.errorMessage)
						container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
					container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
					if (displayItems.length === 0 && !finalOutput) {
						container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
					} else {
						for (const item of displayItems) {
							if (item.type === "toolCall")
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
						}
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}
					}
					const usageStr = formatUsageStats(r.usage, r.model);
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
					}
					return container;
				}

				let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
				if (isError && r.stopReason) text += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
				if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
				else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
				else {
					text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
					if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				}
				const usageStr = formatUsageStats(r.usage, r.model);
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}

			const aggregateUsage = (results: SingleResult[]) => {
				const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
				for (const r of results) {
					total.input += r.usage.input;
					total.output += r.usage.output;
					total.cacheRead += r.usage.cacheRead;
					total.cacheWrite += r.usage.cacheWrite;
					total.cost += r.usage.cost;
					total.turns += r.usage.turns;
				}
				return total;
			};

			if (details.mode === "chain") {
				const successCount = details.results.filter((r) => r.exitCode === 0).length;
				const icon = successCount === details.results.length ? theme.fg("success", "✓") : theme.fg("error", "✗");

				if (expanded) {
					const container = new Container();
					container.addChild(
						new Text(
							icon +
								" " +
								theme.fg("toolTitle", theme.bold("chain ")) +
								theme.fg("accent", `${successCount}/${details.results.length} steps`),
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(
								`${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", r.agent)} ${rIcon}`,
								0,
								0,
							),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const stepUsage = formatUsageStats(r.usage, r.model);
						if (stepUsage) container.addChild(new Text(theme.fg("dim", stepUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view
				let text =
					icon +
					" " +
					theme.fg("toolTitle", theme.bold("chain ")) +
					theme.fg("accent", `${successCount}/${details.results.length} steps`);
				for (const r of details.results) {
					const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				const usageStr = formatUsageStats(aggregateUsage(details.results));
				if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "parallel") {
				const running = details.results.filter((r) => r.exitCode === -1).length;
				const successCount = details.results.filter((r) => r.exitCode !== -1 && !isFailedResult(r)).length;
				const failCount = details.results.filter((r) => r.exitCode !== -1 && isFailedResult(r)).length;
				const isRunning = running > 0;
				const icon = isRunning
					? theme.fg("warning", "⏳")
					: failCount > 0
						? theme.fg("warning", "◐")
						: theme.fg("success", "✓");
				const status = isRunning
					? `${successCount + failCount}/${details.results.length} done, ${running} running`
					: `${successCount}/${details.results.length} tasks`;

				if (expanded && !isRunning) {
					const container = new Container();
					container.addChild(
						new Text(
							`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = isFailedResult(r) ? theme.fg("error", "✗") : theme.fg("success", "✓");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(`${theme.fg("muted", "─── ") + theme.fg("accent", r.agent)} ${rIcon}`, 0, 0),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const taskUsage = formatUsageStats(r.usage, r.model);
						if (taskUsage) container.addChild(new Text(theme.fg("dim", taskUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view (or still running)
				let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
				for (const r of details.results) {
					const rIcon =
						r.exitCode === -1
							? theme.fg("warning", "⏳")
							: isFailedResult(r)
								? theme.fg("error", "✗")
								: theme.fg("success", "✓");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0)
						text += `\n${theme.fg("muted", r.exitCode === -1 ? "(running...)" : "(no output)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				if (!isRunning) {
					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				}
				if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
		},
	});

	// ── A2+B 配套工具：异步子 agent 生命周期管理（调研报告 §3 句柄四件套）──

	pi.registerTool({
		name: "subagent_list",
		label: "Subagent List",
		description:
			"List async subagent runs (handles, status, elapsed time, usage). Check on background agents dispatched with subagent async:true. Do not poll it: call it only when the user asks about status.",
		parameters: Type.Object({}),
		async execute() {
			const runs = [...asyncRuns.values()];
			// 台账历史段（P0-3）：内存注册表外的单子也看得见——「列表状态全没」的治本
			const past = readAllRuns()
				.filter((r) => !asyncRuns.has(r.handle))
				.slice(0, 8);
			if (runs.length === 0 && past.length === 0) {
				return { content: [{ type: "text", text: "当前无后台子 agent。" }] };
			}
			const lines = runs.map((r) => {
				const elapsed = Math.round(((r.endedAt ?? Date.now()) - r.startedAt) / 1000);
				return `${r.handle} [${r.status}] ${r.agent} ${elapsed}s ${formatUsageStats(r.result.usage, r.result.model)} — ${r.task.slice(0, 60)}`;
			});
			for (const p of past) {
				const elapsed = Math.round(((p.endedAt ?? Date.now()) - p.startedAt) / 1000);
				lines.push(
					`${p.handle} [${p.status}${p.deathReason ? "/" + p.deathReason : ""}] ${p.agent} ${elapsed}s — ${p.task.slice(0, 60)}${p.reported === false ? "（回传未达）" : ""}（台账）`,
				);
			}
			// details 带 parallel 形状：面板浮窗可整屏展示后台任务列表
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					mode: "parallel",
					agentScope: runs[0]?.agentScope ?? "user",
					projectAgentsDir: null,
					results: runs.slice(-8).map((r) => ({
						...r.result,
						messages: r.result.messages.slice(-ASYNC_MESSAGE_TAIL),
					})),
				},
			};
		},
	});

	pi.registerTool({
		name: "subagent_collect",
		label: "Subagent Collect",
		description: "Fetch the full result of an async subagent run by handle.",
		parameters: Type.Object({
			handle: Type.String({ description: 'Run handle from dispatch result or subagent_list, e.g. "sa-1"' }),
		}),
		async execute(_toolCallId, params) {
			const run = asyncRuns.get(params.handle);
			if (!run) {
				return {
					content: [
						{ type: "text", text: `无此 handle：${params.handle}（进程重启后后台任务丢失，用 subagent_list 查现存任务）` },
					],
				};
			}
			if (run.status === "running") {
				const elapsed = Math.round((Date.now() - run.startedAt) / 1000);
				return {
					content: [{ type: "text", text: `${run.handle}（${run.agent}）仍在运行中（${elapsed}s），稍后再取结果。` }],
				};
			}
			const output = truncateParallelOutput(getResultOutput(run.result));
			return {
				content: [{ type: "text", text: `[${run.handle} ${run.status}] ${run.agent}\n\n${output}` }],
				details: { mode: "single", agentScope: run.agentScope, projectAgentsDir: null, results: [run.result] },
			};
		},
	});

	pi.registerTool({
		name: "subagent_steer",
		label: "Subagent Steer",
		description:
			"Send a message to a RUNNING async subagent (mid-run steering). Delivered at the agent's turn boundary — it does NOT interrupt a tool currently executing. If you need it dead instead, use subagent_kill.",
		parameters: Type.Object({
			handle: Type.String({ description: 'Run handle, e.g. "sa-1"' }),
			message: Type.String({ description: "Message to deliver to the subagent" }),
		}),
		async execute(_toolCallId, params) {
			const run = asyncRuns.get(params.handle);
			if (!run || run.status !== "running") {
				return { content: [{ type: "text", text: `${params.handle} 不在运行中，无法递话。` }] };
			}
			const resp = await run.request!({ type: "steer", message: params.message });
			const ok = resp.success !== false;
			return {
				content: [
					{
						type: "text",
						text: ok
							? `已向 ${run.handle}（${run.agent}）递话，将在其回合边界送达。`
							: `递话失败：${resp.error}`,
					},
				],
			};
		},
	});

	pi.registerTool({
		name: "subagent_kill",
		label: "Subagent Kill",
		description:
			"Stop a RUNNING async subagent: stdin EOF for graceful shutdown (Windows-reliable), SIGKILL fallback after 5s.",
		parameters: Type.Object({
			handle: Type.String({ description: 'Run handle, e.g. "sa-1"' }),
		}),
		async execute(_toolCallId, params) {
			const run = asyncRuns.get(params.handle);
			if (!run) {
				return { content: [{ type: "text", text: `无此 handle：${params.handle}` }] };
			}
			if (run.status !== "running") {
				return { content: [{ type: "text", text: `${run.handle} 已结束（${run.status}），无需终止。` }] };
			}
			killAsyncRun(run);
			// 终态帧（2026-11-19 实测幽灵行）：killAsyncRun 只改内存+台账，不发帧 → 浮窗那行
			// 永远「处理中」、秒表一直走、主会话 Working 被它钉住（30 分钟后才降级成「疑似失联」）
			emitAsyncProgress(pi, run);
			// 终止也要给主会话一个回复（2026-11-13 用户拍板）：不回传的话主 agent 还当它
			// 在跑，要么傻等要么反复查；killed 走 steer 插队（见 reportBackToMain）
			reportBackToMain(pi, run);
			return {
				content: [{ type: "text", text: `已向 ${run.handle} 发送停止（stdin EOF 优雅关闭，5s 后强杀兕底）。已产生的文件改动不会自动撤销。` }],
			};
		},
	});

	// ── 禁 sleep 轮询（硬拦截，2026-11-13 用户拍板「主 agent 别自己 sleep 硬等」）──
	// 背景：异步单的完成回传走 followUp，而 followUp 只在主 agent **没有工具要调**的那一刻
	// 才被 pi 的 agent loop 取出（agent-loop.js:197）——所以主 agent 自己 `sleep 150` 轮询
	// 不但在浪费回合，还把回传关在门外（用户看到的就是「Working… 排队 1 条」）。
	// 工具描述已经写了「不要轮询」，但提示词约束不等于约束，模型照旧会发明 sleep；这里用
	// pi 原生 tool_call 钩子把「纯等待命令」直接拒掉。只拦两种条件同时成立的情形：
	// ① 后台确有单在跑；② 整条命令就是「等」（正常命令里夹 sleep 一律放行，不干涉业务）。
	pi.on("tool_call", (event) => {
		if (event.toolName !== "bash") return;
		const cmd = String((event.input as { command?: unknown } | undefined)?.command ?? "");
		if (!cmd || !isPureWaitCommand(cmd)) return;
		const running = [...asyncRuns.values()].filter((r) => r.status === "running").map((r) => r.handle);
		if (running.length === 0) return; // 没在跑的后台单，等多久都与子 agent 无关，不拦
		return {
			block: true,
			reason:
				`Blocked: async subagent ${running.join(", ")} is still running, and this command only waits. ` +
				"Do not poll. The completion / failure / killed message is delivered automatically and starts a new turn, " +
				"but pi only drains it when you have no tool calls left — so sleeping makes you later, not earlier. " +
				"End your turn (or do other work now).",
		};
	});

	// ── 清理子 agent 旧会话（2026-11-26 用户实报「子agent的交接文档没被清理」）──
	// 现状：sessions/subagents 到 11-26 已 1.6GB（world 一个项目 1.4GB），274 条台账一份没回收。
	// 口径（2026-11-26 定稿）：自动清理**只删 frames.jsonl**（v27 起停写、界面零变化）；
	// 会话转录只在用户明确要求时手动删（what:"sessions"）——那是「在 pi 列表里翻子 agent 干过什么」的东西。
	pi.registerTool({
		name: "subagent_prune",
		label: "Subagent Prune",
		description:
			"Reclaim disk from finished subagent runs older than keepDays (default 7). Terminal runs only (completed/failed/killed/orphaned); running is never touched. " +
			"Default what:\"frames\" deletes only the obsolete frames.jsonl written before v27 (no UI change — the session list never showed it). " +
			"what:\"sessions\" deletes the whole transcript directory, which REMOVES that run from pi's session list and makes its transcript unreadable — only do it when the user explicitly asks to delete subagent sessions. " +
			"Ledger records always stay. Default is a DRY RUN — it only reports what would be freed; pass dryRun:false to actually delete.",
		parameters: Type.Object({
			keepDays: Type.Optional(
				Type.Number({ description: "Keep runs newer than this many days. Default 7.", default: 7 }),
			),
			what: Type.Optional(
				StringEnum(["frames", "sessions"], {
					description:
						'Default "frames" = only delete obsolete frames.jsonl (invisible to the UI). "sessions" = delete transcripts too (they disappear from the pi session list).',
					default: "frames",
				}),
			),
			dryRun: Type.Optional(
				Type.Boolean({ description: "Default true = only report. Set false to actually delete.", default: true }),
			),
		}),
		async execute(_toolCallId, params) {
			const keepDays = typeof params.keepDays === "number" ? params.keepDays : 7;
			const dryRun = params.dryRun !== false;
			const what = params.what === "sessions" ? "sessions" : "frames";
			const r = pruneRuns({ keepDays, dryRun, what });
			const mb = (r.freedBytes / 1048576).toFixed(1);
			const scope = what === "frames" ? "过期的 frames.jsonl（界面不读、v27 起已停写）" : "会话转录（该单会从 pi 会话列表里消失）";
			const head = dryRun
				? `[dry-run] 终态 ${r.checked} 单里 ${r.handles.length} 单有${scope}超过 ${keepDays} 天，可省 ${mb}MB（未删）。`
				: `已清理 ${r.handles.length} 单的${scope}（>${keepDays} 天），省 ${mb}MB；台账保留。`;
			const tail = r.alreadyGone > 0 ? `\n另有 ${r.alreadyGone} 单转录本就不在磁盘上（已标记）。` : "";
			const list = r.handles.length > 0 ? `\n${r.handles.slice(0, 20).join(", ")}${r.handles.length > 20 ? " …" : ""}` : "";
			const hint = dryRun ? "\n要真删就再调一次，带 dryRun:false。" : "";
			return { content: [{ type: "text", text: head + tail + list + hint }] };
		},
	});

	// 会话关闭不杀后台子进程（2026-10-30 需求文档 P0-3「父会话关闭不杀子进程」拍板）：
	// 子进程独立跑完落盘走人，父回来后从台账重建列表（reconcileRuns 自动标 orphaned/
	// 收尸定死因）——这是断线续跑的前提。旧全杀行为 = 断线/换会话子 agent 全灭 +
	// 内存注册表蒸发，双倍重跑成本（工单 12 断线实测）。显式终止只属于 subagent_kill。
	pi.on("session_shutdown", async () => {
		/* 故意不杀：见上。killAsyncRun 只由 subagent_kill / 拒单路径调用。 */
	});
}
