import test from 'node:test';
import assert from 'node:assert/strict';
import { HumanInput, PRESETS, clickOffsets, keyFor, mousePath, presetFrom, rng, wheelTicks } from '../humanize.mjs';

const config = PRESETS.default;

test('presets: off disables, unknown falls back to default', () => {
  assert.equal(presetFrom('off'), null);
  assert.equal(presetFrom(undefined), PRESETS.default);
  assert.equal(presetFrom('careful'), PRESETS.careful);
  assert.equal(presetFrom('nonsense'), PRESETS.default);
});

test('seeded random replays', () => {
  const a = rng(7), b = rng(7);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
});

test('mouse path is curved, bounded and ends exactly on the target', () => {
  const random = rng(1);
  for (let i = 0; i < 50; i += 1) {
    const from = { x: random() * 1000, y: random() * 800 }, to = { x: random() * 1000, y: random() * 800 };
    const path = mousePath(from, to, config, random);
    assert.deepEqual(path.at(-1), { x: Math.round(to.x * 100) / 100, y: Math.round(to.y * 100) / 100 });
    if (Math.hypot(to.x - from.x, to.y - from.y) >= 1) {
      assert.ok(path.length >= config.moveMinSteps && path.length <= config.moveMaxSteps);
    }
  }
  const straight = mousePath({ x: 0, y: 0 }, { x: 600, y: 0 }, config, rng(3));
  assert.ok(straight.some((p) => Math.abs(p.y) > 2), 'not a straight line');
});

test('click offsets stay inside the central zone', () => {
  for (const { fx, fy } of clickOffsets(config, rng(5), 200)) {
    assert.ok(fx >= 0.5 - config.clickZone / 2 && fx <= 0.5 + config.clickZone / 2);
    assert.ok(fy >= 0.5 - config.clickZone / 2 && fy <= 0.5 + config.clickZone / 2);
  }
});

test('wheel ticks add up, ramp up and slow down', () => {
  const random = rng(9);
  for (const total of [900, -640, 37, 3000]) {
    const ticks = wheelTicks(total, config, random);
    assert.equal(ticks.reduce((a, b) => a + b, 0), total);
    assert.ok(ticks.every((t) => Math.sign(t) === Math.sign(total) && Math.abs(t) <= config.wheelTick[1]));
  }
  const ticks = wheelTicks(3000, config, rng(2));
  assert.ok(Math.abs(ticks[0]) < Math.abs(ticks[4]), 'first tick is smaller');
  assert.deepEqual(wheelTicks(0, config, rng(1)), []);
});

test('US keyboard mapping', () => {
  assert.deepEqual(keyFor('a'), { key: 'a', code: 'KeyA', vk: 65, shift: false, text: 'a' });
  assert.deepEqual(keyFor('Q'), { key: 'Q', code: 'KeyQ', vk: 81, shift: true, text: 'Q' });
  assert.deepEqual(keyFor('@'), { key: '@', code: 'Digit2', vk: 50, shift: true, text: '@' });
  assert.deepEqual(keyFor('?'), { key: '?', code: 'Slash', vk: 191, shift: true, text: '?' });
  assert.deepEqual(keyFor('.'), { key: '.', code: 'Period', vk: 190, shift: false, text: '.' });
  assert.equal(keyFor('中'), null);
  assert.equal(keyFor('é'), null);
});

function driver({ dialogAt = -1, ...options } = {}) {
  const sent = [];
  const slept = [];
  const human = new HumanInput({ config, random: rng(11), sleep: async (ms) => { slept.push(ms); }, platform: 'darwin', ...options,
    send: async (action, params) => { sent.push({ action, params }); return { dialogOpened: sent.length - 1 === dialogAt }; } });
  return { human, sent, slept };
}

test('typing: one key per character, Shift held across capitals, IME text and newlines via insertText', async () => {
  const { human, sent, slept } = driver();
  await human.type('AB c中\n');
  const seq = sent.map(({ action, params }) => action === 'Input.insertText' ? `text:${JSON.stringify(params.text)}` : `${params.type}:${params.key}`);
  assert.deepEqual(seq, ['rawKeyDown:Shift', 'keyDown:A', 'keyUp:A', 'keyDown:B', 'keyUp:B', 'keyUp:Shift',
    'keyDown: ', 'keyUp: ', 'keyDown:c', 'keyUp:c', 'text:"中"', 'text:"\\n"']);
  assert.equal(sent[1].params.modifiers, 8);
  assert.ok(slept.length >= 6 && slept.every((ms) => ms >= 0));
});

test('long text is entered in one insertText', async () => {
  const { human, sent } = driver();
  await human.type('x'.repeat(config.humanTypeMax + 1));
  assert.deepEqual(sent.map((s) => s.action), ['Input.insertText']);
});

test('click moves, aims, presses and releases at the same point; dialogs stop the sequence', async () => {
  const { human, sent } = driver();
  await human.click({ x: 400, y: 300 }, { width: 1000, height: 800 });
  const types = sent.map((s) => s.params.type);
  assert.deepEqual(types.slice(-2), ['mousePressed', 'mouseReleased']);
  assert.ok(types.slice(0, -2).every((t) => t === 'mouseMoved'));
  assert.deepEqual(human.cursor, { x: 400, y: 300 });
  assert.deepEqual(sent.at(-1).params, { pointerType: 'mouse', type: 'mouseReleased', x: 400, y: 300, button: 'left', clickCount: 1, buttons: 0 });

  // Moves are pipelined; a dialog during them still stops the press.
  const second = driver({ dialogAt: 2 });
  const result = await second.human.click({ x: 900, y: 700 }, { width: 1000, height: 800 });
  assert.equal(result.dialogOpened, true);
  assert.ok(second.sent.every((s) => s.params.type === 'mouseMoved'));
});
