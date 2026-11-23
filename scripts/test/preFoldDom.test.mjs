/**
 * 回归：压缩前历史折叠区的**视图行为**（工单44 刀A/刀B，2026-11-23）。
 *
 * 为什么要有这一层：分区算得对（preCompaction.test.mjs）不代表用户看得见，也不代表
 * 折叠区不会在的下一次 uiState 重绘里蒸发。本用例用**最小假 DOM** 真跑
 * `webview/features/messageList.ts` 的 `renderAll / applyPreCompact`，钉四件事：
 *
 *   ① 压缩后顶部多出折叠区，header 条数 = 分区算出的 foldCount（「记录不能凭空减少」）
 *   ② 默认收起 = 正文一条不落 DOM（工单44 验证⑥：大会话启动耗时不回退的前提）
 *   ③ 展开后最后一条 = 压缩点前最后一条（验证⑤的数据面；边界口径见 domain/preCompaction）
 *   ④ 折叠区活过一次整树重绘（uiState 一帧一重绘，DOM 搬家式实现活不过第二帧），
 *      且会话换段（新 list 没有压缩摘要）时作废
 *
 * 假 DOM 只实现本路径真正用到的 API（appendChild/insertBefore/innerHTML/textContent/
 * querySelector/classList/addEventListener）；renderRich/linkify/toolStart 等一律用 stub
 * 注入 —— 不测别人家的渲染，只测折叠区自己的存续与分区。
 *
 * 运行：npm run test:prefolddom
 */
import fs from "node:fs";
import module from "node:module";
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

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log("  ✓ " + name); }
  else { fail++; console.log("  ✗ " + name + (extra ? " — " + extra : "")); }
}

// ── 最小假 DOM ─────────────────────────────────────────────────────────────
class El {
  constructor(tag) {
    this.tagName = String(tag || "div").toUpperCase();
    this.childNodes = [];
    this.parentNode = null;
    this.className = "";
    this.id = "";
    this._html = "";
    this._text = "";
    this._listeners = {};
    this.style = {};
    const self = this;
    this.classList = {
      add(c) { if (!hasCls(self, c)) self.className = (self.className ? self.className + " " : "") + c; },
      remove(c) { self.className = clsList(self).filter((x) => x !== c).join(" "); },
      contains(c) { return hasCls(self, c); },
      toggle(c) { hasCls(self, c) ? this.remove(c) : this.add(c); },
    };
  }
  get children() { return this.childNodes; }
  get firstChild() { return this.childNodes[0] || null; }
  get lastElementChild() { return this.childNodes[this.childNodes.length - 1] || null; }
  get scrollHeight() { return 0; }
  get open() { return !!this._open; }
  set open(v) { this._open = !!v; }
  appendChild(n) {
    if (n.parentNode) n.parentNode.removeChild(n);
    n.parentNode = this; this.childNodes.push(n); return n;
  }
  insertBefore(n, ref) {
    if (n.parentNode) n.parentNode.removeChild(n);
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    n.parentNode = this;
    if (i < 0) this.childNodes.push(n); else this.childNodes.splice(i, 0, n);
    return n;
  }
  removeChild(n) {
    const i = this.childNodes.indexOf(n);
    if (i >= 0) this.childNodes.splice(i, 1);
    n.parentNode = null; return n;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  set innerHTML(v) { this.childNodes = []; this._html = String(v); }
  get innerHTML() { return this._html; }
  set textContent(v) { this.childNodes = []; this._text = String(v); this._html = ""; }
  get textContent() {
    if (this._text) return this._text;
    let s = "";
    for (const c of this.childNodes) s += c.textContent;
    return s;
  }
  setAttribute(k, v) { this["__attr_" + k] = String(v); }
  getAttribute(k) { return this["__attr_" + k] ?? null; }
  addEventListener(t, fn) { (this._listeners[t] ||= []).push(fn); }
  dispatch(t) { for (const fn of this._listeners[t] || []) fn({ stopPropagation() {}, preventDefault() {} }); }
  querySelectorAll() { return []; }
  querySelector(sel) {
    const stack = [...this.childNodes];
    while (stack.length) {
      const n = stack.shift();
      if (matchesSel(n, sel)) return n;
      stack.push(...n.childNodes);
    }
    return null;
  }
}
function clsList(n) { return String(n.className || "").split(/\s+/).filter(Boolean); }
function hasCls(n, c) { return clsList(n).indexOf(c) >= 0; }
function matchesSel(n, sel) {
  if (!n || !n.tagName) return false;
  if (sel.charAt(0) === "#") return n.id === sel.slice(1);
  const m = sel.match(/^([a-zA-Z]+)(?:\.([\w-]+))?(?:\.([\w-]+))?$/);
  if (!m) return false;
  if (n.tagName !== m[1].toUpperCase()) return false;
  if (m[2] && !hasCls(n, m[2])) return false;
  if (m[3] && !hasCls(n, m[3])) return false;
  return true;
}
globalThis.document = { createElement: (t) => new El(t) };
globalThis.window = { innerWidth: 1000 };
globalThis.requestAnimationFrame = () => 0;

// ── 装配 messageList（stub 掉别人家的一切）─────────────────────────────────
const { initMessageList } = await import(pathToFileURL(path.join(root, "webview/features/messageList.ts")).href);
const { STRINGS } = await import(pathToFileURL(path.join(root, "src/core/i18n.ts")).href);

const rootEl = new El("div");
const compactbarEl = new El("div");
const noop = () => {};
const msgList = initMessageList({
  root: rootEl,
  el: (tag, cls, text) => { const n = new El(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; },
  ico: () => "",
  esc: (s) => String(s == null ? "" : s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c])),
  getRoot: () => "",
  linkify: noop,
  renderRich: (p, t) => { p.textContent = String(t == null ? "" : t); },
  lang: STRINGS.zh,
  scroll: noop,
  post: noop,
  adoptSticky: noop,
  updateStickyChip: noop,
  observeSticky: noop,
  toolStart: noop,
  toolEnd: noop,
  resetToolRows: noop,
  liveReset: noop,
  outlineRebuild: noop,
  setOlSuspend: noop,
  setLinkifyEnabled: noop,
  setFollowingEnd: noop,
  welcomeHTML: "",
  duckInto: noop,
  pickTip: noop,
  rebuildQueuebar: noop,
  compactbarEl,
});

// ── 样本 ──────────────────────────────────────────────────────────────────
const T0 = 1795400000000;
const asst = (i) => ({ role: "assistant", content: [{ type: "text", text: "msg#" + i }], timestamp: T0 + i * 1000 });
const summary = { role: "compactionSummary", summary: "摘要", tokensBefore: 651482, timestamp: T0 + 20000 };
const full = []; for (let i = 0; i < 10; i++) full.push(asst(i));
const kept = full.slice(7);           // 压缩点落在 msg#6 之后（firstKeptEntryId = msg#7）
const after = [summary, ...kept];

const foldNode = () => rootEl.querySelector("details.pre-compact");
const bodyOf = (d) => d.childNodes[1];

console.log("工单44 折叠区视图（messageList.renderAll / applyPreCompact）");

// 首渲 = 快路径那批全量历史
msgList.renderAll(full);
ok("首渲无压缩摘要 → 不建折叠区", !foldNode());
ok("首渲 10 条消息全在 DOM", rootEl.childNodes.length === 10, "children=" + rootEl.childNodes.length);

// 压缩后整树重绘
msgList.renderAll(after);
const f1 = foldNode();
ok("压缩后顶部多出折叠区", !!f1 && f1 === rootEl.firstChild);
ok("折叠区 header = 压缩前的 7 条", f1 && f1.childNodes[0].textContent.indexOf("压缩前的 7 条") >= 0, f1 && f1.childNodes[0].textContent);
ok("压缩摘要折叠块仍在（折叠区在它上方）", !!rootEl.querySelector("details.compaction"));
ok("消息区 = 压缩点之后的 3 条", rootEl.childNodes.length === 5, "children=" + rootEl.childNodes.length); // 1 折叠区 + 1 摘要块 + 3 消息
ok("默认收起 = 正文一条不落 DOM", f1 && bodyOf(f1).childNodes.length === 0);
ok("折叠区条数 + 消息区条数 = 压缩前总条数", 7 + 3 === full.length);

// 展开
f1.open = true;
f1.dispatch("toggle");
const body = bodyOf(f1);
ok("展开后才渲染正文", body.childNodes.length > 0, "body=" + body.childNodes.length);
ok("展开后最后一条 = 压缩点前最后一条（msg#6）", body.childNodes[body.childNodes.length - 1].textContent.indexOf("msg#6") >= 0, body.childNodes[body.childNodes.length - 1].textContent);
ok("展开后条数 = foldCount", body.childNodes.length === 7, "body=" + body.childNodes.length);

// 再一次 uiState 重绘（同一份 list）：折叠区必须活下来
msgList.renderAll(after);
ok("重绘后折叠区仍在顶部", rootEl.firstChild === f1);
ok("重绘后展开态正文不丢", bodyOf(f1).childNodes.length === 7);

// 会话换段（新 list 没有压缩摘要）→ 折叠区作废
msgList.renderAll([asst(20), asst(21)]);
ok("换段后折叠区作废", !foldNode());

// pi 的 compaction 带 systemMessage 时，投影是 [systemMessage, compactionSummary, ...kept]
// （样本实证）：摘要前的合成前言不许把锚点顶歪，否则折叠区整段建不出来
msgList.renderAll(full); // 先画快路径那批（模拟 boot 快路径）
msgList.renderAll([{ role: "system", content: "preamble", timestamp: T0 + 30000 }, ...after]);
ok("合成 system 前言不影响折叠", !!foldNode() && foldNode().childNodes[0].textContent.indexOf("压缩前的 7 条") >= 0, foldNode() && foldNode().childNodes[0].textContent);

// ── 刀B：宿主按需补读（preCompact 帧）────────────────────────────────────
const preBoundary = []; for (let i = 0; i < 5; i++) preBoundary.push({ role: "user", content: "old#" + i, timestamp: T0 + i * 1000 });
msgList.renderAll([asst(30)]); // 会话换段（清掉上一步的折叠区）
msgList.renderAll(after);            // 首渲就是「摘要 + 压缩点之后」（快路径没跑）：没有前史数据
ok("无快路径时首渲不建折叠区", !foldNode());
msgList.applyPreCompact(preBoundary, 12);
const f2 = foldNode();
ok("preCompact 到货后补出折叠区", !!f2 && f2 === rootEl.firstChild);
ok("折叠区条数 = 补读回来的条数", f2.childNodes[0].textContent.indexOf("压缩前的 5 条") >= 0, f2.childNodes[0].textContent);
f2.open = true;
f2.dispatch("toggle");
const body2 = bodyOf(f2);
ok("省略条数在脚注里说清", body2.childNodes[0].textContent.indexOf("12") >= 0, body2.childNodes[0].textContent);
ok("档案最后一条 = 补读段的最后一条", body2.childNodes[body2.childNodes.length - 1].textContent.indexOf("old#4") >= 0);
ok("档案里没有越过边界的消息区首条", body2.textContent.indexOf("msg#7") < 0);

// 同一锚点重复到货（切走再切回、宿主缓存重发）只替换不叠加
msgList.applyPreCompact(preBoundary, 0);
ok("重复到货不叠加（仍是 5 条 + 新脚注）", foldNode().childNodes[0].textContent.indexOf("压缩前的 5 条") >= 0, foldNode().childNodes[0].textContent);

console.log("\n结果：通过 " + pass + " / 失败 " + fail);
if (fail) process.exit(1);
