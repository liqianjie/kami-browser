// Explicit real-browser check of several accounts through MCP: two environments with
// different fingerprints and sign-ins, created, opened on demand and driven at the same time
// with spaceId. Launches its own background QA instance (fresh profile, mock keychain), so the
// user's KamiBrowser and data are untouched. Requires a verified dev build.
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { verifyNativeBuild } from '../../native/tools/verify-build.mjs';

verifyNativeBuild();
const fixture = http.createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (request.url.startsWith('/set')) response.setHeader('Set-Cookie', 'kami_account=A; Path=/; SameSite=Lax');
  // The page writes the identity it sees into its own text, so page tools can read it.
  response.end(`<title>account</title><p id="out">loading</p><script>
    document.getElementById('out').textContent = 'tz=' + Intl.DateTimeFormat().resolvedOptions().timeZone +
      ' lang=' + navigator.language + ' cookie=[' + document.cookie + ']';
  </script>`);
});
fixture.listen(0, '127.0.0.1');
await once(fixture, 'listening');
const base = `http://127.0.0.1:${fixture.address().port}`;

const launcher = new URL('../../native/tests/launch-background-qa.sh', import.meta.url).pathname;
const profileFile = `/tmp/kami-mcp-accounts-${process.pid}`;
execFileSync('/bin/sh', [launcher], { stdio: 'ignore', env: { ...process.env, KAMI_QA_PROFILE_FILE: profileFile } });
const userData = readFileSync(profileFile, 'utf8').trim();

const child = spawn(process.execPath, [new URL('../server.mjs', import.meta.url).pathname], {
  stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, KAMI_BROWSER_USER_DATA_DIR: userData, KAMI_AGENT_ENDPOINT: '' } });
const waiting = new Map();
let next = 0;
setTimeout(() => { console.log(JSON.stringify({ status: 'timeout' })); process.exit(2); }, 180000).unref();
createInterface({ input: child.stdout }).on('line', (line) => { const message = JSON.parse(line); waiting.get(message.id)?.(message); waiting.delete(message.id); });
const call = (name, args = {}) => new Promise((resolve) => {
  const id = ++next; waiting.set(id, ({ result }) => resolve(result));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
});
const ok = async (name, args) => { const result = await call(name, args); if (result.isError) throw new Error(`${name}: ${result.content[0].text}`); return result.structuredContent; };
const passed = [];
try {
  const a = (await ok('environment_create', { name: '账号 A', template: 'jp-tokyo' })).environment;
  const b = (await ok('environment_create', { name: '账号 B', template: 'de-berlin' })).environment;
  const listed = (await ok('environments_list')).environments;
  assert.equal(listed.find((environment) => environment.id === a.id)?.identity?.timezone, 'Asia/Tokyo');
  passed.push('environments listed with their fingerprint');

  const taskA = (await ok('task_start', { name: 'account A', url: `${base}/set`, environment: a.id })).task.spaceId;
  const taskB = (await ok('task_start', { name: 'account B', url: `${base}/show`, environment: b.id })).task.spaceId;
  assert.notEqual(taskA, taskB);
  assert.equal((await ok('task_list')).tasks.length, 2);
  passed.push('closed environments opened on demand, two tasks at once');

  await ok('page_wait', { spaceId: taskA, text: 'tz=Asia/Tokyo' });
  await ok('page_navigate', { spaceId: taskA, url: `${base}/show` });
  await ok('page_wait', { spaceId: taskA, text: 'kami_account=A' });
  await ok('page_wait', { spaceId: taskB, text: 'tz=Europe/Berlin' });
  await ok('page_navigate', { spaceId: taskB, url: `${base}/show?again` });
  const textB = (await ok('page_read_text', { spaceId: taskB })).text;
  assert.match(textB, /lang=de-DE/);
  assert.match(textB, /cookie=\[\]/);
  passed.push('each account keeps its own timezone, language and sign-ins');

  await ok('task_finish', { spaceId: taskA });
  await ok('task_finish', { spaceId: taskB });
  assert.equal((await ok('task_list')).tasks.length, 0);
  console.log(JSON.stringify({ status: 'passed', environments: [a.id, b.id], checks: passed }, null, 2));
} finally {
  child.kill();
  fixture.close();
  try { execFileSync('/usr/bin/pkill', ['-TERM', '-f', `Contents/MacOS/KamiBrowser --user-data-dir=${userData}`]); } catch {}
  setImmediate(() => process.exit(process.exitCode ?? 0));
}
