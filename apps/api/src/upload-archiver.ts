import { createHash } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { THUMBNAIL_GENERATOR_REVISION } from './asset-thumbnails';
import { derivativeDescriptor, uploadDigest, type S3BlobStore } from './assets';
import { UPLOAD_CACHE_MS, type LocalUploadVolume, type UploadJob } from './local-uploads';
import type { MediaDerivativeGenerator, MediaProbeInput } from './media';

type ArchiveOptions = {
  volume: LocalUploadVolume;
  remote: Pick<S3BlobStore, 'archiveUpload' | 'delete'>;
  prisma: PrismaClient;
  generator?: MediaDerivativeGenerator;
  warn: (code: string) => void;
  now?: () => number;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/** 单 API 实例每次只处理一份原件。任务留在共享卷，进程重启可重新发现并核对远端。 */
export class UploadArchiver {
  private readonly retry = new Map<string, { at: number; delay: number }>();
  private readonly now: () => number;
  private readonly shutdown = new AbortController();
  private nextSweep = 0;
  private active?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly options: ArchiveOptions) {
    this.now = options.now ?? Date.now;
  }

  start() {
    if (this.timer) return;
    const tick = () => {
      if (!this.active) void this.run().catch(() => this.options.warn('upload_scan_failed'));
    };
    this.timer = setInterval(tick, 2000);
    this.timer.unref();
    tick();
  }

  async close() {
    clearInterval(this.timer);
    this.shutdown.abort();
    await this.active?.catch(() => undefined);
  }

  run(): Promise<void> {
    return (this.active ??= this.scan().finally(() => {
      this.active = undefined;
    }));
  }

  private async scan() {
    const { volume, warn } = this.options;
    if (this.now() >= this.nextSweep) {
      this.nextSweep = this.now() + 5 * 60_000;
      await volume.sweep(this.now()).catch(() => warn('upload_cache_sweep_failed'));
    }
    const ids = await volume.pendingIds();
    for (const id of ids) {
      if (this.shutdown.signal.aborted) break;
      const previous = this.retry.get(id);
      if (previous && previous.at > this.now()) continue;
      try {
        const job = await volume.load(id);
        if (job && !(await this.archive(job))) {
          // 任务先于数据库事务可见，短暂等待提交。中断且没有版本的记录延迟回收。
          const delay = Math.min(15 * 60_000, previous ? previous.delay * 2 : 5000);
          this.retry.set(id, { at: this.now() + delay, delay });
        } else this.retry.delete(id);
      } catch {
        if (this.shutdown.signal.aborted) break;
        const delay = Math.min(15 * 60_000, (previous?.delay || 5000) * 2);
        this.retry.set(id, { at: this.now() + delay, delay });
        warn('upload_archive_pending');
      }
    }
  }

  private async archive(job: UploadJob) {
    const { volume, prisma, remote } = this.options;
    const where = { assetId: job.id, version: 1, contentKey: job.key };
    const version = await prisma.assetVersion.findFirst({
      where,
      select: {
        sha256: true,
        sizeBytes: true,
        asset: {
          select: {
            contentKey: true,
            mediaType: true,
            mimeType: true,
            metadata: true,
            updatedAt: true,
          },
        },
      },
    });
    if (!version) {
      if (job.createdAt + UPLOAD_CACHE_MS > this.now()) return false;
      await volume.discard(job);
      return true;
    }
    const content = await volume.objects.get(job.key);
    if (
      !content?.length ||
      BigInt(content.length) !== version.sizeBytes ||
      (await uploadDigest(content, 'sha256')).toString('hex') !== version.sha256
    )
      throw new Error('local original integrity check failed');

    const asset = version.asset;
    const previewTask =
      asset.contentKey === job.key
        ? this.preview(
            job,
            {
              content,
              localSource: volume.objects.mediaSource(job.key),
              mediaType: asset.mediaType.toLowerCase() as MediaProbeInput['mediaType'],
              mimeType: asset.mimeType,
            },
            asset.metadata,
            asset.updatedAt,
          )
        : undefined;
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(30 * 60_000)]);
    // 归档与生成预览可并行，但必须等两个操作均结束后再允许同一任务重试。
    const [original, generated] = await Promise.allSettled([
      remote.archiveUpload(job.key, content, signal, asset.mimeType),
      previewTask,
    ]);
    const preview = generated.status === 'fulfilled' ? generated.value : undefined;
    let archived = original.status === 'fulfilled' && generated.status === 'fulfilled';
    if (archived && preview) {
      try {
        await remote.archiveUpload(preview.key, preview.content, signal, preview.mimeType);
      } catch {
        archived = false;
      }
    }
    // 用户可能在 PUT 期间删除了资源，不能让延迟到达的写入重新留下副本。
    if (!(await prisma.assetVersion.findFirst({ where, select: { id: true } }))) {
      await remote.delete(job.key);
      if (preview) await remote.delete(preview.key);
      await volume.discard(job);
      return true;
    }
    if (!archived) throw new Error('upload archive incomplete');
    await volume.markSynced(job, this.now());
    return true;
  }

  private async preview(
    job: UploadJob,
    input: MediaProbeInput,
    rawMetadata: unknown,
    updatedAt: Date,
  ) {
    const { generator, volume, prisma, warn } = this.options;
    if (input.mediaType === 'text') return;
    const kind =
      input.mediaType === 'image'
        ? 'thumbnail'
        : input.mediaType === 'video'
          ? 'poster'
          : 'waveform';
    const key = job.key + '.derivatives/' + kind;
    const metadata = record(rawMetadata);
    const derivatives = record(metadata.derivatives);
    const stored = record(derivatives[kind]);
    const digest = stored.sha256;
    if (digest) {
      const content = await volume.objects.get(key);
      if (content && sha256(content) === digest) {
        return {
          key,
          content,
          mimeType: typeof stored.mimeType === 'string' ? stored.mimeType : undefined,
        };
      }
    }
    if (!generator) return;
    // 编解码失败只影响可重建的预览，绝不能阻止原件归档。
    const generated = await generator.generate(input).catch(() => {
      warn('upload_preview_unavailable');
      return [];
    });
    const derivative = generated.find((item) => item.kind === kind && item.content.length > 0);
    if (!derivative) return;
    const descriptor = derivativeDescriptor(job.id, {
      ...derivative,
      sizeBytes: derivative.content.length,
      sha256: sha256(derivative.content),
      ...(kind === 'thumbnail' ? { generator: THUMBNAIL_GENERATOR_REVISION } : {}),
    });
    await volume.objects.put(key, derivative.content);
    // 只允许写回仍指向本次原件且未被并发编辑的记录，不回填到后来创建的版本。
    const changed = await prisma.asset.updateMany({
      where: { id: job.id, contentKey: job.key, updatedAt },
      data: {
        metadata: {
          ...metadata,
          derivatives: { ...derivatives, [kind]: descriptor },
        } as Prisma.InputJsonValue,
      },
    });
    if (!changed.count) throw new Error('asset changed during preview generation');
    return { key, content: derivative.content, mimeType: derivative.mimeType };
  }
}
