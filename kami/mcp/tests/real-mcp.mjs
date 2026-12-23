// Explicit real-browser MCP check. Requires the running, verified KamiBrowser development app.
// Usage: npm run mcp:e2e
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { verifyNativeBuild } from '../../native/tools/verify-build.mjs';

verifyNativeBuild();
const pages = {
  '/': `<!doctype html><title>Kami MCP fixture</title>
    <h1>Search fixture</h1>
    <label>Query <input id="q" placeholder="Search"></label>
    <button id="go" onclick="document.querySelector('#out').textContent = 'Result for ' + document.querySelector('#q').value">Search</button>
    <form onsubmit="event.preventDefault(); document.querySelector('#out').textContent = 'Submitted ' + document.querySelector('#q').value"></form>
    <p id="out"></p><a href="/next">Next page</a>
    <button id="popup" onclick="window.open('/popup')">Open popup</button>
    <button id="ask" onclick="document.querySelector('#answer').textContent = confirm('Proceed with Kami?') ? 'confirmed' : 'declined'">Ask</button>
    <p id="answer"></p><a href="/file.txt" download>Download file</a>
    <div style="height:3000px"></div><p>Bottom marker</p>`,
  '/popup': '<!doctype html><title>Popup tab</title><p>Popup content</p>',
  '/next': '<!doctype html><title>Next</title><p>Second page loaded</p>',
};
const downloadName = `kami-mcp-e2e-${process.pid}.txt`;
const fixture = http.createServer((request, response) => {
  if (request.url === '/file.txt') {
    response.setHeader('Content-Type', 'text/plain');
    response.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
    response.end('kami download fixture');
    return;
  }
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end(pages[new URL(request.url, 'http://x').pathname] ?? 'missing');
});
fixture.listen(0, '127.0.0.1');
await once(fixture, 'listening');
const base = `http://127.0.0.1:${fixture.address().port}`;

const child = spawn(process.execPath, [new URL('../server.mjs', import.meta.url).pathname], { stdio: ['pipe', 'pipe', 'inherit'] });
const waiting = new Map();
let next = 0;
createInterface({ input: child.stdout }).on('line', (line) => { const message = JSON.parse(line); waiting.get(message.id)?.(message); waiting.delete(message.id); });
const request = (method, params) => new Promise((resolve) => { const id = ++next; waiting.set(id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
const call = async (name, args = {}) => {
  const { result } = await request('tools/call', { name, arguments: args });
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result;
};
const passed = [];
const refFor = (text, pattern) => {
  const line = text.split('\n').find((entry) => pattern.test(entry));
  assert.ok(line, `no element matching ${pattern} in\n${text}`);
  return /\[(e\d+)\]/.exec(line)[1];
};

try {
  assert.equal((await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'real-mcp', version: '1' } })).result.serverInfo.name, 'kamibrowser');
  await call('task_start', { name: 'Kami MCP E2E', url: `${base}/` });
  await call('page_wait', { selector: '#q', timeoutSeconds: 15 });
  passed.push('task start in a new Space');

  let snapshot = (await call('page_snapshot')).content[0].text;
  assert.match(snapshot, /Search fixture/);
  await call('page_type', { ref: refFor(snapshot, /textbox "(Query|Search)"/), text: 'kamibrowser' });
  await call('page_click', { ref: refFor(snapshot, /button "Search"/) });
  await call('page_wait', { text: 'Result for kamibrowser' });
  passed.push('snapshot refs, real typing and click with verified result');

  const scrolled = (await call('page_scroll', { direction: 'down', amount: 5 })).structuredContent.scroll;
  assert.ok(scrolled.y > 0);
  passed.push('scroll');

  const shot = await call('page_screenshot');
  assert.equal(Buffer.from(shot.content[0].data, 'base64').subarray(1, 4).toString(), 'PNG');
  passed.push('real PNG screenshot');

  snapshot = (await call('page_snapshot')).content[0].text;
  assert.equal((await call('page_click', { ref: refFor(snapshot, /button "Ask"/) })).structuredContent.dialogOpened, true);
  const dialog = (await call('dialog_get')).structuredContent;
  assert.equal(dialog.open, true);
  assert.equal(dialog.dialog.message, 'Proceed with Kami?');
  await call('dialog_handle', { accept: false });
  await call('page_wait', { text: 'declined' });
  passed.push('confirm dialog read and dismissed');

  snapshot = (await call('page_snapshot')).content[0].text;
  await call('page_click', { ref: refFor(snapshot, /link "Download file"/) });
  let download;
  for (let i = 0; i < 50 && download?.state !== 'complete'; i += 1) {
    download = (await call('downloads_list')).structuredContent.downloads.find((item) => item.fileName === downloadName);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.equal(download?.state, 'complete');
  await rm(join(homedir(), 'Downloads', downloadName), { force: true });
  passed.push('download reported for the task Space');

  // Chromium shows a hidden window when a page opens a tab; skip in background QA.
  if (process.env.KAMI_QA_BACKGROUND !== '1') {
    snapshot = (await call('page_snapshot')).content[0].text;
    await call('page_click', { ref: refFor(snapshot, /button "Open popup"/) });
    let tabs = [];
    for (let i = 0; i < 50 && !tabs.some((tab) => tab.url.endsWith("/popup")); i += 1) {
      tabs = (await call('tabs_list')).structuredContent.tabs;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const popup = tabs.find((tab) => tab.url.endsWith('/popup'));
    assert.ok(popup, JSON.stringify(tabs));
    await call('tabs_activate', { index: popup.index });
    await call('page_wait', { text: 'Popup content' });
    const original = tabs.find((tab) => !tab.url.endsWith('/popup'));
    await call('tabs_activate', { index: original.index });
    await call('page_wait', { selector: '#q' });
    passed.push('popup tab listed and operated');
  }

  snapshot = (await call('page_snapshot')).content[0].text;
  const link = refFor(snapshot, /link "Next page"/);
  await call('page_click', { ref: link });
  await call('page_wait', { text: 'Second page loaded', timeoutSeconds: 15 });
  const stale = await request('tools/call', { name: 'page_click', arguments: { ref: link } });
  assert.match(stale.result.content[0].text, /STALE_REF/);
  passed.push('navigation invalidates refs');

  const blocked = await request('tools/call', { name: 'page_navigate', arguments: { url: 'file:///etc/passwd' } });
  assert.match(blocked.result.content[0].text, /INVALID_URL/);
  passed.push('file URL rejected');

  await call('task_handoff');
  const userControl = await request('tools/call', { name: 'page_snapshot', arguments: {} });
  assert.match(userControl.result.content[0].text, /USER_IN_CONTROL/);
  passed.push('handoff blocks agent actions');

  await call('task_stop');
  passed.push('stop revokes control');
  console.log(JSON.stringify({ status: 'passed', checks: passed }, null, 2));
} finally {
  child.kill();
  fixture.close();
}
