import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src-tauri/src/canvas.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src-tauri/src/motion.css', import.meta.url), 'utf8');
const origin = 'https://canvas.example';

function page({
  url = origin,
  frame = false,
  large = false,
  adaptive = false,
  lite = false,
  switchRecovery = false,
  sustained = false,
} = {}) {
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
    querySelector: (selector) => {
      if (selector === '.app-shell .canvas-area') return document.canvas?.closest?.('.canvas-area');
      if (selector.includes('.react-flow__node')) return document.canvas;
      if (selector === '.canvas-loading-overlay') return document.loading;
      return document.busy || (document.loading && selector.includes('.canvas-loading-overlay'));
    },
    querySelectorAll: (selector) => {
      assert.equal(selector, 'audio,video');
      return document.media;
    },
    canvas: { closest: () => area },
    count: 360,
    media: [],
  });
  const location = { origin: url, pathname: '/projects/a' };
  const install = runInNewContext('(' + source + ')', {
    location,
    window,
    document,
    performance: { now: () => now },
  });
  install(origin, css, large, adaptive, lite, switchRecovery, sustained);
  document.dispatchEvent(new Event('DOMContentLoaded'));
  return {
    document,
    location,
    style,
    move: (ms) => {
      now += ms;
    },
    event: (type, pointerId = 1) =>
      (type.startsWith('pointer') || type === 'blur' ? window : document).dispatchEvent(
        Object.assign(new Event(type, { cancelable: true }), { pointerId }),
      ),
    trim: () => style.readyForTrim(20000),
    early: () => style.readyForTrim(20000, true),
    navigate(pathname, event = 'multimodal-canvas:navigation') {
      location.pathname = pathname;
      window.dispatchEvent(new Event(event));
    },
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
    virtual,
    querySelector: (selector) =>
      selector === '.canvas-edge-canvas-prototype[data-ready="true"]'
        ? area.virtual
        : area.loadingImages &&
          selector.includes('.artifact-preview-image-shell > .artifact-preview-loading'),
  };
  p.document.canvas = { closest: () => area };
  return area;
}

const current = { large: true, adaptive: true, switchRecovery: true, sustained: true };

test('early trim requires an actual same-document project change and a detached large canvas', () => {
  for (const path of ['/projects/a', '/', '/settings', '/projects/', '/projects/b/other']) {
    const p = page(current);
    mount(p);
    p.navigate(path);
    mount(p);
    p.move(380);
    assert.equal(p.early(), false);
  }
  for (const config of [current, { ...current, sustained: false }]) {
    const p = page(config);
    const a = mount(p);
    a.isConnected = true;
    p.navigate('/projects/b', 'popstate');
    p.move(380);
    assert.equal(p.early(), false);
    a.isConnected = false;
    mount(p);
    assert.equal(p.early(), config.sustained);
    assert.equal(p.early(), false);
  }
  const p = page(current);
  mount(p, false);
  p.navigate('/projects/b');
  mount(p);
  p.move(380);
  assert.equal(p.early(), false);
});

test('early trim skips activity, focus, media, dialogs, downloads and stale signals', () => {
  for (const block of [
    (p) => p.event('pointerdown'),
    (p) => p.event('wheel'),
    (p) => (p.document.loading = true),
    (p) => (p.document.busy = true),
    (p) => (p.document.hidden = true),
    (p) => (p.document.activeElement = { isContentEditable: true }),
    (p) => (p.document.media = [{ paused: false, ended: false }]),
    (p) => p.move(1200),
  ]) {
    const p = page(current);
    mount(p);
    p.navigate('/projects/b');
    mount(p);
    p.move(380);
    block(p);
    assert.equal(p.early(), false);
  }
});

test('a transient project preserves the original opportunity without extending its lifetime', () => {
  for (const middle of ['absent', 'small', 'same']) {
    for (const elapsed of [580, 1501]) {
      const p = page(current);
      const a = mount(p);
      a.isConnected = true;
      p.navigate('/projects/b');
      p.move(200);
      if (middle === 'small') mount(p, false);
      if (middle === 'absent') p.document.canvas = null;
      p.navigate('/projects/c');
      a.isConnected = false;
      mount(p);
      p.move(elapsed - 200);
      p.document.loading = true;
      assert.equal(p.early(), false);
      p.document.loading = false;
      assert.equal(p.early(), elapsed === 580, middle);
      assert.equal(p.early(), false);
    }
  }
});

test('returning to the source, leaving projects or losing the route signal cancels the trim', () => {
  for (const path of ['/projects/a', '/settings', null]) {
    const p = page(current);
    mount(p);
    p.navigate('/projects/b');
    p.move(210);
    mount(p, false);
    if (path) p.navigate(path);
    else p.location.pathname = '/projects/c';
    mount(p);
    p.move(380);
    assert.equal(p.early(), false);
    p.location.pathname = '/projects/b';
    assert.equal(p.early(), false);
  }
});

test('a quick return keeps the source warm even after the intermediate project mounted', () => {
  const p = page(current);
  mount(p);
  p.navigate('/projects/b');
  mount(p);
  p.move(300);
  p.navigate('/projects/a', 'popstate');
  mount(p);
  p.move(380);
  assert.equal(p.early(), false);
});

test('a different large intermediate canvas supersedes the previous weak reference', () => {
  const p = page(current);
  mount(p);
  p.navigate('/projects/b');
  const b = mount(p);
  b.isConnected = true;
  p.move(1200);
  p.navigate('/projects/c');
  p.move(380);
  assert.equal(p.early(), false);
  b.isConnected = false;
  mount(p);
  assert.equal(p.early(), true);
  assert.equal(p.early(), false);
});

test('coalesce rapid switches and limit probes on an unchanged canvas', () => {
  const p = page(current);
  const first = mount(p);
  first.isConnected = true;
  p.move(3000);
  assert.equal(p.trim(), true);
  const query = p.document.querySelector;
  let scans = 0;
  p.document.querySelector = (s) => {
    scans++;
    return query(s);
  };
  for (let i = 0; i < 9; i++) {
    p.move(3000);
    assert.equal(p.trim(), false);
  }
  assert.equal(scans, 0);
  p.navigate('/projects/b');
  first.isConnected = false;
  mount(p);
  p.move(380);
  assert.equal(p.early(), true);
  p.navigate('/projects/c');
  mount(p);
  p.move(380);
  assert.equal(p.early(), false);
  p.move(1700);
  p.navigate('/projects/a');
  mount(p);
  p.move(380);
  assert.equal(p.early(), true);
  p.move(3000);
  assert.equal(p.trim(), false);
  p.move(6000);
  assert.equal(p.trim(), true);
});

test('let loading images finish once per large mount without starving recovery', () => {
  const p = page({ large: true, adaptive: true, switchRecovery: true });
  mount(p).loadingImages = true;
  p.move(3000);
  assert.equal(p.trim(), false);
  p.move(3000);
  assert.equal(p.trim(), true);
  p.move(9000);
  const next = mount(p);
  next.loadingImages = true;
  assert.equal(p.trim(), false);
  p.move(3000);
  assert.equal(p.trim(), false);
  p.event('pointerdown');
  p.move(3000);
  assert.equal(p.trim(), false);
  p.event('pointerup');
  p.move(2999);
  assert.equal(p.trim(), false);
  p.move(1);
  assert.equal(p.trim(), true);
  assert.equal(p.trim(), false);
});

test('a quick switch before the first opening trim keeps that opportunity on the latest area', () => {
  const p = page({ large: true, adaptive: true, switchRecovery: true });
  mount(p);
  p.move(800);
  assert.equal(p.trim(), false);
  mount(p);
  p.event('pointerup');
  p.move(1499);
  assert.equal(p.trim(), false);
  p.move(1);
  p.document.busy = true;
  assert.equal(p.trim(), false);
  p.document.busy = false;
  assert.equal(p.trim(), true);
  assert.equal(p.trim(), false);
});

test('a second switch gets its own image grace period and 0.7 keeps the old behavior', () => {
  const p = page({ large: true, adaptive: true, switchRecovery: true });
  mount(p).loadingImages = true;
  p.move(3000);
  assert.equal(p.trim(), false);
  const next = mount(p);
  next.loadingImages = true;
  p.move(3000);
  assert.equal(p.trim(), false);
  p.move(3000);
  assert.equal(p.trim(), false);
  next.loadingImages = false;
  p.move(3000);
  assert.equal(p.trim(), true);
  const old = page({ large: true, adaptive: true });
  mount(old).loadingImages = true;
  old.move(3000);
  assert.equal(old.trim(), true);
});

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

for (const lite of [false, true]) {
  test('recover the newly opened canvas at its cooldown boundary, lite=' + lite, () => {
    const p = page({ large: true, adaptive: true, lite, switchRecovery: true });
    mount(p);
    p.move(1499);
    assert.equal(p.trim(), false);
    p.move(1);
    assert.equal(p.trim(), true);

    mount(p);
    assert.equal(p.trim(), false);
    const cooldown = lite ? 6000 : 9000;
    p.move(cooldown - 1);
    assert.equal(p.trim(), false);
    p.move(1);
    assert.equal(p.trim(), true);
    assert.equal(p.trim(), false);

    p.move((lite ? 30000 : 45000) - 1);
    assert.equal(p.trim(), false);
    p.move(1);
    assert.equal(p.trim(), true);
    p.move(120000);
    assert.equal(p.trim(), false);
  });
}

test('restart the settle period for the latest ready canvas across rapid switches and loading', () => {
  const p = page({ large: true, adaptive: true, switchRecovery: true });
  mount(p);
  p.move(1500);
  assert.equal(p.trim(), true);
  p.move(45000);

  mount(p);
  assert.equal(p.trim(), false);
  p.move(2999);
  const current = mount(p, false);
  assert.equal(p.trim(), false);
  p.move(3000);
  current.virtual = true;
  p.document.loading = true;
  assert.equal(p.trim(), false);
  p.move(3000);
  p.document.loading = false;
  assert.equal(p.trim(), false);
  p.move(2999);
  assert.equal(p.trim(), false);
  p.move(1);
  assert.equal(p.trim(), true);
  assert.equal(p.trim(), false);
});

test('a switch waits for quiet and still respects playback, focus, downloads and other busy UI', () => {
  const p = page({ large: true, adaptive: true, switchRecovery: true });
  mount(p);
  p.move(1500);
  assert.equal(p.trim(), true);
  p.move(9000);
  mount(p);
  assert.equal(p.trim(), false);
  p.move(3000);
  p.event('pointerdown');
  assert.equal(p.trim(), false);
  p.event('pointerup');
  p.move(2999);
  assert.equal(p.trim(), false);
  p.move(1);
  p.document.media = [{ paused: false, ended: false }];
  assert.equal(p.trim(), false);
  p.document.media = [];
  p.document.activeElement = { isContentEditable: true };
  assert.equal(p.trim(), false);
  p.document.activeElement = undefined;
  p.document.busy = true;
  assert.equal(p.trim(), false);
  p.document.busy = false;
  assert.equal(p.trim(), true);
});

test('a small replacement uses normal idle rules and does not inherit an opening follow-up', () => {
  const p = page({ large: true, adaptive: true, switchRecovery: true });
  mount(p);
  p.move(1500);
  assert.equal(p.trim(), true);
  mount(p, false);
  p.move(45000);
  assert.equal(p.trim(), false);
  p.event('wheel');
  p.move(19999);
  assert.equal(p.trim(), false);
  p.move(1);
  assert.equal(p.trim(), true);
});

test('an already due idle trim and a ready switch consume one shared opportunity', () => {
  const p = page({ large: true, adaptive: true, switchRecovery: true });
  mount(p);
  p.move(1500);
  assert.equal(p.trim(), true);
  p.event('wheel');
  p.move(45000);
  mount(p);
  assert.equal(p.trim(), false);
  p.move(2999);
  assert.equal(p.trim(), false);
  p.move(1);
  assert.equal(p.trim(), true);
  p.move(180000);
  assert.equal(p.trim(), false);
});

test('the switch flag alone does not bypass non-adaptive cooldowns', () => {
  const p = page({ large: true, switchRecovery: true });
  mount(p);
  p.move(1500);
  assert.equal(p.trim(), true);
  mount(p);
  assert.equal(p.trim(), false);
  p.move(59999);
  assert.equal(p.trim(), false);
  p.move(1);
  assert.equal(p.trim(), true);
});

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
