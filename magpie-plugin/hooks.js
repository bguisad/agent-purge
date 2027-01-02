// agent-purge × magpie —— 网关层人设注入。
//
// 这是 magpie 的异步 gateway request hook（Bun，每请求一次）。挂上之后，凡是经过 magpie
// 网关的 agent 请求（Claude Code、Codex、OpenCode、pi…），system 段都按 agent-purge 的
// 当前人设与模式改写。人设与模式直接读 agent-purge 的数据目录：在 agent-purge 里换人设，
// 下一个请求就换，不用重装插件（不用重启 magpie）。
//
// 路由组（group/*、auto/*、桌面别名）与多上游重试交由同目录 middleware.js 的 onProvider 落地，
// 确保每条上游候选都按实际 provider/model 精确命中对应人设规则。
//
// 模式与 agent-purge 一致：
//   off      不动请求
//   strict   整段 system 换成人设（最干净；工具说明也一起没了，harness 可能变笨）
//   append   人设挂在最前，宿主 system 原样保留
//   replace  人设挂在最前 + 宿主 system（及 messages 里的 system/developer）报名字的行删掉
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve as abs } from "node:path";
import {
	MODES,
	PENDING_KEY,
	REWRITE,
	isGroupOrAliasModel,
	matchModelRule,
	pickModel,
	resolveEffectiveAgent,
} from "./lib/rewrite.mjs";

function dataHome() {
	const env = process.env.AGENT_PURGE_HOME?.trim();
	if (!env) return join(homedir(), ".agent-purge");
	return isAbsolute(env) ? env : abs(env);
}

/** frontmatter 绝不能进 prompt（agent-purge 落盘时也是这么剥的） */
const stripFront = (raw) => String(raw).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();

// 每个请求只有有限预算，state.json 与人设文件均按 stat 指纹缓存（最多 32 份人设）。
const cache = new Map();
let stateCache = { file: "", key: "", state: null, valid: false };

const statKey = (st) => `${st.dev}:${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}`;

function readState(stateFile) {
	let sst = null;
	try {
		sst = statSync(stateFile);
	} catch {
		stateCache = { file: "", key: "", state: null, valid: false };
		return { bound: false, state: null };
	}
	const key = statKey(sst);
	if (stateCache.file === stateFile && stateCache.key === key) {
		return { bound: true, valid: stateCache.valid, state: stateCache.state };
	}
	try {
		const parsed = JSON.parse(readFileSync(stateFile, "utf8"));
		const valid = Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
		stateCache = { file: stateFile, key, state: valid ? parsed : null, valid };
		return { bound: true, valid, state: stateCache.state };
	} catch {
		stateCache = { file: stateFile, key, state: null, valid: false };
		return { bound: true, valid: false, state: null };
	}
}

function modelRulesAllowed(opt, agent) {
	if (Array.isArray(opt.modelPersonasAgents) && opt.modelPersonasAgents.length > 0 && !opt.modelPersonasAgents.includes(agent)) {
		return false;
	}
	return Array.isArray(opt.modelPersonas) && opt.modelPersonas.length > 0;
}

function normalizeRule(rule) {
	if (!rule || typeof rule.match !== "string" || !rule.match.trim() || typeof rule.persona !== "string" || !rule.persona.trim()) {
		return null;
	}
	return {
		match: rule.match.trim(),
		persona: rule.persona.trim(),
		mode: MODES.includes(rule.mode) ? rule.mode : null,
	};
}

function resolveModelRule(opt, agent, modelName) {
	if (!modelName || !modelRulesAllowed(opt, agent)) return null;
	const hit = matchModelRule(
		opt.modelPersonas.filter((r) => normalizeRule(r)),
		modelName,
	);
	return hit ? normalizeRule(hit) : null;
}

const validId = (id) => typeof id === "string" && id.length <= 64 && /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(id) && !id.includes("..");

function current(personaId, inline = [], agent) {
	const home = dataHome();
	const st = readState(join(home, "state.json"));

	let mode = "off";
	let active = null;
	const bound = st.bound;
	if (st.bound) {
		if (!st.valid) return { blocked: true };
		const state = st.state;
		const override = state.overrides?.[agent];
		if (state.default?.mode === "off" || override?.mode === "off" || state.disabledHarnesses?.includes(agent)) {
			return { blocked: true };
		}
		active = override?.persona ?? state.persona;
		mode = override?.mode ?? state.default?.mode ?? "replace";
		if (!MODES.includes(mode)) return { blocked: true };
	}

	const id = personaId || active;
	if (!validId(id)) return { mode, text: "", bound };
	// 页面导入的人设存在 options 里：命中就不读盘
	const hit = inline.find((p) => p && typeof p === "object" && p.id === id && typeof p.text === "string" && p.text.trim());
	if (hit) return { mode, text: stripFront(hit.text), bound };
	// 没有 state.json 的独立插件只接受显式导入的人设，不借磁盘残留自动启用。
	if (!bound) return { mode: "off", text: "", bound };

	const file = join(home, "personas", `${id}.md`);
	let pst = null;
	try {
		pst = statSync(file);
	} catch {
		return { mode, text: "", bound };
	}

	const key = statKey(pst);
	const hitCache = cache.get(file);
	if (hitCache && hitCache.key === key) {
		cache.delete(file);
		cache.set(file, hitCache);
		return { mode, text: hitCache.text, bound };
	}
	const text = stripFront(readFileSync(file, "utf8"));
	cache.delete(file);
	cache.set(file, { key, text });
	if (cache.size > 32) cache.delete(cache.keys().next().value);
	return { mode, text, bound };
}

// 只回滚这个 hook 确切产出的完整请求；不根据人设片段或用户字面标签猜测来源。
const originals = new Map();
function restoreOwn(body, scope) {
	const key = scope + JSON.stringify(body), before = originals.get(key);
	if (!before) return false;
	try {
		const original = JSON.parse(before);
		for (const name of Object.keys(body)) delete body[name];
		Object.assign(body, original);
		return true;
	} catch {
		return false;
	}
}
function remember(before, body, scope) {
	const serialized = JSON.stringify(body);
	if (before === serialized || before.length + serialized.length > 2 * 1024 * 1024) return;
	const after = scope + serialized;
	if (originals.has(after) && originals.get(after) !== before) originals.set(after, null);
	else originals.set(after, before);
	while (originals.size > 64) originals.delete(originals.keys().next().value);
}

function buildPending(opt, inline, agent, protocol, baseCfg) {
	const rules = [];
	const optMode = MODES.includes(opt.mode) ? opt.mode : null;
	for (const raw of opt.modelPersonas) {
		const rule = normalizeRule(raw);
		if (!rule) continue;
		if (rule.persona === "__off__" || rule.mode === "off") {
			rules.push({ match: rule.match, off: true });
			continue;
		}
		const rcfg = current(rule.persona, inline, agent);
		const rmode = rule.mode || optMode || rcfg.mode;
		if (rcfg.blocked || rmode === "off" || !rcfg.text) {
			rules.push({ match: rule.match, off: true });
			continue;
		}
		rules.push({ match: rule.match, text: rcfg.text, mode: rmode });
	}
	if (!rules.length) return null;
	const baseMode = optMode || baseCfg.mode;
	const fallback = !baseCfg.blocked && baseMode !== "off" && baseCfg.text ? { text: baseCfg.text, mode: baseMode } : null;
	return { protocol, rules, fallback };
}

/** magpie 每请求调一次：返回对象 = 用改过的请求，返回 undefined = 原样放行。 */
export async function onRequest(body, ctx) {
	try {
		if (!body || typeof body !== "object" || Array.isArray(body)) return;
		const agent = resolveEffectiveAgent(ctx);
		const ctxModel = typeof ctx?.model === "string" ? ctx.model.trim() : "";
		const scope = `${ctx?.protocol ?? ""}:${agent}:${ctxModel}:`;
		const restored = restoreOwn(body, scope);
		const opt = ctx?.options && typeof ctx.options === "object" ? ctx.options : {};
		const inline = Array.isArray(opt.inlinePersonas) ? opt.inlinePersonas : [];
		const explicitPersona = typeof opt.persona === "string" && opt.persona.length > 0 ? opt.persona : null;
		const modelName = explicitPersona ? "" : pickModel(body, ctx);
		const modelRule = explicitPersona ? null : resolveModelRule(opt, agent, modelName);

		if (opt.mode === "off" || modelRule?.persona === "__off__" || modelRule?.mode === "off") {
			ctx?.report?.("skipped", 0);
			return restored ? body : undefined;
		}
		const disabledAgents = Array.isArray(opt.disabledAgents) ? opt.disabledAgents : [];
		if (disabledAgents.includes(agent)) {
			ctx?.report?.("skipped", 0);
			return restored ? body : undefined;
		}
		const agents = Array.isArray(opt.agents) ? opt.agents : [];
		if (agents.length && !agents.includes(agent)) {
			ctx?.report?.("skipped", 0);
			return restored ? body : undefined;
		}
		const rewriteFn = REWRITE[ctx?.protocol];
		if (!rewriteFn) {
			ctx?.report?.("unavailable", 0);
			return restored ? body : undefined;
		}

		// 路由组 / 桌面别名且未直接命中组名规则时，把候选规则交给 middleware.js 的 onProvider 落地。
		if (!explicitPersona && !modelRule && isGroupOrAliasModel(modelName) && modelRulesAllowed(opt, agent)) {
			const baseCfg = current(null, inline, agent);
			if (baseCfg.blocked) {
				ctx?.report?.("skipped", 0);
				return restored ? body : undefined;
			}
			const pending = buildPending(opt, inline, agent, ctx.protocol, baseCfg);
			if (pending) {
				body[PENDING_KEY] = pending;
				const sampleLen = pending.fallback?.text?.length ?? pending.rules.find((r) => r.text)?.text?.length ?? 0;
				ctx?.report?.("ready", sampleLen);
				return body;
			}
		}

		const cfg = current(explicitPersona ?? modelRule?.persona, inline, agent);
		const mode = modelRule?.mode || (MODES.includes(opt.mode) ? opt.mode : cfg.mode);
		if (cfg.blocked || mode === "off" || !cfg.text) {
			ctx?.report?.("skipped", 0);
			return restored ? body : undefined;
		}
		const before = JSON.stringify(body);
		rewriteFn(body, cfg.text, mode);
		remember(before, body, scope);
		ctx?.report?.("ready", cfg.text.length);
		return body;
	} catch {
		// fail-open：改不动就原样放行，别把 agent 的请求弄挂
		try {
			ctx?.report?.("invalid", 0);
		} catch {
			/* report 本身失败也不能影响放行 */
		}
	}
}
