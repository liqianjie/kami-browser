import net from 'node:net';
import { readFile, stat } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { defaultEndpoint as platformEndpoint, endpointProblem } from '../native/helper/platform.mjs';
export const defaultEndpoint = platformEndpoint();
export class KamiAgent extends EventEmitter {
  static async connect({ endpoint = process.env.KAMI_AGENT_ENDPOINT ?? defaultEndpoint } = {}) {
    const info = await stat(endpoint);
    const config = JSON.parse(await readFile(endpoint, 'utf8'));
    const problem = endpointProblem(info, config);
    if (problem) throw new Error(problem);
    if (config.protocol !== 'kami-agent/1') throw new Error('Unsupported native agent protocol.');
    const agent = new KamiAgent(config);
    try {
      await new Promise((resolve, reject) => { agent.socket.once('connect', resolve); agent.socket.once('error', reject); });
      await agent.request('hello');
      return agent;
    } catch (error) { agent.disconnect(); throw error; }
  }
  constructor(config) {
    super(); this.config = config; this.pending = new Map(); this.sequence = 0; this.task = null; this.buffer = '';
    this.socket = net.createConnection(config.socket);
    this.socket.setEncoding('utf8');
    this.socket.on('data', bytes => {
      this.buffer += bytes;
      if (this.buffer.length > 16 * 1024 * 1024) { this.socket.destroy(new Error('Native response exceeds 16 MiB')); return; }
      for (let end; (end = this.buffer.indexOf('\n')) !== -1;) {
        const line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1);
        let message; try { message = JSON.parse(line); } catch { this.socket.destroy(new Error('Invalid native host response')); return; }
        if (message.event === 'task-state') {
          if (this.task?.spaceId === message.spaceId) this.task = { ...this.task, ...message };
          this.emit('state', message); continue;
        }
        const entry = this.pending.get(message.id); if (!entry) continue;
        this.pending.delete(message.id); clearTimeout(entry.timer);
        if (message.ok) entry.resolve(message);
        else { const error = new Error(message.error); error.code = message.code; entry.reject(error); }
      }
    });
    const fail = error => { clearInterval(this.heartbeat); for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(error); } this.pending.clear(); };
    this.socket.on('error', fail);
    this.socket.on('close', () => { fail(new Error('Native agent connection closed; control is revoked.')); this.emit('disconnected'); });
  }
  request(method, params = {}) {
    if (this.socket.destroyed) return Promise.reject(new Error('Native agent connection is closed.'));
    const id = ++this.sequence;
    const bytes = JSON.stringify({ ...params, id, token: this.config.token, method }) + '\n';
    if (Buffer.byteLength(bytes) > 1024 * 1024) return Promise.reject(new Error('Request exceeds 1 MiB.'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); this.socket.destroy(); reject(new Error(`Native ${method} timed out; connection revoked.`)); }, 20000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(bytes);
    });
  }
  async start({ name, url, reuse }) {
    if (this.task) throw new Error('This connection already owns a task.');
    this.task = await this.request('start', { name, url, ...(reuse === undefined ? {} : { reuse }) });
    this.heartbeat = setInterval(() => {
      this.request('heartbeat', { spaceId: this.task.spaceId }).then(status => { if (status.epoch >= this.task.epoch) this.task = status; }).catch(() => this.socket.destroy());
    }, 3000);
    return this.task;
  }
  async status() { return this.request('status', { spaceId: this.task?.spaceId }); }
  action(method, params = {}) {
    if (!this.task || this.task.state !== 'running') {
      const error = new Error(`Agent control unavailable: ${this.task?.state ?? 'no task'}.`); error.code = 'CONTROL_REVOKED'; return Promise.reject(error);
    }
    return this.request(method, { ...params, spaceId: this.task.spaceId, lease: this.task.lease, epoch: this.task.epoch });
  }
  async evaluate(expression) {
    const { result } = await this.action('evaluate', { expression });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    if (result.result?.unserializableValue) throw new Error('Page result is not JSON serializable.');
    return result.result?.value;
  }
  async waitFor(expression, { timeoutMs = 10000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      try { if (await this.evaluate(expression)) return; }
      catch (error) { if (error.code !== 'PAGE_NOT_READY') throw error; }
      if (Date.now() >= deadline) throw new Error(`Page condition timed out after ${timeoutMs} ms.`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  async navigate(url) { await this.action('navigate', { url }); }
  async snapshot() { const { result } = await this.action('snapshot'); return result.nodes; }
  async screenshot() { const { result } = await this.action('screenshot'); return Buffer.from(result.data, 'base64'); }
  async click(selector) {
    const point = await this.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw Error('Element not found'); el.scrollIntoView({block:'center'}); const r=el.getBoundingClientRect(); if (!r.width || !r.height || el.disabled) throw Error('Element is not actionable'); const x=r.x+r.width/2,y=r.y+r.height/2; if (!el.contains(document.elementFromPoint(x,y))) throw Error('Element is obscured'); return {x,y}; })()`);
    await this.action('input', { action: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', ...point, button: 'left', clickCount: 1 } });
    await this.action('input', { action: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 } });
  }
  async fill(selector, text) {
    await this.evaluate(`(() => { const el=document.querySelector(${JSON.stringify(selector)}); if (!el || el.disabled || el.readOnly || typeof el.select!=='function') throw Error('Editable text field not found'); el.focus(); el.select(); })()`);
    await this.action('input', { action: 'Input.insertText', params: { text } });
  }
  async tabs() { return (await this.action('tabs')).tabs; }
  async activateTab(index) { await this.action('activateTab', { index }); }
  async dialog() { const { open, dialog } = await this.action('dialog'); return open ? dialog : null; }
  async handleDialog({ accept, promptText }) { await this.action('handleDialog', { accept, ...(promptText === undefined ? {} : { promptText }) }); }
  async downloads() { return (await this.action('downloads')).downloads; }
  async handOff() { const status = await this.action('handoff'); this.task = status; return status; }
  async waitForResume() {
    if (this.task?.state === 'running') return;
    if (this.task?.state !== 'waiting_user') throw new Error(`Task cannot resume: ${this.task?.state}`);
    await new Promise((resolve, reject) => {
      const changed = state => { if (state.state === 'running') { cleanup(); resolve(); } else if (state.state !== 'waiting_user') { cleanup(); reject(new Error(`Task ended: ${state.state}`)); } };
      const disconnected = () => { cleanup(); reject(new Error('Agent disconnected while waiting for user')); };
      const cleanup = () => { this.off('state', changed); this.off('disconnected', disconnected); };
      this.on('state', changed); this.on('disconnected', disconnected);
    });
  }
  async finish({ close = false } = {}) { const status = await this.action('finish', close ? { close: true } : {}); this.task = status; return status; }
  async stop() { if (!this.task) throw new Error('No task'); const status = await this.request('stop', { spaceId: this.task.spaceId, lease: this.task.lease, epoch: this.task.epoch }); this.task = status; return status; }
  // Environment management (identity template, seed, proxy). Changes apply
  // only while the target environment has no open windows.
  async environmentTemplates() { return (await this.request('environment.templates')).templates; }
  async describeEnvironment(environmentId) { return (await this.request('environment.describe', environmentId ? { environmentId } : {})).environment; }
  async configureEnvironment(environmentId, change = {}) { return (await this.request('environment.configure', { ...change, environmentId })).environment; }
  async openEnvironment(environmentId) { return (await this.request('environment.open', { environmentId })).environment; }
  async createEnvironment(name, change = {}) { return (await this.request('environment.create', { ...change, name })).environment; }
  // 2FA / OTP management and retrieval (secrets are encrypted natively and never returned).
  async otpTotpList(params = {}) { return this.request('otp.totp.list', params); }
  async otpTotpAdd(params = {}) { return this.request('otp.totp.add', params); }
  async otpTotpRemove(id, params = {}) { return this.request('otp.totp.remove', { ...params, id }); }
  async otpTotpCode(params = {}) { return this.request('otp.totp.code', params); }
  async otpEmailGet(params = {}) { return this.request('otp.email.get', params); }
  async otpEmailConfigure(params = {}) { return this.request('otp.email.configure', params); }
  async otpEmailFetch(params = {}) { return this.request('otp.email.fetch', params); }
  async otpSmsStatus(params = {}) { return this.request('otp.sms.status', params); }
  async otpSmsConfigure(params = {}) { return this.request('otp.sms.configure', params); }
  async otpSmsIngest(params = {}) { return this.request('otp.sms.ingest', params); }
  async otpSmsFetch(params = {}) { return this.request('otp.sms.fetch', params); }
  async otpFill(params = {}) { return this.action('otp.fill', params); }
  disconnect() { clearInterval(this.heartbeat); this.socket.destroy(); }
}
