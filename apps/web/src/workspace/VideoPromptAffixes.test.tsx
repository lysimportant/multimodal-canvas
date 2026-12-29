import '@testing-library/jest-dom/vitest';

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConfigProvider } from 'antd';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VideoPromptAffixes } from './VideoPromptAffixes';

afterEach(cleanup);

function affixes(prefix?: string, suffix?: string) {
  return (
    <ConfigProvider theme={{ token: { motion: false } }}>
      <VideoPromptAffixes prefix={prefix} suffix={suffix} disabled={false} onChange={vi.fn()} />
    </ConfigProvider>
  );
}

describe('VideoPromptAffixes', () => {
  it('空值和纯空白均为空态，非空内容只填充对应按钮', () => {
    const view = render(affixes());
    const prefix = screen.getByRole('button', { name: '前置提示词' });
    const suffix = screen.getByRole('button', { name: '后置提示词' });

    expect(prefix).toHaveAttribute('data-affix-side', 'prefix');
    expect(prefix).toHaveAttribute('data-affix-state', 'empty');
    expect(prefix).not.toHaveAttribute('data-has-content');
    expect(suffix).toHaveAttribute('data-affix-side', 'suffix');
    expect(suffix).toHaveAttribute('data-affix-state', 'empty');
    expect(suffix).not.toHaveAttribute('data-has-content');

    view.rerender(affixes('   \n  ', '\t  '));
    expect(prefix).toHaveAttribute('data-affix-state', 'empty');
    expect(prefix).not.toHaveAttribute('data-has-content');
    expect(suffix).toHaveAttribute('data-affix-state', 'empty');
    expect(suffix).not.toHaveAttribute('data-has-content');

    view.rerender(affixes('保持镜头稳定', '  \n'));
    expect(prefix).toHaveAttribute('data-affix-state', 'filled');
    expect(prefix).toHaveAttribute('data-has-content', 'true');
    expect(suffix).toHaveAttribute('data-affix-state', 'empty');
    expect(suffix).not.toHaveAttribute('data-has-content');

    view.rerender(affixes('\n  ', '淡出结束'));
    expect(prefix).toHaveAttribute('data-affix-state', 'empty');
    expect(prefix).not.toHaveAttribute('data-has-content');
    expect(suffix).toHaveAttribute('data-affix-state', 'filled');
    expect(suffix).toHaveAttribute('data-has-content', 'true');
  });

  it.each([
    { label: '前置提示词', placeholder: '粘贴或输入前置提示词…' },
    { label: '后置提示词', placeholder: '粘贴或输入后置提示词…' },
  ])('$label空态悬停显示输入提示，打开后显示对应占位符', async ({ label, placeholder }) => {
    const user = userEvent.setup();
    render(affixes());
    const trigger = screen.getByRole('button', { name: label });
    await user.hover(trigger);
    const tooltip = await screen.findByRole('tooltip');
    const preview = within(tooltip).getByText('未设置 · 点击输入', {
      selector: '.video-prompt-affix-preview',
    });
    await waitFor(() => expect(preview).toBeVisible());

    await user.click(trigger);
    expect(await screen.findByRole('textbox', { name: label })).toHaveAttribute(
      'placeholder',
      placeholder,
    );
  });

  it('有内容时悬停保留提示词原文和换行', async () => {
    const user = userEvent.setup();
    const prefix = '先保持镜头稳定\n再拉近画面';
    render(affixes(prefix));

    await user.hover(screen.getByRole('button', { name: '前置提示词' }));
    const preview = await screen.findByText('先保持镜头稳定 再拉近画面', {
      selector: '.video-prompt-affix-preview',
    });
    expect(preview.textContent).toBe(prefix);
  });

  it('空态动效、彩色外发光、内容态削弱和减少动态偏好均有样式定义', () => {
    const css = readFileSync(
      resolve(process.cwd(), 'src/workspace/video-prompt-affixes.css'),
      'utf8',
    );
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, declarations]) => ({
      selector: selector!,
      declarations: declarations!,
    }));
    const emptyRules = rules
      .filter(
        ({ selector }) =>
          selector.includes('.video-prompt-affix-trigger') &&
          selector.includes(':not([data-has-content])') &&
          /:not\(\s*:disabled\s*\)/.test(selector),
      )
      .map(({ declarations }) => declarations);
    const filledRules = rules
      .filter(
        ({ selector }) =>
          selector.includes('.video-prompt-affix-trigger') &&
          selector.includes('[data-has-content]') &&
          !selector.includes(':not([data-has-content])'),
      )
      .map(({ declarations }) => declarations);

    expect(css).toMatch(/@keyframes\s+[\w-]+/);
    expect(emptyRules).toContainEqual(expect.stringMatching(/linear-gradient\(/));
    expect(emptyRules).toContainEqual(expect.stringMatching(/box-shadow:\s*(?!none\b)\S[^;]*;/));
    expect(emptyRules).toContainEqual(expect.stringMatching(/animation:\s*(?!none\b)\S[^;]*;/));
    expect(filledRules).toContainEqual(expect.stringMatching(/box-shadow:\s*none\s*;/));
    expect(filledRules).toContainEqual(expect.stringMatching(/animation:\s*none\s*;/));
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  });
});
