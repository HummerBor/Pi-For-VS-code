/**
 * 附件名显示口径（工单45）：图片名判定 + 气泡里的名字缩写。
 *
 * 为什么进 domain：webview（气泡 renderUserText 把 `@名` 画成缩略图还是胶囊）与宿主
 * （上传菜单把图片和普通文件分流）都要判「这是不是图片」，同一件事两处各写一份必然漂移
 * （toolDetail 双实现的老教训）。纯函数、零依赖，进 tsc 门禁，可被 scripts/test 直接 import。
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
