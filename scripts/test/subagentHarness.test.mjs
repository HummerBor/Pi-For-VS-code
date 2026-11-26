/**
 * harness 三条契约的回归（2026-11-26 用户实报三件事）：
 *   ① 子 agent 原来都有名字，现在没了
 *   ② 使用子 agent 不能阻碍主 agent
 *   ③ 子 agent 的交接文档（会话转录）没被清理
 *
 * 这三个 bug 的共同点：**全是默认值/入口契约问题，不是纪律问题** ——
 * 所以能测、必须测。测不到的部分（async 默认值）用源码断言兜底。
 *
 * 跑法：npm run test:harness
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CODENAMES, resolveRunNames } from "../../harness/subagent/names.ts";

let pass = 0;
const check = (label, fn) => {
	fn();
	pass += 1;
	console.log(`PASS ${label}`);
};

// ── ① 名字：代号永不由调用方决定 ────────────────────────────────
check("没传 name → 「职务 · 代号」", () => {
	const r = resolveRunNames("worker", undefined, () => 0);
	assert.equal(r.codeName, `工程师 · ${CODENAMES[0]}`);
	assert.equal(r.label, "");
	assert.equal(r.display, r.codeName);
});

check("传任务名 → 代号仍在，任务名变 label", () => {
	const r = resolveRunNames("worker", "工单45 返修4", () => 0); // ← 用户截图里那批
	assert.equal(r.codeName, `工程师 · ${CODENAMES[0]}`, "代号必须还在");
	assert.equal(r.label, "工单45 返修4");
	assert.equal(r.display, `工程师 · ${CODENAMES[0]} — 工单45 返修4`);
});

check("传「职务 · 代号池里的代号」→ 认它，不另生成", () => {
	const r = resolveRunNames("reviewer", "审阅者 · 微澜", () => 0);
	assert.equal(r.codeName, "审阅者 · 微澜");
	assert.equal(r.label, "");
});

check("传看不懂的「职务 · 词」→ 不冒充代号（会被当任务名）", () => {
	const r = resolveRunNames("worker", "施工·测试窗隐身", () => 0);
	assert.equal(r.codeName, `工程师 · ${CODENAMES[0]}`);
	assert.equal(r.label, "施工·测试窗隐身");
});

check("同职务两单不会同名（rand 不同）", () => {
	const a = resolveRunNames("worker", "A", () => 0);
	const b = resolveRunNames("worker", "B", () => 1 / 20 + 0.01);
	assert.notEqual(a.codeName, b.codeName);
});

check("未注册 agent 名当职务用", () => {
	const r = resolveRunNames("施工方", undefined, () => 0);
	assert.equal(r.codeName, `施工方 · ${CODENAMES[0]}`);
});

// ── ② 不阻塞：schema 默认 + 分支条件 ────────────────────────────
const idx = fs.readFileSync(path.join(import.meta.dirname, "../../harness/subagent/index.ts"), "utf8");
check("async 参数默认值是 true（不是 false）", () => {
	const m = idx.match(/async: Type\.Optional\(\s*Type\.Boolean\(\{[\s\S]{0,600}?default:\s*(true|false)/);
	assert.ok(m, "找不到 async 参数定义");
	assert.equal(m[1], "true");
});
check("single 模式不传 async 时走后台分支", () => {
	assert.ok(
		idx.includes("const wantAsync = params.async === undefined ? hasSingle && !hasChain && !hasTasks : params.async === true"),
		"wantAsync 判定缺失或被改回去",
	);
	assert.ok(idx.includes("if (wantAsync) {"), "异步分支没接 wantAsync");
});
check("新工具已进孙 agent 封禁清单", () => {
	assert.ok(/CHILD_EXCLUDE_TOOLS\s*=\s*\n?\s*"subagent,.*subagent_prune"/.test(idx.replace(/\n/g, "\n")), "subagent_prune 没进 CHILD_EXCLUDE_TOOLS");
});

// ── ③ 清理：只终态、只删转录、默认 dry-run ──────────────────────
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sa-prune-"));
process.env.PI_CODING_AGENT_DIR = tmpRoot;
const { pruneRuns, writeRecord } = await import("../../harness/subagent/runsLedger.ts");

const day = 24 * 60 * 60 * 1000;
const now = Date.now();
const mkRun = (handle, status, ageDays, withDir = true) => {
	const dir = path.join(tmpRoot, "sessions", "subagents", "--proj--", handle);
	if (withDir) {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "s.jsonl"), "x".repeat(1000));
	}
	writeRecord({
		handle,
		agent: "工程师 · 云雀",
		task: "t",
		cwd: tmpRoot,
		sessionDir: dir,
		startedAt: now - ageDays * day,
		endedAt: status === "running" ? undefined : now - ageDays * day,
		status,
	});
	return dir;
};

const oldDone = mkRun("sa-old-done", "completed", 30);
const oldKilled = mkRun("sa-old-killed", "killed", 20);
const oldRunning = mkRun("sa-old-running", "running", 20); // 老的但还在跑 → 不许动
const newDone = mkRun("sa-new-done", "completed", 1);
const oldNoDir = mkRun("sa-old-nodir", "failed", 40, false);
// 老单同时有会话 jsonl 和 frames.jsonl（frames 是 v27 前写的，界面不读）
const withFrames = mkRun("sa-old-frames", "completed", 20);
const framesPath = path.join(withFrames, "frames.jsonl");
fs.writeFileSync(framesPath, "f".repeat(5000));

check("默认 what=frames：只算 frames.jsonl，不碰会话转录", () => {
	const r = pruneRuns({ keepDays: 7, now });
	assert.equal(r.dryRun, true);
	assert.equal(r.what, "frames");
	assert.deepEqual(r.handles, ["sa-old-frames"], "只应命中带 frames.jsonl 的那单");
	assert.equal(r.freedBytes, 5000);
	assert.ok(fs.existsSync(oldDone), "dry-run 不许删盘");
	assert.ok(fs.existsSync(framesPath), "dry-run 不许删 frames");
});

check("frames 模式真删：frames 没了，会话与台账都在", () => {
	const r = pruneRuns({ keepDays: 7, dryRun: false, now });
	assert.deepEqual(r.handles, ["sa-old-frames"]);
	assert.ok(!fs.existsSync(framesPath), "frames.jsonl 应被删");
	assert.ok(fs.existsSync(path.join(withFrames, "s.jsonl")), "会话转录必须留着（pi 会话列表靠它）");
	assert.ok(fs.existsSync(path.join(tmpRoot, "sessions", "subagents", "runs", "sa-old-frames.json")), "台账留着");
});

check("frames 模式幂等：第二次没东西可删", () => {
	const r = pruneRuns({ keepDays: 7, dryRun: false, now });
	assert.deepEqual(r.handles, []);
});

check("what=sessions：只删终态超期，running 与新单不动", () => {
	const r = pruneRuns({ keepDays: 7, dryRun: false, now, what: "sessions" });
	assert.equal(r.dryRun, false);
	assert.deepEqual(r.handles.sort(), ["sa-old-done", "sa-old-frames", "sa-old-killed"]);
	assert.ok(!fs.existsSync(oldDone), "老 completed 应被删");
	assert.ok(!fs.existsSync(oldKilled), "老 killed 应被删");
	assert.ok(fs.existsSync(oldRunning), "running 绝对不许删");
	assert.ok(fs.existsSync(newDone), "7 天内不许删");
});

check("台账保留并打 pruned 标记（列表里那行还在）", () => {
	const led = path.join(tmpRoot, "sessions", "subagents", "runs", "sa-old-done.json");
	assert.ok(fs.existsSync(led), "台账不许删（只删转录）");
	const rec = JSON.parse(fs.readFileSync(led, "utf8"));
	assert.equal(rec.pruned, true);
	assert.equal(rec.status, "completed");
});

check("repeat(sessions) 幂等（已 pruned/目录已没 → 不再算进 handles）", () => {
	const r = pruneRuns({ keepDays: 7, dryRun: false, now, what: "sessions" });
	assert.deepEqual(r.handles, []);
	assert.equal(r.alreadyGone >= 2, true);
});

fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(`\n[test:harness] checks=${pass} failures=0`);
