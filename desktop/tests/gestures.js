// Only served by the signed-in local fixture, never by the product.
window.runGestures = async () => {
  const frame = () => new Promise(requestAnimationFrame);
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const get = (selector) => document.querySelector(selector);
  const nodes = () => document.querySelectorAll('.react-flow__node').length;
  const result = {};
  async function until(condition, description) {
    for (let i = 0; i < 100; i++) {
      if (condition()) return;
      await pause(50);
    }
    throw new Error(description);
  }
  try {
    const virtual = window.fixtureCount === 1200;
    const layer = '.canvas-edge-canvas-prototype';
    await until(
      () => (virtual ? nodes() > 0 && get(layer) : nodes() === window.fixtureCount),
      'node count',
    );
    result.nodes = nodes();
    result.virtual = virtual;
    result.size = window.fixtureCount;
    const initial = new Set(
      Array.from(document.querySelectorAll('.react-flow__node'), (node) => node.dataset.id),
    );
    const first = '.react-flow__node[data-id="node-0"]';
    const second = '.react-flow__node[data-id="node-1"]';
    await until(
      () => get(first + ' img')?.naturalWidth && get(second + ' video[poster]'),
      'image or poster',
    );
    const video = get(second + ' video');
    get(second + ' button[aria-label="播放视频"]').click();
    await until(() => video.readyState >= 2 && video.videoWidth > 0, 'video decode');
    video.pause();
    result.decoded = true;
    await pause(350);
    if (virtual) await until(() => get(layer)?.dataset.ready === 'true', 'virtual edge layer');
    result.edges = virtual
      ? Number(get(layer).dataset.edgeCount)
      : document.querySelectorAll('.canvas-flow-edge-path').length;
    const pane = get('.react-flow__pane');
    const viewport = get('.react-flow__viewport');
    const transform = () => new DOMMatrix(viewport.style.transform);
    const event = (type, x, y, deltaY = 0) => {
      const EventType = type === 'wheel' ? WheelEvent : MouseEvent;
      const target = type === 'wheel' || type === 'mousedown' ? pane : window;
      target.dispatchEvent(
        new EventType(type, {
          view: window,
          bubbles: true,
          cancelable: true,
          clientX: x,
          clientY: y,
          button: 0,
          buttons: type === 'mouseup' || type === 'wheel' ? 0 : 1,
          deltaY,
        }),
      );
    };
    result.optimized = Boolean(document.getElementById('lovetv-desktop-motion')?.sheet);
    const grid = get('.react-flow__background');
    const visible = () => grid && getComputedStyle(grid).visibility === 'visible';
    result.grid = { initial: visible() };
    result.viewport = [innerWidth, innerHeight, devicePixelRatio];
    const detail = () =>
      document.querySelectorAll('.flow-asset-node[data-render-detail="full"]').length;
    result.mounted = [detail()];
    const pending = '.flow-node-preview > .artifact-preview-image-shell[aria-hidden="true"]:empty';
    const deferred = () =>
      Array.from(document.querySelectorAll(pending)).filter(
        (el) => getComputedStyle(el).display === 'none',
      ).length;
    result.deferred = [];
    for (const mode of ['pan', 'zoom']) {
      const pan = mode === 'pan';
      const position = () => (pan ? transform().e : transform().a);
      const intervals = [];
      const startedAt = performance.now();
      let changed = 0;
      let last = position();
      const start = last;
      let moved = 0;
      let prev = await frame();
      if (pan) event('mousedown', 1100, 680);
      for (let i = 1; i <= 90; i++) {
        if (pan) event('mousemove', 1100 - i * 10, 680 - i * 6);
        else event('wheel', 680, 420, i <= 45 ? 9 : -9);
        const now = await frame();
        if (i === 20) result.grid[mode] = visible();
        if (i === 45) {
          result.deferred.push(deferred());
          for (const img of document.querySelectorAll('.flow-node-preview img')) {
            if (img.naturalWidth && getComputedStyle(img.parentElement).display === 'none')
              throw new Error('hidden preview');
          }
        }
        intervals.push(now - prev);
        prev = now;
        const current = position();
        moved = Math.max(moved, Math.abs(current - start));
        if (current !== last) changed++;
        last = current;
      }
      if (pan) event('mouseup', 200, 140);
      const requests = performance
        .getEntriesByType('resource')
        .filter(
          (entry) => entry.startTime >= startedAt && entry.name.includes('/derivatives/thumbnail'),
        );
      const burst = requests.reduce(
        (max, entry) =>
          Math.max(
            max,
            requests.filter(
              (other) =>
                other.startTime >= entry.startTime && other.startTime < entry.startTime + 100,
            ).length,
          ),
        0,
      );
      intervals.sort((a, b) => a - b);
      result[mode] = {
        thumbnailStarts: requests.length,
        burst,
        frames: intervals.length,
        changed,
        moved: +moved.toFixed(3),
        p95: +intervals[Math.ceil(intervals.length * 0.95) - 1].toFixed(1),
        long: intervals.filter((ms) => ms > 50).length,
        duration: Math.round(intervals.reduce((a, b) => a + b, 0)),
      };
      await pause(450);
      if (deferred() || !visible()) throw new Error('viewport did not restore');
      result.mounted.push(detail());
      result.grid.restored = visible();
      if (pan && virtual) {
        result.released = !get(first);
        result.entered = Array.from(document.querySelectorAll('.react-flow__node')).some(
          (node) => !initial.has(node.dataset.id),
        );
      }
    }
    const destination = '.react-flow__node[data-id="node-43"]';
    const nearVideo = '.react-flow__node[data-id="node-36"]';
    await until(
      () => get(destination + ' img')?.naturalWidth && get(nearVideo + ' video[poster]'),
      'destination media',
    );
    const target = get(destination);
    const box = target.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    result.preview =
      target.contains(hit) &&
      target.querySelector('.react-flow__handle')?.getBoundingClientRect().height > 0;
    window.resumeGestures = async () => {
      const start = transform().e;
      let prev = await frame();
      let firstFrame;
      let longest = 0;
      event('mousedown', 640, 400);
      for (let i = 1; i <= 24; i++) {
        event('mousemove', 640 + 10 * i, 400);
        const now = await frame();
        if (i === 1) firstFrame = now - prev;
        longest = Math.max(longest, now - prev);
        prev = now;
      }
      const held = !visible() && !deferred();
      event('mouseup', 880, 400);
      await pause(450);
      const moved = transform().e - start;
      await fetch('/resume', {
        method: 'POST',
        body: JSON.stringify({
          firstFrame: +firstFrame.toFixed(1),
          longest: +longest.toFixed(1),
          held,
          moved,
          nodes: nodes(),
          grid: visible(),
          image: [...document.querySelectorAll('.react-flow__node img')].some(
            (img) => img.naturalWidth > 0,
          ),
        }),
      });
    };
  } catch (error) {
    result.error = error.message;
  }
  await fetch('/metrics', { method: 'POST', body: JSON.stringify(result) });
};
