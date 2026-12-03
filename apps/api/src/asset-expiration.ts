import type { FastifyInstance } from 'fastify';
import type { AssetStore } from './assets';

/** 孤儿对象回收要列举整个前缀，代价高，因此按小时级间隔单独执行。 */
const ORPHAN_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** 对象存储回收开关。孤儿对象回收默认关闭，避免多实例共用同一桶时互相误删。 */
export type AssetExpirationOptions = {
  /** 仅在单一数据库独占当前对象存储前缀时显式开启，默认 false。 */
  orphanPruneEnabled?: boolean;
};

/**
 * 仅在显式开启 `orphanPruneEnabled: true` 时注册孤儿对象回收。
 * 生成资源的存储水位淘汰与 72 小时限时自动删除已彻底移除，不再自动销毁任何已入库资产。
 */
export function registerAssetExpiration(
  app: FastifyInstance,
  store: AssetStore,
  options: AssetExpirationOptions = {},
): void {
  const orphanPruneEnabled =
    options.orphanPruneEnabled === true && Boolean(store.pruneOrphanAssets);
  if (!orphanPruneEnabled) return;
  let orphanTimer: ReturnType<typeof setInterval> | undefined;
  let orphanRunning: Promise<void> | undefined;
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
    void orphanSweep();
    orphanTimer = setInterval(() => void orphanSweep(), ORPHAN_INTERVAL_MS);
    orphanTimer.unref();
  });
  app.addHook('onClose', async () => {
    if (orphanTimer) clearInterval(orphanTimer);
    await orphanRunning;
  });
}
