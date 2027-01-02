// Called by the native canvas window at document creation, including after login redirects.
function installCanvasRuntime(
  origin,
  css,
  largeCanvas = false,
  adaptive = false,
  lite = false,
  switchRecovery = false,
  sustained = false,
) {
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
      const recoverSwitches = largeCanvas && adaptive && switchRecovery;
      const switchCooldown = adaptive ? (lite ? 12000 : 18000) : 60000;
      const recoveryCooldown = lite ? 6000 : 9000;
      const recoveryQuietMs = 3000;
      const readyEdges = '.canvas-edge-canvas-prototype[data-ready="true"]';
      let observedArea = null;
      let switchPending = false;
      let switchReadySince = Infinity;
      let deferredForImages = false;
      // The router signals a same-document navigation before React replaces
      // the project. Keep only a weak reference to the outgoing large canvas.
      const fastRecovery = recoverSwitches && sustained;
      const project = () =>
        /^\/projects\/[^/]+$/.test(location.pathname) ? location.pathname : '';
      let outgoing;
      if (fastRecovery) {
        let previous = project();
        const navigate = () => {
          const next = project();
          if (next === previous) return;
          if (!previous || !next) {
            outgoing = null;
            previous = next;
            return;
          }
          const now = performance.now();
          const active = outgoing && now - outgoing.at <= 1500 ? outgoing : null;
          const area = document.querySelector('.app-shell .canvas-area');
          const sameArea = Boolean(outgoing && area && outgoing.area.deref() === area);
          const ready = Boolean(
            area &&
            area.querySelector(readyEdges) &&
            !document.querySelector('.canvas-loading-overlay'),
          );
          // A quick return can reuse the source's still-hot previews even
          // if the intermediate project's edge layer was already ready.
          if (active && next === active.from) {
            outgoing = null;
          } else if (ready && !sameArea) {
            outgoing = { area: new WeakRef(area), from: previous, to: next, at: now };
          } else if (active) {
            outgoing = { ...active, to: next };
          } else {
            outgoing = null;
          }
          previous = next;
        };
        for (const event of ['multimodal-canvas:navigation', 'popstate']) {
          window.addEventListener(event, navigate, { capture: true, passive: true });
        }
      }
      style.readyForTrim = (idleMs, switched = false) => {
        const now = performance.now();
        if (switched && outgoing && (now - outgoing.at > 1500 || project() !== outgoing.to)) {
          outgoing = null;
        }
        if (document.hidden) {
          switchReadySince = Infinity;
          return false;
        }
        if (!recoverSwitches && held.size) return false;
        const quiet = now - lastActivity;
        if (
          switched &&
          (!outgoing ||
            now - outgoing.at < 180 ||
            outgoing.area.deref()?.isConnected ||
            quiet < 180 ||
            held.size ||
            now - lastOpeningTrim < 2000)
        )
          return false;
        const opening = largeCanvas && now - lastOpeningTrim >= switchCooldown && quiet >= 1500;
        const idle = pending && now - lastActivity >= idleMs && now - lastTrim >= 60000;
        // Allow a single follow-up after late media decoding on a large canvas,
        // without continuously evicting caches when a window is left untouched.
        const followUp = now >= revisitAfter && quiet >= idleMs && now - lastTrim >= 60000;
        const observed = observedArea?.deref();
        if (
          fastRecovery &&
          !switched &&
          !idle &&
          !followUp &&
          !switchPending &&
          observed?.isConnected &&
          (!opening || opened.has(observed))
        )
          return false;
        if (!recoverSwitches && !idle && !opening && !followUp) return false;
        const node = document.querySelector('.app-shell .canvas-area .react-flow__node');
        const area = largeCanvas ? node?.closest('.canvas-area') : null;
        let virtual;
        if (recoverSwitches) {
          if (area && area !== observed) {
            // If the first project was gone before its opening check, the
            // current project still owns that unused opportunity. Don't add a
            // second polling interval just because a previous area was seen.
            switchPending = Number.isFinite(lastOpeningTrim) || deferredForImages || switchPending;
            observedArea = new WeakRef(area);
            switchReadySince = Infinity;
            deferredForImages = false;
            if (switchPending) {
              settled = null;
              revisitAfter = Infinity;
            }
          }
          if (switchPending) {
            virtual = area?.querySelector(readyEdges);
            // Only time the latest ready mount. Loading gaps restart its settle period.
            switchReadySince =
              virtual && !document.querySelector('.canvas-loading-overlay')
                ? Math.min(now, switchReadySince)
                : Infinity;
          }
        }
        if ((!node && !switched) || held.size) return false;
        const switchSettled = now - switchReadySince >= recoveryQuietMs;
        if (!switched && switchPending && virtual && !switchSettled) return false;
        const switchTrim =
          switchPending &&
          switchSettled &&
          quiet >= recoveryQuietMs &&
          now - lastOpeningTrim >= recoveryCooldown;
        const sameArea = followUp && area && settled?.has(area);
        if (followUp && !sameArea) revisitAfter = Infinity;
        const newArea = opening && area && !opened.has(area) && !switchPending;
        if (!switched && !idle && !newArea && !sameArea && !switchTrim) return false;
        if (newArea || sameArea) virtual = area.querySelector(readyEdges);
        if (!switched && !idle && !virtual) return false;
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
        // Don't evict hot tiles while the first group of pictures is loading.
        // Yield at most one native check per mount, even on a stalled request.
        // Empty offscreen placeholders never count as work in progress.
        if (
          !switched &&
          recoverSwitches &&
          (newArea || switchTrim) &&
          !deferredForImages &&
          area.querySelector(
            '.flow-asset-node[data-media-type="image"] > .flow-node-preview > .artifact-preview-state-loading, .flow-node-preview > .artifact-preview-image-shell > .artifact-preview-loading',
          )
        ) {
          deferredForImages = true;
          return false;
        }
        if (switched) {
          // A new project can still be decoding. Keep its normal settled
          // pass, but never issue it back-to-back with the outgoing trim.
          outgoing = null;
          switchPending = true;
          settled = null;
          revisitAfter = Infinity;
          lastOpeningTrim = now;
          return true;
        }
        pending = false;
        if (idle || sameArea) lastTrim = now;
        if (adaptive && (newArea || switchTrim) && !idle) {
          settled = new WeakSet([area]);
          revisitAfter = now + (lite ? 30000 : 45000);
        } else {
          settled = null;
          revisitAfter = Infinity;
        }
        switchPending = false;
        if (area) opened.add(area);
        lastOpeningTrim = now;
        return true;
      };
    },
    { once: true },
  );
}
