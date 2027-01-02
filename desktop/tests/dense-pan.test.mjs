import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const css = readFileSync(new URL('../src-tauri/src/dense-pan.css', import.meta.url), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\s+/g, ' ')
  .trim();
const dense = '.react-flow__viewport:has(.react-flow__nodes > .react-flow__node:nth-child(128))';
const area = '.app-shell .canvas-area';
const icons =
  ':is(.artifact-preview-state-loading, .artifact-preview-loading, .artifact-preview-image-state)';

test('preview timing counts loaded elements once and removes both capture listeners', () => {
  const window = {};
  let now = 5;
  const listeners = new Map();
  const image = () => ({
    matches: (selector) => selector === '.react-flow__node .flow-node-preview img',
    complete: true,
    naturalWidth: 640,
    naturalHeight: 320,
  });
  const first = image();
  const second = image();
  const third = image();
  const area = {
    matches: (selector) => selector === '.canvas-area',
    contains: (target) => [first, second, third].includes(target),
    querySelectorAll: () => [first, { ...second, naturalWidth: 0 }],
    addEventListener(type, fn, capture) {
      assert.equal(capture, true);
      listeners.set(type, fn);
    },
    removeEventListener(type, fn, capture) {
      assert.equal(capture, true);
      assert.equal(listeners.get(type), fn);
      listeners.delete(type);
    },
  };
  runInNewContext(readFileSync(new URL('./preview-timing.js', import.meta.url), 'utf8'), {
    window,
    performance: { now: () => now },
  });
  const finish = window.trackPreviewTiming(area, 3);
  const emit = (type, target) => listeners.get(type)({ type, target });
  emit('load', first);
  emit('load', image());
  emit('error', second);
  emit('error', second);
  now = 20;
  emit('load', second);
  now = 35;
  emit('load', third);
  assert.deepEqual({ ...finish() }, { ready: 3, failed: 1, halfMs: 15, allMs: 30 });
  assert.equal(listeners.size, 0);
  assert.equal(finish().ready, 3);
  const partial = window.trackPreviewTiming(area, 2);
  assert.deepEqual({ ...partial() }, { ready: 1, failed: 0, halfMs: 0, allMs: null });
  assert.equal(listeners.size, 0);
});

test('limit layout containment to ready dense edge layers without clipping or changing images', () => {
  const preview = readFileSync(
    new URL('../src-tauri/src/dense-preview.css', import.meta.url),
    'utf8',
  )
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const active = area + ':not(.is-window-inactive) ' + dense;
  assert.equal(
    preview,
    `${active} .react-flow__edges:has(> canvas.canvas-edge-canvas-prototype[data-ready='true']) { contain: layout style; }`,
  );
});

test('the desktop runtime leaves thumbnail requests and decoded preview geometry to the page', () => {
  const runtime = readFileSync(new URL('../src-tauri/src/canvas.js', import.meta.url), 'utf8');
  assert.doesNotMatch(
    runtime,
    /\b(?:fetch|decode|createImageBitmap|revokeObjectURL)\s*\(|\.prototype\./,
  );
  assert.doesNotMatch(css, /overflow:|contain:|object-fit:|image-rendering:/);
});

test('only the foreground dense viewport gets the persistent compositing hint', () => {
  const rules = css.split('}').filter((rule) => rule.includes('will-change'));
  assert.deepEqual(rules, [
    area + ':not(.is-window-inactive) ' + dense + ' { will-change: transform; ',
  ]);
});

test('only decorative preview spinners and unfocused, unselected card shadows change', () => {
  assert.deepEqual(
    css
      .split('}')
      .slice(1)
      .map((rule) => rule.trim()),
    [
      `${area} ${dense} .flow-node-preview ${icons} > .spin[aria-hidden='true'] { animation: none;`,
      `${area} ${dense} .flow-asset-node:not(.is-selected, :focus-within) { box-shadow: none; transition: none;`,
      '',
    ],
  );
});
