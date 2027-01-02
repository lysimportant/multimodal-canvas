// Injected only into the isolated desktop project-switch test page.
(() => {
  const canvasSelector = '.canvas-area';
  const nodeSelector = '.react-flow__node';
  const readyEdgeSelector = '.canvas-edge-canvas-prototype[data-ready="true"]';

  window.createSoakTracker = () => {
    const weakRefSupported = typeof WeakRef === 'function';
    const previousCanvases = [];
    const rounds = [];

    function samplePreviousCanvases() {
      if (!weakRefSupported) return null;
      const counts = { connected: 0, detached: 0, collected: 0 };
      for (const ref of previousCanvases) {
        const canvas = ref.deref();
        if (!canvas) counts.collected++;
        else if (canvas.isConnected) counts.connected++;
        else counts.detached++;
      }
      return counts;
    }

    function record(step, area) {
      if (!Number.isSafeInteger(step) || step < 0) throw new RangeError('Invalid switch step');
      if (!area?.matches(canvasSelector)) throw new TypeError('Expected a .canvas-area element');

      const canvases = area.ownerDocument.querySelectorAll(canvasSelector);
      const mountedNodes = area.querySelectorAll(nodeSelector).length;
      let loadedImages = 0;
      for (const image of area.querySelectorAll(`${nodeSelector} img`)) {
        if (image.complete && image.naturalWidth && image.naturalHeight) loadedImages++;
      }
      const posterVideos = area.querySelectorAll(
        `${nodeSelector} video[poster]:not([poster=""])`,
      ).length;
      const edgeLayer = area.querySelector(readyEdgeSelector);
      const rawEdgeCount = Number(edgeLayer?.dataset.edgeCount);
      const edgeCount =
        Number.isSafeInteger(rawEdgeCount) && rawEdgeCount >= 0 ? rawEdgeCount : null;
      const edgesReady = edgeCount > 0;
      const priorCanvases = samplePreviousCanvases();
      const heap = window.performance?.memory?.usedJSHeapSize;

      const issues = [];
      if (!area.isConnected || canvases.length !== 1 || canvases[0] !== area) {
        issues.push('expected-one-current-canvas');
      }
      if (priorCanvases?.connected) issues.push('previous-canvas-connected');
      if (!mountedNodes) issues.push('missing-nodes');
      if (!loadedImages) issues.push('missing-loaded-image-preview');
      if (!posterVideos) issues.push('missing-video-poster');
      if (!edgesReady) issues.push('edges-not-ready');

      if (weakRefSupported) previousCanvases.push(new WeakRef(area));
      rounds.push({
        step,
        ok: issues.length === 0,
        canvasCount: canvases.length,
        mountedNodes,
        loadedImages,
        posterVideos,
        edgesReady,
        edgeCount,
        priorCanvases,
        usedJSHeapSize: Number.isFinite(heap) && heap >= 0 ? heap : null,
        issues,
      });
    }

    // Reachability observations are diagnostic. Only connected old canvases fail a round.
    function finish() {
      return {
        ok: rounds.length > 0 && rounds.every((round) => round.ok),
        weakRefSupported,
        rounds: rounds.slice(),
      };
    }

    return { record, finish };
  };
})();
