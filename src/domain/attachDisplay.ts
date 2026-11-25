/**
 * 附件名显示口径（工单45）：图片名判定 + 气泡里的名字缩写 + 「按路径取图」的白名单。
 *
 * 为什么进 domain：webview（气泡 renderUserText 把 `@名` 画成缩略图还是胶囊）与宿主
 * （上传菜单把图片和普通文件分流、getImage 判白名单）都要判「这是不是图片」「这个路径能不能读」，
 * 同一件事两处各写一份必然漂移（toolDetail 双实现的老教训）。纯函数、零依赖，进 tsc 门禁，
 * 可被 scripts/test 直接 import。
 */

/** 图片扩展名：与 composer 的粘贴/拖入判定、panel 上传菜单分流同一口径 */
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp)$/i;

/** 是不是图片名（变量可能是文件名，也可能带路径）。大小写不敏感——Windows 上 `.PNG` 遍地都是 */
export function isImageName(name: string): boolean {
  return IMAGE_EXT_RE.test(String(name || ""));
}

/** 超过 20 字符折叠成「头 10 + … + 尾 9」（工单45 用户拍板）。
 *
 *  长度按 **UTF-16 码元**（`String.length`）算，不按字符数——期望值已按此口径写死在
 *  scripts/test/imageAttach.test.mts，改口径必须同批改用例。
 *  尾 9 而不是尾 8：`…` 自己占 1，10+1+9 = 20 恰好是阈值；扩展名（`.png` ≤ 4 字符）
 *  必然整块落在尾部 9 里，缩写后仍能看出是什么文件。 */
export function shortenName(name: string): string {
  const s = String(name || "");
  return s.length > 20 ? s.slice(0, 10) + "\u2026" + s.slice(-9) : s;
}

/** 「按路径取图」（`getImage`）能不能读这个文件。
 *
 *  **两道闸，缺一不可**：
 *  ① 扩展名必须是图片（`isImageName`）——**vetted 路径也必须过这一关**。放行集里的路径
 *     是我们自己下发的附件，但「附件」不等于「图片」：不过这一关，webview 里任何一段脚本
 *     都能拿一个被放行的 `.md` / `.env` 路径把宿主当任意文件读取器用（base64 编码带走）。
 *  ② 路径来源可信，二选一：
 *     (a) 在 `tmpRoot` 之下且 basename 以 `pi-attach-` 开头——只能我们自己落的临时文件
 *         （前缀必须带 `tmpRoot + path.sep` 一起比：`TempX\pi-attach-x.png` 这种
 *         「tmpdir 同前缀兄弟目录」不算命中）；
 *     (b) `vetted` 里有它——宿主亲手下发给 webview 的附件路径（上传菜单选的真实工作区
 *         图片、资源管理器拖入的文件）。这是工单45 返修放的口子：不放，用户选的工作区图片
 *         永远不在 tmp 里，气泡只能降级成胶囊。
 *     webview 自己造的任意路径**永远**不会进 `vetted`（集合只由宿主三处入口写），
 *     所以「放宽」只放宽到「宿主给过 webview 的路径」这一层。
 *
 *  `resolved` 由调用方先 `path.resolve`（`..` 穿越由此折平：折回 tmp 内算命中，
 *  折到 tmp 外就不在 `tmpRoot` 之下）；空串一律拒。
 */
export function isAllowedImagePath(
  resolved: string,
  tmpRoot: string,
  vetted: ReadonlySet<string>
): boolean {
  const abs = String(resolved || "");
  if (!abs) return false;
  // ① 图片扩展名（vetted 也要过：附件 ≠ 图片）
  if (!isImageName(abs)) return false;
  // ②(a) 自己落的临时文件：前缀比较必须带分隔符（`TempX\…` 不算在 tmp 下）
  const root = String(tmpRoot || "");
  if (root && abs.startsWith(root + "/")) return basename(abs).startsWith("pi-attach-");
  if (root && abs.startsWith(root + "\\")) return basename(abs).startsWith("pi-attach-");
  // ②(b) 宿主亲手下发过的附件路径
  return vetted.has(abs);
}

/** 末段文件名（`/` 与 `\` 都当分隔符；本模块零 import，不进 node:path） */
function basename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || "";
}
