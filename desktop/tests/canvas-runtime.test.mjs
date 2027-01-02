import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src-tauri/src/canvas.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src-tauri/src/motion.css', import.meta.url), 'utf8');
const origin = 'https://canvas.example';

function page({ url = origin, frame = false, large = false, adaptive = false, lite = false } = {}) {
  let now = 0;
  let style;
  const window = new EventTarget();
  window.top = frame ? {} : window;
  const area = {
    querySelector: (selector) =>
      selector === '.react-flow__nodes' ? { childElementCount: document.count } : document.virtual,
  };
  const document = Object.assign(new EventTarget(), {
    head: {
      appendChild: (child) => {
        style = child;
      },
    },
    createElement: (tag) => {
      assert.equal(tag, 'style');
      return {};
    },
    getElementById: (id) => (style?.id === id ? style : null),
    querySelector: (selector) =>
      selector.includes('.react-flow__node') ? document.canvas : document.busy,
    querySelectorAll: (selector) => {
      assert.equal(selector, 'audio,video');
      return document.media;
    },
    canvas: { closest: () => area },
    count: 360,
    media: [],
  });
  const install = runInNewContext('(' + source + ')', {
    location: { origin: url },
    window,
    document,
    performance: { now: () => now },
  });
  install(origin, css, large, adaptive, lite);
  document.dispatchEvent(new Event('DOMContentLoaded'));
  return {
    document,
    style,
    move: (ms) => {
      now += ms;
    },
    event: (type, pointerId = 1) =>
      (type.startsWith('pointer') || type === 'blur' ? window : document).dispatchEvent(
        Object.assign(new Event(type, { cancelable: true }), { pointerId }),
      ),
    trim: () => style.readyForTrim(20000),
  };
}

test('skip foreign sign-in documents, other ports and subframes', () => {
  for (const options of [
    { url: origin + '.example' },
    { url: origin + ':8443' },
    { frame: true },
  ]) {
    assert.equal(page(options).style, undefined);
  }
  const p = page();
  assert.equal(p.style.textContent, css);
  p.document.canvas = false;
  assert.ok(p.event('wheel'));
  p.move(30000);
  assert.equal(p.trim(), false);
});

test('wait for a quiet period and require new activity after each trim', () => {
  const p = page();
  p.move(30000);
  assert.equal(p.trim(), false);
  assert.ok(p.event('wheel'));
  p.move(19999);
  assert.equal(p.trim(), false);
  assert.ok(p.event('keydown'));
  p.move(20000);
  assert.equal(p.trim(), true);
  assert.ok(p.event('pointerdown'));
  p.move(30000);
  assert.equal(p.trim(), false);
  assert.ok(p.event('pointerup'));
  p.move(20000);
  assert.equal(p.trim(), false);
  p.move(10000);
  assert.equal(p.trim(), true);
  p.move(120000);
  assert.equal(p.trim(), false);
});

test('skip active work, playing media and hidden pages without consuming the pending trim', () => {
  const p = page();
  p.event('pointerdown');
  p.move(30000);
  assert.equal(p.trim(), false);
  p.event('pointercancel');
  p.move(20000);
  for (const override of [
    { hidden: true },
    { busy: true },
    { activeElement: { isContentEditable: true } },
    { activeElement: { matches: () => true } },
    { media: [{ paused: true }, { paused: false, ended: false }] },
  ]) {
    const key = Object.keys(override)[0];
    const before = p.document[key];
    Object.assign(p.document, override);
    assert.equal(p.trim(), false);
    p.document[key] = before;
  }
  p.document.media = [{ paused: true }];
  assert.equal(p.trim(), true);
});

test('release once on a settled large canvas and keep the later idle pass independent', () => {
  const p = page({ large: true });
  p.document.virtual = true;
  p.move(1499);
  assert.equal(p.trim(), false);
  p.move(1);
  assert.equal(p.trim(), true);
  p.event('wheel');
  p.move(19999);
  assert.equal(p.trim(), false);
  p.move(1);
  assert.equal(p.trim(), true);
  p.move(90000);
  assert.equal(p.trim(), false);
});

test('recognize virtual canvases, skip smaller views and do not trim during interactions', () => {
  const p = page({ large: true });
  p.document.count = 20;
  p.move(3000);
  assert.equal(p.trim(), false);
  p.document.virtual = true;
  p.document.media = [{ paused: false, ended: false }];
  assert.equal(p.trim(), false);
  p.document.media = [];
  p.document.busy = true;
  assert.equal(p.trim(), false);
  p.document.busy = false;
  p.event('pointerdown');
  p.move(3000);
  assert.equal(p.trim(), false);
  p.event('pointerup');
  assert.equal(p.trim(), false);
  p.move(3000);
  assert.equal(p.trim(), true);
  p.move(60000);
  assert.equal(p.trim(), false);
});

test('retaining mounted nodes does not justify an early cache trim', () => {
  const p = page({ large: true });
  p.document.count = 360;
  p.event('wheel');
  p.move(19999);
  assert.equal(p.trim(), false);
  p.move(1);
  assert.equal(p.trim(), true);
});

test('rate limit opening checks across newly mounted canvases', () => {
  const p = page({ large: true });
  p.document.count = 360;
  p.move(3000);
  assert.equal(p.trim(), false);
  p.document.virtual = true;
  assert.equal(p.trim(), true);
  const next = {
    querySelector: (selector) => selector === '.canvas-edge-canvas-prototype[data-ready="true"]',
  };
  p.document.canvas = { closest: () => next };
  p.move(59999);
  assert.equal(p.trim(), false);
  p.move(1);
  assert.equal(p.trim(), true);
});

function mount(p, virtual = true) {
  const area = {
    querySelector: (selector) =>
      virtual && selector === '.canvas-edge-canvas-prototype[data-ready="true"]',
  };
  p.document.canvas = { closest: () => area };
}

for (const lite of [false, true]) {
  const config = { large: true, adaptive: true, lite };
  test('limit trims across repeated project changes, lite=' + lite, () => {
    const p = page(config);
    mount(p);
    p.move(1500);
    assert.equal(p.trim(), true);
    mount(p);
    p.move((lite ? 12000 : 18000) - 1);
    assert.equal(p.trim(), false);
    p.move(1);
    assert.equal(p.trim(), true);
    p.move(19000);
    assert.equal(p.trim(), false);
  });
  test('one follow-up after decoding, no recurring untouched trim, lite=' + lite, () => {
    const p = page(config);
    mount(p);
    p.move(1500);
    assert.equal(p.trim(), true);
    p.move((lite ? 30000 : 45000) - 1);
    assert.equal(p.trim(), false);
    p.move(1);
    p.document.busy = true;
    assert.equal(p.trim(), false);
    p.document.busy = false;
    assert.equal(p.trim(), true);
    p.move(180000);
    assert.equal(p.trim(), false);
  });
  test('a small replacement canvas never inherits the previous follow-up, lite=' + lite, () => {
    const p = page(config);
    mount(p);
    p.move(2000);
    assert.equal(p.trim(), true);
    mount(p, false);
    p.move(70000);
    assert.equal(p.trim(), false);
    assert.equal(page({ ...config, frame: true }).style, undefined);
    assert.equal(page({ ...config, url: origin + ':8443' }).style, undefined);
  });
}

test('multi-touch remains busy through partial release, and blur releases lost pointers', () => {
  const p = page({ large: true, adaptive: true, lite: true });
  mount(p);
  p.event('pointerdown', 2);
  p.event('pointerdown', 5);
  p.event('pointerup', 5);
  p.move(60000);
  assert.equal(p.trim(), false);
  p.event('blur');
  p.move(1499);
  assert.equal(p.trim(), false);
  p.move(1);
  assert.equal(p.trim(), true);
  p.event('pointerdown', 3);
  p.event('pointercancel', 3);
  p.move(20000);
  assert.equal(p.trim(), true);
  p.move(60000);
  assert.equal(p.trim(), false);
});
