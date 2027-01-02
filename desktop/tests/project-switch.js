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
    let step = 0;
    try {
      let lite;
      let batchCount = 0;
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
        if (features && step === 0) {
          batchCount = Math.max(batchCount, Number(layer.dataset.batchCount || 0));
          await report({ step, edges: Number(layer.dataset.edgeCount), batchCount });
        }
        if (features && step === 1) {
          find(node(1)).click();
          const download = await until('video download button', () =>
            find(node(1) + ' [data-node-action="download"]:not(:disabled)'),
          );
          download.click();
          stage = 'save video';
          let saved = false;
          for (let i = 0; i < 80 && !saved; i++) {
            await delay(100);
            saved = (await (await fetch('/video-saved', { cache: 'no-store' })).text()) === 'yes';
          }
          check(saved, 'video bytes');
          window.fixtureVideoSaved = true;
          await until('video controls released', () => !find('.flow-node-download-overlay'));
          find('.react-flow__pane').click();
          await until('video deselected', () => !find(node(1) + '.selected'));
        }
        if (step === switches) break;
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
      const gl = document.createElement('canvas').getContext('webgl2');
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
      await report({ done: switches, verified: step + 1, lite, webgl2: Boolean(gl), batchCount });
    } catch {
      await report({
        error: stage,
        step,
        open: find(combo)?.getAttribute('aria-expanded'),
        options: document.querySelectorAll(
          '.node-model-options .node-parameter-option-title strong',
        ).length,
      });
    }
  };
})();
