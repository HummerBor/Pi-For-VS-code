/**
 * 子 agent 的「名字」规则（纯函数，无 pi 依赖 —— 可被单测直接 import）。
 *
 * 为什么单独成文件（2026-11-26 用户实报「子agent原来都有名字 现在为啥没了」）：
 * 旧实现是 `displayName = 调用方传的 name || 随机「职务 · 代号」`——
 * 调用方一旦传了任务名（`施工 · 工单45 返修4`），代号就被顶掉，同职务多单再也分不清。
 * 现在的契约（三条，别再改回去）：
 *   1. **代号永不由调用方决定**：`codeName` 一定来自 `职务 · 代号池`，
 *      调用方传的只当 `label`（任务名/补充说明），显示成 `施工 · 微澜 — 工单45 返修4`。
 *   2. 兼容老用法：调用方传的恰好是 `职务 · 代号池里的代号`（如「审阅者 · 微澜」）时，
 *      直接认它当 codeName，不另生成（否则一次派单会出现两个名字）。
 *   3. 判定代号用**代号池白名单**，不用正则猜长度——猜必错
 *      （「施工·测试窗隐身」看着像 `职务 · 名字`，其实是任务名）。
 */

/** 职务中文名（2026-11-02 用户拍板「职务 + 随机名字」）：pi 注册分类是英文的
 *  worker/planner/...，展示层要中文职务 —— 一层映射，不碰 pi 注册表。 */
export const DUTY_LABELS: Record<string, string> = {
	worker: "工程师",
	planner: "规划师",
	researcher: "研究员",
	reviewer: "审阅者",
	scout: "侦察兵",
};

/** 随机代号池（中文两字，有画面感、不易混）：同职务多单并行时靠它区分。
 *  只在本单派发时取一次并写进 run/会话名——重载/重放读的是已落盘的值，不会耍名字。 */
export const CODENAMES = [
	"云雀", "青松", "白鹭", "墨竹", "赤狸", "星野", "寒山", "听雨", "望月", "微澜",
	"长风", "初雪", "孤舟", "远山", "流萤", "惊蛰", "空谷", "青岚", "栖梧", "拾光",
];

/** 父给的名字清洗（v24）：单行、去控制字符、截 40 字。 */
export function cleanDisplayName(raw: unknown): string {
	const flat = String(raw ?? "").replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
	return Array.from(flat).slice(0, 40).join("");
}

export interface RunNames {
	/** 「职务 · 代号」，永不为空。台账 `agent` / 会话 `--name` / 浮窗行都用它 */
	codeName: string;
	/** 调用方给的名字（任务名之类），可为空。只作补充显示，不替代 codeName */
	label: string;
	/** 一句话行头：有 label 时是 `codeName — label`，否则就是 codeName */
	display: string;
}

/** 代号是否来自代号池（白名单判定，不猜长度）。`审阅者 · 微澜` → true */
function pickCodeFromPreferred(preferred: string): string | null {
	const parts = preferred.split("·");
	if (parts.length !== 2) return null;
	const tail = parts[1].trim();
	return CODENAMES.includes(tail) ? preferred : null;
}

/**
 * 决定一单的名字。rules 见文件头。
 * @param agentName 注册的 agent 名（worker/…；未注册时调用方自取的名字本身当职务）
 * @param preferredName 调用方传的 `name` 参数（可空）
 * @param rand 可注入（测试用），默认 Math.random
 */
export function resolveRunNames(
	agentName: string,
	preferredName?: unknown,
	rand: () => number = Math.random,
): RunNames {
	const preferred = cleanDisplayName(preferredName);
	const asCode = preferred ? pickCodeFromPreferred(preferred) : null;
	if (asCode) return { codeName: asCode, label: "", display: asCode };

	const duty = DUTY_LABELS[agentName] ?? agentName;
	const code = CODENAMES[Math.floor(rand() * CODENAMES.length)] ?? CODENAMES[0];
	const codeName = `${duty} · ${code}`;
	return {
		codeName,
		label: preferred,
		display: preferred ? `${codeName} — ${preferred}` : codeName,
	};
}
