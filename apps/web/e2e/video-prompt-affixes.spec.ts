import { expect, type Page } from '@playwright/test';
import { renderPromptDocument } from '@multimodal-canvas/domain';
import {
  connectedIds,
  connectedLabels,
  connectedPrompt,
  test,
} from './connected-node-regression.fixture';

test.use({
  serviceWorkers: 'block',
  contextOptions: { reducedMotion: 'reduce' },
  legacyAlias: true,
});

async function openEditor(page: Page) {
  const node = page.locator(`.react-flow__node[data-id="${connectedIds.target}"]`);
  await expect(node).toBeVisible({ timeout: 30_000 });
  const editor = page.getByRole('region', { name: `${connectedLabels.target}生成设置` });
  if (!(await editor.isVisible())) await node.click({ position: { x: 140, y: 75 } });
  await expect(editor).toBeVisible();
  return editor;
}

test('视频前后段独立保存并在预览、运行时各拼接一次', async ({ page, scenario }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/projects/${connectedIds.project}`);
  const editor = await openEditor(page);
  const positions = await editor
    .locator('.node-quick-editor-run-group button')
    .evaluateAll((buttons) =>
      buttons.slice(0, 3).map((button) => button.getAttribute('aria-label')),
    );
  expect(positions).toEqual(['前置提示词', '后置提示词', '自动引用']);
  const prefixTrigger = editor.getByRole('button', { name: '前置提示词' });
  const suffixTrigger = editor.getByRole('button', { name: '后置提示词' });
  for (const trigger of [prefixTrigger, suffixTrigger]) {
    await expect(trigger).toHaveAttribute('data-affix-state', 'empty');
    await expect(trigger).not.toHaveCSS('box-shadow', 'none');
    await expect(trigger).toHaveCSS('animation-name', 'none');
  }
  const prefix = '保持良的造型\n镜头稳定';
  const suffix = '淡出结束';
  const stored = () =>
    scenario.canvas().nodes.find((node) => node.id === connectedIds.target)!.data;
  for (const [name, value] of [
    ['前置提示词', prefix],
    ['后置提示词', suffix],
  ] as const) {
    const trigger = editor.getByRole('button', { name });
    await trigger.click();
    const input = page.getByRole('textbox', { name, exact: true });
    await expect(input).toBeFocused();
    await page.keyboard.insertText(value);
    await expect(input).toHaveValue(value);
    await page.getByRole('dialog').getByRole('button', { name: '保存', exact: true }).click();
    await expect(input).toBeHidden();
    await expect(trigger).toHaveAttribute('data-affix-state', 'filled');
    if (name === '前置提示词') {
      await expect(trigger).toHaveAttribute('data-has-content', 'true');
      await expect(suffixTrigger).toHaveAttribute('data-affix-state', 'empty');
      await expect(trigger).toHaveCSS('box-shadow', 'none');
      await expect(suffixTrigger).not.toHaveCSS('box-shadow', 'none');
      await page.screenshot({ path: info.outputPath('empty-vs-filled.png') });
    }
    await trigger.hover();
    await expect(page.getByRole('tooltip').filter({ hasText: value.split('\n')[0] })).toBeVisible();
  }
  await page.screenshot({ path: info.outputPath('hover.png') });
  await page.keyboard.press('Control+s');
  await expect.poll(stored).toMatchObject({
    videoPromptPrefix: prefix,
    videoPromptSuffix: suffix,
    prompt: connectedPrompt,
  });
  await page.reload();
  await openEditor(page);
  await expect(editor.getByRole('textbox', { name: '提示词', exact: true })).toHaveText(
    connectedPrompt,
  );
  await editor.getByRole('button', { name: '前置提示词' }).hover();
  await expect(page.getByRole('tooltip').filter({ hasText: '镜头稳定' })).toBeVisible();
  await editor.getByRole('button', { name: '真提示词' }).click();
  const preview = page.getByLabel('真实提示词正文');
  await expect(preview).toBeVisible();
  expect(await preview.textContent()).toMatch(
    /^保持良的造型\n镜头稳定\n.+站在窗边，镜头缓缓靠近.+。\n淡出结束$/,
  );
  await page.getByRole('button', { name: '关闭真实提示词' }).click();
  scenario.armSubmission();
  await editor.getByRole('button', { name: '生成', exact: true }).click();
  await expect.poll(() => scenario.submissions.length).toBe(1);
  const { body } = scenario.submissions[0]!;
  const expected = [prefix, connectedPrompt, suffix].join('\n');
  expect(body.parameters?.prompt).toBe(expected);
  expect(renderPromptDocument(body.promptDocument!)).toBe(expected);
  expect(body.promptDocument!.blocks.filter((b) => b.type === 'mention')).toHaveLength(2);
  expect(stored().prompt).toBe(connectedPrompt);
});

test('完整编辑器内 Esc 只关闭前后段弹窗，窄屏也能清空', async ({ page, scenario }, info) => {
  await page.goto(`/projects/${connectedIds.project}`);
  const editor = await openEditor(page);
  await editor.getByRole('button', { name: '打开完整编辑器' }).click();
  const trigger = page.getByRole('button', { name: '后置提示词' });
  await trigger.click();
  const input = page.getByRole('textbox', { name: '后置提示词' });
  await input.fill('取消草稿');
  await input.press('Escape');
  await expect(input).toBeHidden();
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('button', { name: '前置提示词' })).toBeFocused();
  const tooltip = page.getByRole('tooltip').filter({ hasText: '前置提示词' });
  await expect(tooltip).toBeVisible();
  await expect(tooltip.locator('.video-prompt-affix-preview')).toHaveText('未设置 · 点击输入');
  await expect(page.getByRole('button', { name: '关闭编辑器' })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await trigger.click();
  await expect(input).toHaveValue('');
  await input.fill('保留');
  await page.screenshot({ path: info.outputPath('narrow-dialog.png') });
  const save = page
    .locator('.video-prompt-affix-dialog')
    .getByRole('button', { name: '保存', exact: true });
  await save.click();
  await expect(trigger).toHaveAttribute('data-has-content', 'true');
  await trigger.click();
  await expect(input).toHaveValue('保留');
  await page.getByRole('button', { name: '清空', exact: true }).click();
  await save.click();
  await expect(trigger).not.toHaveAttribute('data-has-content', 'true');
  await expect(trigger).toHaveAttribute('data-affix-state', 'empty');
  await expect(trigger).not.toHaveCSS('box-shadow', 'none');
  for (const name of ['前置提示词', '后置提示词', '自动引用', '生成']) {
    await expect(page.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
  }
  expect(scenario.submissions).toEqual([]);
});
