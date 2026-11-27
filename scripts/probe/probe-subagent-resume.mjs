/**
 * 探针（工单46，一次性，用完可删）：子 agent 中断后能不能「接着跑」。
 *
 * 验证三件事（结论贴 .pi/reports/REPORT-t46.md）：
 *   a. json 模式造一条真会话（--session-dir 指临时目录）
 *   b. 同 --session-dir 加 -c 再喂一条 prompt：
 *      ① 正常返回文本 ② 目录里还是那一个 jsonl 且变长 ③ 两轮消息都在
 *   c. rpc 模式（异步单主战场）下 -c 是否同样成立；不成立就改测 --session <绝对路径>
 *
 * 跑法：node scripts/probe/probe-subagent-resume.mjs
 * 只花两次（必要时三次）最便宜模型的 token，不碰真实 agent 会话目录。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const CLI =
	process.env.PI_CLI_ENTRY &&
	fs.existsSync(process.env.PI_CLI_ENTRY)
		? process.env.PI_CLI_ENTRY
		: path.join(ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const MODEL = process.env.PI_MODEL || "openrouter/free";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-resume-probe-"));
const sessionDir = path.join(tmpRoot, "sa-probe");
fs.mkdirSync(sessionDir, { recursive: true });
const emptyDir = path.join(tmpRoot, "sa-empty"); // F：-c 在空目录下的行为
const otherCwd = path.join(tmpRoot, "other-cwd"); // E：-c 换 cwd 的行为
fs.mkdirSync(emptyDir, { recursive: true });
fs.mkdirSync(otherCwd, { recursive: true });

// 子进程继承了大量宿主 env（PI_SESSION_FILE/PI_SESSION_ID 会把探针会话指到我自己的会话上）——摘掉
const childEnv = { ...process.env };
for (const k of ["PI_SESSION_FILE", "PI_SESSION_ID", "PI_SESSION_DIR"]) delete childEnv[k];

function jsonlFiles(dir) {
	return fs
		.readdirSync(dir)
		.filter((f) => f.endsWith(".jsonl"))
		.map((f) => {
			const p = path.join(dir, f);
			const text = fs.readFileSync(p, "utf8");
			return { file: f, lines: text.split("\n").filter(Boolean).length, bytes: text.length };
		});
}

function runOnce(label, args, cwd = ROOT) {
	const started = Date.now();
	return new Promise((resolve) => {
		// 与 harness 同步路同款：stdio stdin 断开（ignore）——否则项目 cwd 下 pi 的
		// 信任提示/MCP 会等 stdin 输入，json -p 静默挂死（探针首跑实测 180s 零输出）
		const proc = spawn(process.execPath, [CLI, ...args], {
			cwd,
			shell: false,
			env: childEnv,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		proc.stdout.on("data", (d) => (stdout += d.toString()));
		proc.stderr.on("data", (d) => (stderr += d.toString()));
		const timer = setTimeout(() => proc.kill("SIGKILL"), 180000);
		proc.on("close", (code) => {
			clearTimeout(timer);
			console.log(`\n===== ${label} (exit ${code}, ${((Date.now() - started) / 1000).toFixed(1)}s) =====`);
			console.log("args:", [CLI, ...args].join(" "));
			const lines = stdout.split("\n").filter(Boolean);
			const assistantTexts = [];
			for (const line of lines) {
				try {
					const evt = JSON.parse(line);
					if (evt.type === "message_end" && evt.message?.role === "assistant") {
						const t = (evt.message.content || [])
							.filter((c) => c.type === "text")
							.map((c) => c.text)
							.join("");
						if (t) assistantTexts.push(t);
					}
				} catch {
					/* 非 JSON 行（提示/警告）忽略 */
				}
			}
			console.log("stdout lines:", lines.length, "| assistant texts:", JSON.stringify(assistantTexts));
			if (stderr.trim()) console.log("stderr (tail):", stderr.trim().split("\n").slice(-4).join("\n"));
			resolve({ code, stdout, stderr, assistantTexts });
		});
	});
}

// 会话 jsonl 里数用户消息条数（两轮都在的证据）
function userTurns(dir) {
	const files = jsonlFiles(dir);
	if (!files.length) return 0;
	const all = fs.readFileSync(path.join(dir, files[0].file), "utf8");
	let n = 0;
	for (const line of all.split("\n")) {
		if (!line.trim()) continue;
		try {
			const e = JSON.parse(line);
			const msg = e.message ?? e.payload?.message ?? e;
			if (msg?.role === "user") n++;
		} catch {
			/* ignore */
		}
	}
	return n;
}

async function rpcTurn(label, args, prompt) {
	const started = Date.now();
	return new Promise((resolve) => {
		const proc = spawn(process.execPath, [CLI, ...args], { cwd: ROOT, shell: false, env: childEnv });
		let buffer = "";
		let texts = [];
		let settled = false;
		let responded = false;
		proc.stdout.on("data", (d) => {
			buffer += d.toString();
			const lines = buffer.split("\n");
			buffer = lines.pop() || "";
			for (const line of lines) {
				if (!line.trim()) continue;
				let evt;
				try {
					evt = JSON.parse(line);
				} catch {
					continue;
				}
				if (evt.type === "response" && evt.id === "p1") {
					responded = true;
					console.log("prompt response:", JSON.stringify(evt).slice(0, 300));
					if (!evt.success) {
						settled = true;
						proc.stdin.end();
					}
				}
				if (evt.type === "message_end" && evt.message?.role === "assistant") {
					const t = (evt.message.content || [])
						.filter((c) => c.type === "text")
						.map((c) => c.text)
						.join("");
					if (t) texts.push(t);
				}
				if (evt.type === "agent_settled" && responded) {
					settled = true;
					proc.stdin.end(); // rpc 优雅退出 = stdin EOF
				}
			}
		});
		let stderr = "";
		proc.stderr.on("data", (d) => (stderr += d.toString()));
		const timer = setTimeout(() => {
			if (!settled) {
				console.log("!! rpc timeout");
				proc.kill("SIGKILL");
			}
		}, 180000);
		proc.on("close", (code) => {
			clearTimeout(timer);
			console.log(`\n===== ${label} (exit ${code}, ${((Date.now() - started) / 1000).toFixed(1)}s) =====`);
			console.log("args:", [CLI, ...args].join(" "));
			console.log("settled:", settled, "| assistant texts:", JSON.stringify(texts));
			if (stderr.trim()) console.log("stderr (tail):", stderr.trim().split("\n").slice(-4).join("\n"));
			resolve({ code, texts, settled, stderr });
		});
		proc.stdin.write(`${JSON.stringify({ id: "p1", type: "prompt", message: prompt })}\n`);
	});
}

console.log("CLI:", CLI);
console.log("MODEL:", MODEL);
console.log("sessionDir:", sessionDir);

const modelArgs = ["--model", MODEL];
const common = ["--session-dir", sessionDir, ...modelArgs];

// ── a. 造一条真会话 ──
const a = await runOnce(
	"A. json 新会话",
	["--mode", "json", "-p", "--name", "probe-resume", ...common, "回答一个字：好"],
);
const afterA = jsonlFiles(sessionDir);
console.log("after A files:", JSON.stringify(afterA), "| userTurns:", userTurns(sessionDir));

// ── b. json + `--session <绝对路径>` 续跑（选定的实现路径）──
const sessionFileAbs = afterA.length ? path.join(sessionDir, afterA[0].file) : null;
if (!sessionFileAbs) {
	console.log("!! A 没落出会话文件，后续无法验证");
	process.exit(1);
}
const b = await runOnce(
	"B. json 续跑（--session 绝对路径）",
	["--mode", "json", "-p", "--session", sessionFileAbs, ...common, "再回答两个字：继续"],
);
const afterB = jsonlFiles(sessionDir);
const bWorked = afterB.length === 1 && afterB[0].file === afterA[0].file && afterB[0].lines > afterA[0].lines;
console.log("after B files:", JSON.stringify(afterB), "| userTurns:", userTurns(sessionDir), "| sameFileGrew:", bWorked);

// ── c. rpc + `--session <绝对路径>`（异步单主战场）──
const beforeRpc = jsonlFiles(sessionDir);
const c = await rpcTurn(
	"C. rpc 续跑（--session 绝对路径）",
	["--mode", "rpc", "--session", sessionFileAbs, ...common],
	"回答两个字：在的",
);
const afterC = jsonlFiles(sessionDir);
const cWorked =
	beforeRpc.length === 1 && afterC.length === 1 && afterC[0].file === beforeRpc[0].file && afterC[0].lines > beforeRpc[0].lines;
console.log("before C files:", JSON.stringify(beforeRpc));
console.log("after C files:", JSON.stringify(afterC), "| userTurns:", userTurns(sessionDir), "| sameFileGrew:", cWorked);

// ── d. json + `-c`（同目录同 cwd：也成立，但不是我们选的那条）──
const beforeD = jsonlFiles(sessionDir);
const d = await runOnce("D. json 续跑（-c，同 cwd）", [
	"--mode", "json", "-p", "-c", ...common, "回答一个字：续",
]);
const afterD = jsonlFiles(sessionDir);
const dWorked =
	beforeD.length === 1 && afterD.length === 1 && afterD[0].file === beforeD[0].file && afterD[0].lines > beforeD[0].lines;
console.log("after D files:", JSON.stringify(afterD), "| sameFileGrew:", dWorked);

// ── e. json + `-c` 但 cwd 不同（坑：静默新建一条会话）──
const beforeE = jsonlFiles(sessionDir);
const e = await runOnce(
	"E. json 续跑（-c，换 cwd）",
	["--mode", "json", "-p", "-c", ...common, "回答一个字：偏"],
	otherCwd,
);
const afterE = jsonlFiles(sessionDir);
console.log("after E files:", JSON.stringify(afterE), "| newFileCreated:", afterE.length > beforeE.length);

// ── f. json + `-c` 空目录（坑：同样静默新建）──
const f = await runOnce("F. json 续跑（-c，空目录）", [
	"--mode", "json", "-p", "-c", "--session-dir", emptyDir, ...modelArgs, "回答一个字：空",
]);
const afterF = jsonlFiles(emptyDir);
console.log("after F files:", JSON.stringify(afterF));

console.log("\n===== 结论速览 =====");
console.log(
	JSON.stringify(
		{
			tmpRoot,
			A: { exit: a.code, files: afterA, text: a.assistantTexts },
			B_json_session: {
				exit: b.code,
				text: b.assistantTexts,
				sameFileGrew: bWorked,
				userTurns: userTurns(sessionDir),
			},
			C_rpc_session: {
				exit: c.code,
				text: c.texts,
				settled: c.settled,
				sameFileGrew: cWorked,
			},
			D_json_continue_same_cwd: { exit: d.code, text: d.assistantTexts, sameFileGrew: dWorked },
			E_json_continue_other_cwd: {
				exit: e.code,
				text: e.assistantTexts,
				// true = -c 在 cwd 不一致时静默新建了一条会话（不用它的理由）
				newFileCreated: afterE.length > beforeE.length,
				files: afterE,
			},
			F_json_continue_empty_dir: { exit: f.code, text: f.assistantTexts, files: afterF },
		},
		null,
		2,
	),
);
