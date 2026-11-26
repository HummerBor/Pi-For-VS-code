/**
 * Subagent 运行台账（P0-3 自研段，2026-10-30 用户拍板「该处理就处理」）
 *
 * 为什么存在：asyncRuns 注册表是内存 Map，宿主重启即蒸发——「插件看不到子 agent、
 * 列表状态全没」「无此 handle，进程重启后后台任务丢失」的根因。台账 = 每个 handle
 * 一条 JSON 落盘记录：dispatch 首写、状态迁移改写、kill 留 killRequested 终态；
 * 启动对账（reconcileRuns）扫一遍做孤儿收尸——pid 已死的 running 记录落终态定死因，
 * 子活父死的标 orphaned 挂回。
 *
 * 布局（抄 CC 的 subagents/ 隔离思路，见需求文档 P0-1/P0-3）：
 *   <agentDir>/sessions/subagents/<handle>/            子会话文件（--session-dir 指这里）
 *   <agentDir>/sessions/subagents/runs/<handle>.json   本台账记录
 *
 * 纪律：本模块是观测面，任何异常静默吞掉，绝不许把派单主链路弄崩；
 * 只依赖 getAgentDir（pi 公开 API），不碰 pi 内部实现。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface RunRecord {
	handle: string;
	/** 展示名 = 「职务 · 代号」（names.ts 决定，永不由调用方决定）。
	 *  老记录（v27 以前）这里可能是调用方传的任务名——读的时候兼容，不做迁移 */
	agent: string;
	/** 代号（v28 新增）：老记录没有，读时回落 agent */
	codeName?: string;
	/** 调用方传的 name（任务名/补充说明）：只做显示，不替代代号（v28 新增） */
	label?: string;
	/** 会话文件已被清理（v28）：状态与结论还在，转录没了（省磁盘用的） */
	pruned?: boolean;
	model?: string;
	task: string;
	cwd: string;
	/** 子会话落盘目录（--session-dir 指向它，handle ↔ 目录一一对应） */
	sessionDir: string;
	/** 子进程 pid（死亡判定依据） */
	pid?: number;
	/** 派单方 pi 进程 pid（孤儿判定：父死子活 → orphaned） */
	ownerPid?: number;
	/** 派单方会话文件（2026-11-02）：左侧列表把子会话挂在对应主会话下面用它，
	 *  无此值的老记录落到「未归属」组 */
	parentSession?: string;
	startedAt: number;
	endedAt?: number;
	status: "running" | "completed" | "failed" | "killed" | "orphaned";
	exitCode?: number;
	error?: string;
	deathReason?: "killed" | "content_filter" | "quota" | "disconnected" | "error";
	killRequested?: boolean;
	/** 回传主会话是否已发（对账补送的依据，见需求文档 P0-3「回传不丢」） */
	reported?: boolean;
}

export function subagentsBase(): string {
	return path.join(getAgentDir(), "sessions", "subagents");
}

/** 子会话落盘目录。2026-11-02 用户拍板按项目分桶：`subagents/<项目slug>/<handle>/`——
 *  之前全局平铺在 subagents/ 下，多项目并行派单时 sa-N 混在一个池子里，用户按项目
 *  归档/清理/备份无从下手。slug 口径跟 pi 自己的会话目录同规则（`:` 与分隔符换 `-`，
 *  两侧包 `--`），用户一眼能跟 pi 的 sessions/--d--xxx--/ 对上。
 *  不传 cwd 时退回旧平铺路径（只给迁移期/兼容调用用，新派单一律带 cwd）。 */
export function runDirFor(handle: string, cwd?: string): string {
	if (!cwd) return path.join(subagentsBase(), handle);
	return path.join(subagentsBase(), projectSlug(cwd), handle);
}

/** 项目分桶名（与 pi 的 sessions/<slug>/ 同规则）。
 *  【必须把 `\` 也换掉 2026-11-03】原正则只换 `:` 和 `/`——Windows 上 path.resolve 给的是
 *  反斜杠，于是 slug 里留着 `\`，`join()` 真正建出了嵌套目录（subagents/--d-/work/docs/…/sa-11）：
 *  一层桶扫不到、handleFromSubPath 也认不出，左侧列表就「没有子 agent」。pi 自己的会话桶
 *  是全 `-` 的单层目录（sessions/--d--work-...--），这里必须与之对齐 */
export function projectSlug(cwd: string): string {
	return "--" + path.resolve(cwd).replace(/[:\\/]/g, "-") + "--";
}

function runsDir(): string {
	return path.join(subagentsBase(), "runs");
}

function recordPath(handle: string): string {
	return path.join(runsDir(), `${handle}.json`);
}

/** 原子写（tmp+rename）：半截 json 比没有台账更害人（对账读到烂文件会误判终态） */
export function writeRecord(rec: RunRecord): void {
	try {
		fs.mkdirSync(runsDir(), { recursive: true });
		const p = recordPath(rec.handle);
		const tmp = `${p}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), "utf8");
		fs.renameSync(tmp, p);
	} catch {
		/* 台账失败不阻派单 */
	}
}

export function markRun(handle: string, patch: Partial<RunRecord>): void {
	try {
		const cur = readRecord(handle);
		if (!cur) return;
		writeRecord({ ...cur, ...patch });
	} catch {
		/* ignore */
	}
}

export function readRecord(handle: string): RunRecord | undefined {
	try {
		const raw = fs.readFileSync(recordPath(handle), "utf8");
		return JSON.parse(raw) as RunRecord;
	} catch {
		return undefined;
	}
}

/** 全量台账，按 startedAt 倒序（subagent_list 的历史段用） */
export function readAllRuns(): RunRecord[] {
	try {
		const files = fs.readdirSync(runsDir()).filter((f) => f.endsWith(".json"));
		const out: RunRecord[] = [];
		for (const f of files) {
			try {
				out.push(JSON.parse(fs.readFileSync(path.join(runsDir(), f), "utf8")));
			} catch {
				/* 单条烂文件跳过 */
			}
		}
		out.sort((a, b) => b.startedAt - a.startedAt);
		return out;
	} catch {
		return [];
	}
}

function pidAlive(pid: number | undefined): boolean {
	if (!pid || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e: any) {
		// EPERM = 活着但没权限打信号；ESRCH = 死了
		return e?.code === "EPERM";
	}
}

export function classifyDeath(rec: RunRecord): RunRecord["deathReason"] {
	if (rec.killRequested) return "killed";
	const err = String(rec.error ?? "");
	if (/content[_ -]?filter|harmful|有害/i.test(err)) return "content_filter";
	if (/402|quota|insufficient|balance|余额|欠费/i.test(err)) return "quota";
	if (rec.exitCode === 0) return "error";
	return "disconnected";
}

/** 【v24 起废弃】原「句柄序号续接」：新句柄是 uuid 派生（sa-<8 hex>），不再自增、不再需要
 *  续接（也就没有「重启回退重号」这个问题了）。历史台账里的 sa-12 照旧可读、可 collect。
 *  函数保留一版给外部脚本/排查用，别再往新代码里接。 */
export function maxHandleSeq(): number {
	let max = 0;
	for (const r of readAllRuns()) {
		const m = /^sa-(\d+)$/.exec(r.handle);
		if (m) max = Math.max(max, parseInt(m[1], 10));
	}
	return max;
}

/**
 * 启动对账（孤儿收尸）：扫台账收敛悬挂状态。
 * - running 且子 pid 死 → 落终态（按 killRequested/stderr/exitCode 定死因）
 * - running 且子活父死（ownerPid 不在）→ 标 orphaned 挂回（可 collect/kill）
 * - 子活父活 → 不碰（人家正在跑）
 */
export function reconcileRuns(): void {
	for (const rec of readAllRuns()) {
		if (rec.status !== "running") continue;
		const childAlive = pidAlive(rec.pid);
		const ownerAlive = pidAlive(rec.ownerPid);
		if (childAlive) {
			if (!ownerAlive && rec.status === "running") {
				writeRecord({ ...rec, status: "orphaned" });
			}
			continue;
		}
		const finalStatus: RunRecord["status"] = rec.killRequested ? "killed" : "failed";
		writeRecord({
			...rec,
			status: finalStatus,
			endedAt: rec.endedAt ?? Date.now(),
			deathReason: rec.deathReason ?? classifyDeath(rec),
		});
	}
}

// ── 清理（2026-11-26 用户实报「子agent的交接文档没被清理」）────────────────────
//
// 现状证据：sessions/subagents 到 11-26 已 1.6GB（world 一个项目 1.4GB），
// 274 条台账里 completed 238 / killed 24 / failed 11，最早 10-30 —— 一份没回收。
//
// 口径（三条，别再放宽）：
//   1. **只回收终态**（completed/failed/killed/orphaned）。running/orphaned-但子还活着 一律不碰。
//   2. **只删会话目录，不删台账**：台账 2KB，是「这一单跑过」的账；转录（jsonl，占 99.9% 空间）
//      过保留期就删，台账打 `pruned:true`，浮窗里那行还在（点开提示已归档，不是凭空消失）。
//   3. **默认 dry-run**：函数默认不改盘，只有 `dryRun:false` 才真删；启动时那次自动清理
//      也走同一个函数（保留期默认 7 天，可用环境变量 SUBAGENT_KEEP_DAYS 覆盖）。

export interface PruneOptions {
	/** 保留天数（终态 startedAt 早于 now - keepDays 才回收）。默认 7 */
	keepDays?: number;
	/**
	 * 删什么（2026-11-26 改）：
	 *  - "frames"（默认）：只删历史遗留的 frames.jsonl —— v27 起**已停写**，
	 *    pi 的会话列表本来就把它排除在外（piCore/sessionCache 都 filter 掉），
	 *    删了界面上一个字都不变，纯省盘。
	 *  - "sessions"：删整个转录目录 —— 子 agent 在 pi 会话列表里的那几行也会消失，
	 *    且再也点不开看它当时怎么干的。**只有用户明说「删会话」才用这个**。
	 */
	what?: "frames" | "sessions";
	/** true = 只算不删（默认）；false = 真删 */
	dryRun?: boolean;
	/** 注入「现在」（测试用） */
	now?: number;
}

export interface PruneResult {
	dryRun: boolean;
	keepDays: number;
	what: "frames" | "sessions";
	checked: number;
	/** 被清理（或将被清理）的 handle */
	handles: string[];
	/** 省下的字节数（dry-run 时是估算值） */
	freedBytes: number;
	/** 会话目录不存在/已 pruned 的条目数 */
	alreadyGone: number;
}

function dirSize(p: string): number {
	let total = 0;
	let st: fs.Stats;
	try {
		st = fs.statSync(p);
	} catch {
		return 0;
	}
	if (st.isFile()) return st.size;
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(p, { withFileTypes: true });
	} catch {
		return 0;
	}
	for (const e of entries) total += dirSize(path.join(p, e.name));
	return total;
}

/** 终态才可回收（running / orphaned-but-alive 一律不动） */
function isTerminal(rec: RunRecord): boolean {
	return rec.status === "completed" || rec.status === "failed" || rec.status === "killed" || rec.status === "orphaned";
}

/** 子会话目录：优先用台账里记的 sessionDir（老记录可能没记 → 用 runDirFor 重算） */
function sessionDirOf(rec: RunRecord): string {
	return rec.sessionDir || runDirFor(rec.handle, rec.cwd);
}

/**
 * 回收过期的子 agent 会话目录（台账保留，打 pruned 标记）。
 * 默认 dryRun=true —— 先报能省多少，再决定删不删。
 */
export function pruneRuns(opts: PruneOptions = {}): PruneResult {
	const keepDays = Number.isFinite(opts.keepDays) ? Number(opts.keepDays) : 7;
	const dryRun = opts.dryRun !== false;
	const now = typeof opts.now === "number" ? opts.now : Date.now();
	const cutoff = now - keepDays * 24 * 60 * 60 * 1000;

	const what: "frames" | "sessions" = opts.what === "sessions" ? "sessions" : "frames";
	const result: PruneResult = { dryRun, keepDays, what, checked: 0, handles: [], freedBytes: 0, alreadyGone: 0 };
	let all: RunRecord[] = [];
	try {
		all = readAllRuns();
	} catch {
		return result;
	}
	for (const rec of all) {
		if (!isTerminal(rec)) continue;
		result.checked += 1;
		const at = rec.endedAt || rec.startedAt || 0;
		if (!at || at > cutoff) continue;
		const dir = sessionDirOf(rec);
		if (what === "frames") {
			// 只删 frames.jsonl（v27 起停写、界面不读）：目录/会话/台账全不动
			const frames = path.join(dir, "frames.jsonl");
			let bytes = 0;
			try {
				bytes = fs.statSync(frames).size;
			} catch {
				continue; // 没有这个文件 = 无事可做（新单本来就不写）
			}
			result.handles.push(rec.handle);
			result.freedBytes += bytes;
			if (dryRun) continue;
			try {
				fs.rmSync(frames, { force: true });
			} catch {
				/* 占用/权限：下次再说 */
			}
			continue;
		}
		const bytes = dirSize(dir);
		if (bytes === 0) {
			// 目录已没了（上次清过/本来没落盘）：补打标记，别每次扫都算一遍
			result.alreadyGone += 1;
			if (!dryRun && !rec.pruned) writeRecord({ ...rec, pruned: true });
			continue;
		}
		result.handles.push(rec.handle);
		result.freedBytes += bytes;
		if (dryRun) continue;
		try {
			fs.rmSync(dir, { recursive: true, force: true });
			writeRecord({ ...rec, pruned: true, endedAt: rec.endedAt ?? now });
		} catch {
			/* 删不掉（占用/权限）就下次再说，绝不抛 */
		}
	}
	return result;
}

/**
 * 启动时自动清一次（静默）。
 * 【2026-11-26 收紧，用户问「你为啥要删」之后的定稿】自动清理**只删 frames.jsonl**：
 *   - 它是 v27 之前的历史产物，现在没有代码写它，pi 的会话列表也 filter 掉它 → 删了界面零变化；
 *   - **会话转录一个字都不自动删**：那正是用户在 pi 会话列表里翻子 agent 干过什么的东西。
 * 要删会话转录只能人工调 subagent_prune（what:"sessions"），并显式 dryRun:false。
 */
export function autoPruneRuns(): void {
	try {
		const raw = process.env.SUBAGENT_KEEP_DAYS;
		const keepDays = raw === undefined ? 1 : Number(raw);
		if (!Number.isFinite(keepDays) || keepDays <= 0) return;
		const r = pruneRuns({ keepDays, dryRun: false, what: "frames" });
		if (r.handles.length > 0) {
			// 只写一行日志：清理是背景动作，不许刷屏、不许阻塞启动
			console.error(`[subagent] pruned ${r.handles.length} run dirs (>${keepDays}d), freed ${(r.freedBytes / 1048576).toFixed(1)}MB`);
		}
	} catch {
		/* 清理失败不影响派单 */
	}
}
