// Installed by the isolated desktop page before the preview fixture mounts.
(() => {
  const selector = '.react-flow__node .flow-node-preview img';

  window.trackPreviewTiming = (area, expected) => {
    if (!area?.matches('.canvas-area')) throw new TypeError('Expected a .canvas-area element');
    if (!Number.isSafeInteger(expected) || expected < 1) {
      throw new RangeError('Expected a positive image count');
    }

    const startedAt = performance.now();
    const half = Math.ceil(expected / 2);
    const loaded = new WeakSet();
    const errors = new WeakSet();
    let ready = 0;
    let failed = 0;
    let halfMs = null;
    let allMs = null;
    let stopped = false;

    function recordReady(image, initial = false) {
      if (!image.complete || !image.naturalWidth || !image.naturalHeight || loaded.has(image)) {
        return;
      }
      loaded.add(image);
      ready++;
      const reachedHalf = halfMs === null && ready >= half;
      const reachedAll = allMs === null && ready >= expected;
      if (!reachedHalf && !reachedAll) return;

      const elapsed = initial ? 0 : performance.now() - startedAt;
      if (reachedHalf) halfMs = elapsed;
      if (reachedAll) allMs = elapsed;
    }

    function onPreviewEvent({ type, target }) {
      if (!target?.matches?.(selector) || !area.contains(target)) return;
      if (type === 'load') {
        recordReady(target);
      } else if (!errors.has(target)) {
        errors.add(target);
        failed++;
      }
    }

    // Image load and error do not bubble. Scope the capture listeners to the canvas.
    area.addEventListener('load', onPreviewEvent, true);
    area.addEventListener('error', onPreviewEvent, true);
    for (const image of area.querySelectorAll(selector)) recordReady(image, true);

    // Counts are distinct image elements observed since start. A failed image can later load.
    return () => {
      if (!stopped) {
        area.removeEventListener('load', onPreviewEvent, true);
        area.removeEventListener('error', onPreviewEvent, true);
        stopped = true;
      }
      return { ready, failed, halfMs, allMs };
    };
  };
})();
