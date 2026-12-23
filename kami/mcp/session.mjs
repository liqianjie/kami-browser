// One MCP server process can run several Kami agent tasks at once, each in its own Space and
// usually in its own environment (account): page tools take an optional spaceId and default to
// the task used last. Other agents may also work in the same environments. Snapshot refs are
// bound to the document that produced them.
import { existsSync } from 'node:fs';
import { KamiAgent } from '../agent/client.mjs';
import { join } from 'node:path';
import { listEnvironments, userDataDir } from '../agent/environments.mjs';
import { ensureSelectedScript, focusScript, readyScript, hitScript, focusStateScript, locateScript, resolveScript, scrollScript, snapshotScript, viewportScript } from './page-scripts.mjs';
import { HumanInput, clickOffsets, presetFrom, rng } from './humanize.mjs';

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'stopped', 'interrupted']);

export class ToolError extends Error {
  constructor(message, code = 'TOOL_ERROR') { super(message); this.code = code; }
}

export function requireHttpUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new ToolError(`Not a valid URL: ${value}`, 'INVALID_URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ToolError('Only http and https pages can be opened.', 'INVALID_URL');
  return url.href;
}

export const KEYS = {
  Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { code: 'Backspace', windowsVirtualKeyCode: 8 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  ArrowUp: { code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  PageUp: { code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { code: 'PageDown', windowsVirtualKeyCode: 34 },
  Home: { code: 'Home', windowsVirtualKeyCode: 36 },
  End: { code: 'End', windowsVirtualKeyCode: 35 },
};

// One task: its broker connection, environment and latest snapshot.
// KAMI_HUMANIZE=off|default|careful picks how input is paced (default: default);
// KAMI_HUMANIZE_SEED replays the same random choices (tests).
export function humanizeOptions(env = process.env) {
  const seed = env.KAMI_HUMANIZE_SEED;
  return { config: presetFrom(env.KAMI_HUMANIZE), ...(seed && /^[0-9]+$/.test(seed) ? { seed: Number(seed) } : {}) };
}

class TaskSlot {
  constructor(agent, environment, humanize = humanizeOptions()) {
    this.agent = agent;
    this.environment = environment;
    this.snapshot = null;
    this.snapshotCount = 0;
    this.random = rng(humanize.seed);
    this.human = humanize.config ? new HumanInput({ send: (action, params) => this.input(action, params), config: humanize.config, random: this.random }) : null;
    agent.on('disconnected', () => { this.snapshot = null; });
  }

  get task() { return this.agent?.task ?? null; }

  requireTask() {
    if (!this.task) throw new ToolError('No task is running. Call task_start first.', 'NO_TASK');
    return this.agent;
  }

  requireRunning() {
    const agent = this.requireTask();
    const { state } = agent.task;
    if (state === 'waiting_user') throw new ToolError('The user has control of this task. Call task_wait_for_user before acting again.', 'USER_IN_CONTROL');
    if (state !== 'running') throw new ToolError(`The task is ${state}; start a new task to continue.`, 'TASK_ENDED');
    return agent;
  }

  async evaluate(expression) {
    const agent = this.requireRunning();
    try {
      return await agent.evaluate(expression);
    } catch (error) {
      throw this.mapError(error);
    }
  }

  mapError(error) {
    if (error.code === 'CONTROL_REVOKED') return new ToolError('Control was revoked by the user or the browser.', 'CONTROL_REVOKED');
    if (error.code === 'DIALOG_OPEN') return new ToolError('A JavaScript dialog is open on the page. Read it with dialog_get and answer it with dialog_handle.', 'DIALOG_OPEN');
    return error;
  }

  async call(method, ...args) {
    const agent = this.requireRunning();
    try { return await agent[method](...args); } catch (error) { throw this.mapError(error); }
  }

  // Wait until the page has a committed document that is no longer 'loading'. task_start and
  // page_navigate return before that, and a snapshot taken then failed with PAGE_NOT_READY or
  // described a half-built page. Returns false on timeout instead of throwing.
  // `previous` is the document id from before a navigation: wait for a different one.
  async currentDocument() {
    try { return (await this.evaluate(readyScript()))?.document ?? null; }
    catch (error) { if (error.code === 'PAGE_NOT_READY') return null; throw error; }
  }

  async waitReady(timeoutMs = 10000, previous = null) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        const state = await this.evaluate(readyScript());
        if (state && state.readyState !== 'loading' && (previous === null || state.document !== previous)) return true;
      } catch (error) { if (error.code !== 'PAGE_NOT_READY') throw error; }
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async takeSnapshot(limits) {
    if (!await this.waitReady()) throw new ToolError('The page has not finished loading after 10 s. Try page_wait, then page_snapshot again.', 'PAGE_NOT_READY');
    const page = await this.evaluate(snapshotScript(limits));
    this.snapshotCount += 1;
    const snapshotId = `s${this.snapshotCount}`;
    const refs = new Map();
    page.elements.forEach((element, index) => refs.set(`e${index + 1}`, { ...element, documentEpoch: page.documentEpoch }));
    this.snapshot = { snapshotId, documentEpoch: page.documentEpoch, refs };
    return { snapshotId, backend: 'kami-agent/1:dom', ...page };
  }

  ref(ref) {
    const entry = this.snapshot?.refs.get(ref);
    if (!entry) throw new ToolError(`Unknown ref ${ref}. Take a new page_snapshot and use a ref from it.`, 'STALE_REF');
    return entry;
  }

  async point(ref) {
    const result = await this.evaluate(resolveScript(this.ref(ref)));
    this.stale(result);
    if (result.error) throw new ToolError(result.error, 'NOT_ACTIONABLE');
    return result;
  }

  // Input that opens a modal dialog (alert/confirm/prompt in a click handler)
  // is delivered; the broker fails the in-flight event with DIALOG_OPEN. Report
  // that as an open dialog rather than as a failed action.
  async input(action, params) {
    try {
      await this.requireRunning().action('input', { action, params });
      return { dialogOpened: false };
    } catch (error) {
      if (error.code === 'DIALOG_OPEN') { this.snapshot = null; return { dialogOpened: true }; }
      throw this.mapError(error);
    }
  }

  stale(result) {
    if (result.stale) { this.snapshot = null; throw new ToolError(`${result.stale} Take a new page_snapshot.`, 'STALE_REF'); }
  }

  // Bring a ref into view with the wheel, as a person would, and pick a point on it.
  // Falls back to scrollIntoView when wheeling does not move it (inner scroll areas).
  async locate(ref, { editable = false, settle = false } = {}) {
    const entry = this.ref(ref);
    const look = async (moving) => {
      for (let frame = 0; ; frame += 1) {
        const result = await this.evaluate(locateScript(entry, clickOffsets(this.human.config, this.random), { editable, settle: moving }));
        this.stale(result);
        if (result.error) throw new ToolError(result.error, result.notEditable ? 'NOT_EDITABLE' : 'NOT_ACTIONABLE');
        if (!result.moving) return result;
        if (frame >= 10) throw new ToolError('The element is still moving. Take a new page_snapshot.', 'NOT_ACTIONABLE');
      }
    };
    let lastDistance = Infinity, wheeled = settle;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      // After wheeling, wait for smooth scrolling to stop (measured over rendered frames).
      const result = await look(wheeled);
      if (!result.offscreen) return result;
      const distance = Math.hypot(result.dx, result.dy);
      if (distance >= lastDistance * 0.9) break;
      lastDistance = distance;
      const scrolled = await this.human.wheel({ dx: result.dx, dy: result.dy }, result.viewport);
      if (scrolled.dialogOpened) return { dialogOpened: true };
      wheeled = true;
    }
    const point = await this.point(ref);
    return { ...point, viewport: null };
  }

  // Move onto the ref and press there. Layout can still shift while the pointer travels
  // (smooth scrolling, late content), so check the element is under the cursor first.
  async clickHuman(ref, options) {
    const entry = this.ref(ref);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const target = await this.locate(ref, { ...options, settle: attempt > 0 });
      if (target.dialogOpened) return target;
      const moved = await this.human.moveTo(target, target.viewport);
      if (moved.dialogOpened) return moved;
      const check = await this.evaluate(hitScript(entry, this.human.cursor));
      this.stale(check);
      if (check.hit) return this.human.press();
      await this.human.wait(this.human.config.settleMs);
    }
    throw new ToolError('The element kept moving or was covered under the pointer. Take a new page_snapshot.', 'NOT_ACTIONABLE');
  }

  async click(ref) {
    if (this.human) return this.clickHuman(ref);
    const point = await this.point(ref);
    const pressed = await this.input('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    if (pressed.dialogOpened) return pressed;
    return this.input('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
  }

  async type(ref, text) {
    if (this.human) return this.typeHuman(ref, text);
    const result = await this.evaluate(focusScript(this.ref(ref)));
    this.stale(result);
    if (result.error) throw new ToolError(result.error, 'NOT_EDITABLE');
    if (!result.ok) throw new ToolError('The field could not be focused.', 'NOT_EDITABLE');
    return this.input('Input.insertText', { text });
  }

  // Click into the field, select what it holds with the keyboard, then type over it.
  async typeHuman(ref, text) {
    const entry = this.ref(ref);
    const clicked = await this.clickHuman(ref, { editable: true });
    if (clicked.dialogOpened) return clicked;
    const state = await this.evaluate(focusStateScript(entry));
    this.stale(state);
    if (!state.ok) throw new ToolError('The field could not be focused.', 'NOT_EDITABLE');
    if (!state.empty) {
      const selected = await this.human.selectAll();
      if (selected.dialogOpened) return selected;
      await this.evaluate(ensureSelectedScript(entry));
      if (text === '') return this.human.key({ key: 'Backspace', code: 'Backspace', vk: 8 });
    }
    await this.human.wait(this.human.config.beforeTypeMs);
    return this.human.type(text);
  }

  async press(key) {
    const spec = KEYS[key];
    if (!spec) throw new ToolError(`Unsupported key ${key}.`, 'INVALID_KEY');
    if (this.human) return this.human.key({ key: spec.key ?? key, code: spec.code, vk: spec.windowsVirtualKeyCode, text: spec.text });
    const base = { key: spec.key ?? key, code: spec.code, windowsVirtualKeyCode: spec.windowsVirtualKeyCode, nativeVirtualKeyCode: spec.windowsVirtualKeyCode };
    const down = await this.input('Input.dispatchKeyEvent', { type: spec.text ? 'keyDown' : 'rawKeyDown', ...base, ...(spec.text ? { text: spec.text } : {}) });
    if (down.dialogOpened) return down;
    return this.input('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  // Wheel by roughly `amount` screens; without humanize, scrollBy as before.
  async scroll({ direction, amount }) {
    if (!this.human) return { scroll: await this.evaluate(scrollScript({ direction, amount })) };
    const before = await this.evaluate(viewportScript());
    const [sx, sy] = { down: [0, 1], up: [0, -1], right: [1, 0], left: [-1, 0] }[direction];
    const distance = Math.round(amount * (sy ? before.height : before.width) * 0.8);
    const { dialogOpened } = await this.human.wheel({ dx: sx * distance, dy: sy * distance }, before);
    if (dialogOpened) { this.snapshot = null; return { dialogOpened }; }
    const { x, y, maxY } = await this.evaluate(viewportScript());
    return { scroll: { x, y, maxY } };
  }

  close() {
    this.agent?.disconnect();
    this.snapshot = null;
  }
}

const OPEN_WAIT_MS = 20000;

export class KamiSession {
  constructor({ connect = (options) => KamiAgent.connect(options), endpoint } = {}) {
    this.connectAgent = connect;
    this.endpoint = endpoint;
    this.slots = new Map();
    this.current = null;
  }

  // Profiles on disk (Local State) tell which brokers are open; the browser itself lists every
  // environment, including ones created moments ago, with its fingerprint and proxy summary.
  async environments() {
    const local = await listEnvironments();
    const endpointPath = (id) => join(userDataDir(), id, 'KamiAgentEndpoint.json');
    if (!local.some((environment) => environment.open)) return local;
    const agent = await this.admin();
    try {
      const { result } = await agent.request('binding.listProfiles');
      return result.profiles.filter(({ id }) => /^[A-Za-z0-9 _-]{1,64}$/.test(id)).map(({ id, name, template, identity, proxy }) => ({
        id, name, open: existsSync(endpointPath(id)), endpoint: endpointPath(id),
        ...(template ? { template, identity: identity ?? {}, proxy: proxy ?? null } : {}),
      }));
    } catch { return local; } finally { agent.disconnect(); }
  }

  // The selected task (last started or used). Tools act on it.
  get slot() { return this.current ? this.slots.get(this.current) ?? null : null; }
  get agent() { return this.slot?.agent ?? null; }
  get task() { return this.slot?.agent.task ?? null; }
  get snapshot() { return this.slot?.snapshot ?? null; }
  set snapshot(value) { if (this.slot) this.slot.snapshot = value; }

  select(spaceId) {
    if (!this.slots.has(spaceId)) {
      const known = [...this.slots.keys()];
      throw new ToolError(`No task with spaceId ${spaceId} in this session${known.length ? `; tasks: ${known.join(', ')}` : ''}. Call task_list.`, 'NO_TASK');
    }
    this.current = spaceId;
  }

  tasks() {
    return [...this.slots.entries()].map(([spaceId, slot]) => ({
      spaceId, name: slot.agent.task?.name, state: slot.agent.task?.state, environment: slot.environment ?? 'Default', selected: spaceId === this.current,
    }));
  }

  // Environment management goes through any open environment's broker; each environment has
  // its own broker, written to <user-data>/<id>/KamiAgentEndpoint.json while it is open.
  // An endpoint file can outlive its windows (the profile stays loaded but its broker refuses),
  // so try each open environment until one answers.
  async admin() {
    const endpoints = (await listEnvironments()).filter((environment) => environment.open).map((environment) => environment.endpoint);
    if (this.endpoint && !endpoints.includes(this.endpoint)) endpoints.unshift(this.endpoint);
    let last;
    for (const endpoint of endpoints.length ? endpoints : [undefined]) {
      try { return await this.connectAgent(endpoint ? { endpoint } : {}); } catch (error) { last = error; }
    }
    throw new ToolError(`KamiBrowser is not reachable (${last.message}). Open KamiBrowser and try again.`, 'BROWSER_UNAVAILABLE');
  }

  async withAdmin(fn) {
    const agent = await this.admin();
    try { return await fn(agent); } catch (error) { throw error instanceof ToolError ? error : new ToolError(error.message, error.code ?? 'ENVIRONMENT_ERROR'); }
    finally { agent.disconnect(); }
  }

  async openEnvironment(id) {
    const described = await this.withAdmin((agent) => agent.openEnvironment(id));
    const deadline = Date.now() + OPEN_WAIT_MS;
    const endpoint = join(userDataDir(), id, 'KamiAgentEndpoint.json');
    for (;;) {
      if (existsSync(endpoint)) return described;
      if (Date.now() >= deadline) throw new ToolError(`Environment ${id} did not open within ${OPEN_WAIT_MS / 1000} s.`, 'ENVIRONMENT_CLOSED');
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  async connectEnvironment(environment) {
    let endpoint = this.endpoint;
    if (environment) {
      const match = (await this.environments()).find((candidate) => candidate.id === environment);
      if (!match) throw new ToolError(`Unknown environment ${environment}. Call environments_list for valid ids.`, 'UNKNOWN_ENVIRONMENT');
      // A closed environment opens on demand: its identity and sign-ins load with it.
      if (!match.open) await this.openEnvironment(environment);
      endpoint = match.endpoint;
    }
    try { return await this.connectAgent(endpoint ? { endpoint } : {}); }
    catch (error) { throw new ToolError(`KamiBrowser is not reachable (${error.message}). Open KamiBrowser and try again.`, 'BROWSER_UNAVAILABLE'); }
  }

  async start({ name, url, environment, reuse }) {
    const href = requireHttpUrl(url);
    const agent = await this.connectEnvironment(environment);
    let task;
    try { task = await agent.start({ name, url: href, reuse }); }
    catch (error) { agent.disconnect(); throw new ToolError(error.message, error.code ?? 'START_FAILED'); }
    const slot = new TaskSlot(agent, environment ?? null);
    this.slots.set(task.spaceId, slot);
    this.current = task.spaceId;
    const pageReady = await slot.waitReady(15000);
    return { ...task, pageReady };
  }

  // Drop the selected task's connection; the next most recent task becomes selected.
  release() {
    const slot = this.slot;
    if (!slot) return;
    slot.close();
    this.slots.delete(this.current);
    this.current = [...this.slots.keys()].at(-1) ?? null;
  }

  requireTask() {
    if (!this.slot) throw new ToolError('No task is running. Call task_start first.', 'NO_TASK');
    return this.slot.requireTask();
  }
  requireRunning() {
    if (!this.slot) throw new ToolError('No task is running. Call task_start first.', 'NO_TASK');
    return this.slot.requireRunning();
  }
  evaluate(expression) { this.requireRunning(); return this.slot.evaluate(expression); }
  call(method, ...args) { this.requireRunning(); return this.slot.call(method, ...args); }
  takeSnapshot(limits) { this.requireRunning(); return this.slot.takeSnapshot(limits); }
  waitReady(timeoutMs, previous) { this.requireRunning(); return this.slot.waitReady(timeoutMs, previous); }
  currentDocument() { this.requireRunning(); return this.slot.currentDocument(); }
  click(ref) { this.requireRunning(); return this.slot.click(ref); }
  type(ref, text) { this.requireRunning(); return this.slot.type(ref, text); }
  press(key) { this.requireRunning(); return this.slot.press(key); }
  scroll(options) { this.requireRunning(); return this.slot.scroll(options); }

  close() {
    for (const slot of this.slots.values()) slot.close();
    this.slots.clear();
    this.current = null;
  }
}
