/**
 * harness 语法守卫（工单46 返修1，2026-11-26）。
 *
 * 为什么有这文件：`tsconfig.json` 的 include 只有 `["src"]`，`harness/**` 完全不在 tsc 视野内——
 * 仓库 v30（`c9e78ca`）带着两处语法错误（缺逗号 + 单引号里未转义 `pi's`）进了主干、还能 bump 版本，
 * 直到工单46 才发现。`node --experimental-strip-types --check` 抓不到（实测 PARSE OK），
 * 所以这里用 TypeScript 自己的解析器：`parseDiagnostics` 非空即 FAIL。
 *
 * 跑法：node scripts/test/harnessParse.test.mjs（已挂进 npm run compile 的 check:harness）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HARNESS = path.join(ROOT, "harness");

/** 递归收集 harness 下的 .ts（不写死文件名：subagent + memory + 以后新增的都算） */
function collectTs(dir) {
	const out = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...collectTs(full));
		else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
	}
	return out.sort();
}

/** 用 TS 解析器解析一段源码，返回诊断（空数组 = 语法通过） */
function parseDiagnostics(fileName, code) {
	const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
	return (sf.parseDiagnostics ?? []).map((d) => {
		const { line, character } = sf.getLineAndCharacterOfPosition(d.start ?? 0);
		return `${path.relative(ROOT, fileName) || fileName}:${line + 1}:${character + 1} ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`;
	});
}

let failures = 0;

// ── 反向用例：守卫必须被证明能抓到坏文件 ───────────────────────
// 内联一段故意写坏的字面量（就是 v30 那两处错误的形态）。
const BAD_SOURCE = `
const bad = {
	description: "先写完这一句"
	parameters: {},
};
const s = 'they disappear from pi's session list';
`;
const badDiagnostics = parseDiagnostics(ROOT + "/harness/__bad_literal__.ts", BAD_SOURCE);
if (badDiagnostics.length === 0) {
	console.error("FAIL 反向用例：故意写坏的字面量居然解析通过，守卫等于没装");
	failures += 1;
} else {
	console.log(`PASS 反向用例（抓到 ${badDiagnostics.length} 处）：${badDiagnostics[0]}`);
}

// ── 正向检查：harness 下每个 .ts 都要能解析 ───────────────────
const files = collectTs(HARNESS);
if (files.length === 0) {
	console.error(`FAIL 在 ${path.relative(ROOT, HARNESS)} 下一个 .ts 都没找到`);
	failures += 1;
}
for (const file of files) {
	const diagnostics = parseDiagnostics(file, fs.readFileSync(file, "utf8"));
	if (diagnostics.length > 0) {
		failures += diagnostics.length;
		for (const d of diagnostics) console.error(`FAIL ${d}`);
	}
}

if (failures > 0) {
	console.error(`harness-parse: ${failures} 处失败`);
	process.exit(1);
}
console.log(`harness-parse: ${files.length} files ok`);
