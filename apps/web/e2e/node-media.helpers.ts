import { expect, type Locator } from '@playwright/test';

/** 点击画面上部，避开中央播放键和底部进度条。已选中的节点只需再点一次。 */
export async function openNodeMedia(node: Locator, touch = false) {
  const media = node.locator('.flow-node-preview .artifact-preview-media:is(img, video)');
  await expect(media).toBeVisible();
  const activate = async () => {
    const box = (await media.boundingBox())!;
    const position = { x: box.width / 2, y: Math.min(12, box.height / 5) };
    if (touch) await media.tap({ position });
    else await media.click({ position });
  };
  if ((await media.getAttribute('aria-haspopup')) !== 'dialog') {
    await activate();
    await expect(media).toHaveAttribute('aria-haspopup', 'dialog');
    await expect(node.page().getByRole('dialog')).toHaveCount(0);
  }
  await activate();
}
