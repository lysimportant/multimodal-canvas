import type { FastifyInstance } from 'fastify';
import type { AssetStore } from './assets';

/** 到期生成资源清理间隔：每分钟巡检一次。 */
const EXPIRATION_INTERVAL_MS = 60_000;

/** 孤儿对象回收要列举整个前缀，代价高，因此按小时级间隔单独执行。 */
const ORPHAN_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** 对象存储回收开关。孤儿对象回收默认关闭，避免多实例共用同一桶时互相误删。 */
export type AssetExpirationOptions = {
  /** 仅在单一数据库独占当前对象存储前缀时显式开启，默认 false。 */
  orphanPruneEnabled?: boolean;
};

/**
 * 注册后台资源清理任务：
 * - 非管理员生成的资源保留 3 天（72 小时），启动时立即补扫，之后每分钟自动清理。
 * - 管理员生成资源与普通上传资源不会被自动清除。
 * - 孤儿对象回收仍仅在显式开启 `orphanPruneEnabled: true` 时注册。
 */
export function registerAssetExpiration(
  app: FastifyInstance,
  store: AssetStore,
  options: AssetExpirationOptions = {},
): void {
  const expirationEnabled = Boolean(store.expireGeneratedAssets);
  const orphanPruneEnabled =
    options.orphanPruneEnabled === true && Boolean(store.pruneOrphanAssets);
  if (!expirationEnabled && !orphanPruneEnabled) return;

  let expirationTimer: ReturnType<typeof setInterval> | undefined;
  let expirationRunning: Promise<void> | undefined;
  let orphanTimer: ReturnType<typeof setInterval> | undefined;
  let orphanRunning: Promise<void> | undefined;

  const expire = async () => {
    if (!store.expireGeneratedAssets) return;
    try {
      const result = await store.expireGeneratedAssets();
      if (result.deleted) {
        app.log.info(
          { code: 'asset_expiration_deleted', deleted: result.deleted, failed: result.failed },
          '已自动清除到期的非管理员生成资源',
        );
      }
      if (result.failed) {
        app.log.warn(
          { code: 'asset_expiration_retry', failed: result.failed },
          '部分到期资源清理失败，将自动重试',
        );
      }
    } catch {
      app.log.error({ code: 'asset_expiration_failed' }, '到期资源清理失败，将自动重试');
    }
  };

  const expirationSweep = () => {
    if (expirationRunning) return expirationRunning;
    expirationRunning = expire().finally(() => {
      expirationRunning = undefined;
    });
    return expirationRunning;
  };

  const prune = async () => {
    if (!store.pruneOrphanAssets) return;
    try {
      const result = await store.pruneOrphanAssets();
      if (result.evicted)
        app.log.info(
          { code: 'asset_orphan_pruned', pruned: result.evicted, bytes: result.bytes },
          '已删除对象存储中没有资源行指向的孤儿对象',
        );
    } catch {
      app.log.error({ code: 'asset_orphan_prune_failed' }, '孤儿对象回收失败，将自动重试');
    }
  };

  const orphanSweep = () => {
    if (orphanRunning) return orphanRunning;
    orphanRunning = prune().finally(() => {
      orphanRunning = undefined;
    });
    return orphanRunning;
  };

  app.addHook('onReady', async () => {
    if (expirationEnabled) {
      await expirationSweep();
      expirationTimer = setInterval(() => void expirationSweep(), EXPIRATION_INTERVAL_MS);
      expirationTimer.unref();
    }
    if (orphanPruneEnabled) {
      void orphanSweep();
      orphanTimer = setInterval(() => void orphanSweep(), ORPHAN_INTERVAL_MS);
      orphanTimer.unref();
    }
  });

  app.addHook('onClose', async () => {
    if (expirationTimer) clearInterval(expirationTimer);
    if (orphanTimer) clearInterval(orphanTimer);
    await expirationRunning;
    await orphanRunning;
  });
}
