/**
 * 中断续跑（工单46，2026-11-26 用户拍板「A 肯定他妈的得能『继续』啊，重开多费钱」）。
 *
 * 问题：每次派单都 `newHandle()` + 新 `--session-dir`，402 / 断线 / 被杀之后没有任何
 * 入口能挂回那条子会话——只能新开一单，靠 worktree + REPORT 人肉补偿：代码不用重做，
 * 但**否决过的方案、踩过的坑、边界**全丢，白烧一份 token。
 *
 * 修法：`resumeHandle` 复用旧 handle + 旧 sessionDir，启动参数换 `--session <绝对路径>`
 * 接回旧会话文件（pi 原生；与 `--session-dir` 一起用）。探针实测（REPORT-t46 §探针证据）：
 *   - json 模式 + rpc 模式都成立（rpc 是异步单主战场，实测 agent_settled 正常）
 *   - 目录里还是那一个 jsonl 且变长，两轮消息都在
 *   - **不用 `-c`**：`-c` 按「当前目录」找最近一条会话，cwd 一不一致（相对路径、宿主换目录）
 *     就**静默新开一条会话**——正好是「不许静默落成新单」要禁的；`--session <file>` 指哪打哪。
 *     且 `-c` 在空目录下同样静默新建（探针实测），全靠 planResume 的存在性校验拦。
 *
 * ⚠️ 本文件是**纯函数**（不 spawn、不写盘），给 scripts/test/subagentResume.test.mjs 直接测。
 * 三条硬错误（handle 不存在 / 目录在但没 jsonl / 转录已清）必须在这里拒，绝不许静默落成新单。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { DUTY_LABELS } from "./names.ts";
import type { RunRecord } from "./runsLedger.ts";

export interface ResumePlan {
	ok: true;
	record: RunRecord;
	/** 复用目录里最新的那份会话文件，以 `--session <绝对路径>` 显式传回（不用 `-c`：探针实测它按 cwd 找、静默新建会话） */
	sessionFile: string;
	/** 这是第几次续跑（台账 resumeCount 的下一值） */
	resumeCount: number;
}

export interface ResumeReject {
	ok: false;
	error: string;
}

export type ResumeResolution = ResumePlan | ResumeReject;

/** 会话文件名里可能残留 v27 的 frames.jsonl（已停写）：不算会话，别让 `-c` 以外的东西误导 */
const NON_SESSION_FILES = new Set(["frames.jsonl"]);

/**
 * 会话目录里最新的会话 jsonl（绝对路径）。目录不在 / 没有 jsonl → undefined。
 * 「最新」按 mtime：一 handle 一目录本来只有一份，这里只是给 `-c` 的落点做存在性校验。
 */
export function findSessionFile(dir: string | undefined): string | undefined {
	if (!dir) return undefined;
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return undefined;
	}
	let best: { file: string; mtime: number } | undefined;
	for (const name of names) {
		if (!name.endsWith(".jsonl") || NON_SESSION_FILES.has(name)) continue;
		const file = path.join(dir, name);
		try {
			const mtime = fs.statSync(file).mtimeMs;
			if (!best || mtime > best.mtime) best = { file, mtime };
		} catch {
			/* 单个文件读不到就跳过 */
		}
	}
	return best?.file;
}

/**
 * 台账里只存了展示名（`职务 · 代号`），反推注册的 agent 名（worker/planner/…），
 * 好让续跑用回同一份 agent 定义（systemPrompt / tools / model）。
 * 未注册名（当年用调用方自取的名字当职务）就原样返回——`agents.find` 不到再回落 worker。
 */
export function inferAgentName(rec: Pick<RunRecord, "agent" | "codeName">): string {
	const shown = String(rec.codeName || rec.agent || "");
	const duty = shown.split("·")[0]?.trim() ?? "";
	for (const [name, label] of Object.entries(DUTY_LABELS)) {
		if (duty === label) return name;
	}
	return duty || "worker";
}

/**
 * 续跑前置校验（纯函数，deps 可注入）。
 * 顺序即语义：台账没有 → 还在跑 → 转录已清 → 目录没了 → 目录里没 jsonl。
 */
export function planResume(
	handle: string,
	deps: {
		readRecord: (h: string) => RunRecord | undefined;
		/** 该 handle 是否仍在本次进程的网络注册表里跑着（不能续跑活单） */
		isLive?: (h: string) => boolean;
		findSessionFile?: (dir: string | undefined) => string | undefined;
	},
): ResumeResolution {
	const rec = deps.readRecord(handle);
	if (!rec) {
		return {
			ok: false,
			error: `无此 handle：${handle}（resumeHandle 必须指向一次真实派单，先用 subagent_list 查现存任务）`,
		};
	}
	if (deps.isLive?.(handle)) {
		return {
			ok: false,
			error: `不能续跑 ${handle}：这单还在跑（要插话用 subagent_steer ${handle}，要终止用 subagent_kill ${handle}）`,
		};
	}
	if (rec.pruned) {
		return {
			ok: false,
			error: `不能续跑 ${handle}：转录已被清理（pruned），没有可接的会话文件——只能重开一单`,
		};
	}
	const sessionDir = rec.sessionDir;
	if (!sessionDir) {
		return {
			ok: false,
			error: `不能续跑 ${handle}：台账里没有 sessionDir（v27 以前的老记录），没有可接的会话目录`,
		};
	}
	let dirExists = false;
	try {
		dirExists = fs.statSync(sessionDir).isDirectory();
	} catch {
		dirExists = false;
	}
	if (!dirExists) {
		return {
			ok: false,
			error: `不能续跑 ${handle}：会话目录不存在（${sessionDir}）——转录已被清理，只能重开一单`,
		};
	}
	const sessionFile = (deps.findSessionFile ?? findSessionFile)(sessionDir);
	if (!sessionFile) {
		return {
			ok: false,
			error: `不能续跑 ${handle}：会话目录里没有 jsonl（${sessionDir}），接不上任何上下文——只能重开一单`,
		};
	}
	return { ok: true, record: rec, sessionFile, resumeCount: (rec.resumeCount ?? 0) + 1 };
}

/**
 * 续跑子进程的启动参数。与派单的关键差异：
 *   - `--session <绝对路径>` 接回**那一份**旧会话文件（探针实测 json/rpc 都成立、不新建文件）；
 *     不用 `-c`：`-c` 按当前目录找最近一条，cwd 不一致就静默开新会话（探针实测）
 *   - **不传 `--name`**：会话名沿用旧单的（重新写会把面板/pi Resume 里认得出的标题改掉）
 *   - `--session-dir` = 旧记录里的目录（不重算：cwd 可能已经变了）
 */
export function resumeCliArgs(opts: {
	sessionDir: string;
	/** 旧记录目录里那一份会话 jsonl 的绝对路径（planResume 校验过的） */
	sessionFile: string;
	model?: string;
	tools?: string[];
	excludeTools?: string;
	thinking?: string;
	appendSystemPromptPath?: string;
}): string[] {
	const args: string[] = ["--mode", "rpc", "--session", opts.sessionFile, "--session-dir", opts.sessionDir];
	if (opts.model) args.push("--model", opts.model);
	if (opts.thinking) args.push("--thinking", opts.thinking);
	if (opts.tools && opts.tools.length > 0) args.push("--tools", opts.tools.join(","));
	if (opts.excludeTools) args.push("--exclude-tools", opts.excludeTools);
	if (opts.appendSystemPromptPath) args.push("--append-system-prompt", opts.appendSystemPromptPath);
	return args;
}
