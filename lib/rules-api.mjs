// 项目与全局规则文件的共享管理接口，主控制台和 Magpie 本地服务共用。
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { createStore } from "./personas.mjs";
import { dataHome } from "./home.mjs";
import { withControlLock } from "./control.mjs";
import { loadState, setArmed } from "./state.mjs";
import { listLedger } from "./footprints.mjs";
import { appendProjectHistory, readProjectHistory } from "./project-history.mjs";
import { capsFor } from "./caps.mjs";
import { changeChannel } from "./apply.mjs";
import {
	projectStatus, projectDirectories, projectTargets, projectPreview, projectChangePreview,
	projectOverview, gitHints, projectInstall, projectUninstall, globalRuleStatus,
	globalRuleChangePreview, globalRuleInstall, globalRuleUninstall,
} from "./project.mjs";

const VERB_OFF = new Set(["off", "uninstall", "remove", "stop", "false", false, 0]);
const VERB_ON = new Set(["on", "install", "add", "start", "true", true, 1]);
const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function verbOf(action) {
	if (VERB_OFF.has(action)) return "off";
	if (VERB_ON.has(action)) return "on";
	throw httpError(400, "action 应明确指定 on 或 off");
}

export function createRulesApi({ root = dataHome(), cwd = process.cwd(), store: suppliedStore = null, manageChannels = true } = {}) {
	const DATA = root;
	function resolveProjectDir(input) {
		const raw = typeof input === "string" && input.trim() ? input.trim() : cwd;
		const dir = resolve(cwd, raw);
		let stat;
		try { stat = lstatSync(dir); } catch { throw httpError(400, `项目目录不存在：${dir}`); }
		if (stat.isSymbolicLink()) throw httpError(400, `请选择真实目录，不接受符号链接：${dir}`);
		if (!stat.isDirectory()) throw httpError(400, `不是文件夹：${dir}`);
		return dir;
	}

	/** 按文件分组，而不是按 harness：同一个 AGENTS.md 会被多家共同读取；文件是共享资源，读取方只做展示。 */
	function resolveRulePersona(store, requested) {
		const activeId = store.activeId();
		const id = typeof requested === "string" && requested.trim() ? requested.trim() : "";
		const picked = id ? store.read(id) : null;
		if (picked) return { personaId: picked.id, activeId, picked };
		return { personaId: activeId, activeId, picked: store.read(activeId) };
	}

	function matchWrittenPersona(allPersonas, previewText, ledgerPersona) {
		if (previewText) {
			const trimmed = previewText.trim();
			const byBody = allPersonas.find(p => p.body.trim() === trimmed);
			if (byBody) return { id: byBody.id, name: byBody.meta?.name || byBody.id };
		}
		if (ledgerPersona) {
			const byId = allPersonas.find(p => p.id === ledgerPersona);
			if (byId) return { id: byId.id, name: byId.meta?.name || byId.id };
			return { id: ledgerPersona, name: ledgerPersona };
		}
		return null;
	}

	function projectView(input, { scope = "project", persona = null, action = "on" } = {}) {
		const store = suppliedStore ?? createStore(DATA);
		const { personaId, activeId, picked } = resolveRulePersona(store, persona);
		const allPersonas = store.list();
		const ledger = listLedger(DATA);
		const pathKey = p => (process.platform === "win32" ? String(p).toLowerCase() : String(p));

		if (scope === "global") {
			const history = readProjectHistory(DATA, "__global__");
			const targets = globalRuleStatus(DATA).map(row => {
				const change = picked || action === "off" ? globalRuleChangePreview(row.id, { active: picked?.body.trim(), action, root: DATA }) : null;
				const histPersona = row.on ? history.find(h => h.file === row.label && h.action === "write" && h.ok !== false)?.persona ?? null : null;
				const matched = row.hasBlock ? matchWrittenPersona(allPersonas, row.preview?.text, row.ledgerPersona || histPersona) : null;
				return {
					id: row.id,
					file: row.label,
					fileName: row.file,
					path: row.path,
					tools: row.tools,
					readers: row.tools,
					selected: row.on,
					selectedReaders: row.on ? row.tools : [],
					on: row.on,
					hasBlock: row.hasBlock,
					sha: row.sha,
					preview: row.preview,
					writtenPersona: matched?.id ?? null,
					writtenPersonaName: matched?.name ?? null,
					diff: change && !change.error ? change.diff : null,
					after: change && !change.error ? change.after : null,
					afterChars: change && !change.error ? change.afterChars : null,
					afterTruncated: change && !change.error ? change.truncated : false,
					deleted: change && !change.error ? change.deleted : false,
					gitHint: null,
				};
			});
			return { scope: "global", dir: null, cwd: cwd, targets, projects: [], history, recent: [], persona: personaId, activePersona: activeId, paused: false };
		}

		const dir = resolveProjectDir(input);
		const groups = new Map();
		for (const row of projectStatus(dir, DATA)) {
			const name = projectTargets[row.id];
			if (!name) continue;
			if (!groups.has(name)) groups.set(name, { file: name, path: row.file, tools: [], rows: [] });
			const group = groups.get(name);
			group.tools.push(row.id);
			group.rows.push(row);
		}
		const history = readProjectHistory(DATA, dir);
		const hints = gitHints(dir, [...groups.keys()]);
		const targets = [...groups.values()].map(group => {
			const onRow = group.rows.find(row => row.on) ?? null;
			const blockRow = group.rows.find(row => row.hasBlock) ?? null;
			const selectedRows = group.rows.filter(row => row.selected);
			const previewOwner = onRow?.id ?? blockRow?.id ?? null;
			const preview = previewOwner ? projectPreview(dir, previewOwner) : null;
			const change = picked || action === "off" ? projectChangePreview(group.rows[0].id, { dir, active: picked?.body.trim(), action, root: DATA }) : null;
			const ledgerPersona = [...ledger].reverse().find(e => e.channel === "project" && e.persona && typeof e.path === "string" && pathKey(e.path) === pathKey(group.path))?.persona ?? null;
			const histPersona = onRow ? history.find(h => h.file === group.file && h.action === "write" && h.ok !== false)?.persona ?? null : null;
			const matched = (onRow || blockRow) ? matchWrittenPersona(allPersonas, preview?.text, ledgerPersona || histPersona) : null;
			return {
				file: group.file,
				path: group.path,
				tools: group.tools,
				readers: group.tools,
				selected: selectedRows.length > 0,
				selectedReaders: selectedRows.map(row => row.id),
				on: Boolean(onRow),
				hasBlock: Boolean(blockRow),
				sha: group.rows.find(row => row.sha !== null)?.sha ?? null,
				preview,
				writtenPersona: matched?.id ?? null,
				writtenPersonaName: matched?.name ?? null,
				diff: change && !change.error ? change.diff : null,
				after: change && !change.error ? change.after : null,
				afterChars: change && !change.error ? change.afterChars : null,
				afterTruncated: change && !change.error ? change.truncated : false,
				deleted: change && !change.error ? change.deleted : false,
				gitHint: hints.get(group.file) ?? null,
			};
		});
		const key = path => process.platform === "win32" ? path.toLowerCase() : path;
		const seen = new Set([key(dir)]);
		const recent = [];
		for (const path of [cwd, ...Object.keys(projectTargets).flatMap(id => projectDirectories(DATA, id))]) {
			if (!path || seen.has(key(path))) continue;
			seen.add(key(path));
			recent.push(path);
		}
		return { scope: "project", dir, cwd: cwd, targets, projects: projectOverview(DATA, dir), history, recent: recent.slice(0, 8), persona: personaId, activePersona: activeId, paused: loadState(DATA).state.default?.mode === "off" };
	}

	const RULES_ONLY = new Set(["cursor", "devin", "copilot", "amp", "cline", "roo"]);

	function projectReaders(file) {
		return Object.keys(projectTargets).filter(id => projectTargets[id] === file);
	}
	function noteProject(dir, file, action, ok, persona) {
		try {
			appendProjectHistory(DATA, { dir, file, action, ok, persona: persona ?? null });
		} catch { /* 历史记录失败不能影响实际写入结果 */ }
	}

	function saveProject(payload) {
		const scope = payload.scope === "global" ? "global" : "project";
		const store = suppliedStore ?? createStore(DATA);
		const requestedPersona = typeof payload.persona === "string" && payload.persona.trim() ? payload.persona.trim() : null;
		if (requestedPersona && !store.read(requestedPersona)) throw httpError(400, `找不到人设：${requestedPersona}`);
		const { personaId, activeId, picked } = resolveRulePersona(store, requestedPersona);
		const enabled = verbOf(payload.action) === "on";

		if (scope === "global") {
			const targetId = typeof payload.id === "string" && payload.id ? payload.id : null;
			const row = globalRuleStatus(DATA).find(item => item.id === targetId || item.label === payload.file || item.file === payload.file);
			if (!row) throw httpError(400, `未知全局规则目标：${targetId || payload.file || ""}`);
			if (enabled) {
				if (!picked) throw httpError(400, "没有可用人设");
				const result = globalRuleInstall(row.id, { root: DATA, active: picked.body.trim(), expectSha: payload.sha, persona: picked.id });
				noteProject("__global__", row.label, "write", !result.error, picked.id);
				return { ok: !result.error, result, view: projectView(null, { scope: "global", persona: personaId }) };
			}
			const result = globalRuleUninstall(row.id, { root: DATA, expectSha: payload.sha });
			noteProject("__global__", row.label, "remove", !result.error, personaId);
			return { ok: !result.error, result, view: projectView(null, { scope: "global", persona: personaId }) };
		}

		const dir = resolveProjectDir(payload.dir);
		const legacyHarness = typeof payload.harness === "string" && Object.hasOwn(projectTargets, payload.harness) ? payload.harness : null;
		const file = typeof payload.file === "string" && payload.file ? payload.file : (legacyHarness ? projectTargets[legacyHarness] : null);
		if (!file) throw httpError(400, "缺少规则文件名");
		const readers = projectReaders(file);
		if (!readers.length) throw httpError(400, `${file} 不是已登记的项目规则文件`);
		const rows = projectStatus(dir, DATA).filter(row => projectTargets[row.id] === file);
		if (payload.sha !== undefined) {
			const current = rows.find(row => row.sha !== null)?.sha ?? null;
			if (payload.sha !== current) throw httpError(409, "项目文件在预览后被外部修改，请刷新后再操作");
		}
		if (enabled) {
			if (!picked) throw httpError(400, "没有可用人设");
			const writer = legacyHarness && readers.includes(legacyHarness)
				? legacyHarness
				: readers.find(id => !RULES_ONLY.has(id)) ?? readers[0];
			const paused = loadState(DATA).state.default?.mode === "off";
			if (!manageChannels || picked.inline || RULES_ONLY.has(writer) || personaId !== activeId || rows.some(r => r.on)) {
				const result = projectInstall(writer, { root: DATA, active: picked.body.trim(), dir, paused: !RULES_ONLY.has(writer) && paused, expectSha: payload.sha, persona: picked.id });
				noteProject(dir, file, "write", !result.error, picked.id);
				return { ok: !result.error, result, view: projectView(dir, { scope: "project", persona: personaId }) };
			}
			const cap = capsFor(writer).project;
			if (!cap?.ok) throw httpError(400, cap?.why ?? "这家不支持项目规则");
			const result = changeChannel(DATA, { harness: writer, channel: "project", enabled: true, dir, expectSha: payload.sha });
			noteProject(dir, file, "write", result.status !== "failed", picked.id);
			return { ok: result.status !== "failed", result, view: projectView(dir, { scope: "project", persona: personaId }) };
		}
		// 文件级移除：先把所有登记过这个目录的读取方都卸掉；最后一个撤销时才还原文件字节。
		const results = [];
		for (const row of rows) {
			if (!row.selected && !row.on) continue;
			const result = !manageChannels || RULES_ONLY.has(row.id)
				? projectUninstall(row.id, { root: DATA, dir, expectSha: payload.sha })
				: changeChannel(DATA, { harness: row.id, channel: "project", enabled: false, dir, expectSha: payload.sha });
			results.push({ id: row.id, ...result });
		}
		if (!results.length) {
			const writer = legacyHarness && readers.includes(legacyHarness) ? legacyHarness : readers[0];
			const result = !manageChannels || RULES_ONLY.has(writer)
				? projectUninstall(writer, { root: DATA, dir, expectSha: payload.sha })
				: changeChannel(DATA, { harness: writer, channel: "project", enabled: false, dir, expectSha: payload.sha });
			results.push({ id: writer, ...result });
		}
		if (!manageChannels) {
			const armed = loadState(DATA).state.armed;
			for (const result of results) {
				if (!result.error && armed?.[result.id]?.includes("project")) setArmed(DATA, result.id, "project", projectDirectories(DATA, result.id).length > 0);
			}
		}
		const failed = results.filter(result => result.status === "failed" || result.error);
		noteProject(dir, file, "remove", !failed.length, personaId);
		return { ok: !failed.length, results, view: projectView(dir, { scope: "project", persona: personaId }) };
	}

	return {
		view: projectView,
		save: payload => withControlLock(DATA, () => saveProject(payload)),
	};
}
