import { EventEmitter } from "events";
import * as fs from "fs";
import { join } from "path";
import type { GetMessagesResult, GetSessionStatsResult, GetStateResult } from "../core/protocol";
import { loadPiSdk } from "./piSdk";
import { makeSubagentNameGuard } from "../domain/subagentNameGuard";
import { ensureSubagentHarness } from "./ensureSubagentHarness";
import { ensureBundledSkills } from "./ensureBundledSkills";
import { SKILL_INVOCATION_RULES } from "./skillInvocationRules";

/** S 刀：模块级调试落盘（与 piCore 的 dbg 同一文件，经注入的写入器；默认 stderr-noop） */
let dbg: (s: string) => void = () => {};
export function setPiClientDebug(fn: (s: string) => void): void {
  dbg = fn;
}

/** Q 刀（2026-09-23 services 真身实锤）：createAgentSessionServices 内部是
 *  resourceLoader.reload() 全树扫描（skills/提示模板/AGENTS/扩展 + 工作区），
 *  冷 5~10s / 热 10ms（同窗实测：t59 冷 boot 16s、t11 热 boot 223ms）。
 *  services 绑 cwd（官方语义）且无 dispose（runtime.dispose 只 dispose session，
 *  agent-session-runtime.js:112/302 核过）。
 *
 *  【2026-09-23 曾按 cwd 进程级共享一份；2026-10-23 串台事故后回收，改每 PiClient 一份】
 *  共享 services = 同 cwd 全部会话共享同一 extensionsResult.runtime，而每次建会话
 *  bindCore 都把扩展推送口（runtime.sendUserMessage/appendEntry，runner.js 注释
 *  「all extension APIs reference this」）重绑到新会话——后建会话接管一切扩展推送。
 *  实测事故：p68 派单 async 子 agent，进度帧/终态回灌全投进后建的空页签 p69（浮窗弹在
 *  没人看的页签、回灌污染随机会话）。扩展侧无自救通道（ctx.sessionManager 是纯只读 Pick，
 *  entry_appended 只能由 AgentSession 内部发射）——并发会话必须各自 services 隔离路由。
 *  Q 刀真收益「冷扫只付一次」由 createServices 的 cwd 串行链保留；U 刀 modelRuntime
 *  全进程共享保留（模型目录与路由无关）。失败不缓存（用户可能刚装好配置）。 */
/** U 刀（2026-09-23 真凶结案）+ T 刀（四行归案）：modelRuntime 全进程共享——它只是模型
 *  目录，选择权在 session 上。create 内部 model-runtime.js:97 会做整段初始化刷新（逐 provider
 *  可用性/鉴权状态构建），实测在扩展宿主里 2.8~9s 抖动（裸进程77ms，新进程冷缓存放大）。
 *  pi 官方留了开关 refreshOnCreate:false——跳过它，可用性由后台队列（queueAvailabilityRefresh）
 *  随后补齐，不挡启动/发消息 */
let sharedModelRuntimePromise: Promise<any> | null = null;
function getSharedModelRuntime(sdk: any): Promise<any> {
  if (!sharedModelRuntimePromise) {
    const mp: Promise<any> = (async () => {
      const { join } = require("path");
      const agentDir = sdk.getAgentDir();
      const tm = Date.now();
      const mr = await sdk.ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
        refreshOnCreate: false,
      });
      dbg("[boot] bench mr-create=" + (Date.now() - tm) + "ms");
      return mr;
    })();
    sharedModelRuntimePromise = mp;
    mp.catch(() => {
      if (sharedModelRuntimePromise === mp) sharedModelRuntimePromise = null;
    });
  }
  return sharedModelRuntimePromise;
}
const prewarmedServices = new Map<string, Promise<any>>();
function takeServices(sdk: any, cwd: string): Promise<any> {
  const hit = prewarmedServices.get(cwd);
  if (hit) {
    // 收养后出列——每个 services 只服务一个 PiClient（串台红线，见文件头），
    // 后续客户端走 createServices 吃热扫
    prewarmedServices.delete(cwd);
    return hit;
  }
  return createServices(sdk, cwd);
}
/** services 创建按 cwd 串行：冷扫只付一次（后到者吃热扫 ~10ms）；失败不缓存 */
const servicesChain = new Map<string, Promise<void>>();
function createServices(sdk: any, cwd: string): Promise<any> {
  const prev = servicesChain.get(cwd) ?? Promise.resolve();
  // 【真机打点 2026-11-03】离线实测 services 本身只有 200ms（冷 1.3s），但真机日志出现过
  // `[boot] services +9215ms (单跳9197ms)`——差一个数量级，所以把这几段分开计时，定位是
  // 「排队等前一个 cwd 的 services」还是「createAgentSessionServices 自己」。
  // 纯 Date.now，**不许带 IO/定时器**：探针自己插进服务闸会污染被测对象（2026-09-23 教训）。
  const tQ = Date.now();
  const p: Promise<any> = prev.then(async () => {
    const t0 = Date.now();
    // B4 刀（2026-11-04）：宿主内 **同步 IO 基准**。隔离探针里同一个 readFileSync 只需几 ms，
    // 宿主里 mr-create 却 4.4s（离线 21ms）——先把「读这两个 2.5KB 小文件」的耗时量出来：
    // 慢在文件过滤（杀软/加密客户端）还是慢在事件循环层，靠这两行区分。
    try {
      const tIO = Date.now();
      const b1 = fs.readFileSync(join(sdk.getAgentDir(), "models.json"));
      const b2 = fs.readFileSync(join(sdk.getAgentDir(), "auth.json"));
      dbg("[boot] io-read models=" + b1.length + "B auth=" + b2.length + "B +" + (Date.now() - tIO) + "ms");
    } catch (e: any) {
      dbg("[boot] io-read FAIL " + (e?.code ?? e?.message ?? e));
    }
  // 【探针清场 2026-09-23】S/X/Y/Z2/Z3 五把计时探针（bench/io 逐项掋表/位置×读法矩阵/
  // 哨兵）已拆除——判案结论见 交接-启动慢战役.md：慢在服务通道排队过闸，不在内核/文件/位置。
  // 血泪教训：这些探针自己会往同一条服务闸插异步 IO（Z3 每 400ms 三笔、Z2 一轮 24 笔），
  // 污染被测对象；再加探针前先想清楚会不会插队，计时用纯 Date.now 包主链，别自带 IO。

    // T 刀（2026-09-23 四行归案）：工厂的 modelRuntime 可注入——把它拆出来单独掋表
    //（①ModelRuntime.create 在扩展宿主里的真实耗时），并全进程共享（它只是模型目录，
    // 选择权在 session 上）。剩余（ctor+reload+refresh）= services 单跳减本行
    const modelRuntime = await getSharedModelRuntime(sdk);
    const tMr = Date.now();
    // 显示名/分类归位钩子（subagentNames.ts 头注释）：resourceLoaderOptions.extensionFactories
    // 是 SDK 给宿主的内联扩展口（sdk.md「Extensions」）——pi 内容零改动，调用名在工具执行前
    // 归位 pi 注册分类，展示名走台账（2026-09-24 两层分离拍板）
    // 内置 subagent 扩展同步（2026-10-30）：必须先于 services 创建——本次创建就会扫
    // extensions 目录加载 harness（详见 ensureSubagentHarness.ts 头注释）
    try {
      ensureSubagentHarness(sdk.getAgentDir());
      // 内置技能同步（2026-11-17）：分时段价目表维护技能（截图 → 加价）跟着插件走，
      // 同样必须早于 services 创建——skills 目录在这次加载里被扫（详见 ensureBundledSkills.ts）
      ensureBundledSkills(sdk.getAgentDir());
    } catch {
      /* 观测面不阻会话创建 */
    }
    const tH = Date.now();
    const result = await sdk.createAgentSessionServices({
      cwd,
      modelRuntime,
      resourceLoaderOptions: {
        extensionFactories: [makeSubagentNameGuard(sdk, cwd)],
        // 技能调用规则注入（根因与别改回去的理由见 skillInvocationRules.ts 头注释）：
        // appendSystemPromptOverride 是 pi 给宿主的原生钩子，system 层优先级高于
        // superpowers 伪造的 user 消息，且不依赖用户自己的 AGENTS.md（对所有人生效）
        appendSystemPromptOverride: (base: string[]) => [...base, SKILL_INVOCATION_RULES],
      },
    });
    dbg(
      "[boot-svc] 排队=" + (t0 - tQ) + "ms mr=" + (tMr - t0) + "ms harness=" + (tH - tMr) + "ms create=" + (Date.now() - tH) + "ms 合计=" + (Date.now() - tQ) + "ms",
    );
    return result;
  });
  servicesChain.set(cwd, p.then(() => undefined, () => undefined));
  return p;
}
/** Q 刀②：扩展激活即后台预热——把这一次全树扫描藏进「开面板之前」；
   *  W 刀：顺带全量预载 bundle 懒加载 chunks（首次 import = 模块加载+杀软扫描，
   *  唯一未排除的冷载卡顿嫌疑；提前到激活期全付掉，不命中也无害） */
export function prewarmPiServices(cwd: string): void {
  // B3 刀：预热链自己的时间锚点（原先只有 chunks-preload 和 boot-svc 两行，中间
  // 「什么时候开始、load-pkg 卡了多久」是盲区，无法与 [lag] 卡顿行对齐）
  const tPrewarm = Date.now();
  dbg("[boot] prewarm start");
  void loadPiSdk()
    .then((sdk: any) => {
      dbg("[boot] prewarm load-pkg +" + (Date.now() - tPrewarm) + "ms");
      try {
        const { findPiPackageRoot } = require("./piSdk");
        const { pathToFileURL } = require("url");
        const root = findPiPackageRoot();
        const dir = join(root, "dist", "bundle", "chunks");
        const dynImport = new Function("u", "return import(u)") as (u: string) => Promise<any>;
        const files = fs.readdirSync(dir).filter((f: string) => f.endsWith(".js"));
        const tp = Date.now();
        let left = files.length;
        for (const f of files) {
          void dynImport(pathToFileURL(join(dir, f)).href)
            .catch(() => {})
            .then(() => {
              left--;
              if (left === 0) dbg("[boot] chunks-preload=" + (Date.now() - tp) + "ms count=" + files.length);
            });
        }
      } catch { /* chunks 目录形态变化时静默 */ }
      const sp = createServices(sdk, cwd);
      prewarmedServices.set(cwd, sp);
      sp.catch(() => {
        if (prewarmedServices.get(cwd) === sp) prewarmedServices.delete(cwd);
      });
      return sp;
    })
    .catch(() => {});
}

/**
 * piClient：进程内直连 pi 的适配器。
 *
 * 历史：本类曾 spawn "pi --mode rpc" 子进程、在 stdin/stdout 上按行收发 JSON
 * （协议见 pi 文档 rpc.md）。2026-09-09 用户拍板改为进程内直连（AgentSession /
 * AgentSessionRuntime，见 piSdk.ts 头注释），对外方法签名、事件形状、UI 请求链路
 * 与 RPC 时代保持一致——panel.ts / webview / protocol.ts 不感知底层切换。
 *
 * RPC 语义保留对照（改本文件前必读，这是两代实现的行为契约）：
 * - prompt「接受即回响应」：SDK 的 session.prompt() 要等整轮跑完（含重试）才
 *   resolve，用 PromptOptions.preflightResult 在验收时提前 resolve 外层 Promise；
 *   验收后的失败走事件流，与 rpc.md「Failures after acceptance are reported
 *   through the normal event stream」一致。
 * - 忙时发 prompt（不带 streamingBehavior）：SDK 抛 "Agent is already processing.
 *   Specify streamingBehavior ('steer' or 'followUp') to queue the message."——
 *   与 panel.ts steer 自愈正则 /already processing|streamingBehavior/i 原样匹配，
 *   自愈兜底继续有效。别改这条文案，它是跨模块契约。
 * - 事件形状：AgentSessionEvent 与 RPC 事件流同构（同一套 AgentEvent 的两种出口，
 *   RPC 只多了 JSON 序列化），panel.ts 的 onPiEvent 处理器零改动。
 * - busy/队列：RPC 时代靠镜像+三层对账去猜；现在 isStreaming/pendingMessageCount/
 *   getSteeringMessages() 都是同步真读。panel 的对账代码暂留（变成永真保险），
 *   状态机收敛另立工单处理。
 */
/** 工具策略（工单33 注入防线·能力裁剪硬防线，契约 v2 §六）：启动前设置，init 时透传
 *  pi CreateAgentSessionFromServicesOptions（dist/core/sdk.d.ts 实证：tools 白名单语义、
 *  noTools:"all" 全关、excludeTools 后置否决）。含爬取原文的步骤只传只读工具集
 *  （read/grep/ls 级，禁 bash/write/edit）——投毒页面的注入指令写不了文件跑不了命令 */
export interface ToolPolicy {
  /** 工具白名单（名称/模式，`*` 通配）；缺省 = pi 默认工具集 */
  tools?: string[];
  /** 后置否决清单（tools 之后再排除） */
  excludeTools?: string[];
  /** "all" 全关 / "builtin" 只关内置（read/bash/edit/write） */
  noTools?: "all" | "builtin";
}

/** 策略 → 会话创建参数（纯函数，探针可裸跑）：只带上显式设置的字段，
 *  不让 undefined 键污染 SDK 的「缺省=默认工具集」语义 */
export function toolPolicyFields(p: ToolPolicy | null | undefined): ToolPolicy {
  if (!p) return {};
  return {
    ...(p.tools ? { tools: p.tools } : {}),
    ...(p.excludeTools ? { excludeTools: p.excludeTools } : {}),
    ...(p.noTools ? { noTools: p.noTools } : {}),
  };
}

export class PiClient {
  /** pi 推送的事件流（agent_start / message_update / tool_execution_* / queue_update 等） */
  readonly events = new EventEmitter();
  /** 进程内直连没有「进程退出」概念，保留字段兼容 panel 接线，不再触发 */
  onExit?: (code: number | null, detail: string) => void;
  /** 启动失败回调（找不到 pi 包 / 版本不兼容 / 会话创建失败），panel 展示安装指引 */
  onError?: (err: Error) => void;
  /** 扩展请求用户交互（select/confirm/input/editor/notify/setStatus），由上层实现真正的 UI */
  onUiRequest?: (req: any) => void;

  private runtime: any = null; // AgentSessionRuntime（会话替换：new/switch/fork/clone/import）
  private session: any = null; // 当前 AgentSession
  /** 本客户端专属 services（2026-10-23 串台事故回收共享，见文件头 Q 刀注释）：同 cwd 并发
   *  会话各自一份 services，扩展推送口（runtime.sendUserMessage/appendEntry）才不会被
   *  后建会话 bindCore 重绑走。会话替换复用同一份（createRuntime 每次替换都调） */
  private servicesPromise: Promise<any> | null = null;
  private ensureServices(sdk: any, cwd: string): Promise<any> {
    if (!this.servicesPromise) {
      const sp = takeServices(sdk, cwd);
      this.servicesPromise = sp;
      sp.catch(() => {
        if (this.servicesPromise === sp) this.servicesPromise = null; // 失败不缓存，可重试
      });
    }
    return this.servicesPromise;
  }
  /** createRuntime 调用次数：首次（boot）吃 memo/预热，之后每次会话替换都重建 services。
   *  替换必须重建（原因见 createRuntime 里的 stale 注释）；首次不重建（保启动速度与预热收益）。 */
  private servicesBuilds = 0;
  private pickServices(sdk: any, cwd: string): Promise<any> {
    this.servicesBuilds++;
    return this.servicesBuilds === 1 ? this.ensureServices(sdk, cwd) : createServices(sdk, cwd);
  }
  /** pi 真相同步读（工单十五刀6）：RPC 时代镜像+三层对账去猜，直连后 isStreaming 随手可读
   *  （agent-session.d.ts:295）——piCore.busy 的派生源之一 */
  get isStreaming(): boolean {
    return this.session?.isStreaming ?? false;
  }
  private unsubscribe: (() => void) | null = null;
  /** N 刀（2026-09-23 启动分段计时）：init 各跳耗时上报（piCore.dbg 落 debug log），
   *  与 webview 启动秒表互为印证——慢启动定位器 */
  onDebug: ((msg: string) => void) | null = null;
  private initPromise: Promise<void> | null = null;
  private startOpts: { cwd: string; extraArgs: string[]; proxyUrl?: string; openPath?: string } | null = null;
  /** 工具策略（工单33）：start() 前经 setToolPolicy 设置，init 的
   *  createAgentSessionFromServices 带上——runPrompt 的 tools/noTools 透传落点 */
  private toolPolicy: ToolPolicy | null = null;
  setToolPolicy(p: ToolPolicy | null): void {
    this.toolPolicy = p;
  }
  /** 扩展 UI 对话框的挂起请求：id → resolver（panel respondUi 回来时配对） */
  private uiPending = new Map<string, { method: string; resolve: (v: any) => void; timer?: NodeJS.Timeout }>();
  private uiSeq = 1;

  get running(): boolean {
    return this.session !== null;
  }

  /** 启动参数（cwd/启动模式/代理/直连会话文件）由 panel 传入；初始化是异步的，所有方法先 await ready() */
  start(cwd: string, extraArgs: string[] = [], proxyUrl?: string, openPath?: string): void {
    if (this.session || this.initPromise) return;
    this.startOpts = { cwd, extraArgs, proxyUrl, openPath };
    this.initPromise = this.init();
  }

  private async init(): Promise<void> {
    const t0 = Date.now();
    try {
      const sdk = await loadPiSdk();
      this.onDebug?.("[boot] load-pkg +" + (Date.now() - t0) + "ms");
      const { cwd, extraArgs, proxyUrl, openPath } = this.startOpts!;

      // 代理：RPC 时代透传给子进程环境；进程内直接写当前进程环境（pi 的网络栈读环境变量）
      if (proxyUrl) {
        process.env.HTTP_PROXY = proxyUrl;
        process.env.HTTPS_PROXY = proxyUrl;
        process.env.http_proxy = proxyUrl;
        process.env.https_proxy = proxyUrl;
      }

      // 启动参数映射（对应 panel.ensureClient 的 sessionMode，默认值契约见那边的注释）
      // -c → continueRecent（接最近一次）；默认 create（新会话）；--session-dir <dir> → sessionDir
      // 🚫 --no-session 禁用并显式拒绝（审计红线，用户拍板 2026-09-22 判死 ephemeral）：
      // 会话文件是 pi 操作的唯一审计痕迹（删文件等破坏性操作无从追查），「无痕」不可接受，
      // inMemory 映射随之删除。禁令用抛错而非静默忽略——静默落到 create/continue 会让调用方
      // 以为在跑临时会话实际在落盘（或反之），静默语义错位比崩溃危险。pi 本体能力不动
      // （终端 pi --no-session 是用户自由）；插件任何路径不得传该参数（AGENTS.md 约定）。
      if (extraArgs.includes("--no-session")) {
        throw new Error("--no-session disabled: sessions must persist (audit trail)");
      }
      const dirIdx = extraArgs.indexOf("--session-dir");
      const sessionDir = dirIdx >= 0 ? extraArgs[dirIdx + 1] : undefined;
      const useContinue = extraArgs.includes("-c");
      // R 刀（2026-09-23 用户方案「按需加载」）：有记忆会话就 SessionManager.open 直挂目标
      // 文件——砍掉「continueRecent 先接历史最近一条、boot 链再 switchSession 换目标」的
      // 双重附着（用户原话：插件只保存页签→会话路径，启动只载默认打开的，其余按需）。
      // 不传 openPath 的旧语义（-c/create）原样保留；open 打开真实文件，审计红线不破
      const sessionManager = openPath
        ? sdk.SessionManager.open(openPath, sessionDir, cwd)
        : useContinue
          ? sdk.SessionManager.continueRecent(cwd, sessionDir)
          : sdk.SessionManager.create(cwd, sessionDir);

      // 官方 runtime 工厂姿势（sdk.md「Session Management」）：services 绑定 cwd，
      // runtime 负责会话替换（new/switch/fork/clone/import 后 runtime.session 会换新对象）。
      // Q 刀：createRuntime 回调每次会话替换都会被调，services 走本客户端 memo（每 PiClient
      // 一份，2026-10-23 串台事故回收共享——见文件头）
      const createRuntime = async (opts: {
        cwd: string;
        sessionManager: any;
        sessionStartEvent?: any;
      }) => {
        const tS = Date.now();
        // 会话替换必须换一套 services（2026-11-18 实测定案）：扩展推送口（runtime.sendUserMessage /
        // appendEntry）挂在 services 的 ResourceLoader 上（loader.js 单一 extensionsResult.runtime，
        // runner.bindCore 往里灌），而 AgentSession.dispose() 会给这个共享对象打 stale 标记
        // （loader.js:145，拿到 staleMessage 后所有动作直接抛）。复用同一 loader = 新会话拿到的还是
        // 那个已 stale 的 runtime：扩展工具照跑，但 appendEntry / sendUserMessage **永久抛错**
        // ——子 agent 进度帧一条都到不了面板、完成回传发不出、台账 reported 恒 false，面板就钉在
        // 「处理中」（世界项目 p442 切会话后 sa-101~106 全部如此）。
        // pi 官方语义就是「每次替换重建 services」（docs/sdk.md:58 + examples/sdk/13）。
        const services = await this.pickServices(sdk, opts.cwd);
        this.onDebug?.("[boot] services +" + (Date.now() - t0) + "ms (单跳" + (Date.now() - tS) + "ms)");
        const tE = Date.now();
        const sess = await sdk.createAgentSessionFromServices({
          services,
          sessionManager: opts.sessionManager,
          sessionStartEvent: opts.sessionStartEvent,
          // 工单33 注入防线：工具策略透传（tools 白名单/excludeTools 否决/noTools 全关）
          ...toolPolicyFields(this.toolPolicy),
        });
        this.onDebug?.("[boot] session +" + (Date.now() - t0) + "ms (单跳" + (Date.now() - tE) + "ms)");
        return {
          ...sess,
          services,
          diagnostics: services.diagnostics,
        };
      };
      this.runtime = await sdk.createAgentSessionRuntime(createRuntime, {
        cwd,
        agentDir: sdk.getAgentDir(),
        sessionManager,
      });
      this.onDebug?.("[boot] runtime +" + (Date.now() - t0) + "ms");
      this.bindSession();
      // 扩展 UI：0.84.4 不在创建参数里收 uiContext，创建后经 extensionRunner 注入
      // （与 TUI/RPC 模式同款接法）。mode 传 "rpc"：扩展看到的 ctx.mode 语义不变
      // （hasUI=true，TUI 专属方法已在 uiContext 里安全降级）
      this.session.extensionRunner?.setUIContext?.(this.createUiContext(), "rpc");
      this.onDebug?.("[boot] init-done +" + (Date.now() - t0) + "ms");
    } catch (err) {
      this.onError?.(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
  }

  /** 绑定当前 runtime.session 的事件订阅；每次会话替换后必须重调 */
  private bindSession(): void {
    this.unsubscribe?.();
    this.session = this.runtime.session;
    this.unsubscribe = this.session.subscribe((e: any) => {
      this.events.emit("event", e);
    });
  }

  /** 会话替换后的统一收尾：重订阅 + 给新 session 的 extensionRunner 补挂 UI */
  private afterSessionSwap(): void {
    this.bindSession();
    this.session.extensionRunner?.setUIContext?.(this.createUiContext(), "rpc");
  }

  /** 所有公开方法先过这道门：启动失败时 reject 原始错误（panel 有提示链路） */
  private async ready(): Promise<void> {
    if (!this.initPromise) throw new Error("pi 未启动");
    await this.initPromise;
  }

  /** 回复扩展的 UI 请求（select/confirm/input/editor），与 RPC 时代的响应格式一致 */
  respondUi(resp: Record<string, unknown>): void {
    const id = String(resp.id ?? "");
    const p = this.uiPending.get(id);
    if (!p) return;
    this.uiPending.delete(id);
    if (p.timer) clearTimeout(p.timer);
    if (p.method === "confirm") p.resolve(resp.cancelled ? false : resp.confirmed === true);
    else p.resolve(resp.cancelled ? undefined : resp.value);
  }

  private createUiContext(): any {
    const request = (method: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<any> => {
      const id = "ui-" + this.uiSeq++;
      if (!this.onUiRequest) {
        // 无上层 UI：与 RPC 无客户端时行为一致——对话框请求直接取消
        return Promise.resolve(undefined);
      }
      return new Promise<any>((resolve) => {
        const entry: { method: string; resolve: (v: any) => void; timer?: NodeJS.Timeout } = {
          method,
          resolve: (v) => {
            if (entry.timer) clearTimeout(entry.timer);
            resolve(v);
          },
        };
        // 超时自动兜底：RPC 时代由 pi 侧自动 resolve（rpc.md「dialog with timeout」），
        // 进程内由本适配器承担同一职责——select/input/editor 超时回 undefined，confirm 回 false
        if (timeoutMs && timeoutMs > 0) {
          entry.timer = setTimeout(() => {
            this.uiPending.delete(id);
            resolve(method === "confirm" ? false : undefined);
          }, timeoutMs);
        }
        this.uiPending.set(id, entry);
        this.onUiRequest!({ type: "extension_ui_request", id, method, ...payload });
      });
    };
    return {
      // ── 对话框：桥接到 panel 的 handleUiRequest（QuickPick/模态确认/输入框）──
      select: (title: string, options: string[], opts?: { timeout?: number }) =>
        request("select", { title, options }, opts?.timeout),
      confirm: (title: string, message: string, opts?: { timeout?: number }) =>
        request("confirm", { title, message }, opts?.timeout),
      input: (title: string, placeholder?: string, opts?: { timeout?: number }) =>
        request("input", { title, placeholder }, opts?.timeout),
      editor: (title: string, prefill?: string) => request("editor", { title, prefill }),
      // fire-and-forget：panel 侧直接展示
      notify: (message: string, notifyType?: string) => {
        if (!this.onUiRequest) return;
        this.onUiRequest({ type: "extension_ui_request", id: "ui-" + this.uiSeq++, method: "notify", message, notifyType });
      },
      // 权限模式显示依赖这条：模式扩展用 statusKey="mode" 推当前权限模式，panel 画在状态栏
      setStatus: (statusKey: string, statusText?: string) => {
        if (!this.onUiRequest) return;
        this.onUiRequest({ type: "extension_ui_request", id: "ui-" + this.uiSeq++, method: "setStatus", statusKey, statusText });
      },
      // ── TUI 专属能力：扩展宿主没有终端，安全 no-op（对齐 rpc.md 的降级表）──
      onTerminalInput: () => () => {},
      setWorkingMessage: () => {},
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      setWidget: () => {},
      setFooter: () => {},
      setHeader: () => {},
      setTitle: () => {},
      custom: async () => undefined,
      pasteToEditor: () => {},
      setEditorText: () => {},
      getEditorText: () => "",
      addAutocompleteProvider: () => {},
      setEditorComponent: () => {},
      setToolsExpanded: () => false,
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: async () => ({ success: false, error: "not supported in vscode extension" }),
    };
  }

  /** 发送用户消息；agent 工作中时 steer=true 会排队插话；images 为 base64 图片列表。
   *  Promise 在「pi 验收/排队/拒收」时交付（对齐 RPC 响应时序），不等整轮跑完 */
  prompt(
    text: string,
    steer = false,
    images?: { data: string; mimeType: string }[]
  ): Promise<any> {
    // 诊断锚点（2026-10-19）：见 steer() 处注释——凡经这里发送必留痕
    this.onDebug?.("[send] prompt" + (steer ? " (steer)" : "") + " len=" + String(text).length);
    return this.ready().then(
      () =>
        new Promise<any>((resolve, reject) => {
          // preflight ok=false 不再当场 reject 通用文案：pi 的 prompt() 在 preflight 失败时
          // 先调 preflightResult(false) 再 throw 真实原因（压缩中/已在运行/无模型/无 key……
          // agent-session.js prompt() 的 catch 结构），让 rejection 把真错误带上来。
          // 事故教训：通用「pi 拒绝了该消息（preflight rejected）」把「压缩进行中」盖掉，
          // 用户无法判断会话状态（2026-09-15）。ok=true 仍验收即回（RPC 时序契约不变）
          let preflightOk: boolean | null = null;
          const opts: any = {
            preflightResult: (ok: boolean) => {
              preflightOk = ok;
              if (ok) resolve(undefined);
            },
          };
          if (steer) opts.streamingBehavior = "steer";
          // ImageContent 形状与 panel 上送的一致（{type:"image", data, mimeType}），零转换
          if (images && images.length) {
            opts.images = images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType }));
          }
          // 验收后的失败走事件流（rpc.md 契约）；resolve 兜底只在 preflight 回调从未触发时
          // 生效（现版 pi 源码不可达；若 ok=false 且 promise 反常 resolve，宁挂起不伪造成功）
          this.session.prompt(text, opts).then(
            () => { if (preflightOk === null) resolve(undefined); },
            (err: unknown) => reject(err instanceof Error ? err : new Error(String(err)))
          );
        })
    );
  }

  abort(): Promise<any> {
    return this.ready().then(() => this.session.abort()).then(() => ({}));
  }

  /** 快照化：把活对象深拷贝成纯数据，和 RPC 时代「JSONL 序列化产物」同构，
   *  防止 panel/webview 持有 pi 内部活引用造成渲染与真实状态纠缠 */
  private static snapshot<T>(v: T): T {
    return JSON.parse(JSON.stringify(v));
  }

  /** 工单24：同步消息快照。session.messages 只含已完成消息（在途 assistant 在 message_end
   *  才入 state，探针 probe-inflight.mjs 实测）——与 piCore 的在途消息深拷贝在**同一个同步块**
   *  里取，两者合起来才是完整真相（不重不漏）。getMessages 的 async 版本仍供他处使用 */
  messagesSync(): any[] {
    return PiClient.snapshot(this.session?.messages ?? []);
  }

  getMessages(): Promise<GetMessagesResult> {
    return this.ready().then(() => ({ messages: PiClient.snapshot(this.session.messages) }));
  }

  /** 工单44 刀B：本会话最近一次压缩的边界（`firstKeptEntryId`）。
   *
   *  数据源是 pi 已经装进内存的 session entries（`SessionManager.getEntries()`：
   *  switchSession 时整份 jsonl 已解析过），所以这里**不读盘、零 IO**——只是把「压缩点在哪」
   *  这个事实从 pi 的账本里取出来。webview 侧需要的「压缩前历史」正文另由
   *  domain/jsonlPrefix.ts 按需流式补齐（那段不在 pi 的内存投影里，只可能在文件里）。
   *
   *  没有压缩 / 会话未就绪 → null（调用方据此不做任何事）。 */
  lastCompaction(): { firstKeptEntryId: string; timestamp?: string } | null {
    try {
      const sm: any = (this.session as any)?.sessionManager;
      const entries: any[] = sm?.getEntries?.() ?? [];
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (e && e.type === "compaction" && typeof e.firstKeptEntryId === "string") {
          return e.timestamp ? { firstKeptEntryId: e.firstKeptEntryId, timestamp: e.timestamp } : { firstKeptEntryId: e.firstKeptEntryId };
        }
      }
    } catch {
      /* 未就绪/版本差异：当作没有压缩，功能静默退化（不挡主链路） */
    }
    return null;
  }

  /** 同步真读拼成 RPC get_state 的形状（字段含义见 protocol.ts GetStateResult） */
  getState(): Promise<GetStateResult> {
    return this.ready().then(() => {
      const s = this.session;
      return {
        isStreaming: s.isStreaming,
        isCompacting: s.isCompacting,
        sessionFile: s.sessionFile ?? undefined,
        sessionId: s.sessionId,
        sessionName: s.sessionName ?? undefined,
        model: s.model ? { id: s.model.id, name: s.model.name, provider: s.model.provider } : null,
        thinkingLevel: s.thinkingLevel,
        steeringMode: s.steeringMode,
        followUpMode: s.followUpMode,
        autoCompactionEnabled: s.autoCompactionEnabled,
        messageCount: s.messages.length,
        pendingMessageCount: s.pendingMessageCount,
      };
    });
  }

  getSessionStats(): Promise<GetSessionStatsResult> {
    return this.ready().then(() => PiClient.snapshot(this.session.getSessionStats()));
  }

  /** 当前模型的**生效价目**（pi 的 model.cost：目录价 + 用户在 pi 配置里的覆盖，
   *  USD / 百万 token；长上下文档位 tiers 不展开，弹层只作「pi 此时按多少钱在算」的展示）。
   *  2026-11-05 用户：「不应该只是改一个 ds，启动插件后可以自动查一次」——这是那次自检的数据源。 */
  getModelPricing(): Promise<{
    provider: string;
    id: string;
    name: string;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  } | null> {
    return this.ready().then(() => {
      const m: any = this.session.model;
      if (!m) return null;
      const c = m.cost || {};
      return {
        provider: String(m.provider ?? ""),
        id: String(m.id ?? ""),
        name: String(m.name ?? m.id ?? ""),
        input: Number(c.input) || 0,
        output: Number(c.output) || 0,
        cacheRead: Number(c.cacheRead) || 0,
        cacheWrite: Number(c.cacheWrite) || 0,
      };
    });
  }

  /** 会话累计用量 + 分项成本（2026-11-05，用户口径「pi 算的，壳只搬」）。
   *  tokens/costTotal 直接取 pi 的 getSessionStats()（它遍历**全部 session entries**：
   *  message / usage / compaction / branch_summary / toolResult 五类，压缩后也不丢）。
   *  costSplit 用**同一批 entries、同一个 usage.cost** 逐条累加——pi 只把 total 汇进 stats，
   *  分项它自己算好了但没暴露，这里按它自己的结果相加，不做任何定价/归一。
   *  两此遍历口径必须与 pi 的 getSessionStats 逐行对齐（见 dist/core/agent-session.js）。 */
  getUsageDetail(): Promise<{
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
    costTotal: number;
    costSplit: { input: number; output: number; cacheRead: number; cacheWrite: number };
    /** 本会话实际产生过用量的模型 id（去重、按出现顺序）。弹层价目行靠它反推单价——
     *  不能用 session.model（当前模型）：换过模型的会话两者会不一致，标签就撒谎了 */
    models: string[];
    /** 按「模型 × 整点」聚合的用量桶（2026-11-17 分时段估算）：厂商按时段计价，
     *  要算对钱就必须把 token 按时段拆开。整点对齐 = 厂商时段边界都对得上（09:00/18:00），
     *  只多出“每小时一条”的数组，心跳每秒算一次也不心疼。 */
    buckets: { model: string; hourStart: number; input: number; cacheRead: number; cacheWrite: number; output: number }[];
  }> {
    return this.ready().then(() => {
      const split = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      const models: string[] = [];
      const buckets = new Map<string, { model: string; hourStart: number; input: number; cacheRead: number; cacheWrite: number; output: number }>();
      const currentModel = (): string => {
        const m: any = this.session.model;
        return typeof m?.id === "string" ? m.id : "";
      };
      const hourOf = (e: any, msg: any): number => {
        const t = Date.parse(String(e?.timestamp ?? "")) || Number(msg?.timestamp) || 0;
        return Math.floor(t / 3600000) * 3600000;
      };
      const addBucket = (e: any, msg: any, u: any): void => {
        if (!u) return;
        const model = (typeof msg?.model === "string" && msg.model) || currentModel();
        if (!model) return;
        const hourStart = hourOf(e, msg);
        if (!hourStart) return;
        const key = model + "@" + hourStart;
        let b = buckets.get(key);
        if (!b) {
          b = { model, hourStart, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
          buckets.set(key, b);
        }
        b.input += Number(u.input) || 0;
        b.cacheRead += Number(u.cacheRead) || 0;
        b.cacheWrite += Number(u.cacheWrite) || 0;
        b.output += Number(u.output) || 0;
      };
      const addModel = (v: unknown): void => {
        const id = typeof v === "string" ? v : (v as any)?.id;
        if (typeof id === "string" && id && !models.includes(id)) models.push(id);
      };
      const add = (u: any): void => {
        if (!u) return;
        const c = u.cost || {};
        split.input += Number(c.input) || 0;
        split.output += Number(c.output) || 0;
        split.cacheRead += Number(c.cacheRead) || 0;
        split.cacheWrite += Number(c.cacheWrite) || 0;
      };
      const sm: any = this.session.sessionManager;
      const entries: any[] = typeof sm?.getEntries === "function" ? sm.getEntries() : [];
      for (const e of entries) {
        if (!e) continue;
        if (e.type === "usage") { add(e.usage); addModel(e.model ?? e.usage?.model); }
        else if ((e.type === "branch_summary" || e.type === "compaction") && e.usage) add(e.usage);
        if (e.type !== "message") continue;
        const msg = e.message;
        if (msg && (msg.role === "assistant" || msg.role === "toolResult")) add(msg.usage);
        if (msg && msg.usage) addModel(msg.model);
        // 只有真正发过模型的请求才进桶（assistant）：toolResult 没有 usage，压缩/摘要条目
        // 没有 timestamp 精度和模型归属，进桶只会造不出账
        if (msg && msg.role === "assistant") addBucket(e, msg, msg.usage);
      }
      const st: any = this.session.getSessionStats();
      return {
        tokens: {
          input: Number(st?.tokens?.input) || 0,
          output: Number(st?.tokens?.output) || 0,
          cacheRead: Number(st?.tokens?.cacheRead) || 0,
          cacheWrite: Number(st?.tokens?.cacheWrite) || 0,
          total: Number(st?.tokens?.total) || 0,
        },
        costTotal: Number(st?.cost) || 0,
        costSplit: split,
        models,
        buckets: [...buckets.values()],
      };
    });
  }

  /** 上下文压缩设置真值（2026-11-05 上下文用量弹层）：pi 的自动压缩判据是
   *  `contextTokens > contextWindow - reserveTokens`（compaction.js:173），触发点要展示给
   *  用户就必须读得到 reserveTokens —— settingsManager 有原生 getter，直接取。
   *  model 参数走 session.model：pi 允许 per-model 覆写（settings.json 的
   *  compaction.modelOverrides），不传模型会读到错了那一层。 */
  getCompactionInfo(): Promise<{ enabled: boolean; reserveTokens: number; keepRecentTokens: number }> {
    return this.ready().then(() => {
      const sm = this.session.settingsManager;
      const s = sm.getCompactionSettings(this.session.model ?? undefined);
      return { enabled: s.enabled, reserveTokens: s.reserveTokens, keepRecentTokens: s.keepRecentTokens };
    });
  }

  /** 写压缩阈值 —— **只对本会话生效，绝不碰全局配置**（2026-11-05 用户明确否决：
   *  「还会影响其他会话？那可不行」）。
   *
   *  为什么 applyOverrides 就够：pi 的 SettingsManager 是**每 PiClient 一份**
   *  （createAgentSessionServices 里 `SettingsManager.create(cwd, agentDir)`），
   *  applyOverrides 只改这个实例内存里的 settings（settings-manager.js:389），
   *  别的页签/别的 PiClient/TUI 进程读的是各自的实例或磁盘文件，完全看不见 → 天然隔离。
   *  代价：不落盘，插件重启/换会话后由 piCore 用插件自己的记忆（piChat.compactReserveByWs2）
   *  回灌，见 piCore.applyReserveMemory。
   *
   *  顺手写 modelOverrides 的当前模型键：pi 的优先级是 modelOverride > 普通设置
   *  （settings-manager.js:665），用户若在 settings.json 里写过 per-model 的 reserveTokens，
   *  不覆盖这一层就会被它压回去，滑块看起来「点了没反应」。
   */
  setCompactionReserve(n: number): Promise<{ enabled: boolean; reserveTokens: number; keepRecentTokens: number }> {
    return this.ready().then(() => {
      const sm = this.session.settingsManager;
      const v = Math.max(0, Math.round(n));
      const model = this.session.model;
      const modelKey = model ? `${model.provider}/${model.id}` : null;
      sm.applyOverrides({
        compaction: {
          reserveTokens: v,
          ...(modelKey ? { modelOverrides: { [modelKey]: { reserveTokens: v } } } : {}),
        },
      });
      const s = sm.getCompactionSettings(this.session.model ?? undefined);
      return { enabled: s.enabled, reserveTokens: s.reserveTokens, keepRecentTokens: s.keepRecentTokens };
    });
  }

  getAvailableModels(): Promise<any> {
    return this.ready().then(async () => {
      const models = await this.session.modelRuntime.getAvailable();
      return { models: PiClient.snapshot(models) };
    });
  }

  setModel(provider: string, modelId: string): Promise<any> {
    return this.ready().then(async () => {
      const m = this.session.modelRuntime.getModel(provider, modelId);
      if (!m) throw new Error("Model not found: " + provider + "/" + modelId);
      await this.session.setModel(m);
      return { model: PiClient.snapshot(m) };
    });
  }

  getAvailableThinkingLevels(): Promise<any> {
    return this.ready().then(() => ({ levels: this.session.getAvailableThinkingLevels() }));
  }

  setThinkingLevel(level: string): Promise<any> {
    return this.ready().then(() => {
      this.session.setThinkingLevel(level);
      return {};
    });
  }

  newSession(): Promise<any> {
    return this.ready().then(async () => {
      const r = await this.runtime.newSession();
      this.afterSessionSwap();
      return { cancelled: !!r?.cancelled };
    });
  }

  /** 加载指定的历史会话文件（*.jsonl）；已在目标上则跳过（避免无谓的会话替换重载）。
   *  【坑】「已在目标上」只能比当前挂载（session.sessionFile，与 getState 同源），绝不能
   *  比 boot 的 startOpts.openPath——页签中途切走过别的会话后，openPath 早已不是当前
   *  会话，拿它短路 = 「切回 boot 会话永远无效却报成功」（2026-10-20 实测：列表点击提示
   *  「已恢复会话」、内容页头全是旧会话）。路径比对做归一（Windows 大小写/斜杠） */
  switchSession(sessionPath: string): Promise<any> {
    const norm = (p?: string) => (p ? p.replace(/[\\/]+/g, "/").toLowerCase() : "");
    return this.ready().then(async () => {
      if (norm(sessionPath) && norm(this.session?.sessionFile) === norm(sessionPath)) {
        return { cancelled: false };
      }
      const r = await this.runtime.switchSession(sessionPath);
      this.afterSessionSwap();
      return { cancelled: !!r?.cancelled };
    });
  }

  /** 设置当前会话的显示名称 */
  setSessionName(name: string): Promise<any> {
    return this.ready().then(() => {
      this.session.setSessionName(name);
      return {};
    });
  }

  /** 手动压缩上下文。SDK 返回 CompactionResult 本体；panel 读 r.result.tokensBefore，
   *  包一层 .result 保持 RPC 响应形状 */
  compact(customInstructions?: string): Promise<any> {
    return this.ready().then(async () => {
      const r = await this.session.compact(customInstructions);
      return { result: PiClient.snapshot(r) };
    });
  }

  setAutoCompaction(enabled: boolean): Promise<any> {
    return this.ready().then(() => {
      this.session.setAutoCompactionEnabled(enabled);
      return {};
    });
  }

  setAutoRetry(enabled: boolean): Promise<any> {
    return this.ready().then(() => {
      this.session.setAutoRetryEnabled(enabled);
      return {};
    });
  }

  /** 取消进行中的自动重试 */
  abortRetry(): Promise<any> {
    return this.ready().then(() => {
      this.session.abortRetry();
      return {};
    });
  }

  /** 移除排队中的 steer/follow_up 消息并返回其内容 */
  clearQueue(): Promise<any> {
    return this.ready().then(() => PiClient.snapshot(this.session.clearQueue()));
  }

  /** 直入 pi 队列（工单十六：取回后保留集重排队）。session.steer 对 idle 只入队不下跑
   *  （agent.steer = steeringQueue.enqueue，下一轮 run 消费），不会开出第二个 run；
   *  busy 时即插队，送达时序由 pi 队列结构保证（steering 先于 followUp，各队列内部保序） */
  steer(text: string): Promise<any> {
    // 诊断锚点（2026-10-19）：send 侧留痕——会话文件里出现过「插件日志零痕迹」的 user 条目
    //（07:58:32 那条挂错分支的重发），事后分不清是不是从 piClient 这层进的。以后凡经
    // prompt/steer 发送必留一行，哪条路进的 pi 自己招供
    this.onDebug?.("[send] steer len=" + String(text).length);
    return this.ready().then(() => this.session.steer(text)).then(() => ({}));
  }

  /** 同上，followUp 归属（工单十六：取回重排队按原类型） */
  followUp(text: string): Promise<any> {
    return this.ready().then(() => this.session.followUp(text)).then(() => ({}));
  }

  /** 只读快照：当前 pi 队列内容（工单十六：取回收口对账用，同步真读非事件猜测） */
  getQueuedMessages(): Promise<{ steering: string[]; followUp: string[] }> {
    return this.ready().then(() => ({
      steering: [...this.session.getSteeringMessages()].map(String),
      followUp: [...this.session.getFollowUpMessages()].map(String),
    }));
  }

  /** 导出会话为 HTML */
  exportHtml(outputPath?: string): Promise<any> {
    return this.ready().then(async () => {
      const path = await this.session.exportToHtml(outputPath || undefined);
      return { path };
    });
  }

  /** 获取可分叉的历史用户消息列表 */
  getForkMessages(): Promise<any> {
    return this.ready().then(() => ({ messages: PiClient.snapshot(this.session.getUserMessagesForForking()) }));
  }

  /** 从某条历史用户消息分叉 */
  fork(entryId: string): Promise<any> {
    return this.ready().then(async () => {
      const r = await this.runtime.fork(entryId);
      this.afterSessionSwap();
      return { cancelled: !!r?.cancelled, text: r?.selectedText ?? "" };
    });
  }

  /** 把当前会话复制为新会话。照 RPC 模式源码实现：leaf 处 position:"at" 分叉 */
  clone(): Promise<any> {
    return this.ready().then(async () => {
      const leafId = this.session.sessionManager.getLeafId();
      if (!leafId) throw new Error("Cannot clone session: no current entry selected");
      const r = await this.runtime.fork(leafId, { position: "at" });
      this.afterSessionSwap();
      return { cancelled: !!r?.cancelled };
    });
  }

  /** 直接执行 shell 命令，输出进入对话上下文 */
  bash(command: string): Promise<any> {
    return this.ready().then(async () => {
      const r = await this.session.executeBash(command);
      return PiClient.snapshot({
        output: r.output,
        exitCode: r.exitCode,
        cancelled: !!r.cancelled,
        truncated: !!r.truncated,
        fullOutputPath: r.fullOutputPath ?? null,
      });
    });
  }

  /** 获取可用的 /命令（扩展命令、技能、提示模板）。
   *  拼装顺序与 RPC 模式源码一致（extension → prompt → skill），字段形状照抄 */
  getCommands(): Promise<any> {
    return this.ready().then(() => {
      const s = this.session;
      const commands: any[] = [];
      for (const c of s.extensionRunner.getRegisteredCommands()) {
        commands.push({ name: c.invocationName, description: c.description, source: "extension", sourceInfo: c.sourceInfo });
      }
      for (const t of s.promptTemplates) {
        commands.push({ name: t.name, description: t.description, source: "prompt", sourceInfo: t.sourceInfo });
      }
      for (const sk of s.resourceLoader.getSkills().skills) {
        commands.push({ name: "skill:" + sk.name, description: sk.description, source: "skill", sourceInfo: sk.sourceInfo });
      }
      return { commands };
    });
  }

  /** 插话（steer）送达方式：all=每次回复后全部送达；one-at-a-time=每次一条 */
  setSteeringMode(mode: "all" | "one-at-a-time"): Promise<any> {
    return this.ready().then(() => {
      this.session.setSteeringMode(mode);
      return {};
    });
  }

  /** 追问（follow_up）送达方式 */
  setFollowUpMode(mode: "all" | "one-at-a-time"): Promise<any> {
    return this.ready().then(() => {
      this.session.setFollowUpMode(mode);
      return {};
    });
  }

  dispose(): void {
    // 进程内直连没有子进程可杀——RPC 时代 Windows taskkill /T /F 的脏方案随之作废
    for (const [, p] of this.uiPending) {
      if (p.timer) clearTimeout(p.timer);
      p.resolve(p.method === "confirm" ? false : undefined);
    }
    this.uiPending.clear();
    this.unsubscribe?.();
    this.unsubscribe = null;
    const runtime = this.runtime;
    this.runtime = null;
    this.session = null;
    this.initPromise = null;
    if (runtime) void Promise.resolve(runtime.dispose()).catch(() => {});
  }
}
