/**
 * 工单46 回归：子 agent 中断后「接着跑」（resumeHandle）不能靠猜。
 *
 * 跑法：npm run test:resume
 *
 * 覆盖：
 *   - 纯函数：resumeCliArgs 含 `-c`、`--session-dir` = 旧目录、不含 `--name` / `--no-session`
 *   - 硬错误：handle 不存在（且不落新单）/ 目录在但没 jsonl / 转录已 pruned / 目录没了 / 还在跑
 *   - 台账口径：resumeCount 递增、原 task 与会话目录沿用
 *   - 源码断言：续跑分支不换 handle（不调 newHandle）、失败即在 startAsyncRun 之前返回
 *
 * 不真起模型（除探针那一次，见 .pi/reports/REPORT-t46.md）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readAllRuns } from "../../harness/subagent/runsLedger.ts";
import {
	findSessionFile,
	inferAgentName,
	planResume,
	resumeCliArgs,
} from "../../harness/subagent/resume.ts";

let pass = 0;
const check = (label, fn) => {
	fn();
	pass += 1;
	console.log(`PASS ${label}`);
};

const INDEX_SRC = fs.readFileSync(path.join(import.meta.dirname, "../../harness/subagent/index.ts"), "utf8");
const RESUME_BRANCH = INDEX_SRC.slice(
	INDEX_SRC.indexOf("── A3：续跑"),
	INDEX_SRC.indexOf("── A2：异步派发"),
);

function makeTmpDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "sa-resume-test-"));
}

function fakeRecord(over = {}) {
	const dir = makeTmpDir();
	fs.writeFileSync(path.join(dir, "2026-11-26T10-00-00Z_abc.jsonl"), '{"type":"session"}\n');
	return {
		handle: "sa-abc12345",
		agent: "工程师 · 云雀",
		codeName: "工程师 · 云雀",
		label: "工单46",
		task: "原任务",
		cwd: "D:/repo",
		sessionDir: dir,
		parentSession: "parent.jsonl",
		startedAt: 1000,
		endedAt: 2000,
		status: "failed",
		deathReason: "quota",
		...over,
	};
}

// ── 纯函数：续跑启动参数 ─────────────────────────────────────────
check("resumeCliArgs：--session 旧文件 + 旧 session-dir，且不传 --name", () => {
	const dir = "C:/agent/sessions/subagents/--repo--/sa-abc12345";
	const file = `${dir}/2026-11-26T10-00-00Z_abc.jsonl`;
	const args = resumeCliArgs({
		sessionDir: dir,
		sessionFile: file,
		model: "deepseek-flash",
		excludeTools: "subagent,subagent_list",
	});
	// 不用 -c：-c 按 cwd 找最近一条，找不到会静默新建（探针实测）→ 必须指哪打哪
	assert.ok(!args.includes("-c"));
	assert.equal(args[args.indexOf("--session") + 1], file, "接回的是旧那一份 jsonl");
	assert.equal(args[args.indexOf("--session-dir") + 1], dir, "复用旧目录，不重算");
	assert.ok(!args.includes("--name"), "不传 --name：沿用旧会话名");
	assert.ok(!args.includes("--no-session"), "落盘红线不许破");
	assert.equal(args[args.indexOf("--model") + 1], "deepseek-flash");
	assert.equal(args[0], "--mode");
	assert.equal(args[1], "rpc");
});

check("resumeCliArgs：带 systemPrompt/tools 时参数齐全", () => {
	const args = resumeCliArgs({
		sessionDir: "D:/x/sa-1",
		sessionFile: "D:/x/sa-1/s.jsonl",
		tools: ["read", "bash"],
		appendSystemPromptPath: "C:/tmp/prompt.md",
	});
	assert.equal(args[args.indexOf("--tools") + 1], "read,bash");
	assert.equal(args[args.indexOf("--append-system-prompt") + 1], "C:/tmp/prompt.md");
});

// ── 硬错误：绝不静默落成新单 ─────────────────────────────────────
check("handle 不存在 → 明确报错，且台账条数不变", () => {
	const before = readAllRuns().length;
	const plan = planResume("sa-does-not-exist", { readRecord: () => undefined });
	assert.equal(plan.ok, false);
	assert.match(plan.error, /无此 handle/);
	assert.equal(readAllRuns().length, before, "拒绝续跑不许写台账（不落新单）");
});

check("目录存在但没有 jsonl → 报错（不启进程）", () => {
	const dir = makeTmpDir();
	const rec = fakeRecord({ sessionDir: dir, handle: "sa-empty001" });
	fs.rmSync(path.join(dir, "2026-11-26T10-00-00Z_abc.jsonl"), { force: true });
	fs.writeFileSync(path.join(dir, "frames.jsonl"), ""); // 老 frames 不算会话
	const plan = planResume(rec.handle, { readRecord: () => rec });
	assert.equal(plan.ok, false);
	assert.match(plan.error, /没有 jsonl/);
	assert.match(plan.error, /只能重开一单/);
});

check("转录已 pruned → 报错并点明原因", () => {
	const rec = fakeRecord({ handle: "sa-pruned01", pruned: true });
	const plan = planResume(rec.handle, { readRecord: () => rec });
	assert.equal(plan.ok, false);
	assert.match(plan.error, /pruned/);
});

check("sessionDir 不存在 → 报错", () => {
	const rec = fakeRecord({ handle: "sa-gone0001", sessionDir: path.join(makeTmpDir(), "nope") });
	const plan = planResume(rec.handle, { readRecord: () => rec });
	assert.equal(plan.ok, false);
	assert.match(plan.error, /会话目录不存在/);
});

check("还在跑的单不能续（改走 steer/kill）", () => {
	const rec = fakeRecord({ handle: "sa-live0001" });
	const plan = planResume(rec.handle, { readRecord: () => rec, isLive: () => true });
	assert.equal(plan.ok, false);
	assert.match(plan.error, /还在跑/);
	assert.match(plan.error, /subagent_steer/);
});

// ── 台账口径 ────────────────────────────────────────────────────
check("resumeCount 递增（0/undefined → 1，2 → 3）", () => {
	const rec = fakeRecord({ handle: "sa-count001" });
	const p1 = planResume(rec.handle, { readRecord: () => rec });
	assert.equal(p1.ok, true);
	assert.equal(p1.resumeCount, 1);

	const rec2 = { ...rec, resumeCount: 2 };
	const p2 = planResume(rec2.handle, { readRecord: () => rec2 });
	assert.equal(p2.ok, true);
	assert.equal(p2.resumeCount, 3);
});

check("续跑沿用旧 task / startedAt / sessionDir（记录原样带出）", () => {
	const rec = fakeRecord({ handle: "sa-keep0001" });
	const plan = planResume(rec.handle, { readRecord: () => rec });
	assert.equal(plan.ok, true);
	assert.equal(plan.record.task, "原任务");
	assert.equal(plan.record.startedAt, 1000);
	assert.equal(plan.record.sessionDir, rec.sessionDir);
	assert.ok(plan.sessionFile.startsWith(rec.sessionDir), "拿到的是旧目录里的那份 jsonl");
});

// ── 辅助纯函数 ──────────────────────────────────────────────────
check("findSessionFile：挑最新 jsonl，排除 frames.jsonl", () => {
	const dir = makeTmpDir();
	fs.writeFileSync(path.join(dir, "old.jsonl"), "{}");
	fs.writeFileSync(path.join(dir, "frames.jsonl"), "{}");
	const newer = path.join(dir, "new.jsonl");
	fs.writeFileSync(newer, "{}");
	const t = Date.now() / 1000 + 10;
	fs.utimesSync(newer, t, t);
	assert.equal(path.basename(findSessionFile(dir)), "new.jsonl");
	assert.equal(findSessionFile(path.join(dir, "nope")), undefined);
});

check("inferAgentName：展示名反推注册 agent（未注册名原样）", () => {
	assert.equal(inferAgentName({ agent: "工程师 · 云雀" }), "worker");
	assert.equal(inferAgentName({ agent: "审阅者 · 微澜", codeName: "审阅者 · 微澜" }), "reviewer");
	assert.equal(inferAgentName({ agent: "施工方 · 云雀" }), "施工方");
});

// ── 源码断言（实现契约，防止以后被“顺手优化”掉）────────────────
check("index.ts 续跑分支：不换 handle、不传 --name、失败先于 startAsyncRun", () => {
	assert.ok(RESUME_BRANCH.length > 500, "A3 续跑分支必须存在");
	// 只查代码，不查注释（注释里会提「派单本来每次 newHandle()」这种背景）
	const code = RESUME_BRANCH.replace(/^\s*\/\/.*$/gm, "");
	assert.ok(!/newHandle\s*\(/.test(code), "续跑不许生成新 handle（面板按 handle 找转录）");
	assert.ok(!/"--name"/.test(code), "续跑不许重写会话名");
	assert.ok(
		RESUME_BRANCH.indexOf("if (!plan.ok)") < RESUME_BRANCH.indexOf("startAsyncRun(pi, run"),
		"前置校验失败必须直接返回，不许起进程",
	);
	assert.ok(RESUME_BRANCH.includes("resume: { count: plan.resumeCount"), "台账必须带 resumeCount/resumedAt");
	assert.ok(RESUME_BRANCH.includes("task: params.task"), "发给子进程的是本轮新 task");
	assert.ok(RESUME_BRANCH.includes("task: rec.task"), "台账保留旧 task");
});

console.log(`test-subagent-resume: ${pass}/${pass} 通过`);
