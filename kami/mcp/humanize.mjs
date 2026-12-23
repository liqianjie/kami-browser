// Human-like input for MCP page tools. Every event is still a real CDP input event
// (Input.dispatchMouseEvent / dispatchKeyEvent); this module only decides the path,
// timing and order a person's mouse, keyboard and wheel would produce:
//   - mouse: curved path with jitter and occasional overshoot, aim pause, press hold,
//     a random point inside the element instead of its exact centre;
//   - keyboard: one keyDown/keyUp per character, Shift for shifted characters,
//     uneven spacing with occasional pauses; IME-only text falls back to insertText;
//   - wheel: notch-sized wheel ticks that speed up and slow down instead of scrollBy.
// Nothing here runs in the page. Presets: off (previous direct events), default, careful.

export const PRESETS = {
  default: {
    moveStepPx: 18, moveMinSteps: 8, moveMaxSteps: 40, moveStepMs: [7, 14], curve: 0.18, jitterPx: 1.2,
    overshootChance: 0.2, overshootPx: [4, 12], aimMs: [70, 180], holdMs: [55, 120], afterClickMs: [40, 110],
    clickZone: 0.55,
    keyMs: [45, 135], keyHoldMs: [25, 75], pauseChance: 0.04, pauseMs: [180, 450], shiftMs: [25, 60],
    humanTypeMax: 300, beforeTypeMs: [120, 300],
    wheelTick: [80, 120], wheelMs: [18, 45], wheelRampTicks: 3, settleMs: [140, 260],
  },
  careful: {
    moveStepPx: 14, moveMinSteps: 12, moveMaxSteps: 60, moveStepMs: [9, 18], curve: 0.22, jitterPx: 1.5,
    overshootChance: 0.3, overshootPx: [5, 14], aimMs: [140, 320], holdMs: [70, 150], afterClickMs: [80, 200],
    clickZone: 0.5,
    keyMs: [80, 210], keyHoldMs: [35, 95], pauseChance: 0.07, pauseMs: [250, 700], shiftMs: [35, 80],
    humanTypeMax: 300, beforeTypeMs: [200, 450],
    wheelTick: [70, 110], wheelMs: [30, 70], wheelRampTicks: 4, settleMs: [200, 380],
  },
};

export function presetFrom(value) {
  const name = String(value ?? 'default').toLowerCase();
  if (name === 'off' || name === '0' || name === 'false') return null;
  return PRESETS[name] ?? PRESETS.default;
}

// mulberry32: small seeded PRNG so tests can replay a sequence.
export function rng(seed = (Math.random() * 2 ** 32) >>> 0) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.range = ([lo, hi]) => lo + (hi - lo) * next();
  next.int = (range) => Math.round(next.range(range));
  // Roughly normal in (-1, 1): mean of three uniforms.
  next.centered = () => (next() + next() + next()) / 1.5 - 1;
  return next;
}

const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const round = (v) => Math.round(v * 100) / 100;

// Points along a cubic Bezier from `from` to `to`, control points pushed sideways.
export function mousePath(from, to, config, random) {
  const dx = to.x - from.x, dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (distance < 1) return [{ x: round(to.x), y: round(to.y) }];
  const steps = Math.max(config.moveMinSteps, Math.min(config.moveMaxSteps, Math.round(distance / config.moveStepPx)));
  const nx = -dy / distance, ny = dx / distance;
  const bend = () => random.centered() * distance * config.curve;
  const c1 = { x: from.x + dx * 0.3 + nx * bend(), y: from.y + dy * 0.3 + ny * bend() };
  const c2 = { x: from.x + dx * 0.7 + nx * bend(), y: from.y + dy * 0.7 + ny * bend() };
  const points = [];
  for (let i = 1; i <= steps; i += 1) {
    const t = easeInOut(i / steps), u = 1 - t;
    let x = u ** 3 * from.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t ** 3 * to.x;
    let y = u ** 3 * from.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t ** 3 * to.y;
    if (i < steps) { x += random.centered() * config.jitterPx; y += random.centered() * config.jitterPx; }
    points.push({ x: round(x), y: round(y) });
  }
  return points;
}

// A point inside the central part of a box, biased toward the middle. Returns
// fractions of width/height so the page can hit-test the exact point.
export function clickOffsets(config, random, count = 4) {
  const offsets = [];
  for (let i = 0; i < count; i += 1) {
    offsets.push({ fx: round(0.5 + random.centered() * config.clickZone / 2), fy: round(0.5 + random.centered() * config.clickZone / 2) });
  }
  return offsets;
}

// Wheel deltas adding up to `total` px: ramp up, cruise, ramp down.
export function wheelTicks(total, config, random) {
  const sign = Math.sign(total), remaining = Math.abs(total);
  if (!remaining) return [];
  const ticks = [];
  let sum = 0;
  while (sum < remaining) {
    const ramp = Math.min(ticks.length + 1, config.wheelRampTicks) / config.wheelRampTicks;
    let tick = Math.round(random.range(config.wheelTick) * (0.4 + 0.6 * ramp));
    tick = Math.min(tick, remaining - sum);
    ticks.push(tick); sum += tick;
  }
  // Slow down at the end: split the last larger ticks.
  const out = [];
  ticks.forEach((tick, i) => {
    if (i >= ticks.length - 2 && tick > 50) { const half = Math.round(tick * 0.6); out.push(half, tick - half); } else out.push(tick);
  });
  return out.map((tick) => tick * sign);
}

// US keyboard layout: key, code, virtual key code, and whether Shift is held.
const SHIFTED = { '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
  _: '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/', '~': '`' };
const PUNCT = { '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221], '\\': ['Backslash', 220],
  ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191], '`': ['Backquote', 192] };

export function keyFor(char) {
  if (char === ' ') return { key: ' ', code: 'Space', vk: 32, shift: false, text: ' ' };
  if (char === '\n' || char === '\r') return { key: 'Enter', code: 'Enter', vk: 13, shift: false, text: '\r' };
  if (/^[a-z]$/.test(char)) return { key: char, code: `Key${char.toUpperCase()}`, vk: char.toUpperCase().charCodeAt(0), shift: false, text: char };
  if (/^[A-Z]$/.test(char)) return { key: char, code: `Key${char}`, vk: char.charCodeAt(0), shift: true, text: char };
  if (/^[0-9]$/.test(char)) return { key: char, code: `Digit${char}`, vk: char.charCodeAt(0), shift: false, text: char };
  const base = SHIFTED[char];
  if (base) {
    const [code, vk] = /^[0-9]$/.test(base) ? [`Digit${base}`, base.charCodeAt(0)] : PUNCT[base];
    return { key: char, code, vk, shift: true, text: char };
  }
  if (PUNCT[char]) { const [code, vk] = PUNCT[char]; return { key: char, code, vk, shift: false, text: char }; }
  return null; // not on a US keyboard: typed through insertText, like an IME commit
}

const SHIFT = { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16 };
const MODIFIER_SHIFT = 8, MODIFIER_META = 4, MODIFIER_CTRL = 2;
const sleepReal = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Drives one task's input. `send(action, params)` returns { dialogOpened }; a dialog
// stops the rest of a sequence. Cursor position is remembered between actions.
export class HumanInput {
  constructor({ send, config, random = rng(), sleep = sleepReal, platform = process.platform }) {
    this.send = send; this.config = config; this.random = random; this.sleep = sleep;
    this.selectAllModifier = platform === 'darwin' ? MODIFIER_META : MODIFIER_CTRL;
    this.cursor = null;
    this.buttons = 0;
  }

  wait(range) { return this.sleep(Math.round(this.random.range(range))); }

  mouse(params) {
    return this.send('Input.dispatchMouseEvent', { pointerType: 'mouse', ...params });
  }

  // Moves and wheel ticks are paced by our own clock, not by acks: Chromium acks a
  // move on the next frame, which is ~1 s in an occluded window. Events stay in order on
  // the broker connection; flush() waits for them before a press or a page read.
  fire(params) {
    const sent = this.mouse(params);
    sent.catch(() => {});
    (this.pending ??= []).push(sent);
  }

  async flush() {
    const pending = this.pending ?? [];
    this.pending = [];
    const results = await Promise.allSettled(pending);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
    return { dialogOpened: results.some((result) => result.value?.dialogOpened) };
  }

  // Start somewhere plausible the first time: the page has never seen this cursor.
  startCursor(viewport) {
    if (this.cursor) return this.cursor;
    const width = viewport?.width ?? 1200, height = viewport?.height ?? 800;
    this.cursor = { x: round(width * this.random.range([0.3, 0.7])), y: round(height * this.random.range([0.25, 0.6])) };
    return this.cursor;
  }

  async moveTo(target, viewport) {
    const from = this.startCursor(viewport);
    const c = this.config;
    let path = mousePath(from, target, c, this.random);
    if (Math.hypot(target.x - from.x, target.y - from.y) > 120 && this.random() < c.overshootChance) {
      const angle = Math.atan2(target.y - from.y, target.x - from.x);
      const over = this.random.range(c.overshootPx);
      const beyond = { x: target.x + Math.cos(angle) * over, y: target.y + Math.sin(angle) * over };
      path = [...mousePath(from, beyond, c, this.random), ...mousePath(beyond, target, { ...c, moveMinSteps: 3, moveMaxSteps: 6 }, this.random)];
    }
    for (const point of path) {
      this.fire({ type: 'mouseMoved', x: point.x, y: point.y, button: 'none', buttons: this.buttons });
      this.cursor = point;
      await this.wait(c.moveStepMs);
    }
    this.cursor = { x: round(target.x), y: round(target.y) };
    return this.flush();
  }

  async click(target, viewport) {
    const moved = await this.moveTo(target, viewport);
    if (moved.dialogOpened) return moved;
    return this.press();
  }

  // Press and release the left button where the cursor is.
  async press() {
    await this.wait(this.config.aimMs);
    const at = { x: this.cursor.x, y: this.cursor.y, button: 'left', clickCount: 1 };
    this.buttons = 1;
    const pressed = await this.mouse({ type: 'mousePressed', ...at, buttons: 1 });
    if (pressed.dialogOpened) { this.buttons = 0; return pressed; }
    await this.wait(this.config.holdMs);
    this.buttons = 0;
    const released = await this.mouse({ type: 'mouseReleased', ...at, buttons: 0 });
    if (!released.dialogOpened) await this.wait(this.config.afterClickMs);
    return released;
  }

  async key(spec, { modifiers = 0, commands } = {}) {
    const base = { key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk, modifiers };
    const down = await this.send('Input.dispatchKeyEvent', {
      type: spec.text ? 'keyDown' : 'rawKeyDown', ...base, ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}), ...(commands ? { commands } : {}) });
    if (down.dialogOpened) return down;
    await this.wait(this.config.keyHoldMs);
    return this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async selectAll() {
    const modifier = this.selectAllModifier;
    const name = modifier === MODIFIER_META ? { key: 'Meta', code: 'MetaLeft', windowsVirtualKeyCode: 91 } : { key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 };
    const mod = { ...name, nativeVirtualKeyCode: name.windowsVirtualKeyCode };
    let result = await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...mod, modifiers: modifier });
    if (result.dialogOpened) return result;
    await this.wait(this.config.shiftMs);
    result = await this.key({ key: 'a', code: 'KeyA', vk: 65 }, { modifiers: modifier, commands: ['selectAll'] });
    if (result.dialogOpened) return result;
    await this.wait(this.config.shiftMs);
    return this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...mod, modifiers: 0 });
  }

  // Type into the focused field. Long text is entered in one insertText, as a paste would be.
  async type(text) {
    const c = this.config;
    if ([...text].length > c.humanTypeMax) return this.send('Input.insertText', { text });
    let shiftHeld = false;
    for (const char of text) {
      // Newlines go through insertText: an Enter key would submit single-line forms.
      const spec = char === '\n' || char === '\r' ? null : keyFor(char);
      let result;
      if (spec?.shift && !shiftHeld) {
        result = await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...SHIFT, modifiers: MODIFIER_SHIFT });
        if (result.dialogOpened) return result;
        shiftHeld = true;
        await this.wait(c.shiftMs);
      } else if (shiftHeld && !spec?.shift) {
        result = await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...SHIFT, modifiers: 0 });
        if (result.dialogOpened) return result;
        shiftHeld = false;
        await this.wait(c.shiftMs);
      }
      result = spec ? await this.key(spec, { modifiers: spec.shift ? MODIFIER_SHIFT : 0 }) : await this.send('Input.insertText', { text: char });
      if (result.dialogOpened) return result;
      await this.wait(this.random() < c.pauseChance ? c.pauseMs : c.keyMs);
    }
    if (shiftHeld) return this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...SHIFT, modifiers: 0 });
    return { dialogOpened: false };
  }

  // Wheel at the cursor. `dx`/`dy` in CSS px.
  async wheel({ dx = 0, dy = 0 }, viewport) {
    const at = this.startCursor(viewport);
    const vertical = Math.abs(dy) >= Math.abs(dx);
    for (const tick of wheelTicks(vertical ? dy : dx, this.config, this.random)) {
      this.fire({ type: 'mouseWheel', x: at.x, y: at.y, deltaX: vertical ? 0 : tick, deltaY: vertical ? tick : 0, button: 'none', buttons: 0 });
      await this.wait(this.config.wheelMs);
    }
    const result = await this.flush();
    if (!result.dialogOpened) await this.wait(this.config.settleMs);
    return result;
  }
}
