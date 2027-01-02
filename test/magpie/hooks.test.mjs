// 自测：四种 agent API × 四种模式，直接喂假的请求体，不依赖 magpie。
//   node test/magpie/hooks.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "agent-purge-hook-"));
const { isolate } = await import("../isolate.mjs");
isolate(home);
process.env.AGENT_PURGE_HOME = home;
process.once("exit", () => rmSync(home, { recursive: true, force: true }));
mkdirSync(join(home, "personas"), { recursive: true });
writeFileSync(
	join(home, "personas", "canary.md"),
	["---", "name: Canary", "description: 自测用", "---", "Your name is Canary-9f3a. Be terse."].join("\n"),
);
writeFileSync(join(home, "state.json"), JSON.stringify({ v: 1, persona: "canary", default: { harness: "codex", mode: "strict" } }));

const { onRequest } = await import("../../magpie-plugin/hooks.js");

const PERSONA = "Your name is Canary-9f3a. Be terse.";
const HOST = "You are Claude, made by Anthropic.\nUse the Read tool before editing.";
const stripped = "Use the Read tool before editing.";

const ctx = (protocol, options = {}, agent = "claude") => ({ protocol, agent, options, report: () => {} });

const bodies = {
	anthropic: () => ({ system: HOST, messages: [{ role: "user", content: "hi" }] }),
	chat: () => ({ messages: [{ role: "system", content: HOST }, { role: "user", content: "hi" }] }),
	responses: () => ({ instructions: HOST, input: [{ role: "user", content: "hi" }] }),
	gemini: () => ({ systemInstruction: { parts: [{ text: HOST }] }, contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
};

// anthropic 的多个 text 块在 API 里是分开的，比对时用空行拼接
const systemOf = {
	anthropic: (b) => (Array.isArray(b.system) ? b.system.map((x) => x.text).join("\n\n") : b.system),
	chat: (b) => b.messages.find((m) => m.role === "system").content,
	responses: (b) => b.instructions,
	gemini: (b) => b.systemInstruction.parts.map((x) => x.text).join("\n\n"),
};

let n = 0;
const check = (label, got, want) => {
	assert.equal(got, want, `${label}\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`);
	n++;
};

for (const protocol of Object.keys(bodies)) {
	const sys = systemOf[protocol];

	// off：请求一个字节都不动
	const off = bodies[protocol]();
	const before = JSON.stringify(off);
	assert.equal(await onRequest(off, ctx(protocol, { mode: "off" })), undefined, `${protocol} off 应放行`);
	check(`${protocol} off 未改动`, JSON.stringify(off), before);

	// strict：整段换成人设（frontmatter 必须已经剥掉）
	const strict = bodies[protocol]();
	await onRequest(strict, ctx(protocol, { mode: "strict" }));
	check(`${protocol} strict`, sys(strict), PERSONA);

	// append：人设在前，宿主原样
	const append = bodies[protocol]();
	await onRequest(append, ctx(protocol, { mode: "append" }));
	check(`${protocol} append`, sys(append), `${PERSONA}\n\n${HOST}`);

	// replace：人设在前，宿主去掉报名字的那一行，其余留着
	const replace = bodies[protocol]();
	await onRequest(replace, ctx(protocol, { mode: "replace" }));
	check(`${protocol} replace`, sys(replace), `${PERSONA}\n\n${stripped}`);

	// 默认模式来自 state.json（strict），不给 options 也生效
	const dflt = bodies[protocol]();
	await onRequest(dflt, ctx(protocol));
	check(`${protocol} 默认取 state.mode`, sys(dflt), PERSONA);

	// agents 白名单之外的不动
	const other = bodies[protocol]();
	const otherBefore = JSON.stringify(other);
	assert.equal(await onRequest(other, ctx(protocol, { agents: ["codex"] }, "claude")), undefined);
	check(`${protocol} agents 白名单外放行`, JSON.stringify(other), otherBefore);

	// disabledAgents 排除名单内的放行
	const excluded = bodies[protocol]();
	const excludedBefore = JSON.stringify(excluded);
	assert.equal(await onRequest(excluded, ctx(protocol, { disabledAgents: ["claude"] }, "claude")), undefined);
	check(`${protocol} disabledAgents 排除生效`, JSON.stringify(excluded), excludedBefore);

	// disabledAgents 排除名单外的正常改写
	const notExcluded = bodies[protocol]();
	await onRequest(notExcluded, ctx(protocol, { disabledAgents: ["codex"], mode: "strict" }, "claude"));
	check(`${protocol} disabledAgents 排除名单外正常改写`, sys(notExcluded), PERSONA);
}

// 页面导入的人设（options.inlinePersonas）：正文里自带的 frontmatter 也要剥掉
const inlined = (extra = {}) =>
	ctx("anthropic", {
		mode: "strict",
		persona: "mine",
		inlinePersonas: [{ id: "mine", name: "Mine", text: "---\nname: Ignored\n---\nSay only OK." }],
		...extra,
	});
const inMemory = bodies.anthropic();
await onRequest(inMemory, inlined());
check("导入人设 strict", systemOf.anthropic(inMemory), "Say only OK.");

// 和磁盘上的同 id 人设并存时，导入的那份优先
writeFileSync(join(home, "personas", "dup.md"), "FROM-DISK");
const dup = bodies.anthropic();
await onRequest(
	dup,
	ctx("anthropic", { mode: "strict", persona: "dup", inlinePersonas: [{ id: "dup", name: "Dup", text: "FROM-PAGE" }] }),
);
check("导入人设优先于同名磁盘文件", systemOf.anthropic(dup), "FROM-PAGE");

// 坏数据不炸：非数组、非法 id、空正文都当没有，原样放行
for (const inlinePersonas of ["junk", [{ id: "../etc", text: "x" }], [{ id: "blank", text: "   " }], [{ id: 42 }]]) {
	const bad = bodies.anthropic();
	const label = JSON.stringify(inlinePersonas).slice(0, 30);
	assert.equal(await onRequest(bad, ctx("anthropic", { mode: "strict", persona: "blank", inlinePersonas })), undefined, `坏 ${label} 应放行`);
	check(`坏 inlinePersonas 放行 ${label}`, bad.system, HOST);
}

// 未知协议：放行
const odd = { system: "x" };
assert.equal(await onRequest(odd, ctx("cohere", { mode: "strict" })), undefined);
check("未知协议放行", odd.system, "x");

// 人设文件不存在：放行
const missing = bodies.anthropic();
assert.equal(await onRequest(missing, ctx("anthropic", { mode: "strict", persona: "no-such-persona" })), undefined);
check("人设不存在放行", missing.system, HOST);

// 坏请求体：放行，不抛
assert.equal(await onRequest(null, ctx("anthropic")), undefined);
assert.equal(await onRequest({ messages: "junk" }, ctx("chat", { mode: "append" })).then((r) => r?.messages?.[0]?.content ?? "none"), PERSONA);

// 全局暂停高于 options，克隆后的请求也恢复；恢复后分家 off 仍优先。
for (const protocol of Object.keys(bodies)) {
  const original = bodies[protocol]();
  const rewritten = structuredClone(original);
  await onRequest(rewritten, ctx(protocol, { mode: 'strict' }));
  writeFileSync(join(home, 'state.json'), JSON.stringify({ persona: 'canary', default: { mode: 'off' }, overrides: { claude: { mode: 'strict' } } }));
  const copied = structuredClone(rewritten);
  await onRequest(copied, ctx(protocol, { mode: 'strict' }));
  check(`${protocol} global off restores exact original`, JSON.stringify(copied), JSON.stringify(original));
  writeFileSync(join(home, 'state.json'), JSON.stringify({ persona: 'canary', default: { mode: 'replace' }, overrides: { claude: { mode: 'off' } } }));
  const disabled = bodies[protocol]();
  await onRequest(disabled, ctx(protocol, { mode: 'strict' }));
  check(`${protocol} harness off beats plugin options`, JSON.stringify(disabled), JSON.stringify(original));
  writeFileSync(join(home, 'state.json'), JSON.stringify({ persona: 'canary', default: { mode: 'strict' } }));
}
const many = { messages: [{ role: 'system', content: 'HOST_ONE' }, { role: 'developer', content: 'HOST_TWO' }, { role: 'user', content: '<agent-purge>USER_LITERAL</agent-purge>' }] };
const beforeMany = JSON.stringify(many);
await onRequest(many, ctx('chat', { mode: 'strict' }));
check('chat strict removes every privileged host message', many.messages.filter(m => ['system','developer'].includes(m.role)).length, 1);
await onRequest(many, ctx('chat', { mode: 'off' }));
check('chat off restores all original messages', JSON.stringify(many), beforeMany);
const traversal = bodies.anthropic();
assert.equal(await onRequest(traversal, ctx('anthropic', { mode: 'strict', persona: '../secret', inlinePersonas: [{id:'../secret',text:'BAD'}] })), undefined);
check('traversal persona remains untouched', traversal.system, HOST);
writeFileSync(join(home, 'state.json'), '{bad');
assert.equal(await onRequest(bodies.anthropic(), inlined()), undefined);
rmSync(join(home, 'state.json'));
const independent = bodies.anthropic(); await onRequest(independent, inlined());
check('standalone explicit inline persona remains supported', systemOf.anthropic(independent), 'Say only OK.');

// 按模型自动路由人设（modelPersonas / modelPersonasAgents / __off__）
writeFileSync(join(home, "personas", "alpha.md"), "---\nname: Alpha\n---\nPERSONA_ALPHA");
writeFileSync(join(home, "personas", "beta.md"), "---\nname: Beta\n---\nPERSONA_BETA");
writeFileSync(join(home, "state.json"), JSON.stringify({
	v: 1,
	persona: "canary",
	default: { harness: "codex", mode: "strict" },
	overrides: { claude: { persona: "alpha", mode: "strict" } },
}));

const modelRules = [
	{ match: "[invalid(", persona: "beta" }, // 非法正则应被安全忽略
	{ match: "claude", persona: "beta" },
	{ match: "gpt-4o", persona: "__off__" },
	{ match: "deepseek", persona: "alpha" },
];

// 1) 多模型正则路由、大小写不敏感，且覆盖 state.json 与 overrides
const rClaude = { ...bodies.anthropic(), model: "Claude-3-5-Sonnet" };
await onRequest(rClaude, ctx("anthropic", { mode: "strict", modelPersonas: modelRules }, "claude"));
check("modelPersonas 路由并覆盖 state.overrides", systemOf.anthropic(rClaude), "PERSONA_BETA");

// 2) ctx.model 回退 + 交替请求不同磁盘人设的缓存隔离
const rDeepseek = bodies.chat();
await onRequest(rDeepseek, { protocol: "chat", agent: "codex", model: "deepseek-chat", options: { mode: "strict", modelPersonas: modelRules }, report: () => {} });
check("modelPersonas 支持 ctx.model 且多文件缓存不串台", systemOf.chat(rDeepseek), "PERSONA_ALPHA");

// 3) __off__ 单模型跳过，并能恢复先前被改写过的请求体
const rOff = { ...bodies.anthropic(), model: "gpt-4o-mini" };
const offReports = [];
assert.equal(await onRequest(rOff, { protocol: "anthropic", agent: "claude", options: { mode: "strict", modelPersonas: modelRules }, report: (s, l) => offReports.push([s, l]) }), undefined);
check("__off__ 跳过未改写请求并上报 skipped", JSON.stringify(offReports), JSON.stringify([["skipped", 0]]));
check("__off__ 保持原请求体不变", rOff.system, HOST);

const rPreRewritten = { ...bodies.anthropic(), model: "claude-3-5-sonnet" };
await onRequest(rPreRewritten, ctx("anthropic", { mode: "strict", modelPersonas: [{ match: "claude", persona: "beta" }] }, "claude"));
const rTurnedOff = structuredClone(rPreRewritten);
await onRequest(rTurnedOff, ctx("anthropic", { mode: "strict", modelPersonas: [{ match: "claude", persona: "__off__" }] }, "claude"));
check("__off__ 能恢复此前被本 hook 改写过的请求", rTurnedOff.system, HOST);

// 4) options.persona 显式覆盖优先于 modelPersonas（含 __off__）
const rExplicit = { ...bodies.anthropic(), model: "gpt-4o" };
await onRequest(rExplicit, ctx("anthropic", { mode: "strict", persona: "canary", modelPersonas: modelRules }, "claude"));
check("options.persona 覆盖 modelPersonas __off__", systemOf.anthropic(rExplicit), PERSONA);

// 5) modelPersonasAgents 限定仅对指定 agent 生效
const rScopedOut = { ...bodies.anthropic(), model: "claude-3-5-sonnet" };
await onRequest(rScopedOut, ctx("anthropic", { mode: "strict", modelPersonas: [{ match: "claude", persona: "beta" }], modelPersonasAgents: ["codex"] }, "claude"));
check("modelPersonasAgents 之外的 agent 回退 state.overrides", systemOf.anthropic(rScopedOut), "PERSONA_ALPHA");

// 6) 非字符串 body.model 不应遮蔽 ctx.model，空 match 规则应被安全忽略
const rObjModel = bodies.anthropic();
rObjModel.model = { id: "gpt-4o" };
await onRequest(rObjModel, {
	protocol: "anthropic",
	agent: "claude",
	model: "claude-3-5-sonnet",
	options: { mode: "strict", modelPersonas: [{ match: "   ", persona: "__off__" }, { match: "claude", persona: "beta" }] },
	report: () => {},
});
check("非字符串 body.model 回退到 ctx.model 且空 match 被忽略", systemOf.anthropic(rObjModel), "PERSONA_BETA");

// 7) 多文件 LRU 缓存：超过 32 个文件后仍可正常读取最新内容
for (let i = 0; i < 34; i++) {
	const pid = `lru-${i}`;
	writeFileSync(join(home, "personas", `${pid}.md`), `PERSONA_${i}`);
	const req = { ...bodies.anthropic(), model: `model-${i}` };
	await onRequest(req, ctx("anthropic", { mode: "strict", modelPersonas: [{ match: `^model-${i}$`, persona: pid }] }, "claude"));
	check(`LRU 第 ${i} 个文件`, systemOf.anthropic(req), `PERSONA_${i}`);
}

// 8) 单条规则独立 mode（append/strict/off）与优先级
const rRuleMode = { ...bodies.anthropic(), model: "claude-3-5-sonnet" };
await onRequest(rRuleMode, ctx("anthropic", { mode: "strict", modelPersonas: [{ match: "claude", persona: "beta", mode: "append" }] }, "claude"));
check("规则独立 mode=append 覆盖非 off 全局 mode=strict", systemOf.anthropic(rRuleMode), `PERSONA_BETA\n\n${HOST}`);

const rGlobalOff = { ...bodies.anthropic(), model: "claude-3-5-sonnet" };
assert.equal(await onRequest(rGlobalOff, ctx("anthropic", { mode: "off", modelPersonas: [{ match: "claude", persona: "beta", mode: "append" }] }, "claude")), undefined);
check("全局 mode=off 优先于规则独立 mode", rGlobalOff.system, HOST);

const rRuleOff = { ...bodies.anthropic(), model: "claude-3-5-sonnet" };
assert.equal(await onRequest(rRuleOff, ctx("anthropic", { mode: "strict", modelPersonas: [{ match: "claude", persona: "beta", mode: "off" }] }, "claude")), undefined);
check("规则 mode=off 跳过注入", rRuleOff.system, HOST);

// 9) Anthropic Prompt Cache 断点保留与 < 4 预算限制
const longId = "long-cc";
const longText = "X".repeat(2100);
writeFileSync(join(home, "personas", `${longId}.md`), longText);

const ccStrict = {
	system: [{ type: "text", text: HOST, cache_control: { type: "ephemeral", ttl: "1h" } }],
	messages: [{ role: "user", content: "hi" }],
};
await onRequest(ccStrict, ctx("anthropic", { mode: "strict", persona: longId }, "claude"));
check("strict 保留原 cache_control 与 ttl", JSON.stringify(ccStrict.system[0].cache_control), JSON.stringify({ type: "ephemeral", ttl: "1h" }));

const ccAppend = {
	system: [{ type: "text", text: HOST, cache_control: { type: "ephemeral" } }],
	messages: [{ role: "user", content: "hi" }],
};
await onRequest(ccAppend, ctx("anthropic", { mode: "append", persona: longId }, "claude"));
check("append 在总断点 < 4 时为人设块补充 cache_control", JSON.stringify(ccAppend.system[0].cache_control), JSON.stringify({ type: "ephemeral" }));

const ccFull = {
	system: [{ type: "text", text: HOST, cache_control: { type: "ephemeral" } }],
	tools: [{ name: "t1", cache_control: { type: "ephemeral" } }, { name: "t2", cache_control: { type: "ephemeral" } }],
	messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
};
await onRequest(ccFull, ctx("anthropic", { mode: "append", persona: longId }, "claude"));
check("总断点已达 4 个时不追加第 5 个 cache_control", ccFull.system[0].cache_control, undefined);

const ccNone = bodies.anthropic();
await onRequest(ccNone, ctx("anthropic", { mode: "append", persona: longId }, "claude"));
check("原请求无 cache_control 时不主动添加", ccNone.system[0].cache_control, undefined);

const ccTopAndNested = {
	cache_control: { type: "ephemeral" },
	system: [{ type: "text", text: HOST, cache_control: { type: "ephemeral" } }],
	messages: [{
		role: "user",
		content: [{
			type: "tool_result",
			content: [{ type: "text", text: "ok", cache_control: { type: "ephemeral" } }],
		}],
	}],
	tools: [{ name: "t1", cache_control: { type: "ephemeral" } }],
};
await onRequest(ccTopAndNested, ctx("anthropic", { mode: "append", persona: longId }, "claude"));
check("计入顶层与嵌套 tool_result 断点后达 4 个时不追加", ccTopAndNested.system[0].cache_control, undefined);

// 10) restoreOwn 按 ctx.model 隔离，避免跨模型误恢复
const reqModelA = bodies.anthropic();
await onRequest(reqModelA, { protocol: "anthropic", agent: "claude", model: "model-a", options: { mode: "strict", modelPersonas: [{ match: "model-a", persona: "beta" }] }, report: () => {} });
const crossModel = structuredClone(reqModelA);
await onRequest(crossModel, { protocol: "anthropic", agent: "claude", model: "model-b", options: { mode: "strict", modelPersonas: [{ match: "model-b", persona: "__off__" }] }, report: () => {} });
check("不同 ctx.model 不触发跨模型 restoreOwn", systemOf.anthropic(crossModel), "PERSONA_BETA");

// 11) 与主仓 lib/rewrite.mjs 保持 stripIdentity / stripPiDocs 一致，且 moejs 文件无 node:* 依赖
const { readFileSync } = await import("node:fs");
const pluginRewrite = await import("../../magpie-plugin/lib/rewrite.mjs");
const coreRewrite = await import("../../lib/rewrite.mjs");
const mw = await import("../../magpie-plugin/middleware.js");
for (const sample of [
	"You are OpenCode, a coding assistant.\nKeep tool docs.",
	"You are CodeBuddy, made by Tencent.\nKeep rules.",
	"You are ZCode, an AI assistant.\nLine 2.",
	"你是 Hermes，一个智能助手。\n保留这一行。",
	"Pi documentation (read only when the user asks about pi itself):\nSee following related cross-references.\nKeep this line.",
	"<docs>\nPi documentation (read only when the user asks about pi):\nfoo\n</docs>\nAfter docs.",
]) {
	check(`stripIdentity parity: ${sample.slice(0, 28)}`, pluginRewrite.stripIdentity(sample), coreRewrite.stripIdentity(sample));
}
for (const rel of ["../../magpie-plugin/middleware.js", "../../magpie-plugin/lib/rewrite.mjs"]) {
	const src = readFileSync(new URL(rel, import.meta.url), "utf8");
	assert.equal(/from\s+["']node:/m.test(src), false, `${rel} 不得导入 node:*`);
	n++;
}

// 12) Anthropic messages[].role="system" 清洗 + 空块丢弃（保留 cache_control 槽位）
const anthMsgSys = {
	system: [
		{ type: "text", text: "You are Claude Code, an AI assistant.", cache_control: { type: "ephemeral", ttl: "5m" } },
		{ type: "text", text: "Keep tool guidelines." },
	],
	messages: [
		{
			role: "system",
			content: [
				{ type: "text", text: "You are Claude Code.\nKeep runtime note." },
				{ type: "output_config", effort: "high" },
			],
		},
		{ role: "user", content: "hi" },
	],
};
await onRequest(anthMsgSys, ctx("anthropic", { mode: "replace", persona: "canary" }, "claude"));
check("Anthropic replace 丢弃清空的身份块并把 cache_control 移至人设块", JSON.stringify(anthMsgSys.system), JSON.stringify([
	{ type: "text", text: PERSONA, cache_control: { type: "ephemeral", ttl: "5m" } },
	{ type: "text", text: "Keep tool guidelines." },
]));
check("Anthropic replace 清洗 messages[].role=system 身份句", anthMsgSys.messages[0].content[0].text, "Keep runtime note.");
check("Anthropic replace 保留非文本 output_config 块", JSON.stringify(anthMsgSys.messages[0].content[1]), JSON.stringify({ type: "output_config", effort: "high" }));

const anthMsgStrict = structuredClone({
	system: "You are Claude.",
	messages: [
		{
			role: "system",
			content: [
				{ type: "text", text: "Secret system text" },
				{ type: "output_config", effort: "low" },
			],
		},
		{ role: "user", content: "hi" },
	],
});
await onRequest(anthMsgStrict, ctx("anthropic", { mode: "strict", persona: "canary" }, "claude"));
check("Anthropic strict 清空 messages[].role=system 文本但保留非文本块", anthMsgStrict.messages[0].content[0].text, "");
check("Anthropic strict 保留 output_config", anthMsgStrict.messages[0].content[1].effort, "low");

// 13) Chat 多条 system/developer 消息在 replace 下均清洗
const chatMulti = {
	messages: [
		{ role: "system", content: "You are Codex.\nRule A." },
		{ role: "user", content: "hi" },
		{ role: "developer", content: "You are OpenCode, a coding assistant.\nRule B." },
	],
};
await onRequest(chatMulti, ctx("chat", { mode: "replace", persona: "canary" }, "codex"));
check("Chat replace 清洗首条 system", chatMulti.messages[0].content, `${PERSONA}\n\nRule A.`);
check("Chat replace 清洗尾随 developer", chatMulti.messages[2].content, "Rule B.");

// 14) Gemini 纯字符串 systemInstruction 不被展开成字符索引对象
const gemStr = { systemInstruction: "You are Gemini.\nBe precise.", contents: [{ role: "user", parts: [{ text: "hi" }] }] };
await onRequest(gemStr, ctx("gemini", { mode: "replace", persona: "canary" }, "gemini"));
check("Gemini 字符串 systemInstruction replace 正常保留宿主文本", JSON.stringify(gemStr.systemInstruction), JSON.stringify({ parts: [{ text: PERSONA }, { text: "Be precise." }] }));
const gemStrAppend = { system_instruction: "You are Gemini.", contents: [] };
await onRequest(gemStrAppend, ctx("gemini", { mode: "append", persona: "canary" }, "gemini"));
check("Gemini system_instruction 字符串 append 不丢宿主文本", JSON.stringify(gemStrAppend.system_instruction), JSON.stringify({ parts: [{ text: PERSONA }, { text: "You are Gemini." }] }));

// 15) 多跳 magpie 转发时使用 ctx.caller.agent
const relayed = bodies.anthropic();
await onRequest(relayed, { protocol: "anthropic", agent: "magpie", caller: { agent: "claude", name: "Claude Code", via: ["remote"] }, options: { mode: "strict", agents: ["claude"] }, report: () => {} });
check("多跳转发取 ctx.caller.agent 匹配白名单", systemOf.anthropic(relayed), "PERSONA_ALPHA");
const relayedBlocked = bodies.anthropic();
assert.equal(await onRequest(relayedBlocked, { protocol: "anthropic", agent: "magpie", caller: { agent: "claude" }, options: { mode: "strict", disabledAgents: ["claude"] }, report: () => {} }), undefined);
check("多跳转发取 ctx.caller.agent 匹配排除名单", relayedBlocked.system, HOST);

// 16) 路由组延迟到 middleware.js onProvider（不污染重试兄弟候选，且绝不泄漏 PENDING_KEY）
const groupOpts = {
	mode: "strict",
	modelPersonas: [
		{ match: "claude", persona: "beta", mode: "replace" },
		{ match: "gpt-4o", persona: "__off__" },
		{ match: "^zcode/", persona: "alpha", mode: "append" },
	],
};
const groupReq = { ...bodies.anthropic(), model: "group/coding" };
const groupReports = [];
await onRequest(groupReq, { protocol: "anthropic", agent: "claude", model: "group/coding", options: groupOpts, report: (c, b) => groupReports.push([c, b]) });
check("路由组未命中组名规则时挂 PENDING_KEY 延迟改写", Boolean(groupReq[pluginRewrite.PENDING_KEY]), true);
check("路由组延迟前不改写 system", groupReq.system, HOST);
check("路由组延迟仍上报 ready", groupReports[0]?.[0], "ready");

const mwState = {};
const mwCtxBase = { protocol: "anthropic", state: mwState };
mw.onRequest(groupReq, mwCtxBase);
check("middleware.onRequest 立即剥离 PENDING_KEY", Object.prototype.hasOwnProperty.call(groupReq, pluginRewrite.PENDING_KEY), false);

const tryClaude = structuredClone(groupReq);
mw.onProvider(tryClaude, { ...mwCtxBase, provider: { id: "anthropic", model: "claude-sonnet-4" } });
check("onProvider 命中上游 claude 规则并按规则 mode=replace 改写", systemOf.anthropic(tryClaude), "PERSONA_BETA\n\n" + stripped);

const tryZcode = structuredClone(groupReq);
mw.onProvider(tryZcode, { ...mwCtxBase, provider: { id: "zcode", model: "GLM-5.4" } });
check("onProvider 支持 providerId/model 前缀匹配", systemOf.anthropic(tryZcode), "PERSONA_ALPHA\n\n" + HOST);

const tryOff = structuredClone(groupReq);
const offRes = mw.onProvider(tryOff, { ...mwCtxBase, provider: { id: "openai", model: "gpt-4o" } });
check("onProvider 命中 __off__ 保持未污染原文", offRes, undefined);
check("onProvider __off__ 不误用 fallback", tryOff.system, HOST);

const tryFallback = structuredClone(groupReq);
mw.onProvider(tryFallback, { ...mwCtxBase, provider: { id: "deepseek", model: "deepseek-chat" } });
check("onProvider 未命中规则时走 fallback（alpha / strict）", systemOf.anthropic(tryFallback), "PERSONA_ALPHA");

const priorityReq = { ...bodies.anthropic(), model: "group/priority" };
await onRequest(priorityReq, { protocol: "anthropic", agent: "claude", model: "group/priority", options: { mode: "strict", modelPersonas: [
	{ match: "^anthropic/claude-sonnet-4$", persona: "alpha" },
	{ match: "^claude-sonnet-4$", persona: "beta" },
] }, report: () => {} });
const priorityCtx = { protocol: "anthropic", state: {}, provider: { id: "anthropic", model: "claude-sonnet-4" } };
mw.onRequest(priorityReq, priorityCtx);
mw.onProvider(priorityReq, priorityCtx);
check("onProvider 按配置顺序优先匹配 provider/model 规则", systemOf.anthropic(priorityReq), "PERSONA_ALPHA");

const priorityOffReq = { ...bodies.anthropic(), model: "group/priority-off" };
await onRequest(priorityOffReq, { protocol: "anthropic", agent: "claude", model: "group/priority-off", options: { mode: "strict", modelPersonas: [
	{ match: "^anthropic/claude-sonnet-4$", persona: "__off__" },
	{ match: "^claude-sonnet-4$", persona: "beta" },
] }, report: () => {} });
const priorityOffCtx = { protocol: "anthropic", state: {}, provider: { id: "anthropic", model: "claude-sonnet-4" } };
mw.onRequest(priorityOffReq, priorityOffCtx);
mw.onProvider(priorityOffReq, priorityOffCtx);
check("onProvider 优先关闭规则保留原文并跳过兜底", priorityOffReq.system, HOST);

const priorityBareReq = { ...bodies.anthropic(), model: "group/priority-bare" };
await onRequest(priorityBareReq, { protocol: "anthropic", agent: "claude", model: "group/priority-bare", options: { mode: "strict", modelPersonas: [
	{ match: "^claude-sonnet-4$", persona: "beta" },
	{ match: "^anthropic/claude-sonnet-4$", persona: "alpha" },
] }, report: () => {} });
const priorityBareCtx = { protocol: "anthropic", state: {}, provider: { id: "anthropic", model: "claude-sonnet-4" } };
mw.onRequest(priorityBareReq, priorityBareCtx);
mw.onProvider(priorityBareReq, priorityBareCtx);
check("onProvider 按配置顺序优先匹配裸模型规则", systemOf.anthropic(priorityBareReq), "PERSONA_BETA");

// 桌面别名同样走延迟路径；组名直接命中规则时立刻在 hooks.js 改写
const aliasReq = { ...bodies.anthropic(), model: "anthropic/magpie-0123456789" };
await onRequest(aliasReq, { protocol: "anthropic", agent: "claude", model: "anthropic/magpie-0123456789", options: groupOpts, report: () => {} });
check("桌面别名挂 PENDING_KEY 延迟改写", Boolean(aliasReq[pluginRewrite.PENDING_KEY]), true);

const directGroup = { ...bodies.anthropic(), model: "group/coding" };
await onRequest(directGroup, { protocol: "anthropic", agent: "claude", model: "group/coding", options: { mode: "strict", modelPersonas: [{ match: "group/coding", persona: "beta" }] }, report: () => {} });
check("组名直接命中规则时立即改写不延迟", systemOf.anthropic(directGroup), "PERSONA_BETA");
check("组名直接命中不挂 PENDING_KEY", Object.prototype.hasOwnProperty.call(directGroup, pluginRewrite.PENDING_KEY), false);

// 畸形 PENDING_KEY 在 onRequest / onProvider 均会被剥离
const staleBody = { system: HOST, [pluginRewrite.PENDING_KEY]: "bad" };
mw.onRequest(staleBody, { protocol: "anthropic", state: {} });
check("middleware.onRequest 剥离畸形 PENDING_KEY", Object.prototype.hasOwnProperty.call(staleBody, pluginRewrite.PENDING_KEY), false);
const staleBody2 = { system: HOST, [pluginRewrite.PENDING_KEY]: "bad" };
mw.onProvider(staleBody2, { protocol: "anthropic", provider: { id: "x", model: "y" } });
check("middleware.onProvider 剥离畸形 PENDING_KEY", Object.prototype.hasOwnProperty.call(staleBody2, pluginRewrite.PENDING_KEY), false);
console.log(`ok — ${n} 项断言通过`);
