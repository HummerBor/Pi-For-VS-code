/**
 * 实证探针（工单44，2026-11-23）：真会话上的「压缩前历史分区」端到端核对。
 *
 * 用 DIRECTOR 工单44 指定的本机样本（37,808 行 / 20.6MB，压缩点 2026-11-23T05:06:13Z，
 * firstKeptEntryId=e8c2f8a2）跑两条真实路径：
 *   ① 刀A 数据源：jsonl 整读（fastRenderMessagesFromJsonl）得到「压缩前那段」，
 *      与 pi 权威投影（session.messages）算分区 —— 断言对齐、零重叠、折叠区末条 =
 *      firstKeptEntryId **前一行**那条消息；
 *   ② 刀B 数据源：宿主按需前缀读（scanJsonlPrefix）读到边界即停 —— 断言 stop=boundary、
 *      条数与①一致、末条一致、耗时与读入字节数在预算内。
 *
 * 边界口径提醒（工单44 验证⑤的期望值有一处需要对齐）：pi 的 `buildContextEntries` 把
 * **firstKeptEntryId 指向的那条消息本身收进消息区**（vendor/pi buildContextEntries 实现），
 * 所以样本里 e8c2f8a2（04:49:31.550Z assistant）是**消息区首条**；折叠区末条是它前面那条
 * 0f20599f（04:49:31.506Z toolResult）。本探针把两者都打出来，便于验收时对表。
 *
 * 用法：node scripts/probe/probe-prefold.mjs [会话.jsonl]
 *      默认样本 = C:\Users\Administrator\.pi\agent\sessions\--d--work-world--\2026-11-20T07-29-15-121Z_01a1f7dc-0971-7156-b6fd-9fd34abec917.jsonl
 */
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
module.registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith(".") && !/\.[cm]?[jt]s$/.test(spec)) {
      const cand = new URL(spec + ".ts", ctx.parentURL);
      if (fs.existsSync(fileURLToPath(cand))) return { url: cand.href, format: "module-typescript", shortCircuit: true };
    }
    return next(spec);
  },
});

const file =
  process.argv[2] ||
  path.join(
    process.env.USERPROFILE || os.homedir(),
    ".pi/agent/sessions/--d--work-world--/2026-11-20T07-29-15-121Z_01a1f7dc-0971-7156-b6fd-9fd34abec917.jsonl"
  );
if (!fs.existsSync(file)) {
  console.error("样本不存在: " + file);
  process.exit(2);
}

const { fastRenderMessagesFromJsonl } = await import(pathToFileURL(path.join(root, "src/core/piCore.ts")).href);
const { filterCustomMessagesForWebview } = await import(pathToFileURL(path.join(root, "src/domain/customMessage.ts")).href);
const { splitPreCompaction, foldLengthBeforeKept, keptStartIndex, tsOf } = await import(pathToFileURL(path.join(root, "src/domain/preCompaction.ts")).href);
const { scanJsonlPrefix } = await import(pathToFileURL(path.join(root, "src/domain/jsonlPrefix.ts")).href);

let fails = 0;
const ok = (name, cond, extra) => {
  if (cond) console.log("  ✓ " + name);
  else { fails++; console.log("  ✗ " + name + (extra ? " — " + extra : "")); }
};
const iso = (m) => (m && m.timestamp != null ? new Date(tsOf(m)).toISOString() : "(无 timestamp)");
const brief = (m) => (m ? m.role + " @ " + iso(m) + " :: " + String(typeof m.content === "string" ? m.content : JSON.stringify(m.content)).slice(0, 70) : "null");

// ── 文件侧事实：最后一条 compaction + 它前面那条消息 ──
const lines = fs.readFileSync(file, "utf8").split("\n");
let comp = null, compIdx = -1;
const entries = [];
for (let i = 0; i < lines.length; i++) {
  if (!lines[i].trim()) continue;
  let e; try { e = JSON.parse(lines[i]); } catch { continue; }
  entries.push({ i, e });
  if (e.type === "compaction") { comp = e; compIdx = i; }
}
if (!comp) { console.error("样本没有 compaction 条目"); process.exit(2); }
const keptEntry = entries.find((r) => r.e.id === comp.firstKeptEntryId);
const beforeKept = entries.filter((r) => r.i < compIdx && r.e.type === "message" && r.i < (keptEntry ? keptEntry.i : compIdx)).pop();

console.log("样本: " + file);
console.log("压缩条目: line " + compIdx + " · firstKeptEntryId=" + comp.firstKeptEntryId + " · tokensBefore=" + comp.tokensBefore + " · " + comp.timestamp);
console.log("边界消息(firstKept，归消息区): " + brief(keptEntry && keptEntry.e.message));
console.log("边界前一行(应归折叠区末尾): " + brief(beforeKept && beforeKept.e.message));

// ── ① 刀A：jsonl 整读 vs 权威投影 ──
const prevList = filterCustomMessagesForWebview(fastRenderMessagesFromJsonl(fs.readFileSync(file, "utf8")));

// 权威投影：优先用 pi SDK 真跑；不可用则按 buildContextEntries 的口径从文件派生
let nextList = null;
let source = "pi SDK";
try {
  const sdkRoot = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent");
  if (!fs.existsSync(path.join(sdkRoot, "dist", "index.js"))) throw new Error("no sdk in node_modules");
  const sdk = await import(pathToFileURL(path.join(sdkRoot, "dist", "index.js")).href);
  const cwd = process.cwd();
  const sessionManager = sdk.SessionManager.open(file, undefined, cwd);
  const runtime = await sdk.createAgentSessionRuntime(
    async (opts) => {
      const s = await sdk.createAgentSessionServices({ cwd: opts.cwd });
      return { ...(await sdk.createAgentSessionFromServices({ services: s, sessionManager: opts.sessionManager })), services: s };
    },
    { cwd, agentDir: sdk.getAgentDir(), sessionManager }
  );
  nextList = filterCustomMessagesForWebview(runtime.session.messages);
} catch (e) {
  source = "文件派生（buildContextEntries 同口径）: " + ((e && e.message) || e);
  const keptFrom = keptEntry ? keptEntry.i : compIdx;
  const picked = [];
  for (const r of entries) {
    const t = r.e.type;
    if (t === "compaction") { if (r.i === compIdx) picked.push(r.e); continue; }
    if (r.i >= keptFrom && r.i !== compIdx) picked.push(r.e);
  }
  const mapped = [];
  for (const e of picked) {
    if (e.type === "compaction") { mapped.push({ role: "compactionSummary", summary: e.summary, tokensBefore: e.tokensBefore, timestamp: e.timestamp }); continue; }
    const { messageFromSessionEntry } = await import(pathToFileURL(path.join(root, "src/domain/sessionEntry.ts")).href);
    const m = messageFromSessionEntry(e);
    if (m) mapped.push(m);
  }
  nextList = filterCustomMessagesForWebview(mapped);
}
console.log("权威消息流来源: " + source);
console.log("权威消息条数: " + nextList.length + " · 其中摘要 " + nextList.filter((m) => m.role === "compactionSummary").length);

const sp = splitPreCompaction(prevList, nextList);
console.log("分区: " + JSON.stringify(sp) + " · 快路径全量 " + prevList.length);

ok("刀A 对齐（时间戳锚点对上）", sp.aligned === true);
ok("折叠区 + 消息区 = 快路径全量（一条不少）", sp.foldCount + sp.keptCount === prevList.length, sp.foldCount + "+" + sp.keptCount + " vs " + prevList.length);
const fold = prevList.slice(0, sp.foldCount);
// 消息区 = 最后一条摘要之后（pi 的 compaction 若带 systemMessage，摘要前面会多一条合成前言：
// 样本实证 231 条里有 1 条 role:"system"，见 domain/preCompaction.ts 的 keptStartIndex 注释）
const kept = nextList.slice(keptStartIndex(nextList));
ok("两边零重叠（时间戳集合无交集）", fold.every((f) => !kept.some((k) => tsOf(k) === tsOf(f))), "重叠 " + fold.filter((f) => kept.some((k) => tsOf(k) === tsOf(f))).length + " 条");
ok("折叠区末条 = firstKeptEntryId 前一行那条", fold.length > 0 && beforeKept && tsOf(fold[fold.length - 1]) === tsOf(beforeKept.e.message), brief(fold[fold.length - 1]));
ok("消息区首条 = firstKeptEntryId 那条（pi 语义：边界那条归消息区）", kept.length > 0 && keptEntry && tsOf(kept[0]) === tsOf(keptEntry.e.message), brief(kept[0]));
ok("折叠区末条时间戳 < 消息区首条时间戳", fold.length > 0 && kept.length > 0 && tsOf(fold[fold.length - 1]) < tsOf(kept[0]));

// ── ② 刀B：宿主按需前缀读（读到边界即停）──
const t0 = Date.now();
const scan = await scanJsonlPrefix(file, comp.firstKeptEntryId);
const scanMs = Date.now() - t0;
const scanned = filterCustomMessagesForWebview(scan.messages);
const anchorTs = kept.length ? tsOf(kept[0]) : null;
const cut = foldLengthBeforeKept(scanned, anchorTs);
console.log(
  "按需前缀读: stop=" + scan.stop + " · 条数 " + scanned.length + " · omitted=" + scan.omitted +
    " · 耗时 " + scanMs + "ms · 锚点再裁后 " + cut
);
ok("扫到边界即停（stop=boundary）", scan.stop === "boundary", scan.stop);
ok("按需读到的条数 = 刀A 折叠区条数", cut === sp.foldCount, cut + " vs " + sp.foldCount);
ok(
  "两条数据源的末条是同一条",
  cut > 0 && fold.length > 0 && tsOf(scanned[cut - 1]) === tsOf(fold[fold.length - 1]),
  brief(scanned[cut - 1])
);
ok("按需读没有越过边界（末条时间戳 < 消息区首条）", cut > 0 && anchorTs != null && tsOf(scanned[cut - 1]) < anchorTs);
ok("耗时可接受（< 30s）", scanMs < 30000, scanMs + "ms");

console.log(fails ? "\n失败 " + fails + " 项" : "\n全部通过");
process.exit(fails ? 1 : 0);
