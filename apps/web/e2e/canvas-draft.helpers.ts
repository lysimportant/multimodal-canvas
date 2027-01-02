import { expect, type Page } from '@playwright/test';
import { project } from './image-thumbnail-cache.helpers';

export const draftKey = `multimodal-canvas:canvas:thumbnail-fixture-user:${project.id}`;

/** 只访问合成项目；读取指针和正文用同一快照，清理则等事务提交后再进入项目。 */
function fixtureDraft({ key, action }: { key: string; action: 'backup' | 'clear' }) {
  return new Promise<string | null>((resolve, reject) => {
    if (action === 'clear') {
      for (const name of Object.keys(localStorage)) {
        if (name === key || name.startsWith(key + ':')) localStorage.removeItem(name);
      }
    }

    const open = indexedDB.open('multimodal-canvas-drafts', 1);
    // 旧版基线可能没有数据库，探针不能留下缺少 drafts 表的空库。
    let missing = false;
    open.onupgradeneeded = () => {
      missing = true;
      open.transaction!.abort();
    };
    open.onerror = () => {
      if (missing && open.error?.name === 'AbortError') resolve(null);
      else reject(open.error);
    };
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction('drafts', action === 'clear' ? 'readwrite' : 'readonly');
        const store = tx.objectStore('drafts');
        let backup: string | null = null;
        tx.onabort = () => reject(tx.error ?? new Error('草稿事务已中止'));
        tx.oncomplete = () => resolve(backup);
        if (action === 'clear') {
          store.delete(key);
          store.delete(IDBKeyRange.bound(key + ':', key + ':\uffff'));
          return;
        }
        const pointer = store.get(key + ':conflict-backup');
        pointer.onsuccess = () => {
          const target = pointer.result;
          if (typeof target !== 'string' || !target.startsWith(key + ':conflict-backup:')) return;
          const record = store.get(target);
          record.onsuccess = () => {
            backup = record.result ?? null;
          };
        };
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

export async function expectConflictBackup(page: Page, label: string) {
  await expect
    .poll(async () => {
      const backup = await page.evaluate(fixtureDraft, {
        key: draftKey,
        action: 'backup' as const,
      });
      return backup === null ? null : JSON.parse(backup).nodes[0]?.data.label;
    })
    .toBe(label);
}

/** 同页进入项目工作台，等画布卸载后再清理草稿。 */
export async function leaveProjectAndClearDraft(page: Page) {
  await page.evaluate(() => {
    history.pushState({}, '', '/workspace');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.getByRole('heading', { name: '项目工作台', exact: true })).toBeVisible();
  await expect(page.locator('.react-flow__node')).toHaveCount(0);
  await page.evaluate(fixtureDraft, { key: draftKey, action: 'clear' as const });
}
