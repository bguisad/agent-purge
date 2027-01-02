// 网关侧路由组延迟注入中间件（moejs，禁止导入任何 node:* 模块）。
//
// 职责：
//   - hooks.js（Bun）在路由前读取磁盘人设并判定直连/组路由；
//   - 对于 group/*、auto/* 与桌面别名，hooks.js 把已解析的候选规则放进 __agent_purge_pending__；
//   - 本中间件在 onRequest 立即剥离该临时键（绝不泄漏到上游），并在 onProvider 按实际命中的
//     上游 provider/model 执行对应规则或兜底人设。
//
// 每次上游重试都从 onRequest 留下的干净 body 重新开始，因此不同成员命中的人设互不污染。
import { PENDING_KEY, matchModelRule, rewrite, supported } from "./lib/rewrite.mjs";

export function onRequest(body, ctx) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return;
	if (!Object.prototype.hasOwnProperty.call(body, PENDING_KEY)) return;

	const pending = body[PENDING_KEY];
	delete body[PENDING_KEY];

	if (pending && typeof pending === "object" && ctx && typeof ctx === "object") {
		if (!ctx.state || typeof ctx.state !== "object") ctx.state = {};
		ctx.state.apPending = {
			...pending,
			protocol: pending.protocol || ctx.protocol || "",
		};
	}
	return body;
}

export function onProvider(body, ctx) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return;
	let bodyPending = null;
	let stripped = false;
	if (Object.prototype.hasOwnProperty.call(body, PENDING_KEY)) {
		bodyPending = body[PENDING_KEY];
		delete body[PENDING_KEY];
		stripped = true;
	}

	const pending = ctx?.state?.apPending || bodyPending;
	const proto = [ctx?.protocol, pending?.protocol].find((p) => supported(p)) || "";
	if (!pending || typeof pending !== "object" || !proto) {
		return stripped ? body : undefined;
	}

	const pModel = typeof ctx?.provider?.model === "string" ? ctx.provider.model.trim() : "";
	const pId = typeof ctx?.provider?.id === "string" ? ctx.provider.id.trim() : "";
	const candidates = [];
	if (pModel) candidates.push(pModel);
	if (pId && pModel) candidates.push(`${pId}/${pModel}`);

	const hit = matchModelRule(pending.rules, candidates);

	if (hit) {
		if (hit.off || !hit.text || !hit.mode) return stripped ? body : undefined;
		rewrite(body, proto, hit.text, hit.mode);
		return body;
	}

	const fb = pending.fallback;
	if (fb && !fb.off && fb.text && fb.mode && fb.mode !== "off") {
		rewrite(body, proto, fb.text, fb.mode);
		return body;
	}

	return stripped ? body : undefined;
}
