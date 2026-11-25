/**
 * 消息渲染（2026-11-23 第 5 刀子刀 5d，从 webview/main.ts 整块拆出）：
 * imgsOf / addUser（用户气泡 + 子 agent 回报卡）/ textOf / makeThink / makeCompaction /
 * notice（toast）/ renderAll（整树重绘）/ renderCompact（压缩浮动条）+ 状态 lastNotice /
 * seenCompactions / compactBarShownAt。
 *
 * 为什么是 initMessageList(deps)：本模块是**每页签一套**的视图成员（消息树 root、toast 存活
 * 记录、压缩计数基线都每树一份）。入口在 makeSessionView 里装配一次。
 *
 * ★ 红线 R12（renderAll 的四个外部耦合点，一律 deps 注入，不许复制状态）：
 *   ① 队列条（queuebarEl / queuedItems / addQueuedDom，与 uiState 原子分支双写幂等）→ rebuildQueuebar；
 *   ② 空会话欢迎页（welcomeHTML / duckInto / pickTip，页面级启动快照）→ 三个引用注入；
 *   ③ 大纲轨道（outlineRebuild + olSuspend，逐条 addUser 时挂起防 O(N²)）→ rebuild + setOlSuspend；
 *   ④ 压缩条基线（seenCompactions / compactBarShownAt / renderCompact）→ 已随本刀进来（上面状态三件）。
 * ★ 红线 R13（linkify 总闸时序）：renderAll 里 setLinkifyEnabled(false) 在 root.innerHTML=''
 *   之后、循环之前，循环到最近 15 条再打开——这是大会话卡顿的唯一止血，位置一个字都不许动。
 *   linkifyEnabled 的唯一持有者仍是 main.ts（与 features/linkify.ts 同一对 accessor）。
 * ★ 红线 R7（钉住气泡）：本模块不持有 stickyQ/stickyIO，addUser 只经 deps 的 adoptSticky /
 *   observeSticky / updateStickyChip 交接；scroll 也只经 deps 调（它住 main.ts，见 features/sticky.ts）。
 * ★ resetToolRows / liveReset 由 5c / 5b 提供，重绘前照调（别把两句 reset 抄回来）。
 *
 * 行为红线：渲染语义（addUser 时间戳/去重、imgsOf 去重、makeThink/makeCompaction 折叠、
 * notice 去重、压缩条首渲立基线）与 DOM class/协议一律不动；这是纯搬家，
 * 逐字核对见 reports/REPORT-t41.md。
 */
import { toolDetail } from "../../src/domain/toolDetail";
// 工单45：图片附件名判定 + 名字缩写（20 字规则）。与宿主上传菜单共用同一份（domain）。
import { isImageName, shortenName } from "../../src/domain/attachDisplay";
import { isEditRetryable } from "../../src/domain/errorClass"; // 余额/配额/鉴权类错误不给「修改后重试」入口
// 工单43：`role:"custom"` 消息的挑选口径（display 语义/黑名单/文本拼接）在 domain 层，
// 与宿主侧 piCore.webviewMessages 同一份——两边各写一分必对不上（同 R8 总闸的教训）
import { customMessageText, isRenderableCustomMessage } from "../../src/domain/customMessage";
// 工单44：压缩前历史的分区口径（折叠区 ⊆ 上一版 list、消息区 = 新 list，两份绝不重叠）。
// 边界判定/时间戳护栏/刀B 的截断全在纯函数里，本模块只负责“什么时候折、怎么画”。
import {
  countCompactionSummaries,
  foldLengthBeforeKept,
  keptStartIndex,
  splitPreCompaction,
  tsOf,
} from "../../src/domain/preCompaction";

export interface MessageListDeps {
  /** 消息区根（原 makeSessionView 的 root） */
  root: HTMLElement;
  /** 建 DOM 工具（原 el） */
  el: (tag: string, cls: string, text?: string) => HTMLElement;
  /** 图标（filecode / image / clock 等） */
  ico: (name: string, size?: number) => string;
  /** HTML 转义（子 agent 回报卡的 codeInfo 等） */
  esc: (s: any) => string;
  /** 工作区根（@ 选中的文件发出去是绝对路径，气泡要按根缩成 `@文件名`） */
  getRoot: () => string;
  /** 文件路径/符号可点（features/linkify.ts） */
  linkify: (root: HTMLElement | null) => void;
  /** markdown 渲染（features/markdown.ts） */
  renderRich: (parent: any, text: any) => void;
  /** i18n 文案表 */
  lang: Record<string, any>;
  /** 滚动跟随（住 main.ts：R7，它调 sticky 的 pinCheck） */
  scroll: () => void;
  /** 上行消息（原视图 vpost，带本视图 tabId）：openImage / retryFromLast */
  post: (m: any) => void;
  /** ★ 粘性气泡三缝（features/sticky.ts）：本模块不持有 stickyQ/stickyIO（R7） */
  adoptSticky: (b: any) => void;
  updateStickyChip: (b: any) => void;
  observeSticky: (sent: any, b: any) => void;
  /** 工具行（5c，features/toolRows.ts）：历史重放逐工具 start/end */
  toolStart: (id: string, name: string, detail?: string, collapsed?: boolean) => void;
  toolEnd: (id: string, name: string, isError: boolean, text: any, detail?: string) => void;
  /** 工具行索引作废（5c 出口） */
  resetToolRows: () => void;
  /** 在途消息清空（5b 出口：整树重绘前收起 live 树） */
  liveReset: () => void;
  /** 大纲轨道重建（5g 未搬，住 main.ts） */
  outlineRebuild: () => void;
  /** 大纲挂起开关（olSuspend 住 main.ts，R12 ③） */
  setOlSuspend: (v: boolean) => void;
  /** ★ linkify 总闸写入端（唯一持有者 main.ts，R13 时序不动） */
  setLinkifyEnabled: (v: boolean) => void;
  /** 滚动跟随标志写入（followingEnd 住 main.ts，R7 的滚动域） */
  setFollowingEnd: (v: boolean) => void;
  /** 空会话欢迎页（页面级启动快照 + 鸭子 + 小贴士，R12 ②） */
  welcomeHTML: string;
  duckInto: (root: HTMLElement) => void;
  pickTip: (el: any) => void;
  /** 队列条幂等重建（R12 ①，main.ts 的 rebuildQueuebar） */
  rebuildQueuebar: () => void;
  /** 压缩浮动条（本视图元素） */
  compactbarEl: HTMLElement;
}

export function initMessageList(deps: MessageListDeps) {
  var root = deps.root; var el = deps.el; var ico = deps.ico; var esc = deps.esc;  var linkify = deps.linkify; var renderRich = deps.renderRich; var L = deps.lang;
  var scroll = deps.scroll; var vpost = deps.post;
  var adoptSticky = deps.adoptSticky; var updateStickyChip = deps.updateStickyChip; var observeSticky = deps.observeSticky;
  var toolStart = deps.toolStart; var toolEnd = deps.toolEnd; var resetToolRows = deps.resetToolRows;
  var liveReset = deps.liveReset; var outlineRebuild = deps.outlineRebuild; var setOlSuspend = deps.setOlSuspend;
  var setLinkifyEnabled = deps.setLinkifyEnabled; var setFollowingEnd = deps.setFollowingEnd;
  var welcomeHTML = deps.welcomeHTML; var duckInto = deps.duckInto; var pickTip = deps.pickTip;
  var rebuildQueuebar = deps.rebuildQueuebar; var compactbarEl = deps.compactbarEl;

  /** 历史消息 content 数组里的原图项（工单31）：pi 落盘 ImageContent {type:"image",data,mimeType}，
   *  textOf 只拼 text，原图靠本函数另抽——重绘路径与当场回显两路同用 */
  function imgsOf(content) {
    var out = [];
    if (Array.isArray(content)) {
      for (var i = 0; i < content.length; i++) {
        var c = content[i];
        if (c && c.type === 'image' && c.data) out.push({ data: c.data, mimeType: c.mimeType || 'image/png' });
      }
    }
    return out;
  }
  // 用户气泡里的临时附件路径缩写 + 胶囊化（2026-11-19）：字节通道（OS 拖入/剪贴板）的附件
  // 落在 <tmp>/pi-attach-<时间戳>-<原名>，插件发给模型的、会话 jsonl 里存的都是这条完整路径。
  // 气泡里直接甩出来又长又难读，所以渲染时缩回 `@原名` —— 和刚发出时（prompt 的
  // displayText）看到的形态一模一样，否则会出现「刚发时好看、重开变长路径」的不一致。
  // 只作用于用户气泡；**助手/工具输出一律不碰**（那里改字等于篡改模型结果）。
  // 匹配口径锁死在我们自己造的名字上（pi-attach-<纯数字>-），用户的文件不可能长这样；
  // 分段替换：路径里带空格时前两段接不上，最后一段只剩裸名兑底，宁可少缩也不吞正文。
  function shortenAttachPaths(s: string, names: string[], pathsOf?: Record<string, string[]>): string {
    // 工单45：除了名字，还要把**完整路径**留下来——图片气泡要按路径取图（host getImage），
    // 只留名字凑不出图。匹配到的整个 m 就是绝对路径（三段正则的 m 都是全路径）。
    // 按名字存**列表**而不是单个路径：两枚同名不同目录的文件是合法的（下面的 marks 也按出现
    // 顺序认领），存单个会让重开后第二枚图错显第一枚的内容
    function keep(n: string, m: string) {
      if (names.indexOf(n) < 0) names.push(n);
      if (!pathsOf) return;
      var list = pathsOf[n] || (pathsOf[n] = []);
      if (list.indexOf(m) < 0) list.push(m);
    }
    var out = String(s || '')
      .replace(/[A-Za-z]:\\[^\s"'<>|]*?pi-attach-\d+-([^\s"'<>|]+)/g, function (m, n) { keep(n, m); return '@' + n; })
      .replace(/\/[^\s"'<>|]*?pi-attach-\d+-([^\s"'<>|]+)/g, function (m, n) { keep(n, m); return '@' + n; })
      .replace(/pi-attach-\d+-([^\s"'<>|]+)/g, function (m, n) { keep(n, m); return '@' + n; });
    // 工作区内的绝对路径（@ 选中的文件发送后就是绝对路径）→ 也缩成 `@文件名`：
    // 不缩的话「刚发出是胶囊、重开会话变成一长串 C:\...\src\a.ts」又是一种不一致。
    // 只动工作区根下面的路径，用户帖的外部路径原样保留。根为空（还没收到 fileList）就不缩
    var root = String(deps.getRoot() || '').replace(/[\\/]+$/, '');
    if (root) {
      // 先统一成 `/` 再转义，然后把每个 `/` 换成分隔符类（不这么做：Windows 根里的 `\` 会被
      // escRe 转成 `\\`，再换成分隔符类就成了匹配两个分隔符，永远匹配不上——探针实测）
      var rootRe = escRe(root.replace(/[\\/]+/g, '/')).replace(/\//g, '[\\\\/]');
      var re = new RegExp(rootRe + '[\\\\/](?:[^\\s"\'<>|]*[\\\\/])?([^\\s"\'<>|\\\\/]+)', 'g');
      out = out.replace(re, function (m, n) { keep(n, m); return '@' + n; });
    }
    return out;
  }
  /** 气泡正文里的附件 token 就地渲染（2026-11-19 用户要求「气泡里也按输入框那种顺序、
   *  图片换成缩略图」）：
   *    `@文件名`      → 胶囊（只给 shortenAttachPaths 缩出来的那几个包，用户手打的 @xxx 不碰）；
   *                     工单45 起名字超 20 字中段省略（头 10 + … + 尾 9），全名进 title
   *    `@图片名`      → 原位缩略图占位（工单45：jsonl 里存的是路径，图要按路径向宿主取）
   *    `[图片N]`      → 老路：原位缩略图（base64 在 images[] 里，data-ix 认领）
   *  旧会话（jsonl 里是 base64）一律走老路，不迁移、不改写。
   *  图片按**出现顺序**依次认领 images[]，不信 token 里的编号——用户删过前一张图时编号会
   *  留空档，顺序才是真相。认领过的在图尾标 used，剩下的图（旧会话/别处发来的无 token 图）
   *  仍旧模式画在泡底，一个都不丢。 */
  function renderUserText(text: string, images: any[], used: boolean[], extraNames?: string[], extraPaths?: any[]): string {
    var names: string[] = [];
    var pathsOf: Record<string, string[]> = {}; // 图片名 → 路径列表（按出现顺序认领）
    var plain = shortenAttachPaths(text, names, pathsOf);
    // 当场发送的那一条：附件名由发送方直接告知（displayText 里的 `@名字` 与用户
    // 手打的 @ 提示无法区分，不能靠正则猜）；从 jsonl 重建时没有这份名单，靠路径反推
    if (extraNames) for (var e = 0; e < extraNames.length; e++) { var nm = String(extraNames[e] || ''); if (nm && names.indexOf(nm) < 0 && plain.indexOf('@' + nm) !== -1) names.push(nm); }
    // 发送瞬间的 prompt 正文是 `@名`（路径在 text 里而不在 displayText 里），名字→路径只能靠
    // 发送方另给（attachPaths）；重开会话没有它，但那时正文里就是完整路径，上面已反推出来
    if (extraPaths) for (var q2 = 0; q2 < extraPaths.length; q2++) {
      var ep = extraPaths[q2]; if (!ep || !ep.name) continue;
      var pl = pathsOf[ep.name] || (pathsOf[ep.name] = []);
      if (pl.indexOf(String(ep.path || '')) < 0) pl.push(String(ep.path || ''));
    }
    var marks: any[] = [];
    for (var i = 0; i < names.length; i++) {
      var nm2 = names[i], tok = '@' + nm2, from = 0, ix, occ = 0;
      var plist = pathsOf[nm2] || [];
      // 图片名 + 已知路径 → 缩略图占位（按路径取图，同名多次出现按序认领）；
      // 路径不知道（无法取图）或非图片 → 胶囊。不用「是图片就必给占位」：拿不到路径的占位
      // 只能是个空灰方块，不如保留名字
      var isImg = isImageName(nm2) && plist.length > 0;
      while ((ix = plain.indexOf(tok, from)) !== -1) {
        var pth = isImg ? String(plist[Math.min(occ, plist.length - 1)] || '') : '';
        marks.push({ start: ix, end: ix + tok.length, kind: pth ? 'imgpath' : 'file', tok: tok, name: nm2, path: pth });
        from = ix + tok.length; occ++;
      }
    }
    var tpl = String(L.imgToken || '[图片{n}]').split('{n}');
    // 老路图片 token 两种形态：带文件名的 `[截图.png]` 与 i18n 兑底 `[图片1]`。
    // 带名字的那种靠图片扩展名认（名字过长中段省略时扩展名仍在末尾），不靠 `[]` 乱猜
    var pat = escRe(tpl[0]) + '\\d+' + escRe(tpl[1] || '') + '|\\[[^\\[\\]\\n]{0,60}?\\.(?:png|jpe?g|gif|webp|bmp)\\]';
    var re = new RegExp(pat, 'gi');
    var mm;
    while ((mm = re.exec(plain))) marks.push({ start: mm.index, end: mm.index + mm[0].length, kind: 'image', tok: mm[0] });
    marks.sort(function (x, y) { return x.start - y.start; });
    var html = '', pos = 0, imgIx = 0;
    for (var k = 0; k < marks.length; k++) {
      var mk = marks[k];
      if (mk.start < pos) continue; // 重叠（同名夹同名）：前面的先认领
      html += esc(plain.slice(pos, mk.start));
      if (mk.kind === 'file') {
        html += '<span class="ap-pill" title="' + attr('@' + mk.name) + '">' + esc('@' + shortenName(mk.name)) + '</span>';
      } else if (mk.kind === 'imgpath') {
        // 占位先空着：缩略图到货才出图（缩略图可用时不显文件名）；取不到就降级成胶囊（degradeThumb）
        html += '<span class="ap-thumb" data-path="' + attr(mk.path) + '" data-name="' + attr(mk.name) + '" title="' + attr('@' + mk.name) + '"></span>';
      } else {
        while (imgIx < images.length && used[imgIx]) imgIx++;
        if (imgIx < images.length && images[imgIx]) {
          html += '<span class="ap-thumb" data-ix="' + imgIx + '"></span>';
          used[imgIx] = true; imgIx++;
        } else {
          // 没有对应的图（老记录、别的客户端发的）：退回胶囊文字，不凭空造个空位
          html += '<span class="ap-pill ap-img">' + esc(mk.tok) + '</span>';
        }
      }
      pos = mk.end;
    }
    html += esc(plain.slice(pos));
    return html;
  }
  function escRe(s: string): string { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  /** 属性值转义：deps.esc 只管 &<>，不管引号（main.ts 的 esc 同上）——路径里带 `'` 会把属性撑破 */
  function attr(s: any): string {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;';
    });
  }
  // ── 工单45：缩略图两路源（老 base64 / 新按路径取图）──
  // imgCache：path → data URI（**上限 30 条 FIFO**）。整页重绘会把同一条气泡的缩略图重画
  // 一遍，没缓存就是每次重绘都向宿主要一次（图反复过 IPC）；但也不能无限长——一张图
  // base64 常常 1MB 级，一个长会话几十张图会把 webview 内存吃满。
  // imgWait：同一 path 在途时的其他占位 span（一起回填）；
  // imgFail：取不到的 path（宿主拒/超 4MB）——不记下来就会“降级→重绘→再请求”无限循环
  var imgCache = new Map<string, string>();
  var imgWait: Record<string, any[]> = {};
  var imgFail: Record<string, number> = {};
  var IMG_CACHE_MAX = 30;
  /** 缩略图取 data URI 的统一口（两路源）：点击开原图与 hover 大图共用，不复制两份 */
  function dataUriOf(imgLike: any): string {
    if (!imgLike) return '';
    if (imgLike.dataUri) return String(imgLike.dataUri);
    if (imgLike.data) return 'data:' + (imgLike.mimeType || 'image/png') + ';base64,' + imgLike.data;
    if (imgLike.path && imgCache.has(imgLike.path)) return String(imgCache.get(imgLike.path));
    return '';
  }
  /** 气泡高度重测（图片异步加载完成前量出的 _fullH 不含图高 → 钉住折叠判定失准，工单28 口径） */
  function remeasure(b: any) {
    if (!b) return;
    requestAnimationFrame(function () { b._fullH = b.scrollHeight; updateStickyChip(b); });
  }
  /** 占位 span → 真 <img>（点击开原图：老路交宿主写临时文件、新路直接 openPath） */
  function mountThumb(b: HTMLElement, slot: HTMLElement, imgLike: any) {
    var uri = dataUriOf(imgLike);
    if (!uri) return;
    var im = document.createElement('img');
    im.alt = '';
    im.src = uri;
    im.addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (imgLike.path) vpost({ type: 'openPath', path: imgLike.path });
      else vpost({ type: 'openImage', data: imgLike.data, mimeType: imgLike.mimeType || 'image/png' });
    });
    bindThumbHover(im, imgLike);
    im.onload = function () { remeasure(b); };
    slot.appendChild(im);
  }
  /** 取不到图（白名单拒/超 4MB/读盘失败）：占位退成胶囊文字，不留下一个空灰方块 */
  function degradeThumb(slot: HTMLElement) {
    var name = String(slot.getAttribute('data-name') || '');
    var b = (slot as any)._bubble;
    var pill = el('span', 'ap-pill ap-img', name ? '@' + shortenName(name) : '');
    if (name) pill.title = '@' + name;
    if (slot.parentNode) slot.parentNode.replaceChild(pill, slot);
    remeasure(b);
  }
  /** 宿主回包：把 data URI 填进等着的占位（同一 path 只请求一次，重绘后直达缓存） */
  function applyImageData(m: any) {
    var p = String((m && m.path) || '');
    if (!p) return;
    var wait = imgWait[p] || [];
    delete imgWait[p];
    var i;
    if (m.dataUri) {
      imgCache.set(p, String(m.dataUri));
      if (imgCache.size > IMG_CACHE_MAX) {
        var oldest = imgCache.keys().next().value;
        if (oldest !== undefined) imgCache.delete(oldest);
      }
      for (i = 0; i < wait.length; i++) if (wait[i] && wait[i].parentNode) mountThumb((wait[i] as any)._bubble, wait[i], { path: p });
      return;
    }
    imgFail[p] = 1;
    for (i = 0; i < wait.length; i++) if (wait[i] && wait[i].parentNode) degradeThumb(wait[i]);
  }
  // 缩略图占位 span → 真实 <img>（两路源：data-ix 的老 base64 / data-path 的按路径取图）
  function fillThumbSlots(b: HTMLElement, images: any[]) {
    var slots = b.querySelectorAll('.ap-thumb');
    for (var i = 0; i < slots.length; i++) {
      (function (slot) {
        (slot as any)._bubble = b; // 取图 / 降级后重测气泡高度用
        var ix = slot.getAttribute('data-ix');
        if (ix !== null) {
          // 老路（工单31）：base64 就在消息里，同步画图，一问宿主都不必
          var img0 = images[Number(ix)]; if (!img0) return;
          mountThumb(b, slot, img0);
          return;
        }
        var p = String(slot.getAttribute('data-path') || '');
        if (!p) return;
        var hit = imgCache.get(p);
        if (hit) { mountThumb(b, slot, { path: p }); return; }
        if (imgFail[p]) { degradeThumb(slot); return; }
        // 同一 path 在途：后来的占位一起等同一个回包（整页重绘/同图多处出现都不重复问宿主）
        if (imgWait[p]) { imgWait[p].push(slot); return; }
        imgWait[p] = [slot];
        // reqId 直接用 path：同一 path 在途只请求一次，天然唯一（回包侧认领也按 path）
        vpost({ type: 'getImage', path: p, reqId: p });
      })(slots[i] as HTMLElement);
    }
  }
  // 气泡里缩略图的 hover 大图（2026-11-19 用户要求「行内图太小，鼠标放上去浮一张大的，
  // 跟输入框胶囊那种一样」）：复用输入框那套 .ap-preview（固定定位、pointer-events:none，
  // 不会抢鼠标导致闪）。renderAll 会 root.innerHTML='' 把浮层一并扬了，所以按需重建。
  var imgPrevEl: HTMLElement | null = null;
  function ensureImgPrev(): HTMLElement {
    if (imgPrevEl && imgPrevEl.parentNode) return imgPrevEl;
    imgPrevEl = el('div', 'ap-preview ap-preview-lg');
    root.appendChild(imgPrevEl);
    return imgPrevEl;
  }
  function showImgPrev(rc: DOMRect, img0: any) {
    var uri = dataUriOf(img0); // 两路源统一成 data URI（老 base64 / 新按路径缓存）
    if (!uri) return;
    var p = ensureImgPrev();
    p.innerHTML = '';
    var big = document.createElement('img');
    big.src = uri;
    p.appendChild(big);
    p.style.display = 'block';
    var w = p.offsetWidth, h = p.offsetHeight;
    var left = Math.max(8, Math.min(rc.left, window.innerWidth - w - 8));
    var top = rc.top - h - 8;
    if (top < 8) top = rc.bottom + 8; // 上方放不下就翻到下方
    p.style.left = left + 'px';
    p.style.top = top + 'px';
  }
  function hideImgPrev() { if (imgPrevEl) imgPrevEl.style.display = 'none'; }
  // 缩略图 hover 挂大图（行内占位图与泡底图共用）
  function bindThumbHover(im: HTMLElement, img0: any) {
    im.addEventListener('mouseenter', function () { showImgPrev(im.getBoundingClientRect(), img0); });
    im.addEventListener('mouseleave', hideImgPrev);
  }
  function addUser(text: string, imageCount?: number, codeInfo?: string, fileCount?: number, images?: any[], attachNames?: string[], attachPaths?: any[]) {
    // 子 agent 异步回报特殊标记渲染（2026-09-18 用户拍板升级：不隐藏，改独立卡片——
    // 防止被当成用户自己说的话；前版“直接不展示”作废）。前缀契约在 subagent 扩展的
    // sendUserMessage 处（"[子 agent sa-N 完成|失败|已终止] agent名: 输出"），改格式三处同步
    // （harness 发送方 / piCore message_start 正则 / 本文件 addUser + queue 两处）。
    // 2026-11-13 补「已终止」：用户 kill 的单也会回传，否则主 agent 以为它还在跑。
    var sm2 = (text || '').match(/^\[子 agent (\S+) (完成|失败|已终止)\] ([^:\n]*): ?/);
    if (sm2) {
      var card = el('div', 'subret' + (sm2[2] === '完成' ? '' : ' fail'));
      var sh = el('div', 'subret-head', '⮑ 子 agent ' + sm2[2] + (sm2[3] ? ' · ' + sm2[3] : ''));
      sh.appendChild(el('span', 'subret-h', ' · ' + sm2[1])); // 句柄弱化：可读可抄，不抢眼
      card.appendChild(sh);
      var sb = el('div', 'subret-body');
      renderRich(sb, text.slice(sm2[0].length) || text); // 正文 markdown 渲染（回报常带表格）
      card.appendChild(sb);
      root.appendChild(card); setFollowingEnd(true); scroll();
      return;
    }
    var w = root.querySelector('#welcome'); if (w) w.remove(); var b = el('div', 'bubble user');
    var shown0 = shortenAttachPaths(text, []);
    (b as any)._olText = shown0; // 大纲轨道条目文案（空文本=代码上下文泡，olText 里有兑底）
    var imgsAll = images || [];
    var used: boolean[] = [];
    for (var ui = 0; ui < imgsAll.length; ui++) used.push(false);
    adoptSticky(b); // 旧泡摘态 + 换钉住引用（细节与事故注释在 features/sticky.ts 的 adoptSticky）
    b.addEventListener('click', function () { b.classList.toggle('sticky-open'); updateStickyChip(b as any); });
    if (shown0) { b.innerHTML = renderUserText(text, imgsAll, used, attachNames, attachPaths); } else { b.innerHTML = ico('filecode', 12) + ' ' + L.codeCtxBubble; }
    fillThumbSlots(b, imgsAll);
    // 工单31：没在正文里认领到的图（无图片 token 的旧记录 / 别处发来的）仍画在泡底，一个不丢
    var rest: any[] = [];
    for (var ri = 0; ri < imgsAll.length; ri++) if (!used[ri]) rest.push(imgsAll[ri]);
    if (rest.length) {
      var th = el('div', 'thumbs');
      for (var ti = 0; ti < rest.length; ti++) {
        (function (img0) {
          var im = document.createElement('img');
          im.className = 'thumb';
          im.src = 'data:' + (img0.mimeType || 'image/png') + ';base64,' + img0.data;
          im.addEventListener('click', function (ev) { ev.stopPropagation(); vpost({ type: 'openImage', data: img0.data, mimeType: img0.mimeType || 'image/png' }); });
          bindThumbHover(im, img0);
          // 工单31：img 异步加载，加载完成前量出的 _fullH 不含图高 → 钉住折叠判定失准；
          // 加载完成后重测（工单28 口径「原位量一次完整内容高」以 img.onload 为准修正）
          im.onload = function () { requestAnimationFrame(function () { (b as any)._fullH = (b as any).scrollHeight; updateStickyChip(b as any); }); };
          th.appendChild(im);
        })(rest[ti]);
      }
      b.appendChild(th);
    }
    if (codeInfo) { var n1 = el('div', 'notice'); n1.innerHTML = ico('filecode', 12) + ' ' + L.attachedCode + esc(codeInfo); b.appendChild(n1); } if (fileCount) { var n3 = el('div', 'notice'); n3.innerHTML = ico('filecode', 12) + ' ' + fileCount + L.filesUnit; b.appendChild(n3); } if (imageCount && !(images && images.length)) { var n2 = el('div', 'notice'); n2.innerHTML = ico('image', 12) + ' ' + imageCount + L.imagesUnit; b.appendChild(n2); } var sent = el('div', 'sticky-sent'); root.appendChild(sent); root.appendChild(b); setFollowingEnd(true); scroll();
    // 原位态量一次完整内容高（未 clamp，后续钉住判定用它，不再反复读布局）；
    // sentinel 在 bubble 前，IO 观察它判定钉住（工单28 追加二）
    observeSticky(sent, b);
    requestAnimationFrame(function () { (b as any)._fullH = b.scrollHeight; updateStickyChip(b as any); });
    outlineRebuild(); // 新用户消息 → 大纲轨道补一行（历史重绘走 renderAll 出口，不在此重复）
  }  // 主动发消息=回底意图（工单十七要点 3）
  // toast 跨重渲存续（用户实测「切页签回来压缩提示没了」2026-09-20）：notice 是一次性 DOM，
  // 本页签 core 后续任何 uiState 重渲都会冲掉它。持久事实源是折叠块（jsonl compaction 条目，
  // 恢复时从数据重建，在最顶部）；本层只是让瞬时 toast 也活过重渲——按存档重挂，发新消息即清
  var lastNotice = '';
  var seenCompactions = -1; // 折叠块计数基线：-1=未立基线（首渲不跳顶），增大=新压缩
  var compactBarShownAt = -1; // 已弹过条的压缩计数（防同轮重渲重弹；dismiss 后置 = seenCompactions）
  // ── 工单44：压缩前历史折叠区（每组视图一套）──
  /** 上次重绘用的 list = 「压缩点之前那段」的数据源（刀A 零 I/O 的根据：历史已在内存里） */
  var lastList: any[] | null = null;
  /** 上次重绘时 list 里的压缩摘要条数：新 list 里变多 = 发生了一次新压缩（唯一的**折叠触发**判据）。
   *  ⚠「同会话摘要只增不减」这个隐含前提**不成立**（2026-11-24 返修，独立验收 P0-1 实锤）：
   *  切到另一个也已压缩的会话时条数会持平或下降。所以它只能回答「是不是又压了一次」，
   *  绝不能拿来回答「折叠区还属于当前会话」——归属另有凭据（见 preFold.session / preFold.anchor）。 */
  var lastSummaryCount = 0;
  /** 宿主声明的当前会话标识（`uiState`/`state` 的 `sessionFile` 现成字段，不新增载荷字段）。
   *  折叠区归属的第一手凭据：宿主说换了会话，上一段的折叠区立刻作废。null = 宿主还没告知
   *  （boot 早期页脚是占位帧），此时只能退回「prev→next 链条锚点」这一道判定。 */
  var sessionFile: string | null = null;
  /** 折叠区数据：msgs = 压缩点之前的消息（按时间顺序）；omitted = 更早没载入的条数；
   *  anchor = 消息区首条的时间戳（时间戳口径：**消息体 message.timestamp**，不是 jsonl 行级
   *  entry.timestamp——两者相差几秒，样本实测 04:49:31.550Z vs 04:49:37.838Z）；
   *  host = 数据来自宿主 preCompact 帧；session = 建区时宿主声明的会话文件
   *  （null = 未知，只有 prev→next 链条锚点能证明归属） */
  var preFold: { msgs: any[]; omitted: number; anchor: number | null; host: boolean; session: string | null } | null = null;
  /** 宿主补读帧先存的队列（只在「帧带来的会话 ≠ 本视图当前会话」时用一次）：
   *  切会话的帧序是 render → state/uiState → preCompact（缓存命中时 preCompact 还可能
   *  先于 state），所以帧到的时候 webview 可能还不知道自己已经换成那份会话了。
   *  直接丢 = B 的折叠区永远建不出来；直接挂 = B 的数据配 A 的锚点 = 串数据。
   *  所以先存着，等 renderAll 证明「list 已是那份会话」再落（flushPendingHost）。 */
  var pendingHost: { msgs: any[]; omitted: number; session: string; skip: string | null } | null = null;
  /** 折叠块 DOM：一旦建好就跟随重绘重挂（展开态/已渲染的正文不丢）；数据变了才重建 */
  var preFoldEl: any = null;
  /** 正文是否已渲染：默认收起 = 一条不落 DOM（大会话启动耗时不能因它回退） */
  var preFoldRendered = false;
  /** 「压缩前历史过大（>30MB），未载入」那一行说明（P2-1）；带会话归属，免得跟着乱切 */
  var preSkip: { reason: string; session: string | null } | null = null;
  var preSkipEl: any = null;
  /** 折叠区连同 DOM 一起作废——**必须摘 DOM**：宿主可能不随后重绘（例如只收到 state 帧），
   *  只清数据会把 A 的折叠区留在 B 的页面上（P0-1 的第二次现形机会） */
  function dropPreFold() {
    if (preFoldEl && preFoldEl.parentNode) preFoldEl.parentNode.removeChild(preFoldEl);
    preFold = null; preFoldEl = null; preFoldRendered = false;
  }
  function dropPreSkip() {
    if (preSkipEl && preSkipEl.parentNode) preSkipEl.parentNode.removeChild(preSkipEl);
    preSkipEl = null; preSkip = null;
  }
  /** 宿主告知当前会话文件（`uiState`/`state` 的 sessionFile，现成字段，不新增载荷）。
   *  换会话 = 上一段的折叠区/说明作废。这是 P0-1（跨会话折叠区泄漏）的第一道闸：
   *  「摘要条数」那条判据在「切到另一个同样已压缩的会话」时持平，挡不住，必须靠宿主标识。
   *
   *  两种更新方式（两者都不能瞎掉）：
   *  - 折叠区**已带**别的会话标识 → 铁定是换会话，当场作废（连同上一段的 list 数据源）；
   *  - 折叠区**没带**标识（建区时页脚还是占位帧、还没告诉文件）→ 打上当前标识留着。
   *    不能在这里一刀切掉：boot 顺序是 render(快路径) → render(权威) → uiState(sessionFile)，
   *    这时一刀切会把刚折好的历史丢掉（重开压缩会话的主功能直接没了）。
   *    留下的风险由下一次重绘的锚点校验（foldBelongsTo）兜——链条断了照样 drop。 */
  function noteSession(file) {
    var f = file ? String(file) : '';
    if (!f || f === sessionFile) return;
    sessionFile = f;
    if (preFold && preFold.session && preFold.session !== f) {
      dropPreFold();
      lastList = null; // 上一段的 list 不许再当折叠数据源（否则拿 A 的 list 去折 B 的消息）
      lastSummaryCount = 0;
    } else if (preFold) {
      preFold.session = f;
    }
    if (preSkip && preSkip.session && preSkip.session !== f) dropPreSkip();
    else if (preSkip) preSkip.session = f;
    // 存着的宿主帧属于第三份会话（既不是旧也不是新）：直接丢
    if (pendingHost && pendingHost.session !== f) pendingHost = null;
  }
  function notice(text) {
    if (/扩展已加载/.test(text)) return;
    // 同文 toast 不叠挂（插话→点暂停→点取回事故实测）：retrieveTaken 被流式思考块隔开后不再命中
    // 下方「root 末尾同文」判定，幽灵 pill 每点一次取回就叠一条同文提示。lastNotice 在 send/render
    // 清零 = toast 周期边界，跨回合的同文提示照常再出；已知取舍：同周期内同文只显示首条
    //（pill/队列条自身的增删即是后续反馈）
    if (lastNotice === text) return;
    var last = root.lastElementChild; if (last && last.classList && last.classList.contains('notice') && last.textContent === text) return; var n = el('div', 'notice', text); linkify(n); root.appendChild(n); lastNotice = text; scroll();
  }
  function textOf(content) {
    if (typeof content === 'string') return content;
    var out = '';
    if (Array.isArray(content)) {
      for (var i = 0; i < content.length; i++) {
        var c = content[i];
        if (c && c.type === 'text' && c.text) out += c.text;
      }
    }
    return out;
  }
  function makeThink(text) {
    var d = document.createElement('details');
    d.className = 'think';
    var s = document.createElement('summary'); s.textContent = L.thinkingProcess;
    var body = el('div', 'think-body', text);
    d.appendChild(s); d.appendChild(body);
    return d;
  }
  // 工单二十一：压缩边界折叠块（对齐 pi TUI CompactionSummaryMessageComponent）。
  // compactionSummary 是 pi 恢复会话时把压缩点前历史折叠成的 {role, summary, tokensBefore,
  // timestamp} 消息，webview 曾静默穿落——用户视角「以前发的消息没了」。这里复刻 makeThink 的
  // details/summary 原生折叠交互（样式走 .think/.think-body 现有 token），默认收起、点击展开摘要正文；
  // 收起态文案含 tokensBefore（原多少 tokens）声明边界，克服单（工单六）横幅只管「当下」的局限
  function makeCompaction(m) {
    var d = document.createElement('details');
    d.className = 'think compaction'; // 追加可寻址类：压缩完成后的定位高亮用（与 thinking 块区分）
    var s = document.createElement('summary');
    s.textContent = L.compactionSummary.replace('{n}', (m.tokensBefore != null ? Number(m.tokensBefore).toLocaleString() : 0));
    d.appendChild(s);
    var body = el('div', 'think-body', '');
    renderRich(body, String(m.summary || ''));
    d.appendChild(body);
    return d;
  }
  /** 工单43：`role:"custom"` 消息 → 一条低调的系统提示条（**不是**用户气泡、**也不是**助手气泡）。
   *
   * 为什么要有它：扩展经 pi.sendMessage 注入的消息会进 LLM 上下文（模型看得见），但面板
   * 此前只认 user/assistant/toolResult/bashExecution/compactionSummary，`custom` 落到 else
   * 没有任何分支——用户视角「模型突然去翻文档」无法解释（压缩指针 memory-pointer 就是这场景）。
   * 它也不该画成气泡：这句话不是用户说的、也不是助手说的，是「系统/扩展说的」。
   *
   * 两路进本构造（同一份 DOM）：①历史重绘（renderAll 收到 role:"custom"）
   * ②实时（宿主的 customNote 帧，见 piCore message_start）。
   * `customType` 作角标 + title（多来源可分辨是哪个扩展注入的）；正文纯文本 + esc 转义，
   * 不走 markdown（注入内容是给模型的提示语，不是文档）。 */
  function makeCustomNote(customType, text, timestamp) {
    var ct = String(customType || 'custom');
    var note = el('div', 'custom-note');
    note.setAttribute('data-custom-type', ct); // 供定位/自动化断言（样式一律走 .custom-note）
    var tag = el('span', 'custom-note-tag', ct);
    tag.title = ct + (typeof timestamp === 'number' ? ' · ' + new Date(timestamp).toLocaleTimeString() : '');
    note.appendChild(tag);
    var body = el('div', 'custom-note-body');
    body.innerHTML = esc(text).replace(/\n/g, '<br>'); // esc 必走：注入内容来自扩展，不当地文本
    note.appendChild(body);
    return note;
  }
  /** 实时路径（宿主 customNote 帧）：追加一条提示条并跟滞（不 setFollowingEnd——
   *  提示条不该把正在翻历史的用户拽回底部，scroll() 自带「仅跟随时拉底」判定） */
  function addCustomNote(customType, text, timestamp) {
    root.appendChild(makeCustomNote(customType, text, timestamp));
    scroll();
  }
  /** 用户消息 content → 气泡显示的文本 + 代码上下文/附件元数。
   *  工单44 从 renderAll 的循环里原字抽出：压缩前历史（折叠区档案视图）要同一套前缀剥离，
   *  否则同一条消息在消息区和折叠区显示得不一样（剥离规则只许一份）。 */
  function userParts(content) {
    var ut = textOf(content); var ui = null; var ufiles = 0;
    var ccm = ut.match(/^--- 代码上下文: (.+?) \((.+?)\) ---\n/);
    if (ccm) {
      ui = ccm[1] + ' ' + ccm[2];
      var eIdx = ut.indexOf('\n--- 代码上下文结束 ---\n');
      if (eIdx > 0) { ut = ut.slice(eIdx + '\n--- 代码上下文结束 ---\n'.length); if (ut.charAt(0) === '\n') ut = ut.slice(1); }
      else { var ci2 = ut.lastIndexOf('\n```\n\n'); ut = ci2 > ccm[0].length ? ut.slice(ci2 + 6) : ut.slice(ccm[0].length); } // 老格式兑底
    }
    var am2;
    while ((am2 = ut.match(/^--- 附件: ([^\n]*) ---\n/))) {
      var term2 = '\n--- 附件结束: ' + am2[1] + ' ---\n';
      var ei2 = ut.indexOf(term2);
      if (ei2 < 0) { var fb = ut.match(/^--- 附件: [^\n]* ---\n```\n[\s\S]*?\n```\n\n/); if (!fb) break; ut = ut.slice(fb[0].length); if (ut.charAt(0) === '\n') ut = ut.slice(1); continue; }
      ufiles++;
      ut = ut.slice(ei2 + term2.length);
      if (ut.charAt(0) === '\n') ut = ut.slice(1);
    }
    return { text: ut, codeInfo: ui, files: ufiles, imgs: imgsOf(content) };
  }

  /** toolResult 索引（toolCallId → 结果，带上顺序兑底表）——整树重绘与折叠区档案视图共用 */
  function indexToolResults(list) {
    var results = {}; var resultList = [];
    for (var k = 0; k < list.length; k++) {
      var rr = list[k];
      if (rr.role === 'toolResult') {
        var entry = { text: textOf(rr.content), isError: !!rr.isError, used: false, details: rr.details };
        results[rr.toolCallId || ''] = entry;
        resultList.push(entry);
      }
    }
    return { results: results, resultList: resultList };
  }
  /** 按 toolCallId 取结果，取不到就顺次兑底（与历史重绘原来的口径逐字一致） */
  function matchResult(id, results, resultList) {
    var res = (id && results[id]) || null;
    if (!res) { for (var rp = 0; rp < resultList.length; rp++) { if (!resultList[rp].used) { res = resultList[rp]; break; } } }
    if (res) res.used = true;
    return res;
  }

  /** 压缩前历史的档案视图（工单44）：把“压缩点之前”的消息画进折叠区正文。
   *
   *  为什么不复用 renderAll 的循环：那个循环往 root 里画并带一整套副作用（sticky 哨兵/
   *  大纲重建/工具行索引/linkify 总闸/滚动跟随），搬进折叠区会把“已归档的历史”当“现场”
   *  重新接进三条交互链（工单28 粘住气泡 / 工单十八大纲 / 5c 工具行）——同一个气泡挂两次
   *  观察器就是新事故。折叠区是**只读档案**：不挂 sticky、不进大纲、不建交互式工具行。
   *  图片也不画缩略图（base64 在 1399 条历史里是纯内存负担，消息区已经有一份），
   *  只保留文本 + renderRich 的 markdown。
   *
   *  代价（已知取舍）：工具调用在这里是静态行 + 截 1000 字的输出预（与历史重绘同口径的
   *  截断，全量仍在 jsonl 里），不能像消息区那样点开分组/IN-OUT。折叠区默认收起，
   *  1399 条历史只在用户主动展开时渲染一次，平时零 DOM 成本。 */
  function renderArchive(box, list) {
    if (!list || !list.length) return;
    var idx = indexToolResults(list);
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (!m) continue;
      if (m.role === 'user') {
        var up = userParts(m.content);
        var ub = el('div', 'bubble user');
        if (up.text) ub.textContent = up.text; else ub.innerHTML = ico('filecode', 12) + ' ' + L.codeCtxBubble;
        box.appendChild(ub);
      } else if (m.role === 'assistant') {
        var b = el('div', 'bubble assistant');
        var flushB = function () { if (b.childNodes.length) { box.appendChild(b); b = el('div', 'bubble assistant'); } };
        if (Array.isArray(m.content)) {
          for (var j = 0; j < m.content.length; j++) {
            var c = m.content[j];
            if (c && c.type === 'thinking' && c.thinking) b.appendChild(makeThink(c.thinking));
            else if (c && c.type === 'text' && c.text) { var td = document.createElement('div'); renderRich(td, c.text); b.appendChild(td); }
            else if (c && c.type === 'toolCall') {
              flushB();
              var det = toolDetail(c.arguments);
              // 静态工具行：与 5c 历史重绘同 selectors（.tool / pre.code），但不接交互链
              box.appendChild(el('div', 'tool', '⚙ ' + (c.name || 'tool') + (det ? ' · ' + det : '')));
              var res = matchResult(c.id, idx.results, idx.resultList);
              if (res && res.text != null && String(res.text).length) {
                var pre = document.createElement('pre');
                pre.className = 'code';
                pre.textContent = String(res.text).slice(0, 1000);
                box.appendChild(pre);
              }
            }
          }
        } else { renderRich(b, textOf(m.content)); }
        flushB();
      }
      else if (m.role === 'bashExecution') { box.appendChild(el('div', 'tool ok', '! ' + m.command)); }
      else if (m.role === 'compactionSummary') { box.appendChild(makeCompaction(m)); }
      else if (m.role === 'custom') {
        if (isRenderableCustomMessage(m)) box.appendChild(makeCustomNote(m.customType, customMessageText(m.content), m.timestamp));
      }
    }
  }

  /** 建折叠块（默认收起）：一行 header + 空 body；正文在首次展开时才渲染（一次，之后常驻） */
  function makePreFoldEl() {
    var d = document.createElement('details') as any;
    d.className = 'think pre-compact';
    var s = document.createElement('summary');
    var n = preFold ? preFold.msgs.length : 0;
    s.textContent = String(L.preCompactionFold || '').replace('{n}', String(n));
    d.appendChild(s);
    var body = el('div', 'pre-compact-body');
    d.appendChild(body);
    d.addEventListener('toggle', function () {
      if (!d.open || preFoldRendered) return;
      preFoldRendered = true;
      if (preFold && preFold.omitted > 0) {
        body.appendChild(el('div', 'notice', String(L.preCompactionOmitted || '').replace('{n}', String(preFold.omitted))));
      }
      renderArchive(body, preFold ? preFold.msgs : []);
    });
    return d;
  }
  /** 把折叠块挂到 root（无则现建）。位置固定：压缩摘要在哪它就在它上方（= 消息流顶） */
  function mountPreFold() {
    if (!preFold) { if (preFoldEl && preFoldEl.parentNode) preFoldEl.parentNode.removeChild(preFoldEl); return; }
    if (!preFoldEl) { preFoldEl = makePreFoldEl(); preFoldRendered = false; }
    var anchor = root.querySelector('details.compaction');
    if (anchor && anchor.parentNode === root) root.insertBefore(preFoldEl, anchor);
    else root.insertBefore(preFoldEl, root.firstChild);
  }

  /** 折叠区还属于当前这份 list 吗？（摘要条数没变时的归属证明，两道判据）
   *  ① 宿主声明的会话文件对不上 → 不是；② 边界锚点对不上（prev→next 链条断了）→ 不是。
   *  任一未知就只信已知的那道——宁可少一个折叠区，也不许把 A 的历史挂在 B 顶上。 */
  function foldBelongsTo(list) {
    if (!preFold) return false;
    if (preFold.session && sessionFile && preFold.session !== sessionFile) return false;
    var anchor = tsOf(firstKept(list));
    if (preFold.anchor != null && anchor != null && preFold.anchor !== anchor) return false;
    return true;
  }
  /** 刀A：新 list 里出现**比以前多**的 compressionSummary = 刚发生一次压缩 → 把上一版里
   *  压缩点之前那段收进折叠区。判据只用这一条，不猜“哪些是新的”（不做文本比对/不剥末条）。
   *  数据源是**上一版 list**（已在内存，零 I/O）而不是 DOM：这样后续每一次 uiState 重绘
   *  （压缩条/忙闲/切换）都能把折叠区重挂回来；把旧 DOM 节点搬进 details 的写法活不过
   *  下一次整树重绘（工单十八“丢现场”同款）。
   *
   *  四条作废路径（2026-11-24 返修，逐条对应独立验收 P0-1）：
   *  ① 新 list 没有摘要（换到未压缩/新会话）；② 摘要条数**比上次少**（切到另一个摘要更少的
   *  已压缩会话——旧代码只认「没摘要」，这条漏了）；③ `splitPreCompaction` 判 aligned=false
   *  （prev 与 next 不是同一条链，只把 foldCount 置 0 而不清旧 preFold 就是泄漏的根因）；
   *  ④ 条数没变但归属证明不成立（宿主说换了会话 / 锚点对不上）。
   *  另：宿主 `noteSession` 报换会话时直接 drop，不等下一次 renderAll。 */
  function collectPreCompaction(list) {
    var cc = countCompactionSummaries(list);
    var prev = lastList;
    if (!cc) dropPreFold(); // ① 换了一段没有压缩的会话：上一段的前史不许跟着走
    else if (preFold && cc < lastSummaryCount) dropPreFold(); // ② 同会话压缩只会越压越多，变少=换了会话
    if (cc > lastSummaryCount && prev && prev.length) {
      var sp = splitPreCompaction(prev, list);
      if (!sp.aligned) {
        // ③ 对不齐 = prev 与 list 不是同一条链（跨会话 / context_edit 删过条 / 分支交叉）：
        //    整体不折，且**上一次已建好的折叠区必须同时作废**——这是 P0-1 的根因所在
        dropPreFold();
      } else if (sp.foldCount > 0) {
        // 跨会话不拼接：旧折叠区若属于别的会话（宿主标识对不上），先丢再按本次数据重建
        if (preFold && preFold.session && sessionFile && preFold.session !== sessionFile) dropPreFold();
        var fresh = prev.slice(0, sp.foldCount);
        var known = preFold ? preFold.msgs : [];
        // 多次压缩：更早的那段在前，本次新折进来的在后（时间顺序不倒，也不重复）
        preFold = {
          msgs: known.concat(fresh),
          omitted: preFold ? preFold.omitted : 0,
          anchor: tsOf(firstKept(list)),
          host: false,
          session: (preFold && preFold.session) || sessionFile,
        };
        preFoldEl = null; preFoldRendered = false;
      }
      // aligned 且 foldCount===0：这次压缩没把 prev 里的新消息折进来，旧折叠区照旧
    } else if (cc > 0 && preFold && !foldBelongsTo(list)) {
      // ④ 摘要条数没变（切到另一个也已压缩的会话）：靠会话标识 + 锚点证明归属，证明不了就作废
      dropPreFold();
    }
    lastSummaryCount = cc;
    lastList = list;
  }
  /** 消息区首条（压缩摘要**之后**那条）= 边界消息，刀B 的时间戳锚点。
   *  ⚠ 不能用「第一条非摘要」：pi 的 compaction 条目若带 systemMessage，投影是
   *  [systemMessage, compactionSummary]（样本实证，见 domain/preCompaction.ts 的
   *  keptStartIndex 注释）——拿合成前言当锚点会让时间戳对不上，折叠区整段建不出来。 */
  function firstKept(list) {
    if (!list || !list.length) return null;
    return list[keptStartIndex(list)] || null;
  }

  /** 「压缩前历史过大（>30MB），未载入」那一行（P2-1）：挂在消息流顶部（折叠区该在的位置）。
   *  只在宿主发来 skip 原因码时出现；会话一换 / 折叠区建出来就消失。用现成的 .notice 样式，
   *  不新增 CSS（`index.html` 不许长样式）。 */
  function mountPreSkip() {
    if (preSkipEl && preSkipEl.parentNode) preSkipEl.parentNode.removeChild(preSkipEl);
    preSkipEl = null;
    if (!preSkip) return;
    var text = preSkip.reason === 'budget' ? String(L.preCompactionTooLarge || '') : '';
    if (!text) return;
    preSkipEl = el('div', 'notice', text);
    var anchor = root.querySelector('details.pre-compact') || root.querySelector('details.compaction');
    if (anchor && anchor.parentNode === root) root.insertBefore(preSkipEl, anchor);
    else root.insertBefore(preSkipEl, root.firstChild);
  }

  /** 刀B：宿主按需补读的压缩前历史到货（preCompact 帧）。
   *  只当数据源，不碰消息区；用时间戳锚点再截一次（同一条绝不画两遍），
   *  同一锚点重复到货（切走又切回、宿主缓存重发）只替换不叠加。
   *  后两个参数是返修追加的归属凭据：`session` = 这份数据属于哪个会话文件（宿主从同一处
   *  `currentSessionFile` 取，与 uiState 的 sessionFile 同源）；`skip` = 不建折叠区的原因码。
   *  老宿主不带这两个字段时行为不变（session 为 null → 只靠锚点判定）。 */
  function applyPreCompact(msgs, omitted, session, skip) {
    var own = session ? String(session) : null;
    // 帧带着别的会话文件 = 本视图还没换到那份会话（render 先到、state 后到）：先存着，
    // 等 renderAll 证明 list 已是那份会话再落（不能丢：那等于把 B 的折叠区弄没）
    if (own && sessionFile && own !== sessionFile) {
      pendingHost = { msgs: msgs || [], omitted: omitted || 0, session: own, skip: skip ? String(skip) : null };
      return;
    }
    applyHostFrame(msgs, omitted, own, skip);
  }
  /** 迟到的宿主帧：list 已换成本会话的之后补落（由 renderAll 在挂折叠区前调） */
  function flushPendingHost() {
    var ph = pendingHost;
    if (!ph || !sessionFile || ph.session !== sessionFile) return;
    pendingHost = null;
    applyHostFrame(ph.msgs, ph.omitted, ph.session, ph.skip);
  }
  /** 真正落地一份宿主帧（归属已在调用方核过） */
  function applyHostFrame(msgs, omitted, own, skip) {
    // P2-1：宿主明确说「前缀超上限，建不出折叠区」→ 必须给一行可见说明。
    // 静默不建 = 用户看不到折叠区又不知道原因，等于最初的「记录没了」困惑换个壳重演。
    if (skip) {
      dropPreFold();
      preSkip = { reason: String(skip), session: own };
      preSkipEl = null;
      mountPreSkip();
      return;
    }
    if (!lastList || !countCompactionSummaries(lastList)) return;
    var anchorMsg = firstKept(lastList);
    var anchor = tsOf(anchorMsg);
    var n = foldLengthBeforeKept(msgs || [], anchor == null ? null : anchor);
    if (n <= 0) return;
    var sliced = (msgs || []).slice(0, n);
    if (preFold && preFold.session && own && preFold.session !== own) {
      // 同一视图换过会话：整段替换，不许把上一个会话的折叠区拼进来
      preFold = { msgs: sliced, omitted: omitted || 0, anchor: anchor, host: true, session: own };
    } else if (preFold && preFold.host && preFold.anchor === anchor) {
      preFold.msgs = sliced; preFold.omitted = omitted || 0;
      if (own) preFold.session = own;
    } else {
      var known = preFold ? preFold.msgs : [];
      preFold = {
        msgs: known.concat(sliced),
        omitted: (omitted || 0) + (preFold ? preFold.omitted : 0),
        anchor: anchor,
        host: true,
        session: own || (preFold && preFold.session) || sessionFile,
      };
    }
    preFoldEl = null; preFoldRendered = false;
    dropPreSkip(); // 折叠区建出来了，「过大未载入」的说明不再成立
    mountPreFold();
  }

  function renderAll(list) {
    // 工单44 刀A：先把「该不该折」算完（要用上一版 list），再清 root 重画
    collectPreCompaction(list);
    setOlSuspend(true); // 重绘期逐条 addUser 不重建轨道（O(N²)），结尾一次建好
    root.innerHTML = '';
    liveReset();
    resetToolRows(); // 工具行索引作废（重绘后 DOM 全换，见 features/toolRows.ts 的 resetToolRows）
    if (!list || !list.length) {
      dropPreFold(); // 空会话没有压缩边界，折叠区跟着作废
      dropPreSkip(); // 「过大未载入」的说明也没有对象了
      if (welcomeHTML) { root.innerHTML = welcomeHTML; duckInto(root); pickTip(root.querySelector('#welcome')); }
      setOlSuspend(false);
      outlineRebuild(); // 空会话无锚点，轨道自动隐藏
      return;
    }
    // 折叠区先挂在顶上（在 makeCompaction 折叠块上方）——它默认收起，正文一条不落 DOM
    // 迟到的宿主帧先落（此时 lastList 已是本会话的 list，归属已在 applyPreCompact 核过）
    flushPendingHost();
    if (preFold) mountPreFold();
    mountPreSkip(); // P2-1：建不出折叠区时的那行说明（跨重绘存续，会话一换就清）
    setLinkifyEnabled(false); // 老消息不 linkify，循环到最近 15 条时再打开
    var idx = indexToolResults(list);
    var results = idx.results;
    var resultList = idx.resultList;
    function historyDetail(args: unknown) {
      // 已并入共享实现（DIRECTOR 工单三）：与宿主流式工具行同一摘要逻辑，字段并集 + 首字符串兑底
      return toolDetail(args);
    }
    // 工具组壳（历史重绘与 live 同构，用户直令 2026-09-20）：头行 工具 ×N + 收起态内容区；
    // 点击头行开合，组内每行工具可再点开各自 IN/OUT（复用 toolStart/toolEnd 全套交互）。
    // 同名合并的跨消息配合（探针实锤：pi 每 toolCall 一条独立 assistant 消息）：
    // 历史渲染逐工具 toolStart/toolEnd，同名连续靠 toolStart 时的组判定 + toolEnd 的组员并入
    // （0.1.37 起成组判定在 start，见 toolStart 头注释）；跨消息时前工具的 box 与下一工具的
    // row 天然相邻（中间无 bubble 就不断）
    for (var i = 0; i < list.length; i++) {
      if (i >= list.length - 15) setLinkifyEnabled(true);
      var m = list[i];
      if (m.role === 'user') {
        // 工单44：前缀剥离（代码上下文/附件）抽成 userParts，与折叠区档案视图同一份
        var up = userParts(m.content); // 工单31：content 里的 image 项直画缩略图（原数图死引用已删——pi 落盘 user 消息无 attachments 字段，重开丢数字的根因）
        addUser(up.text, up.imgs.length, up.codeInfo, up.files, up.imgs);
      }
      else if (m.role === 'assistant') {
        var b = el('div', 'bubble assistant');
        var flushB = function () { if (b.childNodes.length) { root.appendChild(b); b = el('div', 'bubble assistant'); } };
        if (Array.isArray(m.content)) {
          for (var j = 0; j < m.content.length; j++) {
            var c = m.content[j];
            if (c && c.type === 'thinking' && c.thinking) b.appendChild(makeThink(c.thinking));
            else if (c && c.type === 'text' && c.text) { var td = document.createElement('div'); renderRich(td, c.text); b.appendChild(td); }
            else if (c && c.type === 'toolCall') {
              flushB();
              // 每个工具一行（toolStart/toolEnd 全套交互，收起态）；同名连续靠 toolStart 的
              // 组判定成组、toolEnd 并入组头（跨消息也能接上，中间 bubble 天然断开）。
              // 历史 OUT 截 1000 不持全量引用（老会话内存零增长，全量在 jsonl 里）
              var hid = c.id || ('h' + i + '_' + j);
              var det = historyDetail(c.arguments);
              toolStart(hid, c.name, det, true);
              var res = matchResult(c.id, results, resultList);
              if (res) { toolEnd(hid, c.name, res.isError, res.text != null ? String(res.text).slice(0, 1000) : res.text, det); }
              // 子 agent 历史重绘不建浮窗/卡片（用户拍板：消息流只留工具行，浮窗只属 LIVE）——
              // 否则恢复会话时旧 run 的 final 快照会凭空弹出浮窗；历史看工具行 OUT 文本即可
            }
          }
        } else { renderRich(b, textOf(m.content)); }
        flushB();
        if (m.stopReason === 'error' && m.errorMessage) {
          var eb = el('div', 'bubble assistant errmsg');
          eb.textContent = '✘ ' + String(m.errorMessage).slice(0, 300);
          eb.appendChild(document.createElement('br'));
          // 入口分流（2026-10-23 用户拍板，402 实测事故）：余额/配额/鉴权类错误改消息也没用，
          // 挂「修改后重试」只会引导用户白撞一次请求——换指引文案；判定口径在 errorClass.ts
          if (isEditRetryable(String(m.errorMessage))) {
            var rb = el('span', 'errmsg-retry', L.retryEdit);
            rb.addEventListener('click', function () { vpost({ type: 'retryFromLast' }); });
            eb.appendChild(rb);
          } else {
            eb.appendChild(el('span', 'errmsg-hint', L.errNoRetryHint));
          }
          root.appendChild(eb);
        }
      }
      else if (m.role === 'bashExecution') { root.appendChild(el('div', 'tool ok', '! ' + m.command)); }
      else if (m.role === 'compactionSummary') { root.appendChild(makeCompaction(m)); }
      // 工单43：扩展注入的 custom 消息（display 为真、非 subagent 专属通道、有文本）。
      // 宿主侧已滤过一轮（piCore.webviewMessages），此处再判一次是保命：老宿主/直喂 jsonl
      // 的路径不该把 display:false 的注入内容露给人看。插在循环末尾 = 真实时间位置不变
      else if (m.role === 'custom') {
        if (isRenderableCustomMessage(m)) root.appendChild(makeCustomNote(m.customType, customMessageText(m.content), m.timestamp));
      }
    }
    // 队列条幂等重建（R12 ①）：queuebar 三个成员属队列域（5f 未搬），调用与事故原委见
    // main.ts 的 rebuildQueuebar（工单十八补刀3：先清再建，与 uiState 原子分支谁先谁后都不叠加）
    rebuildQueuebar();
    // 重挂存活的 toast（renderAll 开头清了 root；空列表 welcome 早退分支不挂——新会话无历史 toast）
    if (lastNotice) { var ln = el('div', 'notice', lastNotice); linkify(ln); root.appendChild(ln); }
    scroll();
    setOlSuspend(false);
    outlineRebuild(); // 整树重绘完 → 重建轨道（bubble 全新 DOM，旧锚点全作废）
    // 压缩完成 → 浮动条（2026-09-20 用户拍板：自动跳顶难受，仿「查看改动」条浮动提示）。
    // 折叠块在消息区最顶（工单44 之后它上方还可能有一个「压缩前历史」折叠区，
    // 定位仍取 details.compaction 这个块本身），平时不可见——
    // 条常驻提示本轮有压缩，「查看压缩」定位到块（点击触发的高亮不搢流）。
    // 首渲只立基线（恢复旧会话不弹条）；count 增大才弹（同轮重渲不重复弹）
    var cc = 0;
    if (list) for (var cm = 0; cm < list.length; cm++) if (list[cm].role === 'compactionSummary') cc++;
    if (seenCompactions < 0) { seenCompactions = cc; compactBarShownAt = cc; } // 首渲立基线：恢复旧会话不弹条
    else if (cc > seenCompactions) { seenCompactions = cc; renderCompact(); } // 新压缩 → 弹条
  }
  /** 压缩浮动条：文案 + 查看压缩（定位折叠块）+ 关闭；纯视图内 DOM，零协议新增 */
  function renderCompact() {
    var cbEl = root.querySelector('details.compaction');
    if (!cbEl) return;
    compactBarShownAt = seenCompactions;
    compactbarEl.innerHTML = '';
    var txt = document.createElement('span'); txt.className = 'b-txt'; txt.textContent = L.compactBarText;
    compactbarEl.appendChild(txt);
    var act = document.createElement('button'); act.className = 'b-act'; act.textContent = L.compactBarView;
    act.onclick = function () {
      cbEl.scrollIntoView({ block: 'center' });
      cbEl.classList.add('compaction-flash');
      setTimeout(function () { cbEl.classList.remove('compaction-flash'); }, 2000);
    };
    compactbarEl.appendChild(act);
    var x = document.createElement('span'); x.className = 'b-close'; x.textContent = '✕'; x.title = L.bannerDismiss;
    x.onclick = function () { compactbarEl.style.display = 'none'; compactbarEl.innerHTML = ''; compactBarShownAt = seenCompactions; };
    compactbarEl.appendChild(x);
    compactbarEl.style.display = 'flex';
  }
  /** 会话边界清 toast（render 分支用：lastNotice 归本模块独占，main.ts 只经此口清） */
  function clearNotice() { lastNotice = ''; }

  return {
    /** 用户气泡（当场回显 + 历史重绘同一路径）+ 子 agent 回报卡 */
    addUser: addUser,
    /** 扩展注入的 custom 消息实时上屏（宿主 customNote 帧，工单43） */
    addCustomNote: addCustomNote,
    /** 整树重绘（切历史 / uiState 快照 / 压缩后重建） */
    renderAll: renderAll,
    /** 工单44 刀B：宿主按需补读的压缩前历史到货（preCompact 帧）——只当折叠区数据源 */
    applyPreCompact: applyPreCompact,
    /** 工单45：按路径取图回包（imageData 帧）——把 data URI 填进 / 降级掉等着的占位 */
    applyImageData: applyImageData,
    /** 宿主告知当前会话文件（uiState/state 的 sessionFile）——换会话即作废折叠区（P0-1 第一道闸） */
    noteSession: noteSession,
    /** 瞬时 toast（同文去重、跨重渲重挂） */
    notice: notice,
    /** toast 周期边界（send 新回合 / render 整体替换会话时清） */
    clearNotice: clearNotice
  };
}
