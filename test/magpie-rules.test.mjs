import "./isolate.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { get } from "node:http";
import { startRulesService } from "../magpie-plugin/service.mjs";
import { createStore } from "../lib/personas.mjs";
import { projectInstall } from "../lib/project.mjs";
import { loadState, patchState } from "../lib/state.mjs";

let fixturePort = 18960;

async function fixture(context, options = {}) {
	const base = mkdtempSync(join(tmpdir(), "ap-magpie-rules-"));
	const root = join(base, "data");
	const project = join(base, "project");
	mkdirSync(project, { recursive: true });
	const store = createStore(root);
	store.save("test-rules", { meta: { name: "规则测试" }, body: "规则测试正文" });
	store.setActive("test-rules");
	let pluginOptions = options;
	const service = await startRulesService({ port: fixturePort++, root, cwd: project, getOptions: () => pluginOptions });
	context.after(async () => { await service.close(); rmSync(base, { recursive: true, force: true }); });
	const address = `http://127.0.0.1:${service.port}`;
	const html = await (await fetch(address)).text();
	const session = html.match(/name="agent-purge-session" content="([a-f0-9]+)"/)[1];
	async function request(path, body, headers = {}) {
		const response = await fetch(`${address}/api/${path}`, {
			method: body ? "POST" : "GET",
			headers: { "x-agent-purge-session": session, ...(body ? { "content-type": "application/json" } : {}), ...headers },
			body: body ? JSON.stringify(body) : undefined,
		});
		return { status: response.status, headers: response.headers, value: await response.json() };
	}
	return { base, root, project, store, address, html, session, request, setOptions: value => { pluginOptions = value; } };
}

test("Magpie 规则服务复用文件分组与差异，读取时不写规则文件", async context => {
	const f = await fixture(context);
	assert.ok(f.html.includes('src="service-bridge.js"'));
	assert.ok(f.html.includes('src="rules.js"'));
	assert.ok(!f.html.includes('id="plugin-ui" hidden'));
	const result = await f.request("project");
	assert.equal(result.status, 200);
	const agents = result.value.targets.filter(row => row.file === "AGENTS.md");
	assert.equal(agents.length, 1);
	assert.ok(agents[0].readers.includes("codex"));
	assert.ok(agents[0].readers.includes("pi"));
	assert.ok(agents[0].diff.text.includes("规则测试正文"));
	assert.equal(existsSync(join(f.project, "AGENTS.md")), false);
});

test("Magpie 规则服务追加、重复写入与移除逐字节还原", async context => {
	const f = await fixture(context);
	const file = join(f.project, "CLAUDE.md");
	const original = "# 已有规则\r\n保留本地内容\r\n";
	writeFileSync(file, original);
	const view = (await f.request("project")).value;
	const row = view.targets.find(target => target.file === "CLAUDE.md");
	const first = await f.request("project", { dir: f.project, file: row.file, action: "on", sha: row.sha });
	assert.equal(first.value.ok, true);
	const installed = readFileSync(file, "utf8");
	assert.ok(installed.startsWith(original.trimEnd()));
	assert.ok(installed.includes("规则测试正文"));
	const current = first.value.view.targets.find(target => target.file === row.file);
	const repeated = await f.request("project", { dir: f.project, file: row.file, action: "on", sha: current.sha });
	assert.equal(repeated.value.ok, true);
	assert.equal((readFileSync(file, "utf8").match(/# >>> agent-purge/g) || []).length, 1);
	const removal = (await f.request("project?action=off")).value.targets.find(target => target.file === row.file);
	assert.ok(removal.diff.text.includes("- 规则测试正文"));
	assert.equal(removal.after, original);
	const removed = await f.request("project", { dir: f.project, file: row.file, action: "off", sha: removal.sha });
	assert.equal(removed.value.ok, true);
	assert.equal(readFileSync(file, "utf8"), original);
	assert.equal(removed.value.view.history[0].action, "remove");
});

test("Magpie 规则服务为插件导入的人设保留相同身份与正文", async context => {
	const f = await fixture(context, { persona: "inline-rule", inlinePersonas: [{ id: "inline-rule", name: "导入规则", text: "---\nname: 导入规则\n---\n导入正文" }] });
	const metadata = (await f.request("personas")).value;
	assert.equal(metadata.defaultPersona, "inline-rule");
	assert.equal(metadata.personas.find(row => row.id === "inline-rule").source, "plugin");
	const view = (await f.request("project?persona=inline-rule")).value;
	const row = view.targets.find(target => target.file === "AGENTS.md");
	const result = await f.request("project", { dir: f.project, file: row.file, persona: "inline-rule", action: "on", sha: row.sha });
	assert.equal(result.value.ok, true);
	assert.ok(readFileSync(row.path, "utf8").includes("导入正文"));
	assert.ok(!readFileSync(row.path, "utf8").includes("name:"));
	assert.equal(result.value.view.targets.find(target => target.file === row.file).writtenPersona, "inline-rule");
});

test("Magpie 规则服务按文件移除共享读取方", async context => {
	const f = await fixture(context);
	const file = join(f.project, "AGENTS.md");
	writeFileSync(file, "保留共享规则\n");
	for (const id of ["pi", "omp"]) assert.ok(!projectInstall(id, { root: f.root, dir: f.project, active: "共享正文" }).error);
	const view = (await f.request("project")).value;
	const row = view.targets.find(target => target.file === "AGENTS.md");
	const result = await f.request("project", { dir: f.project, file: row.file, action: "off", sha: row.sha });
	assert.equal(result.value.ok, true);
	assert.equal(result.value.results.length, 2);
	assert.equal(readFileSync(file, "utf8"), "保留共享规则\n");
	assert.equal(result.value.view.targets.find(target => target.file === row.file).selected, false);
	assert.deepEqual(loadState(f.root).state.disabledHarnesses ?? [], []);
});

test("Magpie 规则文件移除清理已有项目登记并保留软件开关", async context => {
	const f = await fixture(context);
	assert.ok(!projectInstall("pi", { root: f.root, dir: f.project, active: "共享正文" }).error);
	patchState(f.root, { armed: { pi: ["project"] }, disabledHarnesses: ["codex"] });
	const row = (await f.request("project")).value.targets.find(target => target.file === "AGENTS.md");
	const result = await f.request("project", { dir: f.project, file: row.file, action: "off", sha: row.sha });
	assert.equal(result.value.ok, true);
	assert.deepEqual(loadState(f.root).state.disabledHarnesses, ["codex"]);
	assert.ok(!loadState(f.root).state.armed.pi?.includes("project"));
});

test("Magpie 规则服务拒绝预览后文件被修改和新增的冲突", async context => {
	const f = await fixture(context);
	const view = (await f.request("project")).value;
	const row = view.targets.find(target => target.file === "CLAUDE.md");
	writeFileSync(row.path, "外部编辑\n");
	const result = await f.request("project", { dir: f.project, file: row.file, action: "on", sha: row.sha });
	assert.equal(result.status, 409);
	assert.equal(readFileSync(row.path, "utf8"), "外部编辑\n");
	const changed = (await f.request("project")).value.targets.find(target => target.file === row.file);
	writeFileSync(row.path, "第二次外部编辑\n");
	assert.equal((await f.request("project", { dir: f.project, file: row.file, action: "on", sha: changed.sha })).status, 409);
	assert.equal(readFileSync(row.path, "utf8"), "第二次外部编辑\n");
});

test("Magpie 规则服务全局目录沿用主项目备份还原", async context => {
	const f = await fixture(context);
	const previous = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = join(f.base, "claude");
	context.after(() => { process.env.CLAUDE_CONFIG_DIR = previous; });
	mkdirSync(process.env.CLAUDE_CONFIG_DIR);
	const file = join(process.env.CLAUDE_CONFIG_DIR, "CLAUDE.md");
	writeFileSync(file, "全局原文\n");
	const view = (await f.request("project?scope=global")).value;
	const row = view.targets.find(target => target.id === "claude");
	assert.equal(row.path, file);
	const saved = await f.request("project", { scope: "global", id: row.id, action: "on", sha: row.sha });
	assert.equal(saved.value.ok, true);
	const current = saved.value.view.targets.find(target => target.id === row.id);
	const removed = await f.request("project", { scope: "global", id: row.id, action: "off", sha: current.sha });
	assert.equal(removed.value.ok, true);
	assert.equal(readFileSync(file, "utf8"), "全局原文\n");
});

test("Magpie 规则服务会话校验和沙箱跨域按契约工作", async context => {
	const f = await fixture(context);
	assert.equal((await fetch(`${f.address}/api/project`)).status, 401);
	const stale = await fetch(`${f.address}/api/project`, { headers: { origin: "null", "x-agent-purge-session": "stale" } });
	assert.equal(stale.status, 401);
	assert.equal(stale.headers.get("access-control-allow-origin"), "null");
	const foreignHost = await new Promise((resolve, reject) => {
		get(`${f.address}/api/project`, { headers: { host: "foreign.example" } }, response => { response.resume(); resolve(response.statusCode); }).on("error", reject);
	});
	assert.equal(foreignHost, 403);
	const sandboxed = await f.request("project", undefined, { origin: "null" });
	assert.equal(sandboxed.status, 200);
	assert.equal(sandboxed.headers.get("access-control-allow-origin"), "null");
	assert.equal((await fetch(f.address, { headers: { origin: "null" } })).headers.get("access-control-allow-origin"), null);
	const preflight = await fetch(`${f.address}/api/project`, { method: "OPTIONS", headers: { origin: "null", "access-control-request-headers": "x-agent-purge-session" } });
	assert.equal(preflight.status, 204);
	assert.equal((await f.request("project", { file: "../other.md", action: "on" })).status, 400);
});

test("Magpie 宿主重载后规则页面继续使用同一会话", async context => {
	const f = await fixture(context);
	const another = await startRulesService({ port: fixturePort++, root: f.root, cwd: f.project });
	context.after(() => another.close());
	const response = await fetch(`http://127.0.0.1:${another.port}/api/project`, { headers: { "x-agent-purge-session": f.session } });
	assert.equal(response.status, 200);
});

test("Magpie 相对目录基于服务的项目目录解析", async context => {
	const f = await fixture(context);
	const child = join(f.project, "child");
	mkdirSync(child);
	const response = await f.request("project?dir=child");
	assert.equal(response.status, 200);
	assert.equal(response.value.dir, child);
});
