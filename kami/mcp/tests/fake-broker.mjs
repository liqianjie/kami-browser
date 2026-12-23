// A kami-agent/1 broker double for MCP protocol tests. Page scripts are answered by their
// marker comment; the real-browser check in real-mcp.mjs exercises them in KamiBrowser.
import net from 'node:net';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function startFakeBroker({ endpoint: endpointPath, spaceId = 7, environments = {}, onOpen } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kami-mcp-'));
  const socketPath = join(dir, 'agent.sock');
  const endpoint = endpointPath ?? join(dir, 'endpoint.json');
  const token = 'test-token';
  const calls = [];
  const state = { notCommitted: 0, loading: 0, offscreen: 0, fieldValue: '', scrollY: 0, nextSpace: spaceId, reusableSpaceId: null, task: null, epoch: 1, documentEpoch: '1000.5', clients: new Set(), dialog: null, tabs: [{ title: 'Example', url: 'https://example.test/' }, { title: 'Popup', url: 'https://example.test/popup' }], active: 0 };
  const page = {
    url: 'https://example.test/', title: 'Example',
    elements: [
      { role: 'link', name: 'Docs', selector: '#docs', disabled: false },
      { role: 'textbox', name: 'Search', selector: '#q', disabled: false, value: '' },
    ],
  };
  const answer = (expression) => {
    const marker = /^\/\*kami:(\w+)\*\//.exec(expression)?.[1];
    if (marker === 'snapshot') return { ...page, documentEpoch: state.documentEpoch, totalElements: 2, text: 'Hello world', textTruncated: false };
    if (marker === 'resolve' || marker === 'focus') {
      if (!expression.includes(JSON.stringify(state.documentEpoch))) return { stale: 'The page navigated since the snapshot.' };
      return marker === 'resolve' ? { x: 10, y: 20 } : { ok: true };
    }
    if (marker === 'locate') {
      if (!expression.includes(JSON.stringify(state.documentEpoch))) return { stale: 'The page navigated since the snapshot.' };
      const viewport = { width: 1000, height: 800 };
      if (state.offscreen > 0) { state.offscreen -= 1; return { offscreen: true, dx: 0, dy: 900, viewport }; }
      return { x: 12.5, y: 21, box: [5, 10], viewport };
    }
    if (marker === 'focusState') return { ok: true, focusedByScript: false, empty: state.fieldValue === '' };
    if (marker === 'hit') return state.missOnce ? (state.missOnce = false, { hit: false }) : { hit: true };
    if (marker === 'ensureSelected') return { ok: true, bySelectAll: true };
    if (marker === 'viewport') return { x: 0, y: state.scrollY, maxY: 1200, width: 1000, height: 800 };
    if (marker === 'ready') return { readyState: state.loading > 0 ? (state.loading -= 1, 'loading') : 'complete', url: page.url, document: state.documentEpoch };
    if (marker === 'condition') return true;
    if (marker === 'scroll') return { x: 0, y: 600, maxY: 1200 };
    if (marker === 'text') return { url: page.url, title: page.title, text: 'Hello world', truncated: false };
    throw new Error(`unexpected expression ${expression.slice(0, 40)}`);
  };
  const broadcast = (event) => { for (const socket of state.clients) socket.write(`${JSON.stringify(event)}\n`); };
  const server = net.createServer((socket) => {
    state.clients.add(socket);
    socket.on('close', () => state.clients.delete(socket));
    let buffer = '';
    socket.on('data', async (chunk) => {
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\n')) !== -1;) {
        const request = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
        calls.push(request);
        const reply = (body) => socket.write(`${JSON.stringify({ id: request.id, ...body })}\n`);
        if (request.token !== token) { reply({ ok: false, code: 'UNAUTHORIZED', error: 'Invalid local credential' }); continue; }
        const task = () => ({ ok: true, spaceId: state.task.spaceId, name: state.task.name, state: state.task.state, epoch: state.epoch, lease: 'lease-1', ...(state.task.reused === undefined ? {} : { reused: state.task.reused }) });
        switch (request.method) {
          case 'hello': reply({ ok: true, protocol: 'kami-agent/1' }); break;
          case 'start': {
            const reused = request.reuse !== false && state.reusableSpaceId !== null;
            const id = reused ? state.reusableSpaceId : state.nextSpace++;
            if (reused) state.reusableSpaceId = null;
            state.task = { spaceId: id, name: request.name, state: 'running', reused };
            reply(task());
            break;
          }
          case 'binding.listProfiles':
            reply({ ok: true, result: { profiles: Object.entries(environments).map(([id, info]) => ({ id, name: info.name, isDefault: id === 'Default',
              template: info.templateId, identity: info.identity, proxy: info.network?.proxy })) } }); break;
          case 'environment.templates': reply({ ok: true, templates: [{ id: 'host-native', name: '本机原生' }, { id: 'jp-tokyo', name: '日本 · 东京', timezone: 'Asia/Tokyo' }] }); break;
          case 'environment.describe':
            if (!environments[request.environmentId]) { reply({ ok: false, code: 'UNKNOWN_ENVIRONMENT', error: 'No environment with that id' }); break; }
            reply({ ok: true, environment: { id: request.environmentId, ...environments[request.environmentId] } }); break;
          case 'environment.open':
            if (!environments[request.environmentId]) { reply({ ok: false, code: 'UNKNOWN_ENVIRONMENT', error: 'No environment with that id' }); break; }
            await onOpen?.(request.environmentId);
            reply({ ok: true, environment: { id: request.environmentId, ...environments[request.environmentId], inUse: true } }); break;
          case 'environment.create':
            // Like the real host when the proxy exits outside the template's country.
            reply({ ok: true, environment: { id: 'Profile 9', name: request.name, templateId: request.templateId ?? 'host-native', network: request.proxy ? { proxy: request.proxy } : {},
              ...(request.proxy && request.templateId === 'us-new-york' ? { regionWarning: { templateCountry: 'US', proxyCountry: 'JP', message: '身份模板与代理出口所在地不一致' } } : {}) } }); break;
          case 'heartbeat': case 'status': reply(task()); break;
          case 'evaluate':
            if (state.dialog) { reply({ ok: false, code: 'DIALOG_OPEN', error: 'A JavaScript dialog is open' }); break; }
            // Like the real host before the task page's first commit.
            if (state.notCommitted > 0) { state.notCommitted -= 1; reply({ ok: false, code: 'PAGE_NOT_READY', error: 'Only committed HTTP(S) pages in this task space are available.' }); break; }
            try { reply({ ok: true, result: { result: { value: answer(request.expression) } } }); }
            catch (error) { reply({ ok: true, result: { exceptionDetails: { text: error.message } } }); }
            break;
          case 'navigate': state.documentEpoch = String(Number(state.documentEpoch) + 1); reply({ ok: true }); break;
          case 'input':
            if (state.dialogOnRelease && request.params?.type === 'mouseReleased') {
              state.dialog = state.dialogOnRelease; state.dialogOnRelease = null;
              reply({ ok: false, code: 'DIALOG_OPEN', error: 'A JavaScript dialog is open' }); break;
            }
            if (request.params?.type === 'mouseWheel') state.scrollY += request.params.deltaY;
            reply({ ok: true }); break;
          case 'tabs': reply({ ok: true, tabs: state.tabs.map((tab, index) => ({ index, active: index === state.active, ...tab })) }); break;
          case 'activateTab': state.active = request.index; state.documentEpoch = String(Number(state.documentEpoch) + 10); reply({ ok: true, index: request.index }); break;
          case 'dialog': reply({ ok: true, open: Boolean(state.dialog), ...(state.dialog ? { dialog: state.dialog } : {}) }); break;
          case 'handleDialog':
            if (!state.dialog) { reply({ ok: false, code: 'NO_DIALOG', error: 'No JavaScript dialog is open' }); break; }
            state.handled = { accept: request.accept, promptText: request.promptText }; state.dialog = null; reply({ ok: true }); break;
          case 'downloads': reply({ ok: true, downloads: [{ id: 'g1', url: 'https://example.test/a.pdf', fileName: 'a.pdf', state: 'complete', receivedBytes: 10, totalBytes: 10, dangerous: false }] }); break;
          case 'screenshot': reply({ ok: true, result: { data: Buffer.from('\x89PNG fake').toString('base64') } }); break;
          case 'handoff': state.task.state = 'waiting_user'; state.epoch += 1; reply(task()); break;
          case 'finish': state.task.state = 'completed'; reply({ ...task(), ...(request.close ? { closed: true } : {}) }); break;
          case 'stop': state.task.state = 'stopped'; reply(task()); break;
          case 'otp.totp.list': reply({ ok: true, items: [{ id: 't1', label: 'GitHub', issuer: 'GitHub', digits: 6, period: 30, algorithm: 'SHA1', allowAgent: true }] }); break;
          case 'otp.totp.code': reply({ ok: true, id: request.id ?? 't1', label: 'GitHub', code: '123456', remainingSeconds: 20, period: 30, source: 'totp' }); break;
          case 'otp.email.fetch': reply({ ok: true, code: '654321', candidates: ['654321'], source: 'window', tabTitle: 'Inbox' }); break;
          case 'otp.sms.fetch': reply({ ok: true, code: '112233', candidates: ['112233'], source: 'webhook', to: '+15550100' }); break;
          case 'otp.fill': reply({ ok: true, filled: true, mode: 'single', length: 6, code: request.code ?? (request.source === 'email' ? '654321' : request.source === 'sms' ? '112233' : '123456') }); break;
          default: reply({ ok: false, code: 'BAD_REQUEST', error: `unknown ${request.method}` });
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  writeFileSync(endpoint, JSON.stringify({ protocol: 'kami-agent/1', socket: socketPath, token }));
  chmodSync(endpoint, 0o600);
  return {
    endpoint, calls, state,
    // Simulate the user clicking "return to agent" in KamiBrowser.
    resume() { state.task.state = 'running'; state.epoch += 1; broadcast({ event: 'task-state', spaceId: state.task.spaceId, state: 'running', epoch: state.epoch, lease: 'lease-1' }); },
    async close() { for (const socket of state.clients) socket.destroy(); await new Promise((resolve) => server.close(resolve)); rmSync(dir, { recursive: true, force: true }); },
  };
}
