import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeBroker } from './fake-broker.mjs';
import { conditionScript, focusScript, resolveScript, scrollScript, snapshotScript, textScript } from '../page-scripts.mjs';

const serverPath = new URL('../server.mjs', import.meta.url).pathname;

// Protocol tests pin the direct input path; humanized input has its own tests below.
function startServer(env = {}) {
  const child = spawn(process.execPath, [serverPath], { env: { ...process.env, KAMI_HUMANIZE: 'off', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  let next = 0;
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  const request = (method, params) => new Promise((resolve) => {
    const id = ++next;
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const call = async (name, args = {}) => (await request('tools/call', { name, arguments: args })).result;
  return { child, request, call, close: () => child.kill() };
}

test('page scripts are valid JavaScript and embed inputs as data', () => {
  const ref = { selector: '#q', role: 'textbox', name: 'Search "x"', documentEpoch: '1.5' };
  const scripts = [snapshotScript(), resolveScript(ref), focusScript(ref), scrollScript({ direction: 'down', amount: 1 }),
    conditionScript({ text: '"); alert(1); ("', selector: 'a', urlIncludes: '/x' }), textScript()];
  for (const script of scripts) assert.doesNotThrow(() => new Function(`return ${script}`), script.slice(0, 30));
  assert.ok(conditionScript({ text: '"); alert(1); ("' }).includes(JSON.stringify('"); alert(1); ("')));
});

test('initialize and tools/list advertise typed tools only', async () => {
  const server = startServer({ KAMI_AGENT_ENDPOINT: '/nonexistent/endpoint.json' });
  try {
    const init = await server.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'kamibrowser');
    const old = await server.request('initialize', { protocolVersion: '1999-01-01' });
    assert.equal(old.result.protocolVersion, '2025-06-18');
    const { result } = await server.request('tools/list', {});
    const names = result.tools.map((tool) => tool.name);
    for (const name of ['task_start', 'task_handoff', 'task_wait_for_user', 'page_snapshot', 'page_click', 'page_type', 'page_screenshot']) assert.ok(names.includes(name), name);
    for (const name of names) assert.match(name, /^[a-z_]+$/);
    assert.ok(!names.some((name) => /eval|cdp|file|cookie/.test(name)));
    const unknown = await server.request('nope/method', {});
    assert.equal(unknown.error.code, -32601);
  } finally { server.close(); }
});

test('a missing browser is reported as a tool error, not a crash', async () => {
  const server = startServer({ KAMI_AGENT_ENDPOINT: '/nonexistent/endpoint.json' });
  try {
    const result = await server.call('task_start', { name: 'x', url: 'https://example.com' });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /BROWSER_UNAVAILABLE/);
    const ping = await server.request('ping', {});
    assert.deepEqual(ping.result, {});
  } finally { server.close(); }
});

test('arguments are validated and unsafe URLs rejected before reaching the browser', async () => {
  const broker = await startFakeBroker();
  const server = startServer({ KAMI_AGENT_ENDPOINT: broker.endpoint });
  try {
    for (const [args, pattern] of [
      [{ name: 'x', url: 'file:///etc/passwd' }, /INVALID_URL/],
      [{ name: 'x', url: 'chrome://settings' }, /INVALID_URL/],
      [{ name: 'x' }, /Missing argument url/],
      [{ name: 'x', url: 'https://a.test', extra: 1 }, /Unknown argument extra/],
    ]) {
      const result = await server.call('task_start', args);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, pattern);
    }
    assert.equal(broker.calls.filter((call) => call.method === 'start').length, 0);
    const noTask = await server.call('page_snapshot');
    assert.match(noTask.content[0].text, /NO_TASK/);
  } finally { server.close(); await broker.close(); }
});

test('a full task: snapshot, click, type, wait, screenshot, handoff and finish', async () => {
  const broker = await startFakeBroker();
  const server = startServer({ KAMI_AGENT_ENDPOINT: broker.endpoint });
  try {
    const started = await server.call('task_start', { name: 'Search docs', url: 'https://example.test/' });
    assert.equal(started.structuredContent.task.state, 'running');

    const snapshot = await server.call('page_snapshot');
    assert.match(snapshot.content[0].text, /\[e1\] link "Docs"/);
    assert.match(snapshot.content[0].text, /\[e2\] textbox "Search"/);
    // No structuredContent: Claude Code would show it in place of the snapshot text.
    assert.equal(snapshot.structuredContent, undefined);

    assert.equal((await server.call('page_click', { ref: 'e1' })).isError, undefined);
    const mouse = broker.calls.filter((call) => call.method === 'input' && call.action === 'Input.dispatchMouseEvent');
    assert.deepEqual(mouse.map((call) => call.params.type), ['mousePressed', 'mouseReleased']);
    assert.equal(mouse[0].params.x, 10);

    await server.call('page_type', { ref: 'e2', text: 'kami', submit: true });
    const typed = broker.calls.filter((call) => call.method === 'input' && call.action !== 'Input.dispatchMouseEvent');
    assert.deepEqual(typed.map((call) => call.action), ['Input.insertText', 'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent']);
    assert.equal(typed[0].params.text, 'kami');
    assert.equal(typed[1].params.key, 'Enter');

    assert.equal((await server.call('page_wait', { text: 'Hello' })).structuredContent.matched, true);
    const shot = await server.call('page_screenshot');
    assert.equal(shot.content[0].type, 'image');
    assert.equal(shot.content[0].mimeType, 'image/png');

    await server.call('page_navigate', { url: 'https://example.test/next' });
    const stale = await server.call('page_click', { ref: 'e1' });
    assert.match(stale.content[0].text, /STALE_REF/);

    const handed = await server.call('task_handoff');
    assert.equal(handed.structuredContent.task.state, 'waiting_user');
    const blocked = await server.call('page_snapshot');
    assert.match(blocked.content[0].text, /USER_IN_CONTROL/);
    setTimeout(() => broker.resume(), 100);
    const resumed = await server.call('task_wait_for_user', { timeoutSeconds: 5 });
    assert.equal(resumed.structuredContent.task.state, 'running');

    const done = await server.call('task_finish');
    assert.equal(done.structuredContent.task.state, 'completed');
    const after = await server.call('page_snapshot');
    assert.match(after.content[0].text, /NO_TASK/);
  } finally { server.close(); await broker.close(); }
});

test('task_finish keeps the Space by default and closes it with close: true', async () => {
  const broker = await startFakeBroker();
  const server = startServer({ KAMI_AGENT_ENDPOINT: broker.endpoint });
  const finishes = () => broker.calls.filter((call) => call.method === 'finish');
  try {
    await server.call('task_start', { name: 'keep', url: 'https://example.com/' });
    const kept = await server.call('task_finish');
    assert.equal(kept.structuredContent.closed, undefined);
    assert.equal(finishes()[0].close, undefined);
    await server.call('task_start', { name: 'close', url: 'https://example.com/' });
    const closed = await server.call('task_finish', { close: true });
    assert.equal(closed.structuredContent.task.state, 'completed');
    assert.equal(closed.structuredContent.closed, true);
    assert.equal(finishes()[1].close, true);
  } finally { server.close(); await broker.close(); }
});

test('task_start, page_navigate and page_snapshot wait for a committed, loaded page', async () => {
  const broker = await startFakeBroker();
  const server = startServer({ KAMI_AGENT_ENDPOINT: broker.endpoint });
  try {
    // Before the fix task_start returned at once and the next snapshot failed with PAGE_NOT_READY.
    broker.state.notCommitted = 3; broker.state.loading = 2;
    const started = await server.call('task_start', { name: 'Slow page', url: 'https://example.test/' });
    assert.equal(started.structuredContent.pageReady, true);
    assert.equal(broker.state.notCommitted, 0);
    assert.equal(broker.state.loading, 0);

    broker.state.notCommitted = 2;
    const snapshot = await server.call('page_snapshot');
    assert.equal(snapshot.isError, undefined);
    assert.match(snapshot.content[0].text, /\[e1\] link "Docs"/);

    // page_navigate waits for the new document, not the old one that is still 'complete'.
    broker.state.loading = 1;
    const navigated = await server.call('page_navigate', { url: 'https://example.test/next' });
    assert.equal(navigated.structuredContent.pageReady, true);
    assert.equal(broker.state.loading, 0);
  } finally { server.close(); await broker.close(); }
});

test('environments map to separate profile brokers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kami-userdata-'));
  writeFileSync(join(root, 'Local State'), JSON.stringify({ profile: { info_cache: {
    Default: { name: '工作' }, 'Profile 1': { name: '环境 2' }, 'Profile 2': { name: '关闭的环境' }, '../escape': { name: 'x' } } } }));
  for (const id of ['Default', 'Profile 1', 'Profile 2']) mkdirSync(join(root, id));
  let closed;
  const environments = { Default: { name: '工作', templateId: 'host-native', identity: {}, network: {}, inUse: true },
    'Profile 1': { name: '环境 2', templateId: 'jp-tokyo', identity: { timezone: 'Asia/Tokyo' }, network: { proxy: 'http://127.0.0.1:8080', proxyAuth: true }, inUse: true },
    'Profile 2': { name: '关闭的环境', templateId: 'de-berlin', identity: { timezone: 'Europe/Berlin' }, network: {}, inUse: false } };
  // Opening Profile 2 starts its broker, as KamiBrowser does when a window opens in it.
  const work = await startFakeBroker({ endpoint: join(root, 'Default', 'KamiAgentEndpoint.json'), environments,
    onOpen: async (id) => { if (id === 'Profile 2' && !closed) closed = await startFakeBroker({ endpoint: join(root, 'Profile 2', 'KamiAgentEndpoint.json'), spaceId: 90 }); } });
  const other = await startFakeBroker({ endpoint: join(root, 'Profile 1', 'KamiAgentEndpoint.json'), spaceId: 70 });
  const server = startServer({ KAMI_BROWSER_USER_DATA_DIR: root, KAMI_AGENT_ENDPOINT: '' });
  try {
    const listed = (await server.call('environments_list')).structuredContent.environments;
    assert.deepEqual(listed.map(({ id, name, open, template }) => ({ id, name, open, template })), [
      { id: 'Default', name: '工作', open: true, template: 'host-native' },
      { id: 'Profile 1', name: '环境 2', open: true, template: 'jp-tokyo' },
      { id: 'Profile 2', name: '关闭的环境', open: false, template: 'de-berlin' },
    ]);
    assert.equal(listed[1].proxy, 'http://127.0.0.1:8080');
    assert.equal(listed[1].identity.timezone, 'Asia/Tokyo');
    const started = await server.call('task_start', { name: 'in env 2', url: 'https://example.test/', environment: 'Profile 1' });
    assert.equal(started.structuredContent.environment, 'Profile 1');
    assert.equal(other.calls.filter((call) => call.method === 'start').length, 1);
    assert.equal(work.calls.filter((call) => call.method === 'start').length, 0);
    await server.call('task_stop');
    // A closed environment opens on demand.
    const opened = await server.call('task_start', { name: 'closed env', url: 'https://example.test/', environment: 'Profile 2' });
    assert.equal(opened.isError, undefined, opened.content[0].text);
    assert.equal(opened.structuredContent.task.spaceId, 90);
    assert.equal(work.calls.filter((call) => call.method === 'environment.open').length, 1);
    await server.call('task_stop');
    for (const [environment, pattern] of [['Profile 9', /UNKNOWN_ENVIRONMENT/], ['../escape', /invalid format/]]) {
      const result = await server.call('task_start', { name: 'x', url: 'https://example.test/', environment });
      assert.equal(result.isError, true, environment);
      assert.match(result.content[0].text, pattern);
    }
  } finally { server.close(); await work.close(); await other.close(); await closed?.close(); rmSync(root, { recursive: true, force: true }); }
});

test('tabs, dialogs and downloads', async () => {
  const broker = await startFakeBroker();
  const server = startServer({ KAMI_AGENT_ENDPOINT: broker.endpoint });
  try {
    await server.call('task_start', { name: 'tabs', url: 'https://example.test/' });
    const tabs = (await server.call('tabs_list')).structuredContent.tabs;
    assert.deepEqual(tabs.map((tab) => [tab.index, tab.active, tab.title]), [[0, true, 'Example'], [1, false, 'Popup']]);
    await server.call('page_snapshot');
    await server.call('tabs_activate', { index: 1 });
    assert.match((await server.call('page_click', { ref: 'e1' })).content[0].text, /STALE_REF/);

    await server.call('page_snapshot');
    broker.state.dialogOnRelease = { type: 'confirm', message: 'Delete?', url: 'https://example.test/' };
    const clicked = await server.call('page_click', { ref: 'e1' });
    assert.equal(clicked.isError, undefined);
    assert.equal(clicked.structuredContent.dialogOpened, true);
    assert.match((await server.call('page_snapshot')).content[0].text, /DIALOG_OPEN/);
    const open = (await server.call('dialog_get')).structuredContent;
    assert.equal(open.open, true);
    assert.equal(open.dialog.message, 'Delete?');
    await server.call('dialog_handle', { accept: false });
    assert.equal(broker.state.handled.accept, false);
    assert.equal(broker.calls.find((call) => call.method === "handleDialog").promptText, undefined);
    assert.equal((await server.call('dialog_get')).structuredContent.open, false);
    assert.match((await server.call('dialog_handle', { accept: true })).content[0].text, /NO_DIALOG|No JavaScript dialog/);

    const downloads = (await server.call('downloads_list')).structuredContent.downloads;
    assert.equal(downloads[0].fileName, 'a.pdf');

    // 2FA / OTP tools (secrets never returned)
    const totpList = (await server.call('otp_totp_list')).structuredContent.items;
    assert.equal(totpList[0].id, 't1');
    const totpCode = (await server.call('otp_totp_code', { query: 'GitHub' })).structuredContent;
    assert.equal(totpCode.code, '123456');
    const totpFill = (await server.call('otp_totp_code', { query: 'GitHub', fill: true })).structuredContent;
    assert.equal(totpFill.filled, true);
    const emailCode = (await server.call('otp_email_fetch', { keyword: 'code' })).structuredContent;
    assert.equal(emailCode.code, '654321');
    const smsFill = (await server.call('otp_sms_fetch', { fill: true })).structuredContent;
    assert.equal(smsFill.filled, true);
    assert.equal(smsFill.code, '112233');
  } finally { server.close(); await broker.close(); }
});

test('several accounts at once: one task per environment, spaceId selects', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kami-userdata-'));
  writeFileSync(join(root, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'A' }, 'Profile 1': { name: 'B' } } } }));
  for (const id of ['Default', 'Profile 1']) mkdirSync(join(root, id));
  const a = await startFakeBroker({ endpoint: join(root, 'Default', 'KamiAgentEndpoint.json'), spaceId: 11,
    environments: { Default: { name: 'A' }, 'Profile 1': { name: 'B' } } });
  const b = await startFakeBroker({ endpoint: join(root, 'Profile 1', 'KamiAgentEndpoint.json'), spaceId: 22 });
  const server = startServer({ KAMI_BROWSER_USER_DATA_DIR: root, KAMI_AGENT_ENDPOINT: '' });
  try {
    assert.equal((await server.call('task_start', { name: 'account A', url: 'https://example.test/', environment: 'Default' })).structuredContent.task.spaceId, 11);
    const second = await server.call('task_start', { name: 'account B', url: 'https://example.test/', environment: 'Profile 1' });
    assert.equal(second.structuredContent.task.spaceId, 22);
    assert.equal(second.structuredContent.tasks, 2);
    const listed = (await server.call('task_list')).structuredContent.tasks;
    assert.deepEqual(listed.map(({ spaceId, environment, selected }) => ({ spaceId, environment, selected })),
      [{ spaceId: 11, environment: 'Default', selected: false }, { spaceId: 22, environment: 'Profile 1', selected: true }]);
    await server.call('page_snapshot');
    await server.call('page_snapshot', { spaceId: 11 });
    const evaluations = (broker) => broker.calls.filter((call) => call.method === 'evaluate' && call.expression.startsWith('/*kami:snapshot*/')).length;
    assert.equal(evaluations(a), 1);
    assert.equal(evaluations(b), 1);
    assert.match((await server.call('page_snapshot', { spaceId: 99 })).content[0].text, /NO_TASK/);
    assert.equal((await server.call('task_stop', { spaceId: 11 })).structuredContent.selected, 22);
    assert.equal((await server.call('task_list')).structuredContent.tasks.length, 1);
    const created = await server.call('environment_create', { name: 'C', template: 'jp-tokyo' });
    assert.equal(created.structuredContent.environment.templateId, 'jp-tokyo');
    assert.equal(created.structuredContent.environment.regionWarning, undefined);
    const mismatched = await server.call('environment_create', { name: 'D', template: 'us-new-york', proxy: 'http://127.0.0.1:7890' });
    assert.equal(mismatched.structuredContent.environment.regionWarning.proxyCountry, 'JP');
    assert.equal((await server.call('environment_templates')).structuredContent.templates.length, 2);
  } finally { server.close(); await a.close(); await b.close(); rmSync(root, { recursive: true, force: true }); }
});

test('humanized input: pointer path, wheel into view, key-by-key typing and wheel scrolling', async () => {
  const broker = await startFakeBroker();
  const server = startServer({ KAMI_AGENT_ENDPOINT: broker.endpoint, KAMI_HUMANIZE: 'default', KAMI_HUMANIZE_SEED: '42' });
  const inputs = () => broker.calls.filter((call) => call.method === 'input');
  try {
    await server.call('task_start', { name: 'humanize', url: 'https://example.test/' });
    await server.call('page_snapshot');

    broker.state.offscreen = 1;
    broker.state.missOnce = true;
    assert.equal((await server.call('page_click', { ref: 'e1' })).isError, undefined);
    assert.equal(broker.calls.filter((call) => call.method === 'evaluate' && /kami:hit/.test(call.expression)).length, 2, 're-aimed after a miss');
    const click = inputs();
    const types = click.map((call) => call.params.type);
    const wheels = click.filter((call) => call.params.type === 'mouseWheel');
    assert.ok(wheels.length >= 3, 'scrolled into view with several wheel ticks');
    assert.equal(wheels.reduce((sum, call) => sum + call.params.deltaY, 0), 900);
    assert.ok(!broker.calls.some((call) => call.method === 'evaluate' && /scrollIntoView/.test(call.expression)), 'no programmatic scroll');
    const moves = click.filter((call) => call.params.type === 'mouseMoved');
    assert.ok(moves.length >= 8, `moved along a path (${moves.length} steps)`);
    assert.deepEqual(types.slice(-2), ['mousePressed', 'mouseReleased']);
    const [pressed, released] = click.slice(-2).map((call) => call.params);
    const last = moves.at(-1).params;
    assert.deepEqual([pressed.x, pressed.y, released.x, released.y], [last.x, last.y, last.x, last.y]);
    assert.deepEqual([pressed.x, pressed.y], [12.5, 21]);
    assert.equal(pressed.buttons, 1);

    broker.calls.length = 0;
    broker.state.fieldValue = 'old';
    await server.call('page_type', { ref: 'e2', text: 'Hi!', submit: true });
    const keys = inputs().filter((call) => call.action === 'Input.dispatchKeyEvent').map((call) => `${call.params.type}:${call.params.key}`);
    assert.deepEqual(keys, [
      'rawKeyDown:Meta', 'rawKeyDown:a', 'keyUp:a', 'keyUp:Meta',
      'rawKeyDown:Shift', 'keyDown:H', 'keyUp:H', 'keyUp:Shift', 'keyDown:i', 'keyUp:i',
      'rawKeyDown:Shift', 'keyDown:!', 'keyUp:!', 'keyUp:Shift',
      'keyDown:Enter', 'keyUp:Enter',
    ].map((key) => process.platform === 'darwin' ? key : key.replace('Meta', 'Control')));
    assert.ok(!inputs().some((call) => call.action === 'Input.insertText'));
    assert.deepEqual(inputs().find((call) => call.params.key === 'a').params.commands, ['selectAll']);
    assert.ok(!broker.calls.some((call) => call.method === 'evaluate' && /kami:focus\*/.test(call.expression)), 'focus comes from the click');

    broker.calls.length = 0;
    const scrolled = (await server.call('page_scroll', { direction: 'down', amount: 1 })).structuredContent;
    assert.equal(scrolled.scroll.y, 900 + 640);
    assert.ok(inputs().every((call) => call.params.type === 'mouseWheel'));
  } finally { server.close(); await broker.close(); }
});

test('task_start reuses unoccupied background spaces by default and honors reuse: false', async () => {
  const broker = await startFakeBroker();
  const server = startServer({ KAMI_AGENT_ENDPOINT: broker.endpoint });
  try {
    broker.state.reusableSpaceId = 42;
    const reused = await server.call('task_start', { name: 'Reuse bg', url: 'https://example.test/' });
    assert.equal(reused.isError, undefined);
    assert.equal(reused.structuredContent.task.spaceId, 42);
    assert.equal(reused.structuredContent.reused, true);
    assert.equal(reused.structuredContent.task.reused, true);
    assert.equal(broker.calls.find((call) => call.method === 'start').reuse, undefined);
    await server.call('task_stop');

    broker.state.reusableSpaceId = 43;
    const fresh = await server.call('task_start', { name: 'Force new', url: 'https://example.test/', reuse: false });
    assert.equal(fresh.isError, undefined);
    assert.equal(fresh.structuredContent.task.spaceId, 7);
    assert.equal(fresh.structuredContent.reused, false);
    assert.equal(fresh.structuredContent.task.reused, false);
    assert.equal(broker.calls.filter((call) => call.method === 'start')[1].reuse, false);
  } finally { server.close(); await broker.close(); }
});
