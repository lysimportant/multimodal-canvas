import { expect, test, type Page } from '@playwright/test';

test.beforeEach(async ({ page, baseURL }) => {
  const url = new URL('/__draft-storage', baseURL);
  expect(['127.0.0.1', 'localhost', '[::1]']).toContain(url.hostname);
  await page.route('**/*', (route) => {
    const request = route.request();
    if (request.url() === url.href) {
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><title>Draft</title>',
      });
    }
    if (new URL(request.url()).origin === url.origin && request.resourceType() === 'script') {
      return route.continue();
    }
    return route.abort();
  });
  await page.goto(url.href);
});

// 在页面内生成和比较正文，避免将大草稿传回测试进程或写入断言日志。
function draftFixture(page: Page) {
  return page.evaluateHandle(async (path) => {
    const { readCanvasDraft, writeCanvasDraft }: typeof import('../src/canvas-draft-storage') =
      await import(path);
    const key = 'multimodal-canvas:canvas:user-a:project-a';
    const database = 'multimodal-canvas-drafts';

    function draft(revision: number, count = 1) {
      const prompt = `Scene ${revision}: sunrise over the mountain lake. `.repeat(
        count > 1 ? 200 : 1,
      );
      return JSON.stringify({
        revision,
        nodes: Array.from({ length: count }, (_, i) => ({
          id: `scene-${i}`,
          type: 'text',
          position: { x: (i % 20) * 320, y: Math.floor(i / 20) * 240 },
          data: { label: `分镜 ${i}`, mediaType: 'text', mode: 'source', prompt },
        })),
        edges: [],
        groups: [],
      });
    }

    // 独立检查已提交的值，不能由模块缓存或 localStorage 回退代替。
    function stored() {
      return new Promise<string | undefined>((resolve, reject) => {
        const open = indexedDB.open(database, 1);
        open.onupgradeneeded = () => open.transaction?.abort();
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          try {
            const request = db.transaction('drafts').objectStore('drafts').get(key);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          } catch (error) {
            reject(error);
          } finally {
            db.close();
          }
        };
      });
    }

    // 请求成功不代表事务已提交。只在目标键写入成功后、提交前中止事务。
    async function abortWrite(action: () => Promise<unknown>) {
      const transaction = IDBDatabase.prototype.transaction;
      let aborted = false;
      let rejected = false;
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = transaction.apply(this, args);
        if (this.name === database && tx.mode === 'readwrite') {
          tx.addEventListener(
            'success',
            (event) => {
              const request = event.target as IDBRequest;
              if (
                request.source instanceof IDBObjectStore &&
                request.source.name === 'drafts' &&
                request.result === key
              ) {
                tx.abort();
                aborted = true;
              }
            },
            true,
          );
        }
        return tx;
      };
      try {
        await action();
      } catch {
        rejected = true;
      } finally {
        IDBDatabase.prototype.transaction = transaction;
      }
      return { aborted, rejected };
    }

    return { key, draft, stored, abortWrite, readCanvasDraft, writeCanvasDraft };
  }, '/src/canvas-draft-storage.ts');
}

test('超过 localStorage 配额的画布可在重载后完整读回', async ({ page }) => {
  const fixture = await draftFixture(page);
  const exceeded = await fixture.evaluate(async ({ key, draft, writeCanvasDraft }) => {
    const encoded = draft(1, 800);
    try {
      localStorage.setItem(key, encoded);
      return false;
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'QuotaExceededError') throw error;
    }
    await writeCanvasDraft(key, encoded);
    return true;
  });
  expect(exceeded).toBe(true);

  await page.reload();
  const reloaded = await draftFixture(page);
  const result = await reloaded.evaluate(async ({ key, draft, stored, readCanvasDraft }) => {
    const expected = draft(1, 800);
    return {
      persisted: (await stored()) === expected,
      restored: (await readCanvasDraft(key)) === expected,
    };
  });
  expect(result).toEqual({ persisted: true, restored: true });
});

test('只迁移当前用户和项目的旧草稿，保留其他键', async ({ page }) => {
  const fixture = await draftFixture(page);
  const result = await fixture.evaluate(async ({ key, draft, stored, readCanvasDraft }) => {
    const otherUser = 'multimodal-canvas:canvas:user-b:project-a';
    const otherProject = 'multimodal-canvas:canvas:user-a:project-b';
    localStorage.setItem(key, draft(1));
    localStorage.setItem(otherUser, draft(2));
    localStorage.setItem(otherProject, draft(3));
    return {
      restored: (await readCanvasDraft(key)) === draft(1),
      persisted: (await stored()) === draft(1),
      removed: localStorage.getItem(key) === null,
      otherUser: localStorage.getItem(otherUser) === draft(2),
      otherProject: localStorage.getItem(otherProject) === draft(3),
    };
  });
  expect(result).toEqual({
    restored: true,
    persisted: true,
    removed: true,
    otherUser: true,
    otherProject: true,
  });
});

test('同一键连续发起写入后保留最后一份草稿', async ({ page }) => {
  const fixture = await draftFixture(page);
  const result = await fixture.evaluate(
    async ({ key, draft, stored, readCanvasDraft, writeCanvasDraft }) => {
      await Promise.all([1, 2, 3].map((revision) => writeCanvasDraft(key, draft(revision))));
      return {
        latest: (await readCanvasDraft(key)) === draft(3),
        persisted: (await stored()) === draft(3),
      };
    },
  );
  expect(result).toEqual({ latest: true, persisted: true });
});

test('覆盖事务中止时写入失败，已提交的旧稿仍可读', async ({ page }) => {
  const fixture = await draftFixture(page);
  const result = await fixture.evaluate(
    async ({ key, draft, stored, abortWrite, readCanvasDraft, writeCanvasDraft }) => {
      await writeCanvasDraft(key, draft(1));
      const outcome = await abortWrite(() => writeCanvasDraft(key, draft(2)));
      return {
        ...outcome,
        preserved: (await stored()) === draft(1),
        restored: (await readCanvasDraft(key)) === draft(1),
      };
    },
  );
  expect(result).toEqual({ aborted: true, rejected: true, preserved: true, restored: true });
});

test('迁移事务中止时不删除 localStorage 中唯一的旧稿', async ({ page }) => {
  const fixture = await draftFixture(page);
  const result = await fixture.evaluate(async ({ key, draft, abortWrite, readCanvasDraft }) => {
    localStorage.setItem(key, draft(1));
    const { aborted } = await abortWrite(() => readCanvasDraft(key));
    return { aborted, preserved: localStorage.getItem(key) === draft(1) };
  });
  expect(result).toEqual({ aborted: true, preserved: true });
});
