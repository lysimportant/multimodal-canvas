import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const assistantPanelCss = readFileSync(
  resolve(process.cwd(), 'src/assistant/assistant-panel.css'),
  'utf8',
);

describe('canvas assistant panel layout', () => {
  it('allows the inline-size-contained panel to fill its flex layout', () => {
    const panelRule = assistantPanelCss.match(
      /\.canvas-assistant-layout\s*>\s*\.canvas-assistant-container\s*\{([^}]*)\}/,
    )?.[1];

    expect(panelRule).toBeDefined();
    expect(panelRule).toContain('flex: 1 1 0;');
    expect(panelRule).toContain('min-width: 0;');
    expect(assistantPanelCss).toContain('container-type: inline-size;');
  });
});
