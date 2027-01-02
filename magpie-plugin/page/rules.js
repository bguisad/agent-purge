(async () => {
	const byId = id => document.getElementById(id);
	const panel = byId("rules-panel");
	const session = document.querySelector('meta[name="agent-purge-session"]').content;
	let scope = "project";
	let persona = "";
	let view = null;
	let generation = 0;
	let pendingChange = null;
	let saving = false;

	function node(tag, className, text) {
		const element = document.createElement(tag);
		if (className) element.className = className;
		if (text !== undefined) element.textContent = text;
		return element;
	}
	function notice(text, error = false) {
		byId("rules-status").textContent = text;
		byId("rules-status").className = error ? "status error" : "status";
	}
	async function request(path, body) {
		const headers = { "x-agent-purge-session": session };
		if (body) headers["content-type"] = "application/json";
		const deadline = Date.now() + 45000;
		for (;;) {
			let response;
			try { response = await fetch(`api/${path}`, { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(12000) }); }
			catch (error) {
				if (body || Date.now() >= deadline) throw error;
			}
			if (!body && (!response || response.status === 502 || response.status === 503) && Date.now() < deadline) {
				notice("规则服务正在重新加载…");
				await new Promise(resolve => setTimeout(resolve, 500));
				continue;
			}
			let value;
			try { value = await response.json(); }
			catch { throw new Error("规则服务响应暂时不可用，请刷新后重试"); }
			if (!response.ok) throw Object.assign(new Error(value.error || "规则文件操作失败"), { status: response.status });
			return value;
		}
	}
	function query(action = "on") {
		const parameters = new URLSearchParams({ scope, action });
		if (scope === "project" && byId("rules-dir").value.trim()) parameters.set("dir", byId("rules-dir").value.trim());
		if (persona) parameters.set("persona", persona);
		return `project?${parameters}`;
	}
	function button(text, className, action, disabled = false) {
		const control = node("button", `ghost-btn ${className}`, text);
		control.type = "button";
		control.disabled = disabled || saving;
		control.onclick = action;
		return control;
	}
	function preview(text, heading, open = false) {
		const details = node("details", "rule-preview");
		details.open = open;
		details.append(node("summary", "", heading), node("pre", "", text));
		return details;
	}
	function focusCard(file) {
		const card = [...byId("rules-targets").children].find(element => element.dataset.ruleFile === file);
		card?.querySelector(".rule-actions button")?.focus();
	}
	function render() {
		if (!view) return;
		byId("rules-dir-form").hidden = scope === "global";
		byId("rules-scope-project").checked = scope === "project";
		byId("rules-scope-global").checked = scope === "global";
		byId("rules-count").textContent = `${view.targets.filter(target => target.on).length} / ${view.targets.length} 已写入`;
		byId("rules-directories").replaceChildren(...(view.projects || []).map(project => new Option(project.dir, project.dir)));
		const cards = view.targets.map(target => {
			const unknown = target.hasBlock && !target.on;
			const selected = pendingChange?.path === target.path;
			const content = selected ? pendingChange.target : target;
			const card = node("article", `tool-card rule-card${target.on ? " is-active" : ""}`);
			card.dataset.ruleFile = target.file;
			const head = node("div", "rule-card-head");
			const identity = node("div", "rule-identity");
			identity.append(node("h3", "", target.file), node("p", "rule-path", target.path));
			const status = target.on ? `已写入${target.writtenPersonaName ? ` · ${target.writtenPersonaName}` : ""}` : unknown ? "归属待核对" : target.selected && view.paused ? "已暂停" : "未写入";
			head.append(identity, node("span", `rule-status${target.on ? " on" : ""}`, status));
			card.append(head, node("p", "rule-readers", `读取方 ${target.readers.join("、")}`));
			if (unknown) card.append(node("p", "hint", "文件中有托管块，当前账本缺少对应归属。"));
			if (target.preview) card.append(preview(target.preview.text + (target.preview.truncated ? "\n…" : ""), "查看已写入内容"));
			if (content.diff) {
				const action = selected && pendingChange.action === "off" ? "移除" : "写入";
				card.append(preview(content.diff.text, `${action}差异 · +${content.diff.added} / -${content.diff.removed}`, selected));
			}
			if (content.after !== null && content.after !== undefined) card.append(preview(content.deleted ? "移除托管块后，此文件将删除。" : content.after + (content.afterTruncated ? "\n…" : ""), "操作后的规则文件"));
			const controls = node("div", "rule-actions");
			if (selected) {
				controls.append(button(pendingChange.action === "off" ? "确认移除" : "确认写入", pendingChange.action === "off" ? "danger" : "primary", () => save()), button("取消", "", () => { pendingChange = null; render(); focusCard(target.file); }));
			} else {
				const disabled = unknown || !view.persona || (scope === "project" && view.paused);
				controls.append(button(target.on ? "更新内容" : "预览写入", "primary", () => prepare(target, "on"), disabled));
				if (target.on || target.selected) controls.append(button("预览移除", "", () => prepare(target, "off"), unknown));
			}
			card.append(controls);
			return card;
		});
		byId("rules-targets").replaceChildren(...cards);
		const history = (view.history || []).map(record => node("p", "rule-history-row", `${new Date(record.at).toLocaleString()} · ${record.file} · ${record.action === "remove" ? "移除" : "写入"}${record.ok === false ? " · 失败" : ""}`));
		byId("rules-history").replaceChildren(...(history.length ? history : [node("p", "hint", "当前范围还没有操作记录。")]));
	}
	async function load() {
		const turn = ++generation;
		pendingChange = null;
		view = null;
		byId("rules-targets").replaceChildren();
		byId("rules-count").textContent = "";
		notice("正在读取规则文件…");
		try {
			const metadata = await request("personas");
			if (turn !== generation) return;
			if (!metadata.personas.some(row => row.id === persona)) persona = metadata.defaultPersona || "";
			byId("rules-persona").replaceChildren(...metadata.personas.map(row => new Option(row.name, row.id)));
			byId("rules-persona").value = persona;
			if (scope === "project" && !byId("rules-dir").value.trim()) {
				notice("输入项目目录并点击打开目录。");
				return;
			}
			const result = await request(query());
			if (turn !== generation) return;
			view = result;
			if (view.dir) byId("rules-dir").value = view.dir;
			render();
			notice(view.paused ? "全局已暂停，可移除现有托管块。" : "选择文件并确认差异后写入。");
		} catch (error) {
			if (turn !== generation) return;
			view = null;
			byId("rules-targets").replaceChildren();
			notice(error.message, true);
		}
	}
	async function prepare(target, action) {
		const turn = ++generation;
		try {
			const result = await request(query(action));
			if (turn !== generation) return;
			const updated = result.targets.find(row => row.path === target.path);
			if (!updated?.diff) throw new Error("无法预览此规则文件，请刷新后重试");
			if (updated.hasBlock && !updated.on) throw new Error("文件中出现了归属待核对的托管块，请刷新后检查");
			view = result;
			pendingChange = { action, path: updated.path, target: updated, scope, dir: result.dir, persona: result.persona };
			render();
			const card = [...byId("rules-targets").children].find(element => element.dataset.ruleFile === target.file);
			card?.querySelector(".rule-actions button")?.focus();
			notice(action === "off" ? "核对移除差异后确认。" : "核对写入差异后确认。");
		} catch (error) { if (turn === generation) notice(error.message, true); }
	}
	async function save() {
		if (!pendingChange || saving) return;
		const change = pendingChange;
		saving = true;
		panel.inert = true;
		try {
			const result = await request("project", { scope: change.scope, dir: change.dir, id: change.target.id, file: change.target.file, persona: change.persona, action: change.action, sha: change.target.sha });
			view = result.view;
			pendingChange = null;
			const failed = result.result?.error || result.results?.find(row => row.error)?.error;
			notice(result.ok ? change.action === "off" ? "托管块已移除。" : "规则文件已写入。" : failed || "部分操作未完成，请刷新后重试", !result.ok);
		} catch (error) {
			pendingChange = null;
			notice(error.message, true);
		} finally {
			saving = false;
			panel.inert = false;
			render();
			focusCard(change.target.file);
		}
	}

	try { await magpie.ready; }
	catch (error) { notice(error.message, true); return; }
	function show(rules) {
		panel.hidden = !rules;
		byId("persona-panel").hidden = rules;
		byId("tab-rules").setAttribute("aria-pressed", String(rules));
		byId("tab-personas").setAttribute("aria-pressed", String(!rules));
		if (rules) load();
	}
	byId("tab-personas").onclick = () => show(false);
	byId("tab-rules").onclick = () => show(true);
	byId("rules-load").onclick = event => { event.preventDefault(); load(); };
	byId("rules-dir").onkeydown = event => { if (event.key === "Enter") { event.preventDefault(); load(); } };
	byId("rules-refresh").onclick = () => load();
	byId("rules-persona").onchange = () => { persona = byId("rules-persona").value; load(); };
	for (const choice of ["project", "global"]) {
		byId(`rules-scope-${choice}`).onchange = () => { scope = choice; byId("rules-dir-form").hidden = scope === "global"; load(); };
	}
	magpie.onVisibility(visible => { if (visible && !panel.hidden && !saving) load(); });
})();
