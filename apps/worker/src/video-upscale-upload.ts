import { VideoUpscaleTemporaryFiles } from './video-upscale-temporary-files';

/** 上传仅持有本次请求的文件。收到上游任务号、取消或失败时都可安全重复清理。 */
export function createVideoUpscaleUpload(signal: AbortSignal, onCleanupError: () => void) {
  signal.throwIfAborted();
  const files = new Map<string, Blob>();
  const temporaryFiles = new VideoUpscaleTemporaryFiles(
    process.env.VIDEO_UPSCALE_TEMP_DIR?.trim() || undefined,
  );
  let cleanup: Promise<void> | undefined;
  return {
    files,
    temporaryFiles,
    close() {
      files.clear();
      cleanup ??= temporaryFiles.close().catch(onCleanupError);
      return cleanup;
    },
  };
}
