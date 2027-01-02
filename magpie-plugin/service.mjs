import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createStore, isValidId } from "../lib/personas.mjs";
import { createRulesApi } from "../lib/rules-api.mjs";
import { dataHome } from "../lib/home.mjs";
import { withControlLock } from "../lib/control.mjs";

const pageRoot = join(dirname(fileURLToPath(import.meta.url)), "page");
const contentTypes = {
	"app.js": "text/javascript",
	"rules.js": "text/javascript",
	"service-bridge.js": "text/javascript",
	"style.css": "text/css",
	"icon.svg": "image/svg+xml",
};
const policy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' http://127.0.0.1:* http://localhost:* http://wails.localhost wails:";
const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const stripFront = raw => String(raw).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();

function serviceSession(root) {
	return withControlLock(root, () => {
		const file = join(root, ".magpie-rules-key");
		let saved = "";
		try { saved = readFileSync(file, "utf8").trim(); }
		catch (error) { if (error.code !== "ENOENT") throw error; }
		if (/^[a-f0-9]{64}$/.test(saved)) return saved;
		const session = randomBytes(32).toString("hex");
		writeFileSync(file, session, { mode: 0o600 });
		return session;
	});
}

function createPluginStore(root, getOptions) {
	const disk = createStore(root);
	function imported() {
		const rows = getOptions().inlinePersonas;
		return Array.isArray(rows) ? rows.filter(row => row && isValidId(row.id) && typeof row.text === "string" && row.text.trim()) : [];
	}
	function read(id) {
		const row = imported().find(item => item.id === id);
		return row ? { id, body: stripFront(row.text), meta: { name: row.name || id, description: row.description || "" }, inline: true } : disk.read(id);
	}
	function list() {
		const merged = new Map(imported().map(row => [row.id, read(row.id)]));
		for (const row of disk.list()) if (!merged.has(row.id)) merged.set(row.id, row);
		return [...merged.values()];
	}
	return { read, list, activeId: disk.activeId, disk };
}

function localHost(request) {
	try {
		const host = request.headers.host;
		const url = new URL(`http://${host}`);
		return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && !url.username && !url.password &&
			url.host === String(host).toLowerCase() && Number(url.port || 80) === request.socket.localPort;
	} catch { return false; }
}

function send(response, status, value, contentType = "application/json") {
	response.writeHead(status, {
		"content-type": `${contentType}; charset=utf-8`,
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
		"referrer-policy": "no-referrer",
		"content-security-policy": policy,
	});
	response.end(contentType === "application/json" ? JSON.stringify(value) : value);
}

async function readBody(request) {
	if (!/^application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|$)/i.test(request.headers["content-type"] || "")) {
		request.resume();
		throw httpError(415, "请求应为 JSON");
	}
	const chunks = [];
	let size = 0;
	for await (const chunk of request) {
		size += chunk.length;
		if (size > 2 * 1024 * 1024) throw httpError(413, "请求超过 2 MiB");
		chunks.push(chunk);
	}
	let value;
	try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
	catch { throw httpError(400, "JSON 格式无效"); }
	if (!value || typeof value !== "object" || Array.isArray(value)) throw httpError(400, "JSON 应为对象");
	return value;
}

function listen(server, port) {
	return new Promise((resolve, reject) => {
		const failed = error => { server.off("listening", ready); reject(error); };
		const ready = () => { server.off("error", failed); resolve(); };
		server.once("error", failed);
		server.once("listening", ready);
		server.listen(port, "127.0.0.1");
	});
}

export async function startRulesService({ port = 7791, root = dataHome(), cwd = process.cwd(), getOptions = () => ({}) } = {}) {
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("规则服务端口无效");
	const session = serviceSession(root);
	const store = createPluginStore(root, getOptions);
	const rules = createRulesApi({ root, cwd, store, manageChannels: false });
	const html = readFileSync(join(pageRoot, "index.html"), "utf8")
		.replace('<meta charset="utf-8">', `<meta charset="utf-8"><meta name="agent-purge-session" content="${session}">`)
		.replace('src="_magpie/bridge.js"', 'src="service-bridge.js"')
		.replace('<script src="boot.js" defer></script>', '<script src="app.js" defer></script><script src="rules.js" defer></script>')
		.replace('id="plugin-ui" hidden', 'id="plugin-ui"')
		.replace('id="boot-status"', 'id="boot-status" hidden');

	async function handle(request, response) {
		if (!localHost(request)) return send(response, 403, { error: "只接受本机 Host" });
		const url = new URL(request.url, "http://127.0.0.1");
		const path = url.pathname;
		if (request.method === "GET" && (path === "/" || path === "/index.html")) return send(response, 200, html, "text/html");
		if (request.method === "GET" && Object.hasOwn(contentTypes, path.slice(1))) {
			return send(response, 200, readFileSync(join(pageRoot, path.slice(1))), contentTypes[path.slice(1)]);
		}
		if (request.method === "GET" && /^\/assets\/[a-zA-Z0-9._-]+\.(png|jpe?g|webp|ico|svg)$/.test(path)) {
			const mime = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", ico: "image/x-icon", svg: "image/svg+xml" };
			return send(response, 200, readFileSync(join(pageRoot, path.slice(1))), mime[path.split(".").at(-1)]);
		}
		if (request.method === "GET" && path === "/api/instance") return send(response, 200, { app: "agent-purge-magpie", pid: process.pid });
		if (request.method === "OPTIONS" && path.startsWith("/api/") && request.headers.origin === "null") {
			response.writeHead(204, { "access-control-allow-origin": "null", "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type, x-agent-purge-session" });
			return response.end();
		}
		if (request.headers.origin === "null") response.setHeader("access-control-allow-origin", "null");
		if (request.headers["x-agent-purge-session"] !== session) return send(response, 401, { error: "规则服务已重新加载，请刷新页面" });
		if (request.method === "GET" && path === "/api/personas") {
			const explicit = getOptions().persona;
			return send(response, 200, {
				personas: store.list().map(row => ({ id: row.id, name: row.meta.name || row.id, description: row.meta.description || "", source: row.inline ? "plugin" : "local" })),
				diskPersonas: store.disk.list().map(row => ({ id: row.id, name: row.meta.name || row.id, description: row.meta.description || "", category: row.meta.category || "" })),
				defaultPersona: explicit && store.read(explicit) ? explicit : store.activeId(),
			});
		}
		if (request.method === "GET" && path === "/api/project") {
			return send(response, 200, rules.view(url.searchParams.get("dir"), { scope: url.searchParams.get("scope"), persona: url.searchParams.get("persona"), action: url.searchParams.get("action") === "off" ? "off" : "on" }));
		}
		if (request.method === "POST" && path === "/api/project") return send(response, 200, rules.save(await readBody(request)));
		return send(response, 404, { error: "接口不存在" });
	}

	const server = createServer((request, response) => {
		handle(request, response).catch(error => {
			if (!response.headersSent) send(response, error.statusCode || (error.code === "ENOENT" ? 404 : 500), { error: error.message });
			else response.end();
		});
	});
	const deadline = Date.now() + 6000;
	for (;;) {
		try { await listen(server, port); break; }
		catch (error) {
			if (error.code !== "EADDRINUSE" || Date.now() >= deadline) throw error;
			await new Promise(resolve => setTimeout(resolve, 200));
		}
	}
	server.unref();
	return {
		port: server.address().port,
		close: () => new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeIdleConnections?.(); }),
	};
}
