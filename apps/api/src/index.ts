import { buildApp } from './app';
import { isAbsolute } from 'node:path';
import { createChinaMediaMirror, createVideoMirror, type VideoMirror } from './video-mirror';
import { ResultMediaCache } from './result-media-cache';
import { FilePromptSkillStore, PrismaPromptSkillStore } from './prompt-skill-store';
import { PrismaClient } from '@prisma/client';
import { PrismaExecutionService } from '@multimodal-canvas/execution';

import { createCredentialEncryptionKeyringFromEnvironment } from '@multimodal-canvas/credential-crypto';
import { NewApiAccountClient } from './newapi-account-client';
import { NewApiAccountService } from './newapi-account-service';
import { NewApiAccountSettings } from './newapi-account-settings';
import { AuthService, PERSISTENT_SESSION_TTL_SECONDS } from './auth-service';
import type { NewApiVideoContract } from '@multimodal-canvas/providers';
import {
  FileSystemBlobStore,
  isHongKongOssStorage,
  MemoryAssetStore,
  PrismaAssetStore,
  S3BlobStore,
} from './assets';
import { FileProjectStore, PrismaProjectStore } from './projects';
import { BullMqRunService, MemoryRunService, redisConnectionFromUrl } from './runs';
import { PrismaWebhookEventStore } from './webhooks';
import { FfmpegMediaDerivativeGenerator, FfprobeMediaMetadataExtractor } from './media';
import { createVideoAudioExtractor } from './video-audio';
import { DIRECT_UPLOAD_TTL_MS, PrismaUploadSessionStore } from './upload-sessions';
import { checkUploadSpool } from './upload-spool';
import { localUploadConfig, LocalUploadVolume } from './local-uploads';
import { UploadArchiver } from './upload-archiver';
import { PrismaRunPersistence } from './run-persistence';
import { PrismaAuthStore } from './auth-store';
import { createNewApiRunExecutor } from './newapi-run-executor';
import { createApiRateLimiter } from './runtime-rate-limit';
import { createRuntimeAssistantTurnStore } from './assistant-turn-store';
import { assertApiStartupConfiguration } from './startup-config';
import { resolveS3DownloadMode, resolveS3UploadMode } from './upload-transport';

assertApiStartupConfiguration();
const uploadSpoolDirectory = await checkUploadSpool(process.env.API_UPLOAD_SPOOL_DIR);

const s3Endpoint = process.env.S3_ENDPOINT;
const s3Region = process.env.S3_REGION;
const hongKongOss = isHongKongOssStorage(s3Region, s3Endpoint);
const s3AccessKey = process.env.S3_ACCESS_KEY;
const s3SecretKey = process.env.S3_SECRET_KEY;
const ossReadKey = hongKongOss ? process.env.OSS_VIDEO_READ_KEY?.trim() : undefined;
const ossReadSecret = hongKongOss ? process.env.OSS_VIDEO_READ_SECRET?.trim() : undefined;
if (
  hongKongOss &&
  process.env.S3_BUCKET &&
  (!ossReadKey || !ossReadSecret || !s3AccessKey?.trim() || !s3SecretKey?.trim())
) {
  throw new Error('香港 OSS 主存储需要完整的独立读写凭据');
}

/** 上传传输方式在客户端初始化前完成校验。 */
const s3UploadMode = resolveS3UploadMode(process.env.S3_UPLOAD_MODE);
const uploadConfig = localUploadConfig(process.env, s3UploadMode === 'proxy');
/** 下载代理仅改用 API 短期签名路径，保留同一 S3 后端及资源授权边界。 */
const s3DownloadMode = resolveS3DownloadMode(process.env.S3_DOWNLOAD_MODE);
const prisma = process.env.DATABASE_URL ? new PrismaClient() : undefined;
const rateLimiter = await createApiRateLimiter();
const assistantTurnStore = await createRuntimeAssistantTurnStore();
const runPersistence = prisma ? new PrismaRunPersistence(prisma) : undefined;
const providerName = process.env.WORKER_PROVIDER === 'mock' ? 'mock' : 'newapi';
if (
  !prisma ||
  !process.env.API_JWT_SECRET ||
  !process.env.NEW_API_ISSUER ||
  !process.env.NEW_API_CLIENT_ID ||
  !process.env.NEW_API_INSTANCE_ID ||
  !process.env.NEW_API_REDIRECT_URI ||
  !process.env.CANVAS_WEB_URL
)
  throw new Error(
    'New API 唯一登录需要 DATABASE_URL、API_JWT_SECRET、NEW_API_ISSUER、NEW_API_CLIENT_ID、NEW_API_INSTANCE_ID、NEW_API_REDIRECT_URI 和 CANVAS_WEB_URL',
  );
/** New API 唯一登录使用可撤销应用会话和已有服务端加密密钥环。 */
const authStore = new PrismaAuthStore(prisma);
const authService = new AuthService({
  store: authStore,
  jwtSecret: process.env.API_JWT_SECRET,
  maxSessionTtlSeconds: PERSISTENT_SESSION_TTL_SECONDS,
});
const credentialKeyring = createCredentialEncryptionKeyringFromEnvironment();
const newApiAccount = new NewApiAccountService({
  prisma,
  auth: authService,
  keyring: credentialKeyring,
  client: new NewApiAccountClient({
    issuer: process.env.NEW_API_ISSUER,
    clientId: process.env.NEW_API_CLIENT_ID,
    instanceId: process.env.NEW_API_INSTANCE_ID,
    redirectUri: process.env.NEW_API_REDIRECT_URI,
    clientSecret: process.env.NEW_API_CLIENT_SECRET,
    logger: {
      warn: (obj, msg) => app.log.warn(obj, msg),
    },
  }),
  webUrl: process.env.CANVAS_WEB_URL,
  adminExternalIds: process.env.NEW_API_ADMIN_USER_IDS?.split(',')
    .map((id) => id.trim())
    .filter(Boolean),
});
/** 所有环境均使用本人 New API 目录，测试通过 buildApp 显式注入替身。 */
const settingsStore = new NewApiAccountSettings(newApiAccount);
/** 本地和数据库部署均保存各用户自定义 Skill 与内置覆盖。 */
const promptSkillStore = prisma ? new PrismaPromptSkillStore(prisma) : new FilePromptSkillStore();
if (promptSkillStore instanceof FilePromptSkillStore) await promptSkillStore.initialize();
const runExecutor =
  providerName === 'newapi'
    ? createNewApiRunExecutor({
        settingsStore,
        videoContract: (process.env.NEW_API_VIDEO_CONTRACT ??
          'newapi-video-v1') as NewApiVideoContract,
        ...(process.env.NEW_API_TIMEOUT_MS?.trim()
          ? { timeoutMs: Number(process.env.NEW_API_TIMEOUT_MS) }
          : {}),
        responseMaxBytes: Number(process.env.NEW_API_MAX_RESPONSE_BYTES ?? 50 * 1024 * 1024),
        ...(process.env.NEW_API_VIDEO_POLL_INTERVAL_MS
          ? { videoPollIntervalMs: Number(process.env.NEW_API_VIDEO_POLL_INTERVAL_MS) }
          : {}),
        ...(process.env.NEW_API_VIDEO_MAX_CONTENT_BYTES
          ? { videoMaxContentBytes: Number(process.env.NEW_API_VIDEO_MAX_CONTENT_BYTES) }
          : {}),
        requireHttps: process.env.NODE_ENV === 'production',
      })
    : undefined;
const useMemoryRunService =
  process.env.RUN_SERVICE === 'memory' ||
  (process.env.NODE_ENV !== 'production' && process.env.RUN_SERVICE !== 'bullmq');
if (providerName === 'newapi' && (!prisma || useMemoryRunService)) {
  throw new Error(
    '正式模型调用要求 DATABASE_URL 与 RUN_SERVICE=bullmq，以保证执行授权、发送意图和恢复持久化',
  );
}
const runService = useMemoryRunService
  ? new MemoryRunService({
      providerName,
      ...(runExecutor ? { executor: runExecutor } : {}),
    })
  : new BullMqRunService({
      execution: new PrismaExecutionService(prisma),
      connection: redisConnectionFromUrl(process.env.REDIS_URL ?? 'redis://localhost:6379'),
      ...(process.env.RUN_QUEUE_NAME?.trim()
        ? { queueName: process.env.RUN_QUEUE_NAME.trim() }
        : {}),
      providerName,
      ...(runPersistence ? { persistence: runPersistence } : {}),
    });
// Keep local projects across API restarts when PostgreSQL is not configured.
// Tests that call buildApp() directly still receive the isolated in-memory
// store; this durable fallback is only used by the runnable API entrypoint.
const projectStore = prisma ? new PrismaProjectStore(prisma) : new FileProjectStore();
const localBlobStore = prisma
  ? new FileSystemBlobStore(process.env.ASSET_STORAGE_ROOT ?? '.data/assets')
  : undefined;
const blobStore = prisma
  ? process.env.S3_BUCKET
    ? new S3BlobStore(process.env.S3_BUCKET, {
        endpoint: s3Endpoint,
        region: s3Region,
        accessKeyId: hongKongOss ? ossReadKey : s3AccessKey,
        secretAccessKey: hongKongOss ? ossReadSecret : s3SecretKey,
        ...(hongKongOss && s3AccessKey && s3SecretKey
          ? { writeCredentials: { accessKeyId: s3AccessKey, secretAccessKey: s3SecretKey } }
          : {}),
        forcePathStyle: Boolean(s3Endpoint) && !hongKongOss,
      })
    : localBlobStore
  : undefined;
const s3KeyPrefix = process.env.S3_KEY_PREFIX?.trim() || undefined;
// 停止接收新本地上传时，仍需读共享卷、完成进行中的会话并排空待归档原件。
const localUploads =
  uploadConfig.root && blobStore instanceof S3BlobStore
    ? new LocalUploadVolume(uploadConfig.root)
    : undefined;
await localUploads?.initialize();
const assetOrphanPruneEnabled = process.env.ASSET_ORPHAN_PRUNE_ENABLED === 'true';
const videoMirror = createVideoMirror(process.env);
const chinaMediaMirror = createChinaMediaMirror(process.env);
const resultMediaCacheRoot = process.env.RESULT_MEDIA_CACHE_ROOT?.trim();
const resultMediaCache =
  resultMediaCacheRoot && isAbsolute(resultMediaCacheRoot)
    ? new ResultMediaCache(resultMediaCacheRoot, {
        keyring: credentialKeyring,
        environment: process.env,
      })
    : undefined;
const assetStore = prisma
  ? new PrismaAssetStore(prisma, {
      localUploads,
      resultMediaCache,
      ...(blobStore ? { blobStore } : {}),
      ...(process.env.S3_BUCKET && localBlobStore
        ? {
            secondaryBlobStores: [
              localBlobStore,
              ...(videoMirror ? [videoMirror] : []),
              ...(chinaMediaMirror ? [chinaMediaMirror] : []),
            ],
          }
        : {}),
      ...(s3KeyPrefix ? { keyPrefix: s3KeyPrefix } : {}),
      mediaKeyLayout: Boolean(process.env.S3_BUCKET) && hongKongOss,
    })
  : new MemoryAssetStore();
const hongKongPrimaryReader: VideoMirror | undefined =
  hongKongOss && blobStore instanceof S3BlobStore && assetStore instanceof PrismaAssetStore
    ? {
        primary: true,
        sign(assetId, sha256, sizeBytes, expiresIn, imageMimeType) {
          return assetStore.createPresignedGetUrl(assetId, {
            version: 1,
            expiresIn,
            expectedGeneratedOriginal: { sha256, sizeBytes, imageMimeType },
          });
        },
      }
    : undefined;
const uploadSessionStore = prisma
  ? new PrismaUploadSessionStore(prisma, {
      blobStore: blobStore!,
      localStore: localUploads?.sessions,
      localFirst: uploadConfig.localFirst,
      ...(blobStore instanceof S3BlobStore && s3UploadMode === 'direct'
        ? {
            uploadUrlForKey: (contentKey) =>
              blobStore.createPresignedPutUrl(contentKey, {
                expiresIn: DIRECT_UPLOAD_TTL_MS / 1000,
              }),
          }
        : {}),
    })
  : undefined;
const mediaMetadataExtractor =
  process.env.FFPROBE_ENABLED === 'true' || process.env.FFPROBE_PATH
    ? new FfprobeMediaMetadataExtractor({ binary: process.env.FFPROBE_PATH })
    : undefined;
const ffmpegEnabled = process.env.FFMPEG_ENABLED === 'true' || Boolean(process.env.FFMPEG_PATH);
const mediaDerivativeGenerator = ffmpegEnabled
  ? new FfmpegMediaDerivativeGenerator({ binary: process.env.FFMPEG_PATH })
  : undefined;
const app = buildApp({
  uploadSpoolDirectory,
  localFirstUploads: uploadConfig.localFirst,
  localUploadSource: localUploads?.sessionSource.bind(localUploads),
  newApiAccount,
  authService,
  promptSkillStore,
  s3DownloadMode,
  videoMirror: hongKongPrimaryReader ?? videoMirror,
  chinaMediaMirror,
  resultMediaCache,
  runService,
  ...(runExecutor ? { runExecutor } : {}),
  settingsStore,
  ...(runPersistence ? { runPersistence } : {}),
  ...(authStore ? { authStore } : {}),
  ...(prisma
    ? {
        userExists: async (userId: string) =>
          (await authStore.findUserById(userId))?.status === 'active',
      }
    : {}),
  ...(prisma ? { webhookEventStore: new PrismaWebhookEventStore(prisma) } : {}),
  assetStore,
  assetOrphanPruneEnabled,
  projectStore,
  ...(uploadSessionStore ? { uploadSessionStore } : {}),
  ...(mediaMetadataExtractor ? { mediaMetadataExtractor } : {}),
  ...(mediaDerivativeGenerator ? { mediaDerivativeGenerator } : {}),
  ...(ffmpegEnabled
    ? {
        videoAudioExtractor: createVideoAudioExtractor(
          process.env.FFMPEG_PATH,
          localUploads ? uploadConfig.root : undefined,
        ),
      }
    : {}),
  rateLimiter,
  assistantTurnStore,
});
const uploadArchiver =
  localUploads && blobStore instanceof S3BlobStore
    ? new UploadArchiver({
        volume: localUploads,
        prisma,
        remote: blobStore,
        generator: mediaDerivativeGenerator,
        warn: (code) => app.log.warn({ code }, '本地上传后台任务未完成'),
      })
    : undefined;
uploadArchiver?.start();
/** 只恢复已原子受理的 outbox；失败保留记录，后续按相同任务身份重投。 */
let dispatching = false;
const outboxTimer =
  runService instanceof BullMqRunService
    ? setInterval(() => {
        if (dispatching) return;
        dispatching = true;
        void runService
          .dispatchOutbox()
          .catch(() => app.log.warn({ code: 'outbox_publish_failed' }, '已授权任务等待队列恢复'))
          .finally(() => {
            dispatching = false;
          });
      }, 5_000)
    : undefined;
outboxTimer?.unref();
/** 自动以只读 retrieveOnly 方式补捞丢失 Redis 队列的孤儿 PROCESSING 视频任务。 */
let recoveringOrphans = false;
const sweepOrphanRuns = () => {
  if (!(runService instanceof BullMqRunService) || recoveringOrphans) return;
  recoveringOrphans = true;
  void runService
    .recoverOrphanProcessingRuns()
    .then((recovered) => {
      if (recovered.length > 0) {
        app.log.info(
          { count: recovered.length, runIds: recovered },
          '已自动只读恢复丢失队列的孤儿任务',
        );
      }
    })
    .catch(() => app.log.warn({ code: 'orphan_recovery_failed' }, '孤儿任务自动恢复本轮未完成'))
    .finally(() => {
      recoveringOrphans = false;
    });
};
const orphanStartupTimer =
  runService instanceof BullMqRunService ? setTimeout(sweepOrphanRuns, 10_000) : undefined;
orphanStartupTimer?.unref();
const orphanSweepTimer =
  runService instanceof BullMqRunService ? setInterval(sweepOrphanRuns, 5 * 60_000) : undefined;
orphanSweepTimer?.unref();
/** 撤销已经本地落库，远端暂时不可用时由后台继续完成同一撤销。 */
let revoking = false;
const revocationTimer = setInterval(() => {
  if (revoking) return;
  revoking = true;
  void newApiAccount
    .retryRevocations()
    .catch(() => app.log.warn({ code: 'newapi_revocation_pending' }, 'New API 授权撤销等待恢复'))
    .finally(() => {
      revoking = false;
    });
}, 30_000);
revocationTimer.unref();
app.addHook('onClose', async () => {
  if (outboxTimer) clearInterval(outboxTimer);
  if (orphanStartupTimer) clearTimeout(orphanStartupTimer);
  if (orphanSweepTimer) clearInterval(orphanSweepTimer);
  clearInterval(revocationTimer);
  await uploadArchiver?.close();
});
const port = Number(process.env.API_PORT ?? 3000);
const host =
  process.env.API_HOST ?? (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');

try {
  await app.listen({ host, port });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
