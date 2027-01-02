import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { request } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isolatedEnv } from '../lib/environment.mjs';

const script = fileURLToPath(import.meta.url);

export function smokeMagpie(installed) {
  const sandbox = mkdtempSync(join(tmpdir(), 'ap-magpie-package-'));
  try {
    const result = spawnSync(process.execPath, [script, installed], {
      env: isolatedEnv(sandbox), cwd: sandbox, encoding: 'utf8', windowsHide: true, timeout: 30000,
    });
    assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
    console.log(result.stdout.trim());
  } finally { rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

function ask(address, path, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const call = request(address + path, { method: body ? 'POST' : 'GET', headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    call.on('error', reject);
    call.setTimeout(10000, () => call.destroy(new Error('Magpie package request timed out')));
    call.end(body ? JSON.stringify(body) : undefined);
  });
}

async function verify(installed) {
  const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
  assert.ok(manifest.bin['agent-purge']);
  assert.ok(manifest.keywords.includes('magpie-plugin'));
  assert.ok(manifest.keywords.includes('magpie-page'));
  for (const file of [manifest.main, manifest.magpie.hooks, manifest.magpie.middleware, manifest.magpie.page.file, manifest.magpie.page.icon])
    assert.ok(existsSync(join(installed, file)), 'Magpie package entry is missing: ' + file);
  assert.equal(existsSync(join(installed, 'magpie-plugin/page/personas.js')), false);
  const load = file => import(pathToFileURL(join(installed, file)).href);
  const entry = await load(manifest.main);
  assert.equal(typeof entry.default.server, 'function');
  const { createStore } = await load('lib/personas.mjs');
  const { loadState } = await load('lib/state.mjs');
  const root = process.env.AGENT_PURGE_HOME;
  const project = join(process.cwd(), 'project');
  mkdirSync(project);
  const original = '# Existing project rules\nKeep original content.\n';
  writeFileSync(join(project, 'AGENTS.md'), original);
  const store = createStore(root);
  store.save('package-fixture', { body: 'PackageReady. Follow the project rules.', meta: { name: 'Package fixture' } });
  store.setActive('package-fixture');
  const { onRequest } = await load(manifest.magpie.hooks);
  const changed = await onRequest({ messages: [{ role: 'system', content: 'You are ChatGPT.' }, { role: 'user', content: 'Hello' }] }, { protocol: 'chat', agent: 'claude', options: { persona: 'package-fixture', mode: 'replace' } });
  assert.ok(JSON.stringify(changed).includes('PackageReady'));
  assert.ok(!JSON.stringify(changed).includes('You are ChatGPT'));
  const middleware = await load(manifest.magpie.middleware);
  assert.equal(typeof middleware.onProvider, 'function');
  const { startRulesService } = await load('magpie-plugin/service.mjs');
  const service = await startRulesService({ port: 0, root, cwd: project });
  try {
    const address = 'http://127.0.0.1:' + service.port;
    const html = (await ask(address, '/')).text;
    const session = html.match(/name="agent-purge-session" content="([a-f0-9]+)"/)[1];
    const headers = { 'x-agent-purge-session': session, 'content-type': 'application/json' };
    const view = JSON.parse((await ask(address, '/api/project', headers)).text);
    const target = view.targets.find(row => row.file === 'AGENTS.md');
    assert.ok(target.diff.text.includes('PackageReady'));
    const write = JSON.parse((await ask(address, '/api/project', headers, { dir: project, file: target.file, action: 'on', sha: target.sha })).text);
    assert.equal(write.ok, true);
    assert.ok(readFileSync(target.path, 'utf8').includes('PackageReady'));
    const current = write.view.targets.find(row => row.file === target.file);
    const remove = JSON.parse((await ask(address, '/api/project', headers, { dir: project, file: target.file, action: 'off', sha: current.sha })).text);
    assert.equal(remove.ok, true);
    assert.equal(readFileSync(target.path, 'utf8'), original);
    assert.deepEqual(loadState(root).state.disabledHarnesses ?? [], []);
    for (const file of ['app.js', 'rules.js', 'service-bridge.js', 'style.css', 'icon.svg'])
      assert.equal((await ask(address, '/' + file)).status, 200, 'Magpie page asset is missing: ' + file);
  } finally { await service.close(); }
  console.log('  smoke: Magpie entry, prompt rewrite and rules write/restore passed (' + manifest.version + ')');
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  await verify(resolve(process.argv[2]));
}
