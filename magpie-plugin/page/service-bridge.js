// 服务页面继续使用 Magpie 的 postMessage 桥接契约。
(() => {
	const pending = new Map();
	const themeListeners = [];
	const visibilityListeners = [];
	let sequence = 0;
	function call(method, params) {
		const id = ++sequence;
		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => { pending.delete(id); reject(new Error("Magpie 桥接响应超时，请刷新页面")); }, 15000);
			pending.set(id, { resolve, reject, timeout });
			parent.postMessage({ magpie: 1, id, method, params }, "*");
		});
	}
	function paint(theme) {
		if (!theme) return;
		const root = document.documentElement;
		root.dataset.theme = theme.dark ? "dark" : "light";
		root.lang = theme.lang || "zh-CN";
		root.style.colorScheme = theme.dark ? "dark" : "light only";
		root.toggleAttribute("data-magpie-wall", !!theme.wall);
		for (const [key, value] of Object.entries(theme.tokens || {})) root.style.setProperty(`--magpie-${key}`, value);
	}
	const api = {
		theme: null, visible: true,
		options: { get: () => call("options.get"), set: options => call("options.set", { options }) },
		read: (name, params) => call("read", { name, params }),
		copy: text => call("text.copy", { text }),
		onTheme: listener => themeListeners.push(listener),
		onVisibility: listener => visibilityListeners.push(listener),
	};
	globalThis.magpie = api;
	addEventListener("message", event => {
		if (event.source !== parent || event.data?.magpie !== 1) return;
		const message = event.data;
		if (message.event === "theme") {
			api.theme = message.data;
			paint(message.data);
			for (const listener of themeListeners) listener(message.data);
			return;
		}
		if (message.event === "visibility") {
			api.visible = !!message.data?.visible;
			for (const listener of visibilityListeners) listener(api.visible);
			return;
		}
		const waiting = pending.get(message.id);
		if (!waiting) return;
		pending.delete(message.id);
		clearTimeout(waiting.timeout);
		if (message.error) waiting.reject(Object.assign(new Error(message.error), typeof message.code === "string" ? { code: message.code } : {}));
		else waiting.resolve(message.result);
	});
	try { paint(JSON.parse(new URLSearchParams(location.search).get("theme") || "null")); } catch {}
	api.ready = call("hello").then(async theme => {
		api.theme = theme;
		api.visible = theme.visible !== false;
		paint(theme);
		try {
			let response;
			const deadline = Date.now() + 45000;
			for (;;) {
				try { response = await fetch("api/personas", { headers: { "x-agent-purge-session": document.querySelector('meta[name="agent-purge-session"]').content }, signal: AbortSignal.timeout(12000) }); }
				catch (error) { if (Date.now() >= deadline) throw error; }
				if (response && response.status !== 502 && response.status !== 503) break;
				if (Date.now() >= deadline) throw new Error("规则服务重载未完成，请刷新页面");
				await new Promise(resolve => setTimeout(resolve, 500));
			}
			const value = await response.json();
			if (!response.ok) throw new Error(value.error || "无法读取本地人设");
			window.PERSONAS = value.diskPersonas;
		} catch (error) {
			window.PERSONAS = [];
			const status = document.getElementById("boot-status");
			status.hidden = false;
			status.textContent = error.message;
			status.className = "status error";
		}
		return theme;
	});
})();
