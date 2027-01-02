// 人设页：只负责把人设 id 和模式写进这个插件的 options，真正改写请求的是 hooks.js / middleware.js。
// 沙箱页是 classic script（不是 module），所以整段包在 async IIFE 里。
// 页面里没有 fetch、读不到磁盘，因此内置清单来自 gen-personas.mjs 生成的 personas.js；
// 宿主的供应商、路由组、模型与活跃 Agent 经由 magpie.read（permissions）补全，失败时安静降级。
(async () => {
	await magpie.ready;

	const MODES = [
		["", "跟随全局"],
		["strict", "仅使用人设"],
		["replace", "替换助手身份"],
		["append", "前置人设"],
		["off", "关闭注入"],
	];
	// magpie.options.set 每秒只收一次；两次调用之间必须留够间隔
	const RATE_MS = 1000;

	const $ = (id) => document.getElementById(id);

	const cloneOpts = (o) => JSON.parse(JSON.stringify(o ?? {}));
	let confirmed = {}; // 服务端已确认的完整 options 快照，用于失败回滚与并发合并
	let base = {}; // 当前页面草稿（含未落地的规则/范围修改）
	let picked = { persona: "", mode: "" }; // 页面上的选择，可能还没落地

	const DEFAULT_PERSONAS = [
		{ id: "neutral", name: "中性助手", description: "最小身份，技术细节该给就给，不编造" },
		{ id: "terse", name: "极简", description: "只回答，不解释" },
	];
	const fixed = () => (Array.isArray(window.PERSONAS) && window.PERSONAS.length ? window.PERSONAS : (window.PERSONAS === undefined ? DEFAULT_PERSONAS : []));
	const inline = () => (Array.isArray(base.inlinePersonas) ? base.inlinePersonas : []);
	const rows = () => [...inline().map((p) => ({ ...p, name: p.name || p.id, imported: true })), ...fixed()];
	const nameOf = (id) => rows().find((p) => p.id === id)?.name || id;
	const pickKey = () => JSON.stringify([picked.persona, picked.mode, inline(), base.agents, base.disabledAgents, base.modelPersonas, base.modelPersonasAgents]);
	const modeText = (m) => m || "跟随 state.json";
	let sent = ""; // 最后一次成功落地的选择
	let sending = false;
	let lastAt = 0;
	let failed = "";
	let notice = "";

	const KNOWN_AGENTS = [
		{ id: "claude", name: "Claude Code" },
		{ id: "codex", name: "Codex" },
		{ id: "opencode", name: "OpenCode" },
		{ id: "pi", name: "Pi" },
		{ id: "dsh", name: "DeepSeek Harness" },
		{ id: "antigravity", name: "Antigravity (agy)" },
		{ id: "hermes", name: "Hermes" },
		{ id: "cursor", name: "Cursor" },
		{ id: "gemini", name: "Gemini" },
	];
	const AGENT_ICONS = {
		claude: "claude.ico", codex: "codex.webp", opencode: "opencode.ico", pi: "pi.png",
		dsh: "dsh.ico", antigravity: "antigravity.png", hermes: "hermes.ico",
	};
	let extraAgents = [];
	let hostAgents = [];
	let hostModels = [];

	const allAgentIds = () => {
		const set = new Set(KNOWN_AGENTS.map((a) => a.id));
		const extras = [];
		const listOf = (v) => (Array.isArray(v) ? v : []);
		for (const id of [...listOf(base.agents), ...listOf(base.disabledAgents), ...modelAgents(), ...hostAgents, ...extraAgents]) {
			if (id && typeof id === "string" && !set.has(id)) {
				set.add(id);
				extras.push({ id, name: id });
			}
		}
		return [...KNOWN_AGENTS, ...extras];
	};

	const renderModelSuggestions = () => {
		const dl = $("model-suggestions");
		if (!dl) return;
		dl.textContent = "";
		for (const m of hostModels) {
			const opt = document.createElement("option");
			opt.value = m;
			dl.append(opt);
		}
	};

	async function loadHostHints() {
		if (typeof magpie?.read !== "function") return;
		const modelSet = new Set();
		const agentSet = new Set();
		const pushGroup = (rawId) => {
			const s = String(rawId ?? "").trim();
			if (!s) return;
			if (/^(?:group|auto)\//i.test(s)) modelSet.add(s);
			else modelSet.add(`group/${s}`);
		};

		try {
			const raw = await magpie.read("providers:list");
			const list = Array.isArray(raw) ? raw : Array.isArray(raw?.providers) ? raw.providers : [];
			for (const p of list) {
				if (!p || typeof p !== "object") continue;
				const pid = String(p.id || p.providerId || "").trim();
				if (Array.isArray(p.models)) {
					for (const m of p.models) {
						const mid = typeof m === "string" ? m.trim() : String(m?.id || m?.name || "").trim();
						if (!mid) continue;
						modelSet.add(mid);
						if (pid && !mid.includes("/")) modelSet.add(`${pid}/${mid}`);
					}
				}
			}
			if (Array.isArray(raw?.groups)) {
				for (const g of raw.groups) {
					if (!g || typeof g !== "object") continue;
					pushGroup(g.ref || g.id);
				}
			}
		} catch {
			/* 旧宿主或未授权限：静默降级为手填 */
		}

		try {
			const summary = await magpie.read("usage:summary", { period: "30d" });
			const models = Array.isArray(summary?.models) ? summary.models : [];
			for (const m of models) {
				const mid = typeof m === "string" ? m.trim() : String(m?.model || m?.id || "").trim();
				if (mid) modelSet.add(mid);
			}
		} catch {
			/* 可选只读能力 */
		}

		try {
			const day = await magpie.read("usage:day");
			const agents = Array.isArray(day?.agents) ? day.agents : [];
			for (const a of agents) {
				const id = typeof a === "string" ? a.trim() : String(a?.id || a?.agent || a?.name || "").trim();
				if (id) agentSet.add(id);
				const ms = typeof a?.model === "string" ? a.model.trim() : "";
				if (ms) modelSet.add(ms);
			}
		} catch {
			/* 可选只读能力 */
		}

		hostAgents = [...agentSet].filter(Boolean);
		hostModels = [...modelSet].filter(Boolean).sort();
		renderModelSuggestions();
		paintAgents();
		renderAgentChips($("model-agents-list"), modelAgents(), toggleModelAgent);
	}

	let scopeMode = null;
	const currentScope = () => {
		if (scopeMode) return scopeMode;
		if (Array.isArray(base.agents) && base.agents.length > 0) return "include";
		if (Array.isArray(base.disabledAgents) && base.disabledAgents.length > 0) return "exclude";
		return "all";
	};

	function paintStatus() {
		const st = $("status");
		const only = Array.isArray(base.agents) && base.agents.length
			? `（只对 ${base.agents.join(" / ")} 生效）`
			: Array.isArray(base.disabledAgents) && base.disabledAgents.length
				? `（已排除 ${base.disabledAgents.join(" / ")}）`
				: "";
		st.hidden = false;
		st.dataset.state = failed ? "error" : sending ? "busy" : "ok";
		st.textContent = failed
			? failed
			: sending
				? "正在保存…"
				: notice
					? notice
					: `${picked.persona ? nameOf(picked.persona) : "跟随 state.json"} · ${modeText(picked.mode)}${only}`;
	}

	function renderAgentChips(container, activeIds, onToggle) {
		if (!container) return;
		const cards = container === $("agents-list");
		const focused = container.contains?.(document.activeElement) ? document.activeElement?.dataset?.agent : "";
		let focusTarget = null;
		container.textContent = "";
		for (const agent of allAgentIds()) {
			const on = activeIds.includes(agent.id);
			const label = document.createElement("label");
			label.className = (on ? "agent-chip checked" : "agent-chip") + (cards ? " tool-card" : "");
			label.dataset.agent = agent.id;

			const cb = document.createElement("input");
			cb.type = "checkbox";
			cb.checked = on;
			cb.dataset.agent = agent.id;
			if (agent.id === focused) focusTarget = cb;
			cb.setAttribute("aria-label", `选择 ${agent.name}`);
			cb.onchange = () => onToggle(agent.id, cb.checked);
			if (cards) {
				cb.className = "agent-toggle";
				const track = document.createElement("span");
				track.className = "switch-track";
				track.setAttribute("aria-hidden", "true");
				const identity = document.createElement("div");
				identity.className = "tool-card-id";
				const file = AGENT_ICONS[agent.id];
				const icon = document.createElement(file ? "img" : "span");
				icon.className = file ? "tool-icon" : "tool-icon is-fallback";
				if (file) { icon.src = `assets/${file}`; icon.alt = ""; }
				else icon.textContent = agent.name.slice(0, 1).toUpperCase();
				const titles = document.createElement("div");
				titles.className = "tool-card-titles";
				const name = document.createElement("strong");
				name.textContent = agent.name;
				const id = document.createElement("small");
				id.textContent = agent.id;
				titles.append(name, id);
				identity.append(icon, titles);
				label.append(cb, track, identity);
				container.append(label);
				continue;
			}

			const name = document.createElement("span");
			name.textContent = agent.name;

			label.append(cb, name);
			if (agent.id !== agent.name) {
				const code = document.createElement("code");
				code.textContent = agent.id;
				label.append(code);
			}
			container.append(label);
		}
		focusTarget?.focus();
	}

	function paintAgents() {
		const scope = currentScope();
		const sAll = $("scope-all");
		const sInc = $("scope-include");
		const sExc = $("scope-exclude");
		const panel = $("agents-panel");
		const list = $("agents-list");
		if (sAll) sAll.checked = scope === "all";
		if (sInc) sInc.checked = scope === "include";
		if (sExc) sExc.checked = scope === "exclude";
		if (panel) panel.hidden = scope === "all";
		const activeList = scope === "include" ? (base.agents ?? []) : scope === "exclude" ? (base.disabledAgents ?? []) : [];
		renderAgentChips(list, activeList, toggleAgent);
	}

	function toggleAgent(id, checked) {
		const scope = currentScope();
		if (scope === "include") {
			const set = new Set(base.agents ?? []);
			if (checked) set.add(id);
			else set.delete(id);
			base = { ...base, agents: [...set], disabledAgents: [] };
			save({});
		} else if (scope === "exclude") {
			const set = new Set(base.disabledAgents ?? []);
			if (checked) set.add(id);
			else set.delete(id);
			base = { ...base, disabledAgents: [...set], agents: [] };
			save({});
		}
	}

	function changeScope(newScope) {
		scopeMode = newScope;
		if (newScope === "all") {
			base = { ...base, agents: [], disabledAgents: [] };
		} else if (newScope === "include") {
			base = { ...base, disabledAgents: [] };
		} else if (newScope === "exclude") {
			base = { ...base, agents: [] };
		}
		save({});
	}

	// —— 按模型指定人设 ——
	const RULE_MODES = [
		["", "跟随全局"],
		["replace", "replace"],
		["append", "append"],
		["strict", "strict"],
	];
	let activeCat = "";
	const categoryOf = (p) => {
		const cat = typeof p?.category === "string" ? p.category.trim() : "";
		if (cat) return cat;
		return p?.imported ? "已导入" : "";
	};
	const fillModeSelect = (selectEl, selectedMode) => {
		if (!selectEl) return;
		selectEl.textContent = "";
		for (const [val, label] of RULE_MODES) selectEl.append(new Option(label, val));
		selectEl.value = RULE_MODES.some(([v]) => v === selectedMode) ? selectedMode : "";
	};
	const modelRules = () => (Array.isArray(base.modelPersonas) ? base.modelPersonas : []);
	const modelAgents = () => (Array.isArray(base.modelPersonasAgents) ? base.modelPersonasAgents : []);
	const evaluateModelTest = () => {
		const inputEl = $("test-model-input");
		const resEl = $("test-model-result");
		const rulesList = $("model-rules-list");
		if (!inputEl || !resEl) return;
		const modelName = inputEl.value.trim();
		const rowsEls = rulesList ? [...rulesList.children] : [];
		for (const el of rowsEls) el.className = "model-rule-row";
		if (!modelName) {
			resEl.textContent = "输入模型名可实时高亮命中的规则";
			return;
		}
		const rules = modelRules();
		let hitIdx = -1;
		for (let i = 0; i < rules.length; i++) {
			const r = rules[i];
			if (!r || typeof r.match !== "string" || !r.match.trim() || typeof r.persona !== "string" || !r.persona.trim()) continue;
			try {
				if (new RegExp(r.match, "i").test(modelName)) {
					hitIdx = i;
					break;
				}
			} catch {
				/* ignore */
			}
		}
		if (hitIdx < 0) {
			resEl.textContent = /^(?:group|auto)\//i.test(modelName)
				? "组名未直接命中规则 → 将在 onProvider 按实际命中的上游模型匹配"
				: "未命中规则 → 走默认兜底（state.json）";
			return;
		}
		if (rowsEls[hitIdx]) {
			for (const el of rowsEls) el.className = Number(el.dataset?.index) === hitIdx ? "model-rule-row matched" : "model-rule-row";
		}
		const hit = rules[hitIdx];
		const scopeNote = modelAgents().length ? `（仅对 ${modelAgents().join(" / ")} 生效）` : "";
		if (picked.persona) {
			resEl.textContent = `命中第 ${hitIdx + 1} 条，但当前被全局卡片「${nameOf(picked.persona)} · ${modeText(picked.mode)}」覆盖${scopeNote}`;
			return;
		}
		const pName = hit.persona.trim() === "__off__" ? "不注入（跳过）" : nameOf(hit.persona.trim());
		const mLabel = picked.mode === "off" ? "off（全局关闭）" : (hit.mode || modeText(picked.mode));
		resEl.textContent = `命中第 ${hitIdx + 1} 条 → ${pName} · ${mLabel}${scopeNote}`;
	};
	const isValidRegex = (pattern) => {
		if (typeof pattern !== "string" || !pattern.trim()) return false;
		try {
			new RegExp(pattern, "i");
			return true;
		} catch {
			return false;
		}
	};
	const modelError = (msg) => {
		const el = $("model-err");
		if (!el) return;
		el.hidden = !msg;
		el.dataset.state = msg ? "error" : "";
		el.textContent = msg || "";
	};
	const fillPersonaSelect = (selectEl, selectedId) => {
		if (!selectEl) return;
		selectEl.textContent = "";
		selectEl.append(new Option("不注入（关闭此模型）", "__off__"));
		const all = rows();
		for (const p of all) {
			const label = p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id;
			selectEl.append(new Option(label, p.id));
		}
		if (selectedId && selectedId !== "__off__" && !all.some((p) => p.id === selectedId)) {
			selectEl.append(new Option(`${selectedId}（未在列表）`, selectedId));
		}
		selectEl.value = selectedId || all[0]?.id || "__off__";
	};
	const toggleModelAgent = (id, checked) => {
		const set = new Set(modelAgents());
		if (checked) set.add(id);
		else set.delete(id);
		base = { ...base, modelPersonasAgents: [...set] };
		save({});
	};
	function paintModelRouting() {
		const rules = modelRules();
		const countEl = $("model-rules-count");
		if (countEl) countEl.textContent = rules.length ? `${rules.length} 条规则` : "未设置";

		const hasOverride = Boolean(picked.persona);
		const clearBtn = $("clear-persona-btn");
		const warnEl = $("model-override-warn");
		if (clearBtn) clearBtn.hidden = !hasOverride;
		if (warnEl) warnEl.hidden = !(hasOverride && rules.length > 0);

		renderAgentChips($("model-agents-list"), modelAgents(), toggleModelAgent);

		const rulesList = $("model-rules-list");
		if (rulesList) {
			rulesList.textContent = "";
			rules.forEach((rule, idx) => {
				const row = document.createElement("div");
				row.className = "model-rule-row";
				row.dataset.index = String(idx);

				const matchInput = document.createElement("input");
				matchInput.type = "text";
				matchInput.value = rule?.match ?? "";
				matchInput.placeholder = "模型关键词正则";
				matchInput.setAttribute("aria-label", `规则 ${idx + 1} 模型正则`);
				matchInput.spellcheck = false;
				matchInput.onchange = () => {
					const val = matchInput.value.trim();
					if (!isValidRegex(val)) {
						modelError(`规则「${val || "空"}」不是有效正则表达式`);
						matchInput.value = rule?.match ?? "";
						return;
					}
					modelError("");
					const next = rules.map((r, i) => (i === idx ? { ...r, match: val } : r));
					base = { ...base, modelPersonas: next };
					save({});
				};

				const sel = document.createElement("select");
				sel.setAttribute("aria-label", `规则 ${idx + 1} 人设`);
				fillPersonaSelect(sel, rule?.persona);
				sel.onchange = () => {
					modelError("");
					const next = rules.map((r, i) => (i === idx ? { ...r, persona: sel.value } : r));
					base = { ...base, modelPersonas: next };
					save({});
				};

				const modeSel = document.createElement("select");
				modeSel.setAttribute("aria-label", `规则 ${idx + 1} 注入模式`);
				fillModeSelect(modeSel, rule?.mode ?? "");
				modeSel.title = "此模型单独的注入模式";
				modeSel.onchange = () => {
					modelError("");
					const next = rules.map((r, i) => {
						if (i !== idx) return r;
						const copy = { ...r };
						if (modeSel.value) copy.mode = modeSel.value;
						else delete copy.mode;
						return copy;
					});
					base = { ...base, modelPersonas: next };
					save({});
				};

				const actions = document.createElement("div");
				actions.className = "model-rule-actions";

				const upBtn = document.createElement("button");
				upBtn.type = "button";
				upBtn.textContent = "↑";
				upBtn.title = "上移（提高优先级）";
				upBtn.disabled = idx === 0;
				upBtn.onclick = () => {
					if (idx <= 0) return;
					const next = [...rules];
					[next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
					base = { ...base, modelPersonas: next };
					save({});
				};

				const downBtn = document.createElement("button");
				downBtn.type = "button";
				downBtn.textContent = "↓";
				downBtn.title = "下移（降低优先级）";
				downBtn.disabled = idx >= rules.length - 1;
				downBtn.onclick = () => {
					if (idx >= rules.length - 1) return;
					const next = [...rules];
					[next[idx + 1], next[idx]] = [next[idx], next[idx + 1]];
					base = { ...base, modelPersonas: next };
					save({});
				};

				const delBtn = document.createElement("button");
				delBtn.type = "button";
				delBtn.textContent = "删除";
				delBtn.onclick = () => {
					modelError("");
					const next = rules.filter((_, i) => i !== idx);
					base = { ...base, modelPersonas: next };
					save({});
				};

				actions.append(upBtn, downBtn, delBtn);
				row.append(matchInput, sel, modeSel, actions);
				rulesList.append(row);
			});
		}

		const newSel = $("new-model-persona");
		if (newSel) {
			const prev = newSel.value;
			fillPersonaSelect(newSel, prev);
		}
		const newModeSel = $("new-model-mode");
		if (newModeSel) {
			const prevMode = newModeSel.value;
			fillModeSelect(newModeSel, prevMode);
		}
		evaluateModelTest();
	}

	function paintList() {
		const allRows = rows();
		const cats = [...new Set(allRows.map(categoryOf).filter(Boolean))];
		const hasUncat = allRows.some((p) => !categoryOf(p));
		const showTabs = cats.length >= 2 || (cats.length === 1 && hasUncat);
		if (!showTabs || (activeCat && !cats.includes(activeCat))) activeCat = "";

		const tabsEl = $("cat-tabs");
		if (tabsEl) {
			const focusedCategory = tabsEl.contains?.(document.activeElement) ? document.activeElement?.dataset?.category : undefined;
			let categoryFocus = null;
			tabsEl.textContent = "";
			tabsEl.hidden = !showTabs;
			if (showTabs) {
				const items = [["", "全部", allRows.length], ...cats.map((c) => [c, c, allRows.filter((p) => categoryOf(p) === c).length])];
				for (const [cid, cname, cnt] of items) {
					const btn = document.createElement("button");
					btn.type = "button";
					btn.dataset.category = cid;
					if (cid === focusedCategory) categoryFocus = btn;
					btn.className = activeCat === cid ? "cat-pill on" : "cat-pill";
					btn.setAttribute("role", "tab");
					btn.setAttribute("aria-selected", activeCat === cid ? "true" : "false");
					btn.textContent = `${cname} (${cnt})`;
					btn.onclick = () => {
						activeCat = cid;
						paintList();
					};
					tabsEl.append(btn);
				}
			}
			categoryFocus?.focus();
		}

		const q = $("q").value.trim().toLowerCase();
		const hits = allRows.filter(
			(p) =>
				(!activeCat || categoryOf(p) === activeCat) &&
				(!q || [p.id, p.name, p.description].some((s) => (s ?? "").toLowerCase().includes(q))),
		);

		const list = $("list");
		const focused = document.activeElement?.dataset?.persona ?? "";
		let again = null;
		$("count").textContent = q || activeCat ? `匹配 ${hits.length} / ${allRows.length}` : `全部 ${allRows.length}`;
		list.textContent = "";
		if (!hits.length) {
			const empty = document.createElement("p");
			empty.className = "empty";
			empty.textContent = rows().length
				? "没有匹配的人设"
				: "人设清单还没生成：跑 node magpie-plugin/gen-personas.mjs";
			list.append(empty);
		}
		for (const p of hits) {
			const on = p.id === picked.persona;
			const b = document.createElement("button");
			b.type = "button";
			b.className = on ? "persona on tool-card is-active" : "persona tool-card";
			b.dataset.persona = p.id;
			if (p.id === focused) again = b;
			b.setAttribute("aria-pressed", on ? "true" : "false");
			b.title = p.description || p.id;
			const top = document.createElement("div");
			top.className = "tool-card-top";
			const identity = document.createElement("div");
			identity.className = "tool-card-id";
			const mark = document.createElement("span");
			mark.className = "tool-icon is-fallback";
			mark.textContent = (p.name || p.id).slice(0, 1).toUpperCase();
			mark.setAttribute("aria-hidden", "true");
			const titles = document.createElement("div");
			titles.className = "tool-card-titles";
			const name = document.createElement("strong");
			name.textContent = p.name || p.id;
			const id = document.createElement("small");
			id.textContent = p.id;
			titles.append(name, id);
			identity.append(mark, titles);
			top.append(identity);
			const desc = document.createElement("span");
			desc.className = "tool-card-description";
			desc.textContent = p.description || "";
			const foot = document.createElement("div");
			foot.className = "tool-card-foot";
			const source = document.createElement("span");
			source.className = "tool-card-meta";
			source.textContent = categoryOf(p);
			const action = document.createElement("span");
			action.className = "tool-card-more";
			action.textContent = on ? "已选择" : "使用人设 →";
			foot.append(source, action);
			b.append(top, desc, foot);
			b.onclick = () => save({ persona: p.id });
			list.append(b);
		}
		if (again) again.focus();
	}

	function paint() {
		$("now-persona").textContent = picked.persona ? nameOf(picked.persona) : "跟随 state.json";
		$("now-mode").textContent = modeText(picked.mode);
		$("mode").value = picked.mode;
		const description = $("now-description");
		if (description) {
			const persona = rows().find((item) => item.id === picked.persona);
			description.textContent = persona?.description || (picked.persona ? "新请求将使用当前人设。" : "使用 agent-purge 的全局人设；模型规则可单独指定。");
		}
		paintList();
		paintStatus();
		paintAgents();
		paintModelRouting();
	}

	function save(patch) {
		failed = "";
		notice = "";
		picked = { ...picked, ...patch };
		paint();
		void flush();
	}

	const formatSaveError = (e) => {
		if (e?.code === "options_too_large") {
			return "保存失败：配置超过 Magpie 1 MiB 上限，请精简或删除部分导入人设后再试。";
		}
		return `保存失败：${e?.message ?? e}`;
	};

	// 串行化 + 合并：点击期间不丢，最终以最后一次选择为准
	async function flush() {
		if (sending) return;
		sending = true;
		try {
			while (sent !== pickKey()) {
				const wait = Math.max(0, RATE_MS + 50 - (Date.now() - lastAt));
				if (wait) await new Promise((r) => setTimeout(r, wait));
				const latestKey = pickKey();
				const body = { ...base, persona: picked.persona, mode: picked.mode };
				lastAt = Date.now();
				let saved = body;
				try {
					saved = (await magpie.options.set(body)) ?? body;
				} catch (e) {
					failed = formatSaveError(e);
					if (pickKey() === latestKey) {
						base = cloneOpts(confirmed);
						picked = { persona: confirmed.persona ?? "", mode: confirmed.mode ?? "" };
						scopeMode = null;
						paint();
						paintImport();
						return;
					}
					sent = "";
					continue;
				}
				confirmed = typeof saved === "object" && saved ? cloneOpts({ ...body, ...saved }) : cloneOpts(body);
				if (pickKey() === latestKey) {
					base = cloneOpts(confirmed);
					sent = pickKey();
					paintStatus();
					paintImport();
				} else {
					for (const [k, v] of Object.entries(confirmed)) {
						if (!(k in body) && !(k in base)) base[k] = v;
					}
					sent = "";
				}
			}
		} finally {
			sending = false;
			paintStatus();
		}
	}

	async function refreshOptions() {
		if (sending || sent !== pickKey()) return;
		try {
			const fresh = cloneOpts((await magpie.options.get()) ?? {});
			if (sending || sent !== pickKey()) return;
			if (JSON.stringify(fresh) === JSON.stringify(confirmed)) return;
			confirmed = fresh;
			base = cloneOpts(fresh);
			picked = { persona: base.persona ?? "", mode: base.mode ?? "" };
			scopeMode = null;
			sent = pickKey();
			paint();
			paintImport();
		} catch {
			/* 刷新失败保留当前视图 */
		}
	}

	for (const [value, text] of MODES) $("mode").append(new Option(text, value));

	// 先拿到完整 options 再开放交互：否则这期间的点击会用空 base 组 body，把 agents 写没
	try {
		confirmed = cloneOpts((await magpie.options.get()) ?? {});
		base = cloneOpts(confirmed);
	} catch (e) {
		$("status").hidden = false;
		$("status").dataset.state = "error";
		$("status").textContent = `读不到当前 options：${e?.message ?? e}`;
		return;
	}
	picked = { persona: base.persona ?? "", mode: base.mode ?? "" };
	sent = pickKey();
	paint();
	$("mode").onchange = (e) => save({ mode: e.target.value });
	$("q").oninput = () => paintList();

	const copyBtn = $("copy-opts-btn");
	if (copyBtn) {
		copyBtn.onclick = async () => {
			if (typeof magpie?.copy !== "function") {
				failed = "当前宿主不支持剪贴板复制。";
				notice = "";
				paintStatus();
				return;
			}
			const payload = JSON.stringify({ ...base, persona: picked.persona, mode: picked.mode }, null, 2);
			try {
				await magpie.copy(payload);
				failed = "";
				notice = "已复制当前配置 JSON";
				paintStatus();
			} catch (e) {
				failed = `复制失败：${e?.message ?? e}`;
				notice = "";
				paintStatus();
			}
		};
	}

	const sAll = $("scope-all");
	const sInc = $("scope-include");
	const sExc = $("scope-exclude");
	if (sAll) sAll.onchange = () => changeScope("all");
	if (sInc) sInc.onchange = () => changeScope("include");
	if (sExc) sExc.onchange = () => changeScope("exclude");

	const customInput = $("custom-agent");
	const addBtn = $("add-agent-btn");
	const handleAddAgent = () => {
		if (!customInput) return;
		const val = customInput.value.trim().toLowerCase();
		if (!val || !/^[a-zA-Z0-9._-]+$/.test(val)) return;
		if (!extraAgents.includes(val)) extraAgents.push(val);
		customInput.value = "";
		const scope = currentScope();
		if (scope === "all") {
			changeScope("include");
			toggleAgent(val, true);
		} else {
			toggleAgent(val, true);
		}
	};
	if (addBtn) addBtn.onclick = handleAddAgent;
	if (customInput) customInput.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); handleAddAgent(); } };

	const clearBtn = $("clear-persona-btn");
	const resumeBtn = $("resume-model-routing");
	if (clearBtn) clearBtn.onclick = () => save({ persona: "" });
	if (resumeBtn) resumeBtn.onclick = () => save({ persona: "" });

	const addModelRule = () => {
		const matchEl = $("new-model-match");
		const selEl = $("new-model-persona");
		const modeEl = $("new-model-mode");
		if (!matchEl || !selEl) return;
		const match = matchEl.value.trim();
		const persona = selEl.value;
		const mode = modeEl?.value || "";
		if (!isValidRegex(match)) {
			modelError("请输入有效的模型关键词（如 claude、deepseek）");
			return;
		}
		modelError("");
		const entry = mode ? { match, persona, mode } : { match, persona };
		const next = [...modelRules(), entry];
		matchEl.value = "";
		base = { ...base, modelPersonas: next };
		save({});
	};
	const addModelBtn = $("add-model-rule");
	const newMatchInput = $("new-model-match");
	const testModelInput = $("test-model-input");
	if (addModelBtn) addModelBtn.onclick = addModelRule;
	if (newMatchInput) newMatchInput.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); addModelRule(); } };
	if (testModelInput) testModelInput.oninput = () => evaluateModelTest();

	// —— 导入人设 md ——
	const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
	const MAX_TEXT = 64 * 1024;
	const MAX_COUNT = 30;
	const metaOf = (raw) => {
		const out = { name: "", description: "", category: "" };
		const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
		if (!m) return out;
		for (const line of m[1].split(/\r?\n/)) {
			const kv = /^\s*(name|title|description|category)\s*:\s*(.+)$/i.exec(line);
			if (!kv) continue;
			const k = kv[1].toLowerCase();
			const val = kv[2].trim().replace(/^["']|["']$/g, "");
			if (k === "description") out.description = val;
			else if (k === "category") out.category = val;
			else out.name = val;
		}
		return out;
	};
	const importError = (msg) => {
		const el = $("import-err");
		el.hidden = !msg;
		el.dataset.state = msg ? "error" : "";
		el.textContent = msg || "";
	};
	const resetForm = () => {
		importError("");
		$("body").value = "";
		$("pid").value = "";
		$("pname").value = "";
		$("file").value = "";
	};
	const deleteImported = (id) => {
		if (modelRules().some((r) => String(r?.persona ?? "").trim() === id)) {
			return importError(`按模型路由规则正在引用「${id}」：请先在「按模型指定人设」中改选或删除对应规则。`);
		}
		importError("");
		base = { ...base, inlinePersonas: inline().filter((p) => p.id !== id) };
		const patch = picked.persona === id ? { persona: "" } : {};
		paintImport();
		save(patch);
	};
	const paintImport = () => {
		const list = inline();
		$("import-count").textContent = list.length ? `已导入 ${list.length} 个` : "还没有导入";
		$("del-all").hidden = !list.length;
		const box = $("imported-list");
		if (!box) return;
		box.textContent = "";
		box.hidden = !list.length;
		for (const p of list) {
			const pill = document.createElement("span");
			pill.className = "imported-pill";
			pill.dataset.persona = p.id;
			const label = document.createElement("span");
			label.textContent = p.name || p.id;
			pill.append(label);
			if (p.name && p.name !== p.id) {
				const code = document.createElement("code");
				code.textContent = p.id;
				pill.append(code);
			}
			const del = document.createElement("button");
			del.type = "button";
			del.className = "imported-del";
			del.textContent = "×";
			del.title = `删除 ${p.name || p.id}`;
			del.setAttribute("aria-label", `删除导入人设 ${p.name || p.id}`);
			del.onclick = () => deleteImported(p.id);
			pill.append(del);
			box.append(pill);
		}
	};

	$("file").onchange = async (e) => {
		const f = e.target.files?.[0];
		if (!f) return;
		let raw = "";
		try {
			raw = await f.text();
		} catch (err) {
			importError(`读不了这个文件：${err?.message ?? err}`);
			return;
		}
		importError("");
		$("body").value = raw;
		const meta = metaOf(raw);
		if (meta.name) $("pname").value = meta.name;
		if (!$("pid").value.trim()) {
			const guess = String(f.name ?? "").replace(/\.(md|markdown|txt)$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-");
			if (guess) $("pid").value = guess.replace(/^[^A-Za-z0-9]+/, "").slice(0, 64);
		}
	};

	$("import-save").onclick = () => {
		const text = $("body").value.trim();
		const id = $("pid").value.trim();
		if (!text) return importError("正文是空的：先选一个 .md 文件，或者把正文贴进来。");
		if (text.length > MAX_TEXT) return importError(`正文 ${text.length} 字，超过 ${MAX_TEXT / 1024}KB 上限，删掉一些再存。`);
		if (!ID_RE.test(id)) return importError("id 只能用字母、数字、点、下划线、连字符，并以字母或数字开头（例：my-persona）。");
		if (fixed().some((p) => p.id === id)) return importError(`id「${id}」和内置人设重名，换一个。`);
		if (inline().length >= MAX_COUNT && !inline().some((p) => p.id === id)) {
			return importError(`最多 ${MAX_COUNT} 个导入人设：先删掉一些再导入。`);
		}
		const meta = metaOf(text);
		const name = $("pname").value.trim() || meta.name || id;
		const entry = meta.category ? { id, name, text, category: meta.category } : { id, name, text };
		base = { ...base, inlinePersonas: [...inline().filter((p) => p.id !== id), entry] };
		resetForm();
		paintImport();
		save({ persona: id });
	};

	$("import-reset").onclick = () => resetForm();

	$("del-all").onclick = () => {
		const inlineIds = new Set(inline().map((p) => p.id));
		if (modelRules().some((r) => inlineIds.has(String(r?.persona ?? "").trim()))) {
			return importError("有按模型路由规则正在引用导入人设：请先在「按模型指定人设」中改选或删除对应规则。");
		}
		importError("");
		const selected = inlineIds.has(picked.persona);
		base = { ...base, inlinePersonas: [] };
		if (selected) picked = { ...picked, persona: "" };
		paintImport();
		save({});
	};

	paintImport();
	if (typeof magpie?.onVisibility === "function") {
		magpie.onVisibility((visible) => {
			if (!visible) return;
			void refreshOptions();
			void loadHostHints();
		});
	}
	void loadHostHints();
})();
