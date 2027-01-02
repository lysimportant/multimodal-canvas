import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const css = readFileSync(new URL('../src-tauri/src/gpu-motion.css', import.meta.url), 'utf8');
const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
  ([, selector, declarations]) => ({
    selector: selector.replace(/\s+/g, ' ').trim(),
    declarations: declarations
      .split(';')
      .map((declaration) => declaration.trim())
      .filter(Boolean),
  }),
);
const motion = '.app-shell .canvas-area:is(.is-viewport-moving, .is-node-dragging)';

test('limit compositing hints to the dense moving viewport and the active WebGL batch layer', () => {
  const positiveCount = [...'123456789']
    .map((digit) => `[data-batch-count^='${digit}']`)
    .join(', ');
  const canvas = `.react-flow__edges > canvas.canvas-edge-canvas-prototype[data-ready='true']:is( ${positiveCount} )`;

  assert.deepEqual(
    rules.filter(({ declarations }) =>
      declarations.some((rule) => rule.startsWith('will-change:')),
    ),
    [
      {
        selector:
          '.app-shell .canvas-area.is-viewport-moving .react-flow__pane:not(.dragging) .react-flow__viewport:has(.react-flow__nodes > .react-flow__node:nth-child(64))',
        declarations: ['will-change: transform'],
      },
      { selector: `${motion} ${canvas}`, declarations: ['will-change: transform'] },
    ],
  );
});

test('node rules remove blur and shadows and skip only aria-hidden generation decorations', () => {
  const overlay = `${motion} .flow-asset-node > .flow-node-download-overlay`;
  const noBlur = ['-webkit-backdrop-filter: none', 'backdrop-filter: none'];

  assert.deepEqual(
    rules.filter(({ declarations }) => !declarations.includes('will-change: transform')),
    [
      { selector: overlay, declarations: noBlur },
      {
        selector: `${overlay} > .flow-node-download-pill`,
        declarations: [...noBlur, 'box-shadow: none'],
      },
      {
        selector: `${motion} .flow-asset-node .flow-node-generation-stage[aria-hidden='true']`,
        declarations: ['display: none'],
      },
    ],
  );
  assert.equal(rules.length, 5);
});
