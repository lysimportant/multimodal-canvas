// Loaded only by the signed-in local WebView2 fixture, before the Web module.
let batchContext;
if (window.projectTest.fallback || window.projectTest.loseContext) {
  const original = OffscreenCanvas.prototype.getContext;
  OffscreenCanvas.prototype.getContext = function (kind, ...args) {
    if (kind === 'webgl2' && window.projectTest.fallback) return null;
    const context = original.call(this, kind, ...args);
    if (kind === 'webgl2' && context) batchContext = context;
    return context;
  };
}
window.measureDenseMotion = async (layer) => {
  const area = layer.closest('.canvas-area');
  const pane = area.querySelector('.react-flow__pane');
  const viewport = area.querySelector('.react-flow__viewport');
  const frame = () => new Promise(requestAnimationFrame);
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const transform = () => new DOMMatrix(viewport.style.transform);
  const hint = () => getComputedStyle(layer).willChange;
  const edgeLayout = () => getComputedStyle(layer.parentElement).contain;
  const viewportHint = () => getComputedStyle(viewport).willChange;
  const loaders = [
    ...area.querySelectorAll(
      '.flow-node-preview :is(.artifact-preview-state-loading, .artifact-preview-loading, .artifact-preview-image-state) > .spin[aria-hidden="true"]',
    ),
  ];
  const result = {
    before: window.checkDenseIntegrity(area),
    loadingIcons: loaders.length,
    animatedIcons: loaders.filter((icon) => getComputedStyle(icon).animationName !== 'none').length,
    initialViewport: viewportHint(),
    initialLayout: edgeLayout(),
    hasCardShadow:
      getComputedStyle(viewport.querySelector('.flow-asset-node:not(.is-selected, :focus-within)'))
        .boxShadow !== 'none',
    initial: hint(),
    initialBatch: Number(layer.dataset.batchCount),
    initialEdges: Number(layer.dataset.edgeCount),
  };
  const emit = (type, x, deltaY = 0) => {
    const target = type === 'mousedown' || type === 'wheel' ? pane : window;
    const EventType = type === 'wheel' ? WheelEvent : MouseEvent;
    target.dispatchEvent(
      new EventType(type, {
        view: window,
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: 570,
        button: 0,
        buttons: type === 'mouseup' || type === 'wheel' ? 0 : 1,
        deltaY,
      }),
    );
  };
  for (const phase of ['pan', 'warmPan', 'zoom']) {
    if (phase === 'warmPan') {
      const deadline = performance.now() + 7000;
      while (performance.now() < deadline) {
        const images = area.querySelectorAll('.react-flow__node img');
        if (
          images.length === 96 &&
          Array.from(images).every((img) => img.complete && img.naturalWidth) &&
          area.querySelectorAll('.react-flow__node video[poster]:not([poster=""])').length === 48
        )
          break;
        await pause(100);
      }
      await pause(300);
      result.warm = window.checkDenseIntegrity(area);
      const previews = [
        ...area.querySelectorAll('.flow-node-preview > .artifact-preview-image-shell > img'),
      ];
      result.imageLayout = {
        isolated: previews.filter((img) => getComputedStyle(img.parentElement).contain === 'strict')
          .length,
        fitted: previews.filter((img) => {
          const shell = img.parentElement;
          return (
            img.decoding === 'async' &&
            img.clientWidth > 0 &&
            img.clientHeight > 0 &&
            img.clientWidth <= shell.clientWidth + 1 &&
            img.clientHeight <= shell.clientHeight + 1 &&
            Math.abs(shell.clientHeight - shell.parentElement.clientHeight) <= 1 &&
            Math.abs(shell.clientWidth - shell.parentElement.clientWidth) <= 1 &&
            getComputedStyle(img).objectFit === 'contain'
          );
        }).length,
      };
      result.thumbnailBoxes = {
        pixels: previews.filter(
          (img) =>
            img.naturalWidth === window.projectTest.imageWidth &&
            img.naturalHeight * 2 === img.naturalWidth,
        ).length,
        clipped: previews.filter(
          (img) =>
            getComputedStyle(img.parentElement).overflow === 'clip' &&
            getComputedStyle(img.parentElement.parentElement).overflow === 'clip' &&
            getComputedStyle(img.parentElement.parentElement).contain.includes('size'),
        ).length,
      };
    }
    const pan = phase !== 'zoom';
    const position = () => (pan ? transform().e : transform().a);
    const start = position();
    const initialPaint = Number(layer.dataset.redrawCount);
    let maxMove = 0,
      changed = 0,
      last = start;
    const frames = [];
    let previous = await frame();
    // The rAF timestamp can precede its callback by a long paint or decode.
    // Keep the historical interval, and separately time input to the first
    // animation callback observing a changed viewport transform.
    const pressedAt = performance.now();
    let dispatchMs;
    let inputToFrameMs;
    let firstMotionMs;
    if (pan) emit('mousedown', 1100);
    for (let i = 1; i <= 60; i++) {
      if (pan) emit('mousemove', 1100 - 7 * Math.min(i, 60 - i));
      else emit('wheel', 680, i <= 30 ? -7 : 7);
      if (i === 1) dispatchMs = performance.now() - pressedAt;
      const now = await frame();
      if (i === 1) inputToFrameMs = performance.now() - pressedAt;
      frames.push(now - previous);
      previous = now;
      const value = position();
      if (value !== start && firstMotionMs === undefined)
        firstMotionMs = performance.now() - pressedAt;
      if (last !== value) changed++;
      last = value;
      maxMove = Math.max(maxMove, Math.abs(start - value));
      if (i === 20) {
        result[phase + 'Viewport'] = viewportHint();
        result[phase + 'Hint'] = hint();
        result[phase + 'Moving'] = area.classList.contains('is-viewport-moving');
      }
    }
    if (pan) emit('mouseup', 1100);
    await pause(480);
    const firstFrame = frames[0];
    frames.sort((a, b) => a - b);
    result[phase] = {
      after: window.checkDenseIntegrity(area),
      changed,
      firstFrame: +firstFrame.toFixed(1),
      dispatchMs: +dispatchMs.toFixed(2),
      inputToFrameMs: +inputToFrameMs.toFixed(2),
      firstMotionMs: firstMotionMs === undefined ? null : +firstMotionMs.toFixed(2),
      duration: +frames.reduce((sum, n) => sum + n, 0).toFixed(1),
      maxMove: +maxMove.toFixed(3),
      p95: +frames[56].toFixed(1),
      long: frames.filter((ms) => ms > 50).length,
      paints: Number(layer.dataset.redrawCount) - initialPaint,
      restored: hint(),
      viewportRestored: viewportHint(),
      visible:
        getComputedStyle(layer).visibility === 'visible' &&
        layer.dataset.ready === 'true' &&
        Number(layer.dataset.edgeCount) > 0,
    };
  }
  window.dispatchEvent(new Event('blur'));
  result.inactiveViewport = viewportHint();
  result.inactiveLayout = edgeLayout();
  window.dispatchEvent(new Event('focus'));
  result.activeViewport = viewportHint();
  result.activeLayout = edgeLayout();
  result.endedBatch = Number(layer.dataset.batchCount);
  if (window.projectTest.loseContext) {
    const extension = batchContext?.getExtension('WEBGL_lose_context');
    if (!extension) throw new Error('WebGL context loss extension unavailable');
    extension.loseContext();
    await frame();
    if (!batchContext.isContextLost()) throw new Error('Expected a lost WebGL context');
    batchContext = null;
    // Trigger a regular repaint, then move the viewport again in 2D.
    window.dispatchEvent(new Event('resize'));
    for (let i = 0; i < 60 && Number(layer.dataset.batchCount) > 0; i++) await frame();
    emit('wheel', 680, -6);
    await frame();
    result.afterLoss = {
      hint: hint(),
      moving: area.classList.contains('is-viewport-moving'),
      batch: Number(layer.dataset.batchCount),
      edges: Number(layer.dataset.edgeCount),
      ready: layer.dataset.ready === 'true' && getComputedStyle(layer).visibility === 'visible',
    };
    await pause(480);
  }
  result.painted = area.querySelectorAll(
    '.canvas-flow-edge-path[data-canvas-painted="true"]',
  ).length;
  return result;
};
