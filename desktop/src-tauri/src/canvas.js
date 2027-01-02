// Called by the native canvas window at document creation, including after login redirects.
function installCanvasRuntime(origin, css, largeCanvas = false, adaptive = false, lite = false) {
  if (window !== window.top || location.origin !== origin) return;
  document.addEventListener(
    'DOMContentLoaded',
    () => {
      if (!document.head || document.getElementById('lovetv-desktop-motion')) return;
      const style = document.createElement('style');
      style.id = 'lovetv-desktop-motion';
      style.textContent = css;
      document.head.appendChild(style);

      let lastActivity = performance.now();
      let lastTrim = -Infinity;
      let pending = false;
      const held = new Set();
      const active = () => {
        lastActivity = performance.now();
        pending = true;
      };
      // No pointer coordinates, key values or document contents leave the page.
      for (const event of ['wheel', 'keydown', 'play', 'pause', 'focusin', 'focusout']) {
        document.addEventListener(event, active, { capture: true, passive: true });
      }
      const pointer = (event) => {
        if (event.type === 'blur') held.clear();
        else if (event.type === 'pointerdown') held.add(event.pointerId);
        else held.delete(event.pointerId);
        active();
      };
      for (const event of ['pointerdown', 'pointerup', 'pointercancel', 'blur']) {
        window.addEventListener(event, pointer, { passive: true, capture: event !== 'blur' });
      }
      // The same workspace can remount its canvas. Avoid retaining detached nodes
      // and rate-limit opening trims across workspaces independently of idle trims.
      const opened = new WeakSet();
      let lastOpeningTrim = -Infinity;
      let settled = null;
      let revisitAfter = Infinity;
      const switchCooldown = adaptive ? (lite ? 12000 : 18000) : 60000;
      style.readyForTrim = (idleMs) => {
        const now = performance.now();
        if (document.hidden || held.size) return false;
        const quiet = now - lastActivity;
        const opening = largeCanvas && now - lastOpeningTrim >= switchCooldown && quiet >= 1500;
        const idle = pending && now - lastActivity >= idleMs && now - lastTrim >= 60000;
        // Allow a single follow-up after late media decoding on a large canvas,
        // without continuously evicting caches when a window is left untouched.
        const followUp = now >= revisitAfter && quiet >= idleMs && now - lastTrim >= 60000;
        if (!idle && !opening && !followUp) return false;
        const node = document.querySelector('.app-shell .canvas-area .react-flow__node');
        if (!node) return false;
        const area = largeCanvas ? node.closest('.canvas-area') : null;
        const sameArea = followUp && area && settled?.has(area);
        if (followUp && !sameArea) revisitAfter = Infinity;
        const newArea = opening && area && !opened.has(area);
        if (!idle && !newArea && !sameArea) return false;
        const virtual =
          (newArea || sameArea) &&
          area.querySelector('.canvas-edge-canvas-prototype[data-ready="true"]');
        if (!idle && !virtual) return false;
        if (
          document.querySelector(
            '.canvas-area:is(.is-node-dragging, .is-viewport-moving, .has-quick-editor, .is-tab-selecting, .is-reference-picking, .is-pointer-selecting), .canvas-loading-overlay, [role="dialog"], .artifact-preview-viewer-backdrop, .project-switcher[aria-expanded="true"], [role="combobox"][aria-expanded="true"], .flow-node-download-overlay',
          )
        )
          return false;
        const focus = document.activeElement;
        if (focus?.isContentEditable || focus?.matches('textarea,input,select')) return false;
        for (const media of document.querySelectorAll('audio,video')) {
          if (!media.paused && !media.ended) return false;
        }
        pending = false;
        if (idle || sameArea) lastTrim = now;
        if (adaptive && newArea && virtual && !idle) {
          settled = new WeakSet([area]);
          revisitAfter = now + (lite ? 30000 : 45000);
        } else {
          settled = null;
          revisitAfter = Infinity;
        }
        if (area) opened.add(area);
        lastOpeningTrim = now;
        return true;
      };
    },
    { once: true },
  );
}
