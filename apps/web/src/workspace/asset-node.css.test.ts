import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const assetNodeCss = readFileSync(resolve(process.cwd(), 'src/workspace/asset-node.css'), 'utf8');
const normalizedCss = assetNodeCss.replace(/\s+/g, ' ');
const uploadPreviewCss = readFileSync(
  resolve(process.cwd(), 'src/workspace/canvas-upload-previews.css'),
  'utf8',
);
const artifactPreviewCss = readFileSync(
  resolve(process.cwd(), 'src/workspace/artifact-preview.css'),
  'utf8',
);
// jsdom cannot load the unrelated nested CSS rules near the end of the stylesheet.
const previewRules = Array.from(
  artifactPreviewCss.matchAll(
    /^(?:\.artifact-preview-media-shell(?=\s*[,\{])|\.artifact-preview-media\.asset-preview-image(?=,)|\.artifact-preview-media\.artifact-preview-node-media(?=:is))[^{}]*\{[^{}]*\}/gm,
  ),
  ([rule]) => rule,
);
const nodeRadius = 'var(--flow-node-corner-radius, 14px)';

describe('节点样式', () => {
  let fixture: HTMLDivElement;
  let style: HTMLStyleElement;

  beforeEach(() => {
    style = document.createElement('style');
    // :hover is driven by the browser pointer; use an equal-specificity attribute in JSDOM.
    style.textContent = assetNodeCss.replaceAll(':hover', '[data-test-hover]') + uploadPreviewCss;
    document.head.append(style);
    fixture = document.createElement('div');
    document.body.append(fixture);
  });

  afterEach(() => {
    fixture.remove();
    style.remove();
  });

  function nodeStyles(
    preview: string,
    {
      theme = 'light',
      selected = false,
      hovered = false,
      focused = false,
      mediaType = 'image',
      placeholder = false,
      square = false,
    } = {},
  ) {
    fixture.innerHTML = `
      <div data-theme="${theme}" ${square ? 'data-node-corners="square"' : ''}>
        <div class="react-flow__node" tabindex="0">
          <div class="flow-asset-node ${selected ? 'is-selected' : ''}" data-media-type="${mediaType}" ${hovered ? 'data-test-hover' : ''}>
            <div class="flow-node-external-label">
              <span class="flow-node-external-label-text">素材名称</span>
            </div>
            <div class="${placeholder ? 'flow-node-placeholder' : 'flow-node-preview'}">${preview}</div>
          </div>
        </div>
      </div>`;
    const wrapper = fixture.querySelector<HTMLElement>('.react-flow__node')!;
    const media = fixture.querySelector('.artifact-preview-media-shell > :is(img, video, audio)');
    if (focused) wrapper.focus();
    return {
      wrapper: getComputedStyle(wrapper),
      outer: getComputedStyle(fixture.querySelector('.flow-asset-node')!),
      preview: getComputedStyle(
        fixture.querySelector('.flow-node-preview, .flow-node-placeholder')!,
      ),
      label: getComputedStyle(fixture.querySelector('.flow-node-external-label-text')!),
      ...(media && { media: getComputedStyle(media) }),
    };
  }

  it.each([
    '<img src="/synthetic.jpg" alt="">',
    '<video poster="/synthetic.jpg"></video>',
    '<video src="/synthetic.mp4"></video>',
  ])('媒体在各主题下均无外框，选中与键盘焦点用名称提示 %s', (media) => {
    for (const theme of ['light', 'dark', 'gray', 'midnight']) {
      for (const state of [
        {},
        { hovered: true },
        { selected: true },
        { selected: true, hovered: true },
        { focused: true },
      ]) {
        const {
          wrapper,
          outer,
          preview,
          label,
          media: renderedMedia,
        } = nodeStyles(`<div class="artifact-preview-media-shell">${media}</div>`, {
          theme,
          ...state,
        });
        expect(outer.backgroundColor).toBe('rgba(0, 0, 0, 0)');
        expect(outer.borderTopColor).toBe('rgba(0, 0, 0, 0)');
        expect(outer.borderTopWidth).toBe('1px');
        expect(outer.borderRadius).toBe(nodeRadius);
        expect(outer.boxShadow).toBe('none');
        expect(outer.outline).toBe('none');
        expect(preview.backgroundColor).toBe('rgba(0, 0, 0, 0)');
        expect(preview.borderRadius).toBe(nodeRadius);
        expect(renderedMedia?.borderRadius).toBe(nodeRadius);
        expect(['', 'none']).toContain(outer.clipPath);
        if (state.focused) expect(wrapper.outline).toBe('none');
        if (state.selected || state.focused) {
          expect(label.color).toBe('var(--mc-accent-strong)');
          expect(label.textDecoration).toBe('underline');
        } else {
          expect(label.textDecoration).not.toBe('underline');
        }
      }
    }
  });

  it.each([
    '<div class="artifact-preview-media-shell"><video></video></div>',
    '<div class="artifact-preview-state">重新加载</div>',
    '<div class="artifact-preview-text-content">文字结果</div>',
    '<div class="artifact-preview-media-shell"><audio src="/synthetic.wav"></audio></div>',
  ])('未回显、错误、文字及裸音频预览继承相同边角 %s', (preview) => {
    const styles = nodeStyles(preview);
    expect(styles.outer.boxShadow).not.toBe('none');
    expect(styles.outer.borderRadius).toBe(nodeRadius);
    expect(styles.preview.borderRadius).toBe(nodeRadius);
  });

  it.each(['text', 'image', 'audio', 'video'])('%s 的占位继承直角主题变量', (mediaType) => {
    const styles = nodeStyles('上传素材', { mediaType, placeholder: true, square: true });
    expect(
      getComputedStyle(fixture.firstElementChild!).getPropertyValue('--flow-node-corner-radius'),
    ).toBe('0px');
    expect(styles.outer.borderRadius).toBe(nodeRadius);
    expect(styles.preview.borderRadius).toBe(nodeRadius);
    expect(['', 'none']).toContain(styles.wrapper.clipPath);
  });

  it('音频波形、生成中背景和上传占位沿用节点边角', () => {
    nodeStyles('<div class="audio-waveform"></div>', { mediaType: 'audio', square: true });
    expect(getComputedStyle(fixture.querySelector('.audio-waveform')!).borderRadius).toBe(
      nodeRadius,
    );
    const generation = fixture.querySelector('.flow-node-preview')!;
    generation.className =
      'flow-node-placeholder flow-node-runtime-state flow-node-generation-card';
    expect(getComputedStyle(generation).borderRadius).toBe('inherit');

    const pending = document.createElement('div');
    pending.className = 'canvas-upload-preview';
    pending.innerHTML = '<img src="/synthetic.jpg" alt=""><span>正在上传</span>';
    fixture.firstElementChild!.append(pending);
    expect(getComputedStyle(pending).overflow).toBe('hidden');
    expect(getComputedStyle(pending).borderRadius).toBe(nodeRadius);
    expect(getComputedStyle(pending.querySelector('img')!).borderRadius).toBe('inherit');
    expect(getComputedStyle(pending.querySelector('span')!).borderRadius).toBe('6px');
  });

  it.each([
    ['img', 'image', 'src', '48px', '0px'],
    ['video', 'video', 'poster', '0px', '36px'],
    ['video', 'video', 'src', '48px', '0px'],
  ])(
    '%s %s 的 %s 按画幅只扣一次留白，圆角应用在实际媒体上',
    (tag, mediaType, sourceAttr, insetX, insetY) => {
      expect(previewRules).toHaveLength(4);
      style.textContent += `\n${previewRules.join('\n')}`;
      const fittedRule = Array.from(style.sheet!.cssRules).find(
        (rule): rule is CSSStyleRule =>
          rule instanceof CSSStyleRule &&
          rule.selectorText ===
            '.artifact-preview-media.artifact-preview-node-media:is(img, video)',
      );
      // CSSOM preserves the real declarations. jsdom doesn't compute inset-based calc dimensions.
      expect(fittedRule?.style.getPropertyValue('width')).toBe(
        'calc(100% - 2 * var(--flow-node-preview-inset-x, 0px))',
      );
      expect(fittedRule?.style.getPropertyValue('height')).toBe(
        'calc(100% - 2 * var(--flow-node-preview-inset-y, 0px))',
      );
      for (const square of [false, true]) {
        nodeStyles(
          `<div class="artifact-preview-media-shell"><${tag} class="artifact-preview-media artifact-preview-node-media asset-preview-${mediaType}" ${sourceAttr}="/synthetic">${tag === 'video' ? '</video>' : ''}</div>`,
          { mediaType, square },
        );
        const node = fixture.querySelector<HTMLElement>('.flow-asset-node')!;
        node.setAttribute('data-preview-fitted', 'true');
        node.style.setProperty('--flow-node-preview-inset-x', insetX);
        node.style.setProperty('--flow-node-preview-inset-y', insetY);
        const media = node.querySelector('.artifact-preview-node-media')!;
        expect(media.matches(fittedRule!.selectorText)).toBe(true);
        const mediaStyles = getComputedStyle(media);
        const shellStyles = getComputedStyle(media.parentElement!);
        expect(mediaStyles.objectFit).toBe('contain');
        expect(mediaStyles.maxWidth).toBe('100%');
        expect(mediaStyles.maxHeight).toBe('100%');
        expect(mediaStyles.borderRadius).toBe(nodeRadius);
        expect(
          getComputedStyle(fixture.firstElementChild!).getPropertyValue(
            '--flow-node-corner-radius',
          ),
        ).toBe(square ? '0px' : '');
        expect(['', 'none']).toContain(mediaStyles.clipPath);
        expect(['', 'none']).toContain(shellStyles.clipPath);
        expect(shellStyles.width).toBe('100%');
        expect(shellStyles.height).toBe('100%');
      }
    },
  );

  it('节点悬停时顶部浮动栏保持隐藏，选中或外层节点聚焦时显示', () => {
    fixture.innerHTML = `
      <div class="react-flow__node" tabindex="0">
        <div class="flow-asset-node" data-test-hover>
          <div class="flow-node-header flow-node-floating-controls"></div>
        </div>
      </div>`;
    const wrapper = fixture.querySelector<HTMLElement>('.react-flow__node')!;
    const node = fixture.querySelector('.flow-asset-node')!;
    const toolbar = fixture.querySelector('.flow-node-floating-controls')!;

    expect(getComputedStyle(toolbar).visibility).toBe('hidden');
    node.classList.add('is-selected');
    expect(getComputedStyle(toolbar).visibility).toBe('visible');
    node.classList.remove('is-selected');
    wrapper.focus();
    expect(document.activeElement).toBe(wrapper);
    expect(getComputedStyle(toolbar).visibility).toBe('visible');
    wrapper.blur();
    expect(document.activeElement).toBe(document.body);
    // JSDOM 在失焦后保留了计算样式缓存，修改测试属性触发重新计算。
    toolbar.setAttribute('data-test-style-refresh', '');
    expect(getComputedStyle(toolbar).visibility).toBe('hidden');
  });
});

describe('asset node floating controls CSS contracts', () => {
  it('节点名称位于节点外左上方，不参与节点尺寸并保持缩放可读', () => {
    const labelRule = normalizedCss
      .slice(normalizedCss.indexOf('.flow-node-external-label {'))
      .split('}')[0];
    expect(labelRule).toContain('position: absolute;');
    expect(labelRule).toContain('left: 0;');
    expect(labelRule).toContain('top: calc(-25px * var(--flow-node-inverse-zoom, 1));');
    expect(labelRule).toContain('transform: scale(var(--flow-node-inverse-zoom, 1));');
    expect(labelRule).toContain('pointer-events: auto;');
    expect(labelRule).toContain('max-width: 50%;');
    expect(labelRule).toContain('overflow: hidden;');
    expect(labelRule).toContain('width: 50%;');

    const editRule = normalizedCss
      .slice(normalizedCss.indexOf('.flow-node-external-label-edit {'))
      .split('}')[0];
    expect(editRule).toContain('flex: 0 0 20px;');
    expect(editRule).toContain('height: 20px;');
    expect(editRule).toContain('width: 20px;');
    expect(editRule).toContain('pointer-events: auto;');
    expect(normalizedCss).toContain('.is-generation-batch-hidden .flow-node-external-label');
    const textRule = normalizedCss
      .slice(normalizedCss.indexOf('.flow-node-external-label-text {'))
      .split('}')[0];
    expect(textRule).toContain('min-width: 0;');
    expect(textRule).toContain('overflow: hidden;');
    expect(textRule).toContain('text-overflow: ellipsis;');
    expect(textRule).toContain('white-space: nowrap;');
    expect(normalizedCss).toMatch(/button\.flow-node-external-label-text \{[^}]*cursor: pointer;/);
    expect(normalizedCss).toContain(
      '.flow-node-external-label:has(> span.flow-node-external-label-text) { cursor: copy; }',
    );

    const inputRule = normalizedCss
      .slice(normalizedCss.indexOf('.flow-node-external-label-input {'))
      .split('}')[0];
    expect(inputRule).toContain('border: 1px solid var(--mc-accent-strong);');
    expect(inputRule).toContain('width: 100%;');
  });

  it('顶部浮动栏上移，为节点外名称和编辑按钮留出空间', () => {
    expect(normalizedCss).toMatch(
      /\.flow-asset-node > \.flow-node-header\.flow-node-floating-controls \{[^}]*bottom: calc\(100% \+ 44px \* var\(--flow-node-inverse-zoom, 1\)\);/,
    );
    expect(normalizedCss).toMatch(
      /\.flow-node-header\.flow-node-floating-controls:has\(\s*> \[data-node-action='capture-frame'\]\[aria-expanded='true'\]\s*\) \{[^}]*z-index: 8;/,
    );
  });

  it('顶部工具栏及右侧 Midjourney 卡片没有跨间隙的鼠标命中区', () => {
    expect(normalizedCss).not.toContain('.flow-node-floating-controls::after');
    expect(normalizedCss).not.toContain('.flow-node-mj-floating-dock::before');
  });

  it('节点外框创建时就存在，选中只保留细边框且无外发光与阴影，灰/暗夜主题统一生效', () => {
    const baseRule = normalizedCss
      .slice(normalizedCss.indexOf('.react-flow__node .flow-asset-node {'))
      .split('}')[0];
    expect(baseRule).toContain('border: 1px solid var(--mc-border-strong);');
    expect(baseRule).toContain('box-sizing: border-box;');
    expect(baseRule).not.toContain('border: 1px solid transparent;');
    const hoverRule = normalizedCss
      .slice(normalizedCss.indexOf('.react-flow__node .flow-asset-node:hover {'))
      .split('}')[0];
    expect(hoverRule).toContain(
      'border-color: color-mix(in srgb, var(--mc-accent) 42%, var(--mc-border-strong));',
    );
    const selectedRule = normalizedCss
      .slice(
        normalizedCss.indexOf(
          '.react-flow__node .flow-asset-node.is-selected, .react-flow__node .flow-asset-node.is-selected:hover {',
        ),
      )
      .split('}')[0];
    expect(selectedRule).toContain('border-color: var(--mc-accent-strong);');
    expect(selectedRule).toContain('outline: none;');
    expect(selectedRule).toContain('box-shadow: none;');
    expect(selectedRule).not.toContain('outline-offset');
    expect(selectedRule).not.toContain('0 0 18px');
    const darkSelectedSelector =
      ":is([data-theme='dark'], [data-theme='gray'], [data-theme='midnight']) .react-flow__node .flow-asset-node.is-selected,";
    const darkSelectedRule = normalizedCss
      .slice(normalizedCss.indexOf(darkSelectedSelector))
      .split('}')[0];
    expect(darkSelectedRule).toContain("[data-theme='gray']");
    expect(darkSelectedRule).toContain('box-shadow: none;');
    expect(darkSelectedRule).not.toContain('0 0 12px');
    expect(normalizedCss).not.toContain('border-width: 3px;');
  });

  it('缩放小于 50% 时同时隐藏节点名称、左下角输入标签与空占位文字', () => {
    expect(normalizedCss).toContain(
      '.canvas-area[data-zoom-compact-labels] .flow-node-external-label:not(.is-editing), .canvas-area[data-zoom-compact-labels] .flow-node-input-summary, .canvas-area[data-zoom-compact-labels] .flow-node-placeholder:not(.flow-node-runtime-state):not(.is-error) > span { display: none; }',
    );
  });

  it('暗夜主题下非媒体卡片提亮偏灰，媒体回显仍保持透明无外框', () => {
    expect(normalizedCss).toContain(
      'background: color-mix(in srgb, var(--mc-surface-muted) 80%, #525866);',
    );
    expect(normalizedCss).toMatch(
      /:is\(\[data-theme='dark'\], \[data-theme='midnight'\]\) \.flow-node-generation-card \{[^}]*var\(--mc-surface-muted\) 82%, #4f5664/,
    );
  });

  it('未生成非音频占位卡片恢复画布底色，生成中底图融入主题且底部 3D 舞台仅动 transform/opacity 并可暂停', () => {
    const emptyRule = normalizedCss
      .slice(
        normalizedCss.indexOf(
          ".react-flow__node .flow-asset-node:not([data-media-type='audio']):has( > .flow-node-placeholder:not(.flow-node-generation-card):not(.is-error) ),",
        ),
      )
      .split('}')[0];
    expect(emptyRule).toContain('background: var(--mc-canvas);');
    const generationVarRule = normalizedCss
      .slice(normalizedCss.indexOf('.flow-node-generation-card {'))
      .split('}')[0];
    expect(generationVarRule).toContain('var(--mc-canvas)');
    expect(normalizedCss).not.toContain('#174e4a');
    expect(normalizedCss).toMatch(
      /\.flow-asset-node\[data-media-type\] > \.flow-node-placeholder\.flow-node-runtime-state\.flow-node-generation-card \{[^}]*background: var\(--generation-gradient\);/,
    );
    const gridKeyframe = normalizedCss
      .slice(normalizedCss.indexOf('@keyframes flow-node-generation-grid-drift {'))
      .split('} }')[0];
    expect(gridKeyframe).toContain('transform:');
    expect(gridKeyframe).not.toContain('box-shadow:');
    const blockKeyframe = normalizedCss
      .slice(normalizedCss.indexOf('@keyframes flow-node-generation-block-float {'))
      .split('} }')[0];
    expect(blockKeyframe).toContain('transform:');
    expect(blockKeyframe).toContain('opacity:');
    expect(blockKeyframe).not.toContain('box-shadow:');
    expect(normalizedCss).toMatch(
      /\.flow-asset-node:is\(\[data-render-detail='compact'\], \[data-render-detail='offscreen'\]\)[\s\S]*?\.flow-node-generation-grid, \.flow-node-generation-block,[\s\S]*?animation-play-state: paused;/,
    );
  });

  it('悬浮卡片随图标和文字收缩，不左右分栏且始终显示功能简述', () => {
    expect(normalizedCss).toMatch(
      /\.flow-asset-node > \.flow-node-header\.flow-node-floating-controls \{[^}]*width: max-content;/,
    );
    expect(normalizedCss).not.toContain('min-width: calc(100% * var(--flow-node-zoom, 1))');
    expect(normalizedCss).not.toContain('min-width: max(250px,');
    expect(normalizedCss).not.toMatch(
      /\.flow-node-floating-controls > \.flow-node-label \{[^}]*width: 100px;/,
    );
    expect(normalizedCss).not.toContain('.flow-node-floating-controls > .flow-node-actions');
    expect(normalizedCss).not.toContain('is-spacious');
    expect(normalizedCss).toContain(
      'transform: translateX(-50%) scale(var(--flow-node-inverse-zoom, 1));',
    );
    expect(normalizedCss).toContain('transform-origin: bottom center;');
    expect(normalizedCss).toContain('left: 50%;');
    expect(normalizedCss).toContain('width: max-content;');
    expect(normalizedCss).toContain('gap: 12px;');
    expect(normalizedCss).toContain('padding: 8px 14px;');
    expect(normalizedCss).toMatch(
      /\.flow-node-floating-controls \.flow-node-action-button \{[^}]*min-width: max-content;/,
    );
    expect(normalizedCss).toMatch(/\.flow-node-action-label \{[^}]*font-size: 13px;/);
    expect(normalizedCss).toMatch(/\.flow-node-action-label \{[^}]*display: inline;/);
  });

  it('移除右上常驻栏及焦点例外，保留名称和悬浮栏的批次隐藏规则', () => {
    expect(normalizedCss).not.toContain('.flow-node-side-controls');
    expect(normalizedCss).toContain('.is-generation-batch-hidden .flow-node-floating-controls');
    expect(normalizedCss).toContain('.is-generation-batch-hidden .flow-node-external-label');
    expect(normalizedCss).toContain('.flow-asset-node:focus-within > .flow-node-floating-controls');
  });
});

describe('asset node action item CSS', () => {
  let style: HTMLStyleElement;
  let fixture: HTMLDivElement;

  beforeEach(() => {
    style = document.createElement('style');
    style.textContent = assetNodeCss;
    document.head.append(style);
    fixture = document.createElement('div');
    fixture.innerHTML = `
      <div class="flow-node-header flow-node-floating-controls">
        <button class="ant-btn flow-node-action-button flow-node-drag-handle" id="move">移动</button>
        <button class="ant-btn flow-node-action-button flow-node-upload-button" id="upload">上传</button>
        <button class="ant-btn flow-node-action-button flow-node-delete-button" id="delete">删除</button>
        <button class="ant-btn flow-node-action-button flow-node-upload-button" disabled id="disabled">上传</button>
        <span class="flow-node-action-button flow-node-floating-duration" tabindex="0" id="duration">耗时</span>
      </div>
      <div class="flow-node-header">
        <button class="flow-node-delete-button" id="ordinary-delete">删除</button>
      </div>
    `;
    document.body.append(fixture);
  });

  afterEach(() => {
    fixture.remove();
    style.remove();
  });

  /** 检查原生按钮与只读项的实际 CSS 选择器匹配，不复制生产规则。 */
  function actionStyle(id: string) {
    return getComputedStyle(fixture.querySelector<HTMLElement>(`#${id}`)!);
  }

  it('操作项留白一致，旧上传和删除规则不能清零 padding 或固定 flex 宽度', () => {
    for (const id of ['move', 'upload', 'delete', 'disabled', 'duration']) {
      const css = actionStyle(id);
      expect(css.padding).toBe('6px 8px');
      expect(css.borderTopWidth).toBe('0px');
      expect(css.flex).toBe('0 0 auto');
    }
    expect(actionStyle('move').cursor).toBe('grab');
    expect(actionStyle('ordinary-delete').padding).toBe('0px');
    expect(actionStyle('ordinary-delete').width).toBe('40px');
  });

  it('hover、active 和 focus 明确覆盖 Ant Button 的整条 border，危险项仍为原警示色', () => {
    const interactiveRule = normalizedCss.match(
      /\.flow-node-floating-controls \.flow-node-action-button:not\(:disabled\):not\(\.ant-btn-disabled\):is\(\s*:hover, :active, :focus-visible\s*\) \{([^}]+)\}/,
    )?.[1];
    expect(interactiveRule).toContain('border: 0;');
    expect(interactiveRule).toContain('box-shadow: none;');
    expect(interactiveRule).toContain('background-color: var(--mc-accent-soft);');
    expect(interactiveRule).toContain('color: var(--mc-accent-strong);');
    fixture.querySelector<HTMLButtonElement>('#delete')!.focus();
    const danger = actionStyle('delete');
    expect(danger.borderTopWidth).toBe('0px');
    expect(danger.boxShadow).toBe('none');
    expect(danger.color).toBe('rgb(191, 66, 55)');
  });

  it('键盘焦点可见但不再绘制外框，禁用按钮不带 hover 底色', () => {
    fixture.querySelector<HTMLButtonElement>('#move')!.focus();
    expect(actionStyle('move').outline).toBe('none');
    expect(actionStyle('move').textDecoration).toBe('underline');
    expect(actionStyle('move').backgroundColor).toBe('var(--mc-accent-soft)');
    expect(actionStyle('disabled').backgroundColor).toBe('rgba(0, 0, 0, 0)');
    expect(actionStyle('disabled').cursor).toBe('not-allowed');
    expect(actionStyle('disabled').boxShadow).toBe('none');
  });

  it('减少动态效果时关闭新增按钮过渡和图标位移', () => {
    const rules = Array.from(style.sheet!.cssRules)
      .filter(
        (rule): rule is CSSMediaRule =>
          rule instanceof CSSMediaRule && rule.conditionText === '(prefers-reduced-motion: reduce)',
      )
      .flatMap((rule) => Array.from(rule.cssRules) as CSSStyleRule[])
      .filter((rule) => rule.selectorText.includes('flow-node-action-button'));
    expect(rules.some((rule) => rule.style.getPropertyValue('transition') === 'none')).toBe(true);
    expect(rules.some((rule) => rule.style.getPropertyValue('transform') === 'none')).toBe(true);
  });
});

describe('artifact preview expand button CSS contract', () => {
  it('非画布预览的右下角放大按钮默认隐藏，预览自身悬停或聚焦时显示', () => {
    const previewCss = readFileSync(
      resolve(process.cwd(), 'src/workspace/artifact-preview.css'),
      'utf8',
    ).replace(/\s+/g, ' ');
    const openRule = previewCss
      .slice(previewCss.indexOf('.artifact-preview-open-button.ant-btn {'))
      .split('}')[0];
    expect(openRule).toContain('bottom: 7px;');
    expect(openRule).toContain('right: 7px;');
    expect(openRule).toContain('opacity: 0;');
    expect(openRule).toContain('pointer-events: none;');

    const revealRule = previewCss
      .slice(
        previewCss.indexOf('.artifact-preview-media-shell:hover .artifact-preview-open-button'),
      )
      .split('}')[0];
    expect(revealRule).toContain('.artifact-preview-media-shell:focus-within');
    expect(revealRule).not.toMatch(/\.flow-asset-node|\.react-flow__node/);
    expect(revealRule).toContain('.artifact-preview-open-button.ant-btn:focus-visible');
    expect(revealRule).toContain('opacity: 1;');
    expect(revealRule).toContain('pointer-events: auto;');
  });

  it('画质按钮跟随画面留白偏移，画布节点不再使用角落放大按钮的定位', () => {
    expect(normalizedCss).toMatch(
      /\.flow-asset-node\[data-preview-fitted\] > \.flow-node-preview > \.artifact-preview-media-shell > \.artifact-preview-quality-button\.ant-btn \{[^}]*translate: calc\(-1 \* var\(--flow-node-preview-inset-x, 0px\)\) calc\(-1 \* var\(--flow-node-preview-inset-y, 0px\)\);/,
    );
    expect(normalizedCss).not.toContain('.artifact-preview-open-button');
  });

  it('节点下载时以半透明背景覆盖卡片并居中显示加载胶囊', () => {
    const overlayRule = normalizedCss
      .slice(normalizedCss.indexOf('.flow-node-download-overlay {'))
      .split('}')[0];
    expect(overlayRule).toContain('inset: 0;');
    expect(overlayRule).toContain('position: absolute;');
    expect(overlayRule).toContain('align-items: center;');
    expect(overlayRule).toContain('justify-content: center;');
    expect(overlayRule).toContain(' backdrop-filter: blur(4px);');
    expect(overlayRule).toContain(' -webkit-backdrop-filter: blur(4px);');
    expect(overlayRule).toContain('pointer-events: none;');

    const pillRule = normalizedCss
      .slice(normalizedCss.indexOf('.flow-node-download-pill {'))
      .split('}')[0];
    expect(pillRule).toContain('border-radius: 999px;');
    expect(pillRule).toContain('display: inline-flex;');
    expect(pillRule).toContain('align-items: center;');
  });
});

describe('node edge handle hit area and audio compact frameless contracts', () => {
  it('可连接左右端口沿边缘全高拉伸且热区覆盖圆标和卡片之间的间隙', () => {
    const handleRule = normalizedCss
      .slice(
        normalizedCss.indexOf(".flow-asset-node .flow-node-handle:not([aria-disabled='true']) {"),
      )
      .split('}')[0];
    expect(handleRule).toContain('height: calc(100% - 16px);');
    expect(handleRule).toContain('min-height: 36px;');
    expect(handleRule).toContain('width: 18px;');
    expect(normalizedCss).toContain(
      ".flow-asset-node .flow-node-handle--left:not([aria-disabled='true'])::before { inset: -4px -19px -4px -5px; }",
    );
    expect(normalizedCss).toContain(
      ".flow-asset-node .flow-node-handle--right:not([aria-disabled='true'])::before { inset: -4px -5px -4px -19px; }",
    );
  });

  it('禁用输入的悬停范围跟随画面左侧留白', () => {
    expect(normalizedCss).toMatch(
      /\.flow-asset-node:has\(> \.flow-node-handle--left\[aria-disabled='true'\]\)::before \{[^}]*left: calc\(var\(--flow-node-preview-inset-x, 0px\) - 33px\);[^}]*width: 33px;/,
    );
  });

  it('音频节点在暗色与午夜主题选中时也移除外层边框与阴影，并压低播放器高度', () => {
    const audioCss = readFileSync(
      resolve(process.cwd(), 'src/workspace/audio-waveform.css'),
      'utf8',
    ).replace(/\s+/g, ' ');
    expect(audioCss).toContain(
      ":is([data-theme='dark'], [data-theme='midnight']) .react-flow__node .flow-asset-node[data-media-type='audio']",
    );
    expect(audioCss).toContain(
      'background: transparent; border: 0; box-shadow: none; outline: none;',
    );
    expect(audioCss).toContain(
      ".react-flow__node-audio:has(> .flow-asset-node[data-media-type='audio'] .audio-waveform) { height: auto !important; }",
    );
    expect(audioCss).toMatch(/\.audio-waveform \{[^}]*height: 72px;/);
  });
});

describe('generation card GPU-only animation and pause contracts', () => {
  it('生成卡片隔离布局绘制，关键帧仅使用 transform/opacity 并在交互期间暂停', () => {
    expect(normalizedCss).toMatch(/\.flow-node-generation-card \{[^}]*contain: layout paint;/);
    for (const keyframe of [
      'flow-node-generation-orbit',
      'flow-node-generation-orbit-reverse',
      'flow-node-generation-core',
      'flow-node-generation-pulse',
      'flow-node-progress-sheen',
    ]) {
      const start = normalizedCss.indexOf(`@keyframes ${keyframe} {`);
      expect(start).toBeGreaterThanOrEqual(0);
      const block = normalizedCss.slice(start).split('} }')[0]!;
      expect(block).not.toMatch(/box-shadow|filter|backdrop-filter/);
    }
    expect(normalizedCss).toMatch(
      /\.flow-asset-node:is\(\[data-render-detail='compact'\], \[data-render-detail='offscreen'\]\)[\s\S]*?\.flow-node-generation-emblem-orbit[\s\S]*?animation-play-state: paused;/,
    );

    const dragPerfCss = readFileSync(
      resolve(process.cwd(), 'src/workspace/canvas-drag-performance.css'),
      'utf8',
    ).replace(/\s+/g, ' ');
    expect(dragPerfCss).toMatch(
      /\.canvas-area:is\(\.is-node-dragging, \.is-viewport-moving, \.is-window-inactive\)[\s\S]*?\.flow-node-generation-emblem-orbit[\s\S]*?animation-play-state: paused;/,
    );
  });
});
