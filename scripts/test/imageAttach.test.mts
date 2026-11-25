/**
 * 附件名显示口径用例（工单45 第 7 项）。
 *
 * 口径事实来源：src/domain/attachDisplay.ts（webview 气泡与宿主上传菜单共用的唯一实现）。
 * 运行：npm run test:attach（Node ≥23.6 原生跑 TS，零依赖，不进 tsc 编译门禁）
 *
 * 期望值一律**写死**，不用 repeat 现场算——用例本身就是口径的存档：
 * 20 字规则（len > 20 → 头 10 + `…` + 尾 9）、长度按 UTF-16 码元、扩展名必保。
 */
import assert from "node:assert";
import os from "node:os";
import path from "node:path";
import { isAllowedImagePath, isImageName, shortenName } from "../../src/domain/attachDisplay.ts";

let passed = 0;
function check(name: string, actual: string, expected: string): void {
  assert.strictEqual(actual, expected, `用例失败: ${name}\n  实得: ${actual}\n  期望: ${expected}`);
  passed++;
}
function checkBool(name: string, actual: boolean, expected: boolean): void {
  assert.strictEqual(actual, expected, `用例失败: ${name}（实得 ${actual}）`);
  passed++;
}

/* ── 第 1 组：20 字阈值边界 ── */
check("20 字不截", shortenName("aaaaaaaaaaaaaaaaaaaa"), "aaaaaaaaaaaaaaaaaaaa");
check("21 字截成 10+…+9", shortenName("aaaaaaaaaaaaaaaaaaaaa"), "aaaaaaaaaa\u2026aaaaaaaaa");
check("空串原样", shortenName(""), "");
check("1 字原样", shortenName("a"), "a");

/* ── 第 2 组：扩展名必保（尾 9 覆盖 `.png` / `.jpeg`）── */
// 17 个 a + ".png" = 21 字 → 头 10 = 10 个 a；尾 9 = 5 个 a + ".png"
check("21 字保 .png", shortenName("aaaaaaaaaaaaaaaaa.png"), "aaaaaaaaaa\u2026aaaaa.png");
// 22 个 a + ".jpeg" = 26 字 → 头 10；尾 9 = 4 个 a + ".jpeg"
check("26 字保 .jpeg", shortenName("aaaaaaaaaaaaaaaaaaaaaa.jpeg"), "aaaaaaaaaa\u2026aaaa.jpeg");

/* ── 第 3 组：长度按 UTF-16 码元（emoji 占 2）── */
// 9 个 emoji（UTF-16 18）+ "abc.png"（7）= 25 码元 → 头 10 = 5 个 emoji；尾 9 = 1 emoji + "abc.png"
check(
  "emoji 名保扩展名",
  shortenName("\u{1F600}".repeat(9) + "abc.png"),
  "\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u2026\u{1F600}abc.png"
);
// 字符数 20、码元 21（1 emoji + 19 个 a）→ 仍要截：头 10 = emoji + 8 个 a；尾 9 = 9 个 a
check(
  "字符 20 / 码元 21 仍截",
  shortenName("\u{1F600}" + "aaaaaaaaaaaaaaaaaaa"),
  "\u{1F600}aaaaaaaa\u2026aaaaaaaaa"
);

/* ── 第 4 组：isImageName 扩展名与大小写 ── */
checkBool("png", isImageName("shot.png"), true);
checkBool("大写 PNG", isImageName("SHOT.PNG"), true);
checkBool("jpg", isImageName("a.jpg"), true);
checkBool("jpeg", isImageName("a.jpeg"), true);
checkBool("gif", isImageName("a.gif"), true);
checkBool("webp", isImageName("a.webp"), true);
checkBool("bmp", isImageName("a.bmp"), true);
checkBool("带路径也算", isImageName("C:\\Users\\x\\Temp\\pi-attach-1-shot.PNG"), true);
checkBool("纯文件名（composer 的 @名）", isImageName("shot.png"), true);

/* ── 第 5 组：非图片 / 边界 ── */
checkBool("txt 不是图", isImageName("a.txt"), false);
checkBool("双扩展名按末段", isImageName("shot.png.bak"), false);
checkBool("png 出现在中间不算", isImageName("png.txt"), false);
checkBool("无扩展名", isImageName("README"), false);
checkBool("空串", isImageName(""), false);

/* ── 第 6 组：isAllowedImagePath 两道闸（工单45 返修）──
 * 闸① 扩展名必须是图片（vetted 也要过）；闸② 路径可信：tmp 下 `pi-attach-` 开头，或宿主放行集命中。
 * 入参是**已 resolve** 的绝对路径（调用方口径，与 piCore 的 getImage 一致）。 */
const tmpRoot = path.resolve(os.tmpdir());
const sep = path.sep;
const NONE: ReadonlySet<string> = new Set<string>();
const tmpImg = path.join(tmpRoot, "pi-attach-1795400000000-shot.png");
const trapImg = tmpRoot + "X" + sep + "pi-attach-1-shot.png"; // tmpdir 同前缀兄弟目录
const wsImg = path.resolve("D:/work/proj/shot.png"); // 工作区真实图片路径（不在 tmp 下）
const wsImgVetted: ReadonlySet<string> = new Set([wsImg]);
const wsMd = path.resolve("D:/work/proj/notes.md");
const wsMdVetted: ReadonlySet<string> = new Set([wsMd]);

checkBool("tmp 下 pi-attach-x.png 放行", isAllowedImagePath(path.resolve(tmpImg), tmpRoot, NONE), true);
checkBool("tmp 前缀陷阱 TempX\\pi-attach-x.png 拒", isAllowedImagePath(path.resolve(trapImg), tmpRoot, NONE), false);
checkBool("tmp 下但非 pi-attach- 前缀拒", isAllowedImagePath(path.join(tmpRoot, "pi-img-1-x.png"), tmpRoot, NONE), false);
checkBool("工作区图片路径 + 已 vetted 放行", isAllowedImagePath(wsImg, tmpRoot, wsImgVetted), true);
checkBool("同一工作区路径未 vetted 拒", isAllowedImagePath(wsImg, tmpRoot, NONE), false);
checkBool("vetted 但扩展名 .md 拒（附件≠图片）", isAllowedImagePath(wsMd, tmpRoot, wsMdVetted), false);
checkBool("vetted 集里没有的其它路径拒", isAllowedImagePath(path.resolve("D:/work/proj/other.png"), tmpRoot, wsImgVetted), false);
// `..` 穿越：折平后仍在 tmp 下 → 放行；折到 tmp 外 → 拒（一律先 resolve 再判，用例按此口径写）
checkBool(
  ".. 折回 tmp 内仍放行",
  isAllowedImagePath(path.resolve(path.join(tmpRoot, "sub", "..", "pi-attach-1-a.png")), tmpRoot, NONE),
  true
);
checkBool(
  ".. 折到 tmp 外拒",
  isAllowedImagePath(path.resolve(path.join(tmpRoot, "..", "pi-attach-1-a.png")), tmpRoot, NONE),
  false
);
checkBool("空串拒", isAllowedImagePath("", tmpRoot, new Set([""])), false);

console.log(`imageAttach 口径用例：${passed}/${passed} 全过 ✅`);