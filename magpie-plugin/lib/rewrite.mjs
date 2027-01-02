// 纯 JS 系统提示词改写与路由辅助（无 node:* 依赖，同时供 Bun hooks.js 与 moejs middleware.js 复用）。
export const MODES = ["strict", "replace", "append", "off"];
export const SEP = "\n\n";
export const PENDING_KEY = "__agent_purge_pending__";

// 与仓库 lib/rewrite.mjs 保持同步（由 test/magpie/hooks.test.mjs 校验一致性）
export function stripPiDocs(text) {
	let out = String(text ?? "");
	const joinCut = (start, end) => {
		const before = out.slice(0, start).replace(/[\r\n]+$/, "");
		const after = out.slice(end).replace(/^[\r\n]+/, "");
		return before && after ? `${before}\n\n${after}` : (before || after);
	};
	const docsPrefix = "Pi documentation (read only when the user asks about ";
	const tagAt = (() => {
		const lf = out.indexOf("<docs>\n" + docsPrefix);
		return lf !== -1 ? lf : out.indexOf("<docs>\r\n" + docsPrefix);
	})();
	if (tagAt !== -1) {
		const tagEnd = out.indexOf("</docs>", tagAt + 6);
		if (tagEnd !== -1) {
			let end = tagEnd + 7;
			if (out[end] === "\r") end += 1;
			if (out[end] === "\n") end += 1;
			out = joinCut(tagAt, end);
		}
	}
	const bareAt = out.indexOf(docsPrefix);
	if (bareAt !== -1) {
		for (const endMarker of ["following related cross-references.", "(e.g., tui.md for TUI API details)"]) {
			const endAt = out.indexOf(endMarker, bareAt + docsPrefix.length);
			if (endAt !== -1) {
				const nl = out.indexOf("\n", endAt + endMarker.length);
				out = joinCut(bareAt, nl === -1 ? out.length : nl + 1);
				break;
			}
		}
	}
	return out;
}

const SELF = /^\s*(?:You are|You're|你是|您是|我(?:是|现在扮演|就是))/i;
const NAMED =
	/(Claude|ChatGPT|GPT-?[45]|Gemini|Codex|Copilot|DeepSeek|Qwen|Kimi|GLM|Cursor|Windsurf|OpenCode|ZCode|CodeBuddy|Hermes|Grok|Antigravity|AI (?:assistant|model)|coding (?:assistant|agent)|语言模型|助手)/i;

// replace 的近似剔除：只删「一行里同时有自称 + 点名模型/厂商」的行，并剥掉 Pi 内置文档块。
export function stripIdentity(text) {
	return stripPiDocs(text)
		.split(/\r?\n/)
		.filter((line) => !(SELF.test(line) && NAMED.test(line)))
		.join("\n")
		.trim();
}

const DESKTOP_ALIAS_PATTERNS = [
	/^anthropic\/magpie-\d{10}$/i,
	/^mythos-magpie-\d{10}$/i,
	/^claude-magpie-\d{10}$/i,
	/^magpie-\d{10}\.anthropic\./i,
];

export function isGroupOrAliasModel(model) {
	const s = String(model ?? "").trim();
	if (!s) return false;
	if (/^(?:group|auto)\//i.test(s)) return true;
	return DESKTOP_ALIAS_PATTERNS.some((re) => re.test(s));
}

export function pickModel(body, ctx) {
	for (const candidate of [body?.model, ctx?.model]) {
		if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
	}
	return "";
}

/** 经由另一台 magpie 转发时 ctx.agent 是 "magpie"，优先取上游真实调用方 ctx.caller.agent。 */
export function resolveEffectiveAgent(ctx) {
	const direct = typeof ctx?.agent === "string" ? ctx.agent.trim() : "";
	const caller = typeof ctx?.caller?.agent === "string" ? ctx.caller.agent.trim() : "";
	if (direct && direct !== "magpie") return direct;
	return caller || direct;
}

export function matchModelRule(rules, modelName) {
	if (!modelName || !Array.isArray(rules)) return null;
	const candidates = Array.isArray(modelName) ? modelName : [modelName];
	for (const rule of rules) {
		if (!rule || typeof rule.match !== "string" || !rule.match.trim()) continue;
		try {
			const pattern = new RegExp(rule.match, "i");
			if (candidates.some((candidate) => pattern.test(candidate))) return rule;
		} catch {
			/* ignore invalid regex rule */
		}
	}
	return null;
}

const textOf = (content) => {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("");
	return "";
};

function setMessageText(msg, text) {
	const cur = msg.content;
	if (Array.isArray(cur)) {
		const blocks = cur.filter((b) => b && typeof b === "object");
		if (!blocks.length) {
			msg.content = text;
			return;
		}
		let placed = false;
		const out = [];
		for (const b of blocks) {
			if (!placed && typeof b.text === "string") {
				out.push({ ...b, text });
				placed = true;
			} else if (typeof b.text === "string") {
				out.push({ ...b, text: "" });
			} else {
				out.push({ ...b });
			}
		}
		msg.content = placed ? out : [{ type: "text", text }, ...out];
		return;
	}
	msg.content = text;
}

// Claude Code 等客户端会把身份句放进 messages[].role="system"，部分端点把它合到顶层 system 后面。
function scrubInMessages(body, mode, roles, skipIndex = -1) {
	if (!Array.isArray(body.messages)) return;
	for (let i = 0; i < body.messages.length; i++) {
		if (i === skipIndex) continue;
		const m = body.messages[i];
		if (!m || typeof m !== "object" || !roles.includes(m.role)) continue;
		const cur = textOf(m.content);
		if (!cur.trim()) continue;
		if (mode === "strict") {
			setMessageText(m, "");
		} else if (mode === "replace") {
			const stripped = stripIdentity(cur);
			if (stripped !== cur.trim()) setMessageText(m, stripped);
		}
	}
}

function countCacheControls(body) {
	let count = body?.cache_control ? 1 : 0;
	if (Array.isArray(body?.system)) {
		for (const b of body.system) if (b?.cache_control) count++;
	}
	if (Array.isArray(body?.tools)) {
		for (const t of body.tools) if (t?.cache_control) count++;
	}
	if (Array.isArray(body?.messages)) {
		for (const m of body.messages) {
			if (Array.isArray(m?.content)) {
				for (const p of m.content) {
					if (p?.cache_control) count++;
					if (Array.isArray(p?.content)) {
						for (const sub of p.content) if (sub?.cache_control) count++;
					}
				}
			}
		}
	}
	return count;
}

// 四种 agent API 的 system 落点。块结构（含 cache_control）尽量原地保留：
// 拍平成字符串会让客户端自己的缓存断点失效，每一轮都重新计费。
function anthropicSystem(body, persona, mode) {
	const cur = body.system;
	const blocks =
		typeof cur === "string"
			? cur
				? [{ type: "text", text: cur }]
				: []
			: Array.isArray(cur)
				? cur.filter((b) => b && typeof b === "object").map((b) => ({ ...b }))
				: [];
	const firstCc = blocks.find((b) => b?.cache_control && typeof b.cache_control === "object")?.cache_control;
	scrubInMessages(body, mode, ["system"]);
	if (mode === "strict") {
		const block = { type: "text", text: persona };
		if (firstCc) block.cache_control = { ...firstCc };
		body.system = [block];
		return;
	}
	let droppedCc = null;
	const kept = [];
	for (const b of blocks) {
		if (mode === "replace" && typeof b.text === "string") {
			const next = stripIdentity(b.text);
			if (!next) {
				if (!droppedCc && b.cache_control && typeof b.cache_control === "object") droppedCc = b.cache_control;
				continue;
			}
			b.text = next;
		}
		kept.push(b);
	}
	const head = { type: "text", text: persona };
	if (droppedCc) {
		head.cache_control = { ...droppedCc };
	} else if (firstCc && persona.length >= 2048 && countCacheControls(body) < 4) {
		head.cache_control = { ...firstCc };
	}
	body.system = [head, ...kept];
}

function chatSystem(body, persona, mode) {
	if (!Array.isArray(body.messages)) body.messages = [];
	const msgs = body.messages;
	const i = msgs.findIndex((m) => m?.role === "system" || m?.role === "developer");
	if (mode === "strict") {
		const first = i >= 0 ? { ...msgs[i], content: persona } : { role: "system", content: persona };
		body.messages = msgs.filter((m) => m?.role !== "system" && m?.role !== "developer");
		body.messages.splice(i < 0 ? 0 : Math.min(i, body.messages.length), 0, first);
		return;
	}
	if (mode === "replace") scrubInMessages(body, "replace", ["system", "developer"], i);
	if (i < 0) {
		msgs.unshift({ role: "system", content: persona });
		return;
	}
	const m = msgs[i];
	const host = mode === "replace" ? stripIdentity(textOf(m.content)) : textOf(m.content);
	m.content = host ? persona + SEP + host : persona;
}

function responsesSystem(body, persona, mode) {
	const host = typeof body.instructions === "string" ? body.instructions : "";
	if (mode === "strict") {
		body.instructions = persona;
		return;
	}
	const keep = mode === "replace" ? stripIdentity(host) : host;
	body.instructions = keep ? persona + SEP + keep : persona;
}

function geminiSystem(body, persona, mode) {
	const key = body.systemInstruction ? "systemInstruction" : body.system_instruction ? "system_instruction" : "systemInstruction";
	const cur = body[key];
	const baseObj = cur && typeof cur === "object" && !Array.isArray(cur) ? cur : {};
	const parts =
		typeof cur === "string"
			? cur
				? [{ text: cur }]
				: []
			: Array.isArray(cur?.parts)
				? cur.parts.filter((p) => p && typeof p === "object").map((p) => ({ ...p }))
				: [];
	if (mode === "strict") {
		body[key] = { parts: [{ text: persona }] };
		return;
	}
	const kept = [];
	for (const p of parts) {
		if (mode === "replace" && typeof p.text === "string") {
			const next = stripIdentity(p.text);
			if (!next) continue;
			p.text = next;
		}
		kept.push(p);
	}
	body[key] = { ...baseObj, parts: [{ text: persona }, ...kept] };
}

export const REWRITE = {
	anthropic: anthropicSystem,
	chat: chatSystem,
	responses: responsesSystem,
	gemini: geminiSystem,
};

export const supported = (protocol) => Boolean(REWRITE[protocol]);

export function rewrite(body, protocol, persona, mode) {
	const fn = REWRITE[protocol];
	if (!fn || !MODES.includes(mode) || mode === "off" || !persona) return false;
	fn(body, persona, mode);
	return true;
}
