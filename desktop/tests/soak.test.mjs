import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('./soak.js', import.meta.url), 'utf8');
const canvasSelector = '.canvas-area';
const nodeSelector = '.react-flow__node';
const readyEdgeSelector = '.canvas-edge-canvas-prototype[data-ready="true"]';

function createPage({ sampleWeakRefs = true, sampleHeap = true } = {}) {
  const canvases = new Map();
  const document = {
    querySelectorAll(selector) {
      assert.equal(selector, canvasSelector);
      return Array.from(canvases.values()).filter((canvas) => canvas.isConnected);
    },
  };
  const window = { performance: sampleHeap ? { memory: { usedJSHeapSize: 10 } } : {} };
  const WeakRef = sampleWeakRefs
    ? class {
        constructor(canvas) {
          this.id = canvas.id;
        }
        deref() {
          return canvases.get(this.id);
        }
      }
    : undefined;
  runInNewContext(script, { window, WeakRef });

  function mount(id, overrides = {}) {
    const canvas = {
      id,
      isConnected: true,
      ownerDocument: document,
      mountedNodes: [{}, {}],
      images: [
        { complete: true, naturalWidth: 100, naturalHeight: 100 },
        { complete: false, naturalWidth: 100, naturalHeight: 100 },
        { complete: true, naturalWidth: 0, naturalHeight: 0 },
      ],
      videos: [{ poster: '' }, { poster: 'data:fixture' }],
      edges: { dataset: { edgeCount: '14' } },
      matches(selector) {
        return selector === canvasSelector;
      },
      querySelectorAll(selector) {
        if (selector === nodeSelector) return this.mountedNodes;
        if (selector === `${nodeSelector} img`) return this.images;
        assert.equal(selector, `${nodeSelector} video[poster]:not([poster=""])`);
        return this.videos.filter((video) => video.poster);
      },
      querySelector(selector) {
        assert.equal(selector, readyEdgeSelector);
        return this.edges;
      },
      ...overrides,
    };
    canvases.set(id, canvas);
    return canvas;
  }

  const tracker = window.createSoakTracker();
  return {
    mount,
    record: tracker.record,
    collect: (id) => canvases.delete(id),
    setHeap: (bytes) => (window.performance.memory.usedJSHeapSize = bytes),
    finish: () => JSON.parse(JSON.stringify(tracker.finish())),
  };
}

test('records each canvas with detached and collected prior canvases as diagnostics', () => {
  const page = createPage();
  const first = page.mount('first');
  page.record(0, first);

  first.isConnected = false;
  const second = page.mount('second');
  page.setHeap(20);
  page.record(1, second);

  page.collect('first');
  second.isConnected = false;
  page.record(2, page.mount('third'));

  const result = page.finish();
  assert.equal(result.ok, true);
  assert.equal(result.weakRefSupported, true);
  const baseline = {
    step: 0,
    ok: true,
    canvasCount: 1,
    mountedNodes: 2,
    loadedImages: 1,
    posterVideos: 1,
    edgesReady: true,
    edgeCount: 14,
    priorCanvases: { connected: 0, detached: 0, collected: 0 },
    usedJSHeapSize: 10,
    issues: [],
  };
  assert.deepEqual(result.rounds, [
    baseline,
    {
      ...baseline,
      step: 1,
      priorCanvases: { connected: 0, detached: 1, collected: 0 },
      usedJSHeapSize: 20,
    },
    {
      ...baseline,
      step: 2,
      priorCanvases: { connected: 0, detached: 1, collected: 1 },
      usedJSHeapSize: 20,
    },
  ]);
});

test('fails if an old canvas is still attached or the current canvas is not unique', () => {
  const page = createPage();
  const first = page.mount('first');
  page.record(0, first);
  const second = page.mount('second');
  page.record(1, second);
  second.isConnected = false;
  page.record(2, first);

  const result = page.finish();
  assert.equal(result.ok, false);
  assert.equal(result.rounds[1].canvasCount, 2);
  assert.deepEqual(result.rounds[1].issues, [
    'expected-one-current-canvas',
    'previous-canvas-connected',
  ]);
  assert.deepEqual(result.rounds[2].priorCanvases, { connected: 1, detached: 1, collected: 0 });
  assert.deepEqual(result.rounds[2].issues, ['previous-canvas-connected']);
});

test('reports missing nodes, incomplete previews, empty posters and unready edges', () => {
  const page = createPage();
  const canvas = page.mount('incomplete', {
    mountedNodes: [],
    images: [{ complete: false, naturalWidth: 100, naturalHeight: 100 }],
    videos: [{ poster: '' }],
    edges: null,
  });
  page.record(0, canvas);
  const result = page.finish();
  assert.equal(result.ok, false);
  assert.deepEqual(result.rounds[0].issues, [
    'missing-nodes',
    'missing-loaded-image-preview',
    'missing-video-poster',
    'edges-not-ready',
  ]);
  assert.equal(result.rounds[0].edgesReady, false);
  assert.equal(result.rounds[0].edgeCount, null);
});

test('requires the ready edge layer to have a positive integer edge count', () => {
  const page = createPage();
  const empty = page.mount('empty', { edges: { dataset: { edgeCount: '0' } } });
  page.record(0, empty);
  empty.isConnected = false;
  page.record(1, page.mount('invalid', { edges: { dataset: { edgeCount: '12broken' } } }));

  const result = page.finish();
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.rounds.map((round) => [round.edgesReady, round.edgeCount, round.issues]),
    [
      [false, 0, ['edges-not-ready']],
      [false, null, ['edges-not-ready']],
    ],
  );
});

test('skips optional observations when the runtime cannot provide them', () => {
  const page = createPage({ sampleWeakRefs: false, sampleHeap: false });
  assert.equal(page.finish().ok, false);
  const first = page.mount('first');
  page.record(0, first);
  first.isConnected = false;
  page.record(1, page.mount('second'));

  const result = page.finish();
  assert.equal(result.ok, true);
  assert.equal(result.weakRefSupported, false);
  for (const round of result.rounds) {
    assert.equal(round.priorCanvases, null);
    assert.equal(round.usedJSHeapSize, null);
  }
});
