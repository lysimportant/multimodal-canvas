// Loaded by an isolated desktop page. This helper only reads the supplied canvas area.
(() => {
  const nodeSelector = '.react-flow__node';
  const labelSelector =
    '.flow-node-external-label-text, .flow-node-external-label-input, .flow-node-label';
  const maxNodeSamples = 48;

  function visibleRect(element, viewport) {
    const rect = element.getBoundingClientRect();
    const left = Math.max(rect.left, viewport.left);
    const top = Math.max(rect.top, viewport.top);
    const right = Math.min(rect.right, viewport.right);
    const bottom = Math.min(rect.bottom, viewport.bottom);
    if (right <= left || bottom <= top) return;
    if (
      !element.checkVisibility({
        opacityProperty: true,
        visibilityProperty: true,
        contentVisibilityAuto: true,
      })
    ) {
      return;
    }
    return { left, top, right, bottom };
  }

  function hitsNode(document, node, { left, top, right, bottom }) {
    const middleX = (left + right) / 2;
    const middleY = (top + bottom) / 2;
    const insetX = Math.min(8, (right - left) / 4);
    const insetY = Math.min(3, (bottom - top) / 4);
    // Try the edges as well as the center. The synthetic nodes overlap in rows.
    const points = [
      [middleX, middleY],
      [middleX, top + insetY],
      [middleX, bottom - insetY],
      [left + insetX, middleY],
      [right - insetX, middleY],
    ];
    return points.some(([x, y]) => document.elementFromPoint(x, y)?.closest(nodeSelector) === node);
  }

  window.checkDenseIntegrity = (area) => {
    if (!area?.matches('.canvas-area')) {
      throw new TypeError('Expected a .canvas-area element');
    }

    const document = area.ownerDocument;
    const areaRect = area.getBoundingClientRect();
    const viewport = {
      left: Math.max(0, areaRect.left),
      top: Math.max(0, areaRect.top),
      right: Math.min(areaRect.right, document.documentElement.clientWidth),
      bottom: Math.min(areaRect.bottom, document.documentElement.clientHeight),
    };
    const nodes = area.querySelectorAll(nodeSelector);
    const candidates = [];
    let loadedImages = 0;
    let posterVideos = 0;
    let visibleLabels = 0;
    let selectedNodes = 0;

    for (const node of nodes) {
      if (node.classList.contains('selected')) selectedNodes++;
      const rect = visibleRect(node, viewport);
      if (!rect) continue;
      candidates.push({ node, rect });

      for (const image of node.querySelectorAll('img')) {
        if (
          image.complete &&
          image.naturalWidth &&
          image.naturalHeight &&
          visibleRect(image, viewport)
        ) {
          loadedImages++;
        }
      }
      for (const video of node.querySelectorAll('video[poster]:not([poster=""])')) {
        if (visibleRect(video, viewport)) posterVideos++;
      }
      if (
        Array.from(node.querySelectorAll(labelSelector)).some((label) =>
          visibleRect(label, viewport),
        )
      ) {
        visibleLabels++;
      }
    }

    let nodeHits = 0;
    const sampleCount = Math.min(candidates.length, maxNodeSamples);
    for (let sample = 0; sample < sampleCount; sample++) {
      const start = Math.floor((sample * candidates.length) / sampleCount);
      const end = Math.floor(((sample + 1) * candidates.length) / sampleCount);
      // Vary the index within each slice so a repeating row does not pick only one column.
      const index = start + (sample % (end - start));
      const { node, rect } = candidates[index];
      if (hitsNode(document, node, rect)) nodeHits++;
    }

    const edgeCanvas = area.querySelector('.canvas-edge-canvas-prototype[data-ready="true"]');
    const paintedEdges =
      edgeCanvas && visibleRect(edgeCanvas, viewport)
        ? area.querySelectorAll('.canvas-flow-edge-path[data-canvas-painted="true"]').length
        : 0;
    return {
      mountedNodes: nodes.length,
      loadedImages,
      posterVideos,
      visibleLabels,
      selectedNodes,
      paintedEdges,
      nodeHits,
    };
  };
})();
