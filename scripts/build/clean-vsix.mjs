// 打完包清旧 vsix（2026-11-24 用户拍板固化）：**只留「刚打的那个」+「当前已装的版本」**。
//
// 为什么不能都清：出问题要能回滚。手上没有和「当前运行中那份」同版本的 vsix，
// 就只能从 git 重建 —— 而本仓 `core.autocrlf=true`、构建依赖 vendor 里的 pi 与 harness，
// 重建不保证与当时那份逐字节等价（harness 运行副本只升不降，回退插件版本也不会自动降级）。
// 留一份「正在用的」是把回滚从「重建 + 赌」降级成「双击安装」。
//
// 为什么不能留一堆：根目录 5 个 0.1.4x/0.1.5x 的 vsix（每个 3.7MB）全是误导 —— 装哪个才对、
// 哪个是市场线、哪个是测试包，光看文件名分不出；`npm run package` 每跑一次还会再加一个。
//
// 判据（机械可判定，不靠自觉）：**最终要剩两份** —— 新包 + 能回滚的那份。
//   保留集 = { 刚打的那个 vsix（mtime 最大）} ∪ { 已安装目录里出现的版本对应的 vsix }
//   若保下来不足两份，再补一个**次新**（正常情况“已装版本”就是次新，这两条等价；
//   但刚清完又没新包时收窄到只剩一份，回滚就断了——用户 2026-11-24 拍板要求“最后剩两个”）。
//   其余 `pi-for-vscode-*.vsix` 删除。
// 已装版本怎么认：扫各编辑器扩展目录里 `hummerbor.pi-for-vscode-<版本>` 目录名。
// 认得一个都没有 → 打警告（裸机或目录结构变了，要人看一眼）。
//
// 用法：
//   node scripts/build/clean-vsix.mjs         # 真删（package/release 打完自动调用）
//   node scripts/build/clean-vsix.mjs --dry   # 干跑：只报账，不动文件
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dry = process.argv.includes("--dry");
const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const PREFIX = "pi-for-vscode-";
const EXT_ID = "hummerbor.pi-for-vscode-";

/** 版本比较：数字段逐段比，长度不足补 0（本仓只有 x.y.z，不带 prerelease） */
function cmpVersion(a, b) {
	const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
	const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const d = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (d !== 0) return d;
	}
	return 0;
}

/** 仓库根的所有 vsix：文件名里的版本号即真相（vsce 用 package.json 的 version 命名） */
function listVsix() {
	// 按**文件时间**排，不按版本号：本地测试包号会跳号/回退（铁律 10），0.1.56 可能是老包、
	// 0.1.50 才是刚打的。「最新构建」= mtime 最大那个，这才是用户能装的新包。
	return fs
		.readdirSync(repoRoot)
		.filter((f) => f.startsWith(PREFIX) && f.endsWith(".vsix"))
		.map((f) => ({ file: f, version: f.slice(PREFIX.length, -".vsix".length) }))
		.map((x) => ({ ...x, mtime: fs.statSync(path.join(repoRoot, x.file)).mtimeMs }))
		.sort((a, b) => a.mtime - b.mtime || cmpVersion(a.version, b.version));
}

/** 已安装的插件版本（可能多个：编辑器升级时会短暂并存；也可能一个都没有） */
function installedVersions() {
	const roots = [".vscode", ".vscode-insiders", ".cursor", ".windsurf"].map((d) =>
		path.join(os.homedir(), d, "extensions")
	);
	const found = new Set();
	for (const root of roots) {
		let entries = [];
		try {
			entries = fs.readdirSync(root, { withFileTypes: true });
		} catch {
			continue; // 这个编辑器没装
		}
		for (const e of entries) {
			if (!e.isDirectory() || !e.name.startsWith(EXT_ID)) continue;
			found.add(e.name.slice(EXT_ID.length));
		}
	}
	return found;
}

const files = listVsix();
if (files.length === 0) {
	console.log("[clean-vsix] 根目录没有 vsix，无事可做");
	process.exit(0);
}

const installed = installedVersions();
const newest = files[files.length - 1];

const keep = new Set([newest.version]);
for (const v of installed) keep.add(v);

// 兜底：**磁盘上**保下来不足两份就补次新。为什么必须有这一条——「最新 + 已装」在「刚清完、还没打新包」时
// 会重合（只剩一份），下一次打包前如果出问题就没有包可退；用户口径是“最后剩下两个包”。
// ⚠️ 判据必须是「保留集里**有文件**的条数」，不是 keep.size：「已装版本」可能根本没有对应 vsix
// （装的是市场包、或早先清过），拿 keep.size 判会算成两份、实际只剩一份（2026-11-24 实测踩到）。
const keptFileCount = () => files.filter((f) => keep.has(f.version)).length;
if (keptFileCount() < 2 && files.length >= 2) {
	for (let i = files.length - 2; i >= 0; i--) {
		if (!keep.has(files[i].version)) {
			keep.add(files[i].version);
			break;
		}
	}
}

const drop = files.filter((f) => !keep.has(f.version));

console.log(`[clean-vsix] 仓库根 vsix ${files.length} 个；已装：${installed.size ? [...installed].join(", ") : "（未检出）"}`);
if (installed.size === 0) {
	console.warn("[clean-vsix] ⚠️ 没检出已安装版本——本次不保留回滚包。若这不是裸机，请查扩展目录结构。");
}

for (const f of files) {
	const why = f.version === newest.version ? "最新构建" : installed.has(f.version) ? "当前已装（回滚用）" : "上一份（回滚用）";
	const tag = keep.has(f.version) ? "保留" : "删除";
	console.log(`  ${dry ? "[干跑]" : `[${tag}]`} ${f.file}  — ${keep.has(f.version) ? why : "旧包，无人在用"}`);
}

// 回滚包的守卫：如果「已装版本」有 vsix 却因为版本号比 newest 小被判删——不可能（keep 里），
// 所以这里只需确认 keep 里至少有一个文件，否则说明判据坏了，直接不动。
if (keep.size === 0) {
	console.error("[clean-vsix] 判据异常（保留集为空），一个都不删");
	process.exit(1);
}

let removed = 0;
let bytes = 0;
for (const f of drop) {
	const full = path.join(repoRoot, f.file);
	try {
		const size = fs.statSync(full).size;
		if (!dry) fs.unlinkSync(full);
		removed++;
		bytes += size;
	} catch (e) {
		console.error(`[clean-vsix] 删不掉 ${f.file}: ${e?.message ?? e}`);
	}
}

console.log(
	`[clean-vsix] ${dry ? "将删除" : "已删除"} ${removed} 个 / ${(bytes / 1e6).toFixed(1)}MB；` +
		`保留 ${[...keep].filter((v) => files.some((f) => f.version === v)).join(", ") || "（无）"}`
);
if (files.length < 2) {
	console.warn("[clean-vsix] 仓库里只有 1 个 vsix，凑不出回滚对——下次 npm run package 会补齐到两份");
}
