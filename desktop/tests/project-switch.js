// Injected only into the isolated synthetic projects served by windows.mjs.
(() => {
  const { projects, models, switches, features } = window.projectTest;
  const selected = [0, 1, 0];
  const revisions = [1, 1, 1];
  for (const project of projects) {
    localStorage.setItem(
      'multimodal-canvas:viewport:' + JSON.stringify(['fixture', project.id]),
      JSON.stringify({ x: 0, y: 0, zoom: 0.8 }),
    );
  }
  localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const report = (data) => fetch('/switch-report', { method: 'POST', body: JSON.stringify(data) });
  const find = (selector) => document.querySelector(selector);
  const node = (n) => '.react-flow__node[data-id="node-' + n + '"]';
  const combo = '[role="combobox"][aria-label^="模型："]';
  const label = () => find(combo)?.getAttribute('aria-label').slice(3).split(' · ')[0];
  let stage;
  const check = (condition, name) => {
    stage = name;
    if (!condition) throw new Error();
  };
  async function until(name, predicate) {
    stage = name;
    for (let i = 0; i < 140; i++) {
      const result = predicate();
      if (result) return result;
      await delay(50);
    }
    throw new Error();
  }
  async function verify(index) {
    stage = 'read saved project';
    const { id } = projects[index];
    const { canvas } = await (await fetch('/v1/projects/' + id + '/canvas')).json();
    const model = models[selected[index]];
    const data = canvas.nodes.find((n) => n.id === 'node-4').data;
    check(canvas.revision === revisions[index], 'revision');
    check(
      data.modelAlias === model.id && data.credentialId === model.credentialId,
      'saved model and credential',
    );
    check(data.prompt === '合成项目 ' + 'ABC'[index] + '：观察场景变化。', 'saved prompt');
    check(
      canvas.nodes.find((n) => n.id === 'node-0').data.assetId ===
        'desktop-media-' + btoa(id).replace(/=+$/, '') + '-0',
      'asset ownership',
    );
  }
  window.runProjectSwitches = async () => {
    const soak = window.createSoakTracker?.();
    let step = 0;
    let finishPreview;
    try {
      let lite;
      let batchCount = 0;
      let gpu;
      let overlay;
      for (; step <= switches; step++) {
        const index = step % projects.length;
        await until(
          'project title',
          () =>
            find('.project-switcher:not(:disabled) .project-name')?.textContent ===
            projects[index].name,
        );
        const layer = await until('virtual edges', () =>
          find('.canvas-edge-canvas-prototype[data-ready="true"]'),
        );
        if (features && step === 0) {
          finishPreview = window.trackPreviewTiming(layer.closest('.canvas-area'), 96);
        }
        await until(
          'preview',
          () => find(node(0) + ' img')?.naturalWidth && find(node(1) + ' video[poster]'),
        );
        await until('target', () => find(node(4)));
        lite =
          getComputedStyle(find('.canvas-area'))
            .getPropertyValue('--lovetv-reduced-effects')
            .trim() === '1';
        batchCount = Math.max(batchCount, Number(layer.dataset.batchCount || 0));
        await verify(index);
        await delay(switches === 3 ? 350 : 4800);
        if (soak) {
          stage = 'continuous project switch';
          soak.record(step, layer.closest('.canvas-area'));
        }
        // Exercise a switch after the first project has actually been in use.
        // Both versions see the same dwell, without forcing a trim. The dense
        // scenario already spends several seconds executing gestures.
        if (step === 0 && window.projectTest.dwell) await delay(4000);
        if (features && step === 0) {
          stage = 'dense motion';
          gpu = await window.measureDenseMotion(layer);
          gpu.preview = finishPreview();
          finishPreview = undefined;
          batchCount = Math.max(batchCount, Number(layer.dataset.batchCount || 0));
          await report({ step, edges: Number(layer.dataset.edgeCount), batchCount, gpu });
        }
        if (features && step === 1) {
          check(
            getComputedStyle(find('.react-flow__viewport')).willChange === 'auto',
            'normal viewport restored',
          );
          check(
            getComputedStyle(layer.parentElement).contain === 'none',
            'normal edge layout restored',
          );
          find(node(1)).click();
          const download = await until('video download button', () =>
            find(node(1) + ' [data-node-action="download"]:not(:disabled)'),
          );
          download.click();
          const status = await until('video download progress', () =>
            find(node(1) + ' .flow-node-download-overlay[role="status"]'),
          );
          const area = status.closest('.canvas-area');
          const hasBlur = () => {
            const pill = status.querySelector('.flow-node-download-pill');
            const text = pill.querySelector('.flow-node-download-text');
            check(
              text.textContent.trim() &&
                text.getBoundingClientRect().width > 0 &&
                getComputedStyle(text).visibility === 'visible' &&
                getComputedStyle(status).pointerEvents === 'none',
              'visible nonblocking progress',
            );
            const blurred = getComputedStyle(status).backdropFilter !== 'none';
            check(
              (getComputedStyle(pill).backdropFilter !== 'none') === blurred,
              'matching progress blur',
            );
            return blurred;
          };
          overlay = { start: hasBlur() };
          area.querySelector('.react-flow__pane').dispatchEvent(
            new WheelEvent('wheel', {
              view: window,
              bubbles: true,
              cancelable: true,
              clientX: 550,
              clientY: 350,
              deltaY: -5,
            }),
          );
          await until('move with video download', () =>
            area.classList.contains('is-viewport-moving'),
          );
          overlay.during = hasBlur();
          await until(
            'settle with video download',
            () => !area.classList.contains('is-viewport-moving'),
          );
          overlay.restored = hasBlur();
          stage = 'save video';
          let saved = false;
          for (let i = 0; i < 80 && !saved; i++) {
            await delay(100);
            saved = (await (await fetch('/video-saved', { cache: 'no-store' })).text()) === 'yes';
          }
          check(saved, 'video bytes');
          await until('video controls released', () => !find('.flow-node-download-overlay'));
          find('.react-flow__pane').click();
          await until('video deselected', () => !find(node(1) + '.selected'));
        }
        if (step === switches) {
          if (features) {
            const area = layer.closest('.canvas-area');
            await until(
              'return to populated dense canvas',
              () =>
                area.querySelectorAll('.react-flow__node img').length >= 96 &&
                Array.from(area.querySelectorAll('.react-flow__node img')).every(
                  (img) => img.complete && img.naturalWidth,
                ),
            );
            gpu.returned = window.checkDenseIntegrity(area);
          }
          break;
        }
        find(node(4)).click();
        await until(
          'model select',
          () => find(node(4) + '.selected') && find(combo + ':not(:disabled)'),
        );
        await until('current model', () => label() === models[selected[index]].name);
        await new Promise(requestAnimationFrame);
        find(combo).dispatchEvent(
          new MouseEvent('mousedown', { button: 0, view: window, bubbles: true, cancelable: true }),
        );
        const next = 1 - selected[index];
        const option = await until('model option', () =>
          Array.from(
            document.querySelectorAll('.node-model-options .node-parameter-option-title strong'),
          ).find((el) => el.textContent.trim() === models[next].name),
        );
        option.click();
        await until('model change', () => label() === models[next].name);
        selected[index] = next;
        revisions[index]++;
        find('.project-switcher').click();
        const item = await until('project option', () =>
          Array.from(
            document.querySelectorAll('[role="menuitem"] .project-menu-item-copy strong'),
          ).find((el) => el.textContent === projects[(step + 1) % 3].name),
        );
        item.click();
        await report({ step: step + 1 });
      }
      for (let i = 0; i < projects.length; i++) await verify(i);
      await report({
        done: switches,
        verified: step + 1,
        lite,
        batchCount,
        gpu,
        overlay,
        soak: soak?.finish(),
      });
    } catch {
      await report({
        error: stage,
        step,
        open: find(combo)?.getAttribute('aria-expanded'),
        options: document.querySelectorAll(
          '.node-model-options .node-parameter-option-title strong',
        ).length,
      });
    } finally {
      finishPreview?.();
    }
  };
})();
