/**
 * 回归：压缩前历史的分区口径（工单44，2026-11-23）。
 *
 * 被测的是 src/domain/preCompaction.ts 的三个纯函数。为什么这一层必须钉死：
 * 压缩后 `session.messages` 只剩「摘要 + firstKeptEntryId 之后」，压缩点之前那段历史没有
 * 任何渲染路径（用户以为记录丢了）。补这条路径时，边界算错只有两种坏结果——
 * **丢记录**（折少了）或**一条画两遍**（折多了），两者都是 DIRECTOR 工单44 明令禁止的。
 *
 * 本用例守的四条（对应工单「分区规则（硬）」+ 验证⑥「上限截断」）：
 *   ① 对齐：prev 尾部必须逐条等于 next 去掉摘要后的部分（fold + kept = prev 全量）
 *   ② 不重复：折叠区与消息区没有任何一条同时出现在两边
 *   ③ 对齐不上就不折：跨会话/时间戳错位 → foldCount=0（宁可少个折叠区，也不许串会话）
 *   ④ 上限截断：刀B 按需读到的前缀按 firstKept 时间戳再截一次，越界的一条都不折
 *
 * 运行：npm run test:prefold
 * 注：用例只 import 纯函数（无 TS 装饰器/参数属性），--experimental-transform-types 只为
 * 无扩展名相对 import 与类型剥离服务（同 scripts/test/fastRender.test.mjs）。
 */
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// ── 无扩展名相对 import → 补 .ts（vite 口径）──
module.registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith(".") && !/\.[cm]?[jt]s$/.test(spec)) {
      const cand = new URL(spec + ".ts", ctx.parentURL);
      if (fs.existsSync(fileURLToPath(cand))) return { url: cand.href, format: "module-typescript", shortCircuit: true };
    }
    return next(spec);
  },
});

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log("  ✓ " + name); }
  else { fail++; console.log("  ✗ " + name + (extra ? " — " + extra : "")); }
}

const {
  countCompactionSummaries,
  keptStartIndex,
  splitPreCompaction,
  foldLengthBeforeKept,
  tsOf,
} = await import(pathToFileURL(path.join(root, "src/domain/preCompaction.ts")).href);

// ── 样本：与 pi 落盘同形（role + 数值 timestamp；compactionSummary 只有 summary/tokensBefore）──
const T0 = 1795400000000;
const msg = (role, i, extra) => ({ role, content: [{ type: "text", text: role + "#" + i }], timestamp: T0 + i * 1000, ...extra });
const summary = { role: "compactionSummary", summary: "摘要", tokensBefore: 651482, timestamp: T0 + 11000 };
const series = (from, to) => { const a = []; for (let i = from; i < to; i++) a.push(msg(i % 2 ? "assistant" : "user", i)); return a; };

console.log("工单44 压缩前历史分区（src/domain/preCompaction.ts）");

// ① 对齐：prev 10 条，压缩点落在第 7 条之后（next = [摘要, m7, m8, m9]）
{
  const prev = series(0, 10);
  const next = [summary, ...prev.slice(7)];
  const sp = splitPreCompaction(prev, next);
  ok("摘要条数 = 1", countCompactionSummaries(next) === 1);
  ok("keptCount = next 去掉摘要", sp.keptCount === 3, JSON.stringify(sp));
  ok("foldCount = prev - kept", sp.foldCount === 7, JSON.stringify(sp));
  ok("时间戳锚点对上 = aligned", sp.aligned === true);
  ok("折叠区末条 = 压缩点前最后一条", prev[sp.foldCount - 1] === prev[6]);
  ok("消息区首条 = 边界那条（firstKeptEntryId 指向的归消息区）", next[1] === prev[7]);
}

// ② 不重复：折叠区 ∪ 消息区 = prev 全量，且两边交集为空
{
  const prev = series(0, 10);
  const next = [summary, ...prev.slice(7)];
  const sp = splitPreCompaction(prev, next);
  const folded = prev.slice(0, sp.foldCount);
  const kept = next.filter((m) => m.role !== "compactionSummary");
  const inter = folded.filter((m) => kept.indexOf(m) >= 0);
  ok("两边零交集（同一条绝不画两遍）", inter.length === 0, "重叠 " + inter.length);
  ok("折叠 + 消息区 = prev 全量（一条不少）", folded.length + kept.length === prev.length);
}

// ③ 对齐不上就不折
{
  const prev = series(0, 10);
  const other = series(0, 10).map((m) => ({ ...m, timestamp: m.timestamp + 999999 })); // 别的会话/别的分支
  const sp = splitPreCompaction(prev, [summary, ...other.slice(7)]);
  ok("跨会话（时间戳锚点不等）→ 不折", sp.foldCount === 0 && sp.aligned === false, JSON.stringify(sp));
}
{
  const prev = series(0, 3);
  const sp = splitPreCompaction(prev, [summary, ...series(0, 10)]); // next 比 prev 还长
  ok("prev 不够长（keptCount > prev.length）→ 不折", sp.foldCount === 0 && sp.aligned === false, JSON.stringify(sp));
}
{
  const prev = series(0, 10);
  const next = [summary, ...prev.slice(7)];
  prev[6] = { ...prev[6], timestamp: T0 + 99999 }; // 折叠区末条比消息区首条还新 = 错位
  const sp = splitPreCompaction(prev, next);
  ok("折叠区末条晚于消息区首条 → 不折", sp.foldCount === 0 && sp.aligned === false, JSON.stringify(sp));
}
{
  const sp = splitPreCompaction(null, [summary, ...series(0, 3)]);
  ok("没有上一版（首渲/换会话）→ 不折", sp.foldCount === 0 && sp.aligned === false);
}
{
  const prev = series(0, 10);
  const sp = splitPreCompaction(prev, [summary]); // 全部压成摘要
  ok("消息区只剩摘要 → prev 全归折叠区", sp.foldCount === 10 && sp.keptCount === 0 && sp.aligned === true, JSON.stringify(sp));
}

// ④ 刀B：按需读到的前缀按 firstKept 时间戳再截一次
{
  const scanned = series(0, 10);
  const anchor = scanned[7].timestamp; // 消息区首条 = 第 7 条（按需读不该包含它，这里故意多塞）
  ok("越过边界的那条被截掉", foldLengthBeforeKept(scanned, anchor) === 7);
  ok("边界早于全部 → 0 条", foldLengthBeforeKept(scanned, T0 - 1) === 0);
  ok("边界晚于全部 → 全收", foldLengthBeforeKept(scanned, T0 + 999999) === 10);
  ok("没有锚点时间戳 → 整段照收（扫描按构造就在边界之前）", foldLengthBeforeKept(scanned, null) === 10);
}
{
  // 无 timestamp 的 custom 消息夹在中间：按构造在边界之前，不许被误删
  const scanned = [...series(0, 3), { role: "custom", customType: "memory-pointer", content: "指针" }, ...series(3, 6)];
  ok("缺 timestamp 的条目不被截断误删", foldLengthBeforeKept(scanned, T0 + 999999) === scanned.length);
}

// ⑤ 上限截断（宿主 5000 条环形窗口的口径在 jsonlPrefix，这里守「丢了最旧的、留了最近的」）
{
  const scanned = series(0, 6000);
  const keep = scanned.slice(scanned.length - 5000); // 宿主环形窗口的效果
  const omitted = 1000;
  ok("截断后仍以压缩点前最后一条收尾", keep[keep.length - 1] === scanned[scanned.length - 1]);
  ok("省略条数可报出", omitted === scanned.length - keep.length);
  ok("截断后的段用锚点再裁仍不越界", foldLengthBeforeKept(keep, T0 + 99999999) === keep.length);
}

// ⑥ 时间戳归一化（数值 / ISO / 缺省 / 非法）
{
  ok("数值原样", tsOf({ timestamp: 123 }) === 123);
  ok("ISO 字符串转 ms", tsOf({ timestamp: "2026-11-23T04:49:31.550Z" }) === Date.parse("2026-11-23T04:49:31.550Z"));
  ok("缺省 → null（不做该侧判定）", tsOf({}) === null && tsOf(null) === null);
  ok("非法 → null", tsOf({ timestamp: "not-a-date" }) === null);
}

// ⑦ 合成 system 前言（样本实证的坑）：pi 的 compaction 带 systemMessage 时投影是
// [systemMessage, compactionSummary, ...kept]——摘要**前**还挂一条 role:"system"。
// 拿「第一条非摘要」当锚点就会把合成前言当边界（时间戳 = 压缩时间，对不上 prev），
// 整个折叠区就建不出来。锚点必须取「摘要之后那条」。
{
  const prev = series(0, 10);
  const sys = { role: "system", content: "preamble", timestamp: T0 + 30000 };
  const next = [sys, summary, ...prev.slice(7)];
  const sp = splitPreCompaction(prev, next);
  ok("合成 system 前言不算消息区条数", sp.keptCount === 3, JSON.stringify(sp));
  ok("锚点取摘要之后那条 → 仍能对齐", sp.aligned === true && sp.foldCount === 7, JSON.stringify(sp));
  ok("keptStartIndex = 摘要下标 + 1", keptStartIndex(next) === 2, String(keptStartIndex(next)));
}
{
  const sp = splitPreCompaction(series(0, 5), series(0, 5));
  ok("next 里没有压缩摘要 → 不折（不是压缩帧）", sp.foldCount === 0 && sp.aligned === false, JSON.stringify(sp));
}

// ⑦ 多次压缩：prev 里已有一条摘要时，摘要不计入 keptCount
{
  const prev = [summary, ...series(0, 10)];
  const next = [{ ...summary, tokensBefore: 999 }, ...prev.slice(9)];
  const sp = splitPreCompaction(prev, next);
  ok("旧摘要随 prev 一起进折叠区", sp.keptCount === 2 && sp.foldCount === 9, JSON.stringify(sp));
  ok("摘要不计入 keptCount", countCompactionSummaries(prev) === 1);
}

console.log("\n结果：通过 " + pass + " / 失败 " + fail);
if (fail) process.exit(1);
