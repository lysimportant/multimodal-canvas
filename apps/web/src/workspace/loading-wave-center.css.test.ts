import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const indexCss = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');
const artifactPreviewCss = readFileSync(
  resolve(process.cwd(), 'src/workspace/artifact-preview.css'),
  'utf8',
);
const dragPerformanceCss = readFileSync(
  resolve(process.cwd(), 'src/workspace/canvas-drag-performance.css'),
  'utf8',
);
const assetNodeCss = readFileSync(resolve(process.cwd(), 'src/workspace/asset-node.css'), 'utf8');
const assetPreviewTsx = readFileSync(
  resolve(process.cwd(), 'src/workspace/AssetPreview.tsx'),
  'utf8',
);

const normalizedIndexCss = indexCss.replace(/\s+/g, ' ');
const normalizedPreviewCss = artifactPreviewCss.replace(/\s+/g, ' ');
const normalizedDragCss = dragPerformanceCss.replace(/\s+/g, ' ');

const loadStateClasses = [
  'artifact-preview-loading',
  'artifact-preview-text-pending',
  'artifact-preview-file-pending',
  'artifact-preview-state-loading',
  'artifact-preview-image-state',
  'artifact-video-wait',
];

const canvasMotion = '.canvas-area:is(.is-node-dragging, .is-viewport-moving, .is-window-inactive)';
const fullImagePreview = 'body:has(.artifact-preview-viewer-backdrop) .canvas-area';
const reducedDetail =
  ".flow-asset-node:is([data-render-detail='compact'], [data-render-detail='offscreen'])";
const generationAnimations = [
  '.flow-node-generation-emblem-orbit',
  '.flow-node-generation-emblem-core',
  '.flow-node-generation-indicator',
  '.flow-node-generation-grid',
  '.flow-node-generation-block',
  '.flow-node-progress-track.is-indeterminate .flow-node-progress-fill',
];
const progressSheen =
  '.flow-node-progress-track:not(.is-indeterminate) .flow-node-progress-fill::after';

function pausedSelectors(css: string) {
  const normalized = css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\(\s+|\s+\)/g, (whitespace) => whitespace.trim());
  return Array.from(
    normalized.matchAll(/([^{}]+)\{[^{}]*animation-play-state:\s*paused;[^{}]*\}/g),
    ([, selectors]) => selectors!.trim().split(/,\s*(?![^()]*\))/),
  ).flat();
}

describe('节点加载、占位居中与旋转图标', () => {
  it('节点资源回显加载保持水平与垂直居中，仅在出现失败恢复浮层时避让到顶部', () => {
    expect(normalizedIndexCss).not.toMatch(
      /\.flow-node-preview \.artifact-preview-loading \{[^}]*align-items:\s*flex-start;/,
    );
    expect(normalizedIndexCss).toMatch(
      /\.flow-node-preview:has\(\.flow-node-preview-recovery\) \.artifact-preview-loading \{[^}]*align-items:\s*flex-start;[^}]*padding-top:\s*10px;/,
    );
    expect(normalizedIndexCss).toMatch(
      /\.flow-node-preview \{[^}]*align-items:\s*center;[^}]*justify-content:\s*center;[^}]*position:\s*relative;/,
    );
  });

  it('占位、文件检查、文本读取与加载遮罩均强制居中且不偏移', () => {
    expect(normalizedIndexCss).toMatch(
      /\.flow-node-placeholder \{[^}]*align-items:\s*center;[^}]*justify-content:\s*center;[^}]*text-align:\s*center;/,
    );
    expect(normalizedPreviewCss).toMatch(
      /\.artifact-preview-loading \{[^}]*align-items:\s*center;[^}]*display:\s*flex;[^}]*inset:\s*0;[^}]*isolation:\s*isolate;[^}]*justify-content:\s*center;[^}]*overflow:\s*hidden;[^}]*position:\s*absolute;[^}]*text-align:\s*center;/,
    );
    expect(normalizedPreviewCss).toMatch(
      /\.artifact-preview-text-pending,\s*\.artifact-preview-text-pending\.inspector-result-pending,\s*\.artifact-preview-file-pending \{[^}]*align-items:\s*center;[^}]*display:\s*flex;[^}]*isolation:\s*isolate;[^}]*justify-content:\s*center;[^}]*margin:\s*0;[^}]*overflow:\s*hidden;[^}]*position:\s*relative;[^}]*text-align:\s*center;/,
    );
    expect(normalizedPreviewCss).toMatch(
      /\.flow-node-runtime-state \{[^}]*isolation:\s*isolate;[^}]*overflow:\s*hidden;[^}]*position:\s*relative;[^}]*text-align:\s*center;/,
    );
  });

  it('加载复用小号旋转图标，缩略图尺寸和图标布局保持可用', () => {
    expect(normalizedIndexCss).toMatch(/\.spin \{[^}]*animation:\s*spin 900ms linear infinite;/);
    expect(normalizedPreviewCss).toMatch(
      /\.artifact-preview-media-shell\.asset-card-preview \{[^}]*height:\s*40px;[^}]*width:\s*40px;/,
    );
    const iconRule = normalizedPreviewCss.match(
      /:is\(([^{}]*)\) > \.spin \{[^}]*flex-shrink:\s*0;/,
    );
    expect(iconRule?.[1]?.split(',').map((selector) => selector.trim())).toEqual(
      loadStateClasses.map((className) => `.${className}`),
    );
    for (const className of loadStateClasses) {
      const renderedClass =
        className === 'artifact-preview-state-loading'
          ? String.raw`artifact-preview-state-\$\{state\}`
          : className;
      expect(assetPreviewTsx).toMatch(
        new RegExp(
          `${renderedClass}[^\\n]*(?:\\s+role="status")?\\s*>\\s*<LoaderCircle className="spin" size=\\{(?:15|16|18)\\} aria-hidden="true"`,
        ),
      );
    }
  });

  it('减少动态时只停止资源加载图标的旋转，图标仍可见', () => {
    const rule = normalizedPreviewCss.match(
      /@media \(prefers-reduced-motion:\s*reduce\) \{ :is\(([^{}]*)\) > \.spin \{([^}]*)\}/,
    );
    expect(rule?.[1]?.split(',').map((selector) => selector.trim())).toEqual(
      loadStateClasses.map((className) => `.${className}`),
    );
    expect(rule?.[2]).toMatch(/animation:\s*none;/);
    expect(rule?.[2]).not.toMatch(/display:\s*none|visibility:\s*hidden|opacity:\s*0\s*;/);
  });

  it.each([canvasMotion, fullImagePreview])('%s 暂停两种旋转图标和生成动效', (scope) => {
    const selectors = pausedSelectors(dragPerformanceCss);
    expect(selectors).toContain(
      `${scope} :is(${['.spin', '.node-duration-spinner', ...generationAnimations].join(', ')})`,
    );
    expect(selectors).toContain(`${scope} ${progressSheen}`);
  });

  it('低细节渲染暂停所有生成动效，包括两种进度条', () => {
    const selectors = pausedSelectors(assetNodeCss);
    expect(selectors).toContain(`${reducedDetail} :is(${generationAnimations.join(', ')})`);
    expect(selectors).toContain(`${reducedDetail} ${progressSheen}`);
  });

  it('减少动态时，进度条扫光的禁用规则与原动画匹配同一个伪元素选择器', () => {
    const rules = Array.from(assetNodeCss.matchAll(/([^{}]+)\{([^{}]+)\}/g)).filter(
      ([, selectors]) => selectors!.trim().endsWith(progressSheen),
    );
    expect(
      rules.map(([, , body]) => body?.match(/\banimation:\s*([^;]+);/)?.[1]).filter(Boolean),
    ).toEqual(['flow-node-progress-sheen 2.4s ease-in-out infinite', 'none']);
  });

  it('资源加载没有波浪关键帧、遮罩或额外装饰层', () => {
    expect(normalizedPreviewCss).not.toMatch(
      /canvas-loading-wave|mention-preview-loading-(?:pulse|sweep)|(?:-webkit-)?mask(?:-[\w-]+)?:/,
    );
    expect(normalizedDragCss).not.toMatch(/canvas-loading-wave|\.artifact-preview-loading/);
    expect(normalizedPreviewCss).not.toMatch(
      /(?:\.flow-node-runtime-state:not\(\.is-error\)|\.artifact-preview-(?:loading|text-pending|file-pending|image-state|state-loading))[^{}]*::(?:before|after)/,
    );
  });
});

it('引用弹窗加载保留图标和文字，使用主题表面且没有额外扫光', () => {
  const rule = artifactPreviewCss.match(
    /^\.resource-mention-dialog-preview\s+:is\(([^)]*)\)\s*\{([\s\S]*?)^\}/m,
  );
  expect(rule?.[1]?.split(',').map((selector) => selector.trim())).toEqual([
    '.artifact-preview-loading',
    '.artifact-preview-text-pending',
    '.artifact-preview-file-pending',
    '.artifact-preview-state.artifact-preview-state-loading',
  ]);
  const body = rule?.[2]?.replace(/\s+/g, ' ');
  expect(body).toContain('background: var(--mc-surface, #fff);');
  expect(body).toContain('color: var(--mc-text-strong,');
  expect(body).toContain('flex-direction: row;');
  expect(body).toContain('overflow-wrap: anywhere;');
  expect(body).not.toMatch(
    /::(?:before|after)|linear-gradient|display:\s*none|visibility:\s*hidden|opacity:\s*0\s*;/,
  );
  expect(normalizedPreviewCss).not.toMatch(
    /\.resource-mention-dialog-preview[^{}]*\.spin[^{}]*\{[^}]*(?:display:\s*none|visibility:\s*hidden|opacity:\s*0\s*;)/,
  );
});
