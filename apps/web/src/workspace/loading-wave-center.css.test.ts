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

const normalizedIndexCss = indexCss.replace(/\s+/g, ' ');
const normalizedPreviewCss = artifactPreviewCss.replace(/\s+/g, ' ');
const normalizedDragCss = dragPerformanceCss.replace(/\s+/g, ' ');

describe('节点加载、占位居中与波浪动效样式契约', () => {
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

  it('请求中与加载中启用从底到顶的双层波浪动效，迷你缩略图与减少动态模式关闭波浪', () => {
    expect(normalizedPreviewCss).toMatch(
      /:is\(\s*\.flow-node-runtime-state:not\(\.is-error\),\s*\.artifact-preview-loading,\s*\.artifact-preview-text-pending,\s*\.artifact-preview-file-pending,\s*\.artifact-preview-image-state\s*\)::before,/,
    );
    expect(normalizedPreviewCss).toMatch(/z-index:\s*-1;/);
    expect(normalizedPreviewCss).toMatch(
      /@keyframes canvas-loading-wave-rise \{ 0% \{[^}]*translate3d\([^)]*100%, 0\);[\s\S]*?100% \{[^}]*translate3d\([^)]*-100%, 0\);/,
    );
    expect(normalizedPreviewCss).toMatch(
      /@keyframes canvas-loading-wave-rise-secondary \{ 0% \{[^}]*translate3d\([^)]*100%, 0\);[\s\S]*?100% \{[^}]*translate3d\([^)]*-100%, 0\);/,
    );
    expect(normalizedPreviewCss).toMatch(
      /\.artifact-preview-media-shell\.asset-card-preview \.artifact-preview-loading::before,[^}]*\.resource-mention-preview \.artifact-preview-loading::before,[^}]*display:\s*none;/,
    );
    expect(normalizedPreviewCss).toMatch(
      /@media \(prefers-reduced-motion:\s*reduce\) \{[^}]*animation:\s*none;\s*opacity:\s*0;/,
    );
    expect(normalizedPreviewCss).toContain('mask-image: url("data:image/svg+xml,');
    expect(normalizedPreviewCss).toContain('mask-repeat: repeat-x;');
    expect(normalizedPreviewCss).toContain(
      'color-mix(in srgb, var(--mc-accent-strong, #115e3b) 56%, transparent) 0%',
    );
    expect(normalizedDragCss).toMatch(
      /\.canvas-area:is\(\.is-node-dragging, \.is-viewport-moving, \.is-window-inactive\) :is\( \.flow-node-runtime-state:not\(\.is-error\),[\s\S]*?animation-play-state:\s*paused;/,
    );
    expect(normalizedDragCss).toContain('body:has(.artifact-preview-viewer-backdrop) .canvas-area');
  });
});

it('仅引用行弹窗用主题渐变、圆点和细条替换波浪，并默认保持静止', () => {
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
  expect(body).toMatch(/background: linear-gradient\([^}]*var\(--mc-surface,/);
  expect(body).toContain('color: var(--mc-text-strong,');
  expect(body).toContain('grid-template-columns: auto minmax(0, auto);');
  expect(body).toContain('overflow-wrap: anywhere;');
  expect(body).toMatch(/& > \.spin\[aria-hidden='true'\] \{ display: none; \}/);
  expect(body).toMatch(
    /&::before, &::after \{[^}]*animation: none;[^}]*mask: none;[^}]*opacity: 1;/,
  );
  expect(body).toContain('width: min(100%, 7rem);');
  expect(body).toMatch(
    /@media \(prefers-reduced-motion: no-preference\) \{ &::before \{ animation: mention-preview-loading-pulse[^}]*\} &::after \{ animation: mention-preview-loading-sweep/,
  );
});
