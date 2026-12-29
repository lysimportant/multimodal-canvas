import {
  getPromptSkill,
  isMidjourneyModel,
  normalizeImageOutputParameters,
  renderPromptDocument,
  type Asset,
  type CanvasDocument,
  type MediaType,
  type MidjourneyParameters,
  type PromptDocument,
  type RunRecord,
} from '@multimodal-canvas/domain';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  apiFetch,
  getAuthSessionGeneration,
  readAuthSession,
  readStoredAuthSession,
  verifyUnauthorized,
} from '../auth-client';
import { submitGenerationRequest } from '../generation-client';
import {
  fetchPromptOptimization,
  submitPromptOptimization,
  type PromptOptimizationRequest,
} from '../prompt-skills';
import { useCustomGroupsModelQuery, usePlatformModelCatalogQuery } from '../query/models';
import type { ClientRunRecord } from '../run-update-utils';
import { useCustomApiGroupsStore } from '../state/workspace-preferences';
import {
  assertUploadSize,
  buildUploadCompletePayload,
  buildUploadInitPayload,
  resolveCompleteUrl,
  resolveUploadUrl,
  sha256Hex,
  UPLOAD_TIMEOUT_MS,
  uploadFailureMessage,
} from '../upload-utils';
import { API_BASE_URL, type ModelEntry } from '../workspace/contracts';

const SELECTED_MODEL_STORAGE_PREFIX = 'multimodal-canvas:home-image-model:';
const SELECTED_VIDEO_MODEL_STORAGE_PREFIX = 'multimodal-canvas:home-video-model:';
const SELECTED_TEXT_MODEL_STORAGE_PREFIX = 'multimodal-canvas:home-text-model:';
const RUN_POLL_INTERVAL_MS = 2000;
const OPTIMIZE_POLL_INTERVAL_MS = 1200;
const OPTIMIZE_MAX_POLLS = 90;

const DISABLED_CUSTOM_API_GROUPS = {
  text: { baseUrl: '', apiKey: '', enabled: false },
  image: { baseUrl: '', apiKey: '', enabled: false },
  audio: { baseUrl: '', apiKey: '', enabled: false },
  video: { baseUrl: '', apiKey: '', enabled: false },
} as const;

export type HomeTempFile = {
  localId: string;
  name: string;
  mimeType: string;
  mediaType: MediaType;
  previewUrl?: string;
  status: 'uploading' | 'ready' | 'error';
  progress: number;
  error?: string;
  asset?: Asset;
};

export type HomeGenerationJob = {
  runId: string;
  projectId: string;
  nodeId: string;
  mediaType?: 'image' | 'video';
  modelName: string;
  modelAlias: string;
  prompt: string;
  aspectRatio?: string;
  resolution?: string;
  duration?: number;
  status: RunRecord['status'];
  progress: number;
  platformJobId?: string;
  videoProgress?: ClientRunRecord['videoProgress'];
  error?: string;
  resultAsset?: Asset;
  createdAt: string;
};

export type HomeGenerateImageInput = {
  prompt: string;
  styleLabel?: string | null;
  aspectRatio?: string;
  resolution?: string;
  midjourney?: MidjourneyParameters;
};

export type HomeGenerateVideoInput = {
  prompt: string;
  aspectRatio?: string;
  resolution?: string;
  duration?: number;
  referenceMode?: 'omni' | 'firstFrame';
};

export type HomeOptimizePromptInput = {
  prompt: string;
  skillId: string;
  guidance?: string;
  mediaType?: 'image' | 'video';
};

export type HomeOptimizePromptResult =
  { ok: true; prompt: string; modelAlias?: string } | { ok: false; error: string };

export type HomeImageStudioController = {
  models: ModelEntry[];
  videoModels?: ModelEntry[];
  textModels?: ModelEntry[];
  modelsLoading: boolean;
  modelsError: string | null;
  selectedModelKey: string | undefined;
  selectedModel: ModelEntry | null;
  setSelectedModelKey: (key: string) => void;
  selectedVideoModelKey?: string;
  selectedVideoModel?: ModelEntry | null;
  setSelectedVideoModelKey?: (key: string) => void;
  selectedTextModelKey?: string;
  selectedTextModel?: ModelEntry | null;
  setSelectedTextModelKey?: (key: string) => void;
  refreshModels: () => void;
  tempFiles: HomeTempFile[];
  uploadTempFiles: (files: FileList | File[]) => Promise<void>;
  attachExistingAsset: (asset: Asset) => void;
  removeTempFile: (localId: string) => void;
  clearTempFiles: () => void;
  jobs: HomeGenerationJob[];
  videoJobs?: HomeGenerationJob[];
  submitting: boolean;
  submitError: string | null;
  clearSubmitError: () => void;
  optimizingPrompt?: boolean;
  optimizeError?: string | null;
  clearOptimizeError?: () => void;
  optimizePromptWithSkill?: (input: HomeOptimizePromptInput) => Promise<HomeOptimizePromptResult>;
  generateImage: (input: HomeGenerateImageInput) => Promise<boolean>;
  generateVideo?: (input: HomeGenerateVideoInput) => Promise<boolean>;
  cancelJob: (runId: string) => Promise<void>;
  removeJob: (runId: string) => void;
};

/** 结合凭据 ID 与模型别名生成唯一选择键，区分同名模型的不同分组。 */
export function modelSelectionKey(model: Pick<ModelEntry, 'id' | 'credentialId'>): string {
  return `${model.credentialId ?? ''}\u0000${model.id}`;
}

function isMaintenanceModel(model: Pick<ModelEntry, 'maintenance' | 'unavailableReason'>): boolean {
  return Boolean(model.maintenance || model.unavailableReason === 'model_maintenance');
}

/** 按媒体类型筛选可用模型，按推荐置顶 → 分组 → 名称排序（与画布选模规则一致），维护中模型保留可见并排在末尾。 */
export function sortModelsByMediaType(
  models: readonly ModelEntry[],
  mediaType: 'text' | 'image' | 'video',
): ModelEntry[] {
  return models
    .filter(
      (model) =>
        model.mediaTypes.includes(mediaType) &&
        (model.availability !== 'unavailable' || isMaintenanceModel(model)),
    )
    .slice()
    .sort((a, b) => {
      const aMaint = isMaintenanceModel(a) ? 1 : 0;
      const bMaint = isMaintenanceModel(b) ? 1 : 0;
      if (aMaint !== bMaint) return aMaint - bMaint;
      const aRec = a.recommended === true ? 0 : 1;
      const bRec = b.recommended === true ? 0 : 1;
      if (aRec !== bRec) return aRec - bRec;
      if (aRec === 0 && bRec === 0) {
        const aOrder = a.recommendedOrder ?? Number.MAX_SAFE_INTEGER;
        const bOrder = b.recommendedOrder ?? Number.MAX_SAFE_INTEGER;
        if (aOrder !== bOrder) return aOrder - bOrder;
      }
      const groupCompare = (a.group ?? '').localeCompare(b.group ?? '', 'zh-CN');
      if (groupCompare !== 0) return groupCompare;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
}

/** 仅保留可用图片模型，按推荐置顶 → 分组 → 名称排序（与画布选模规则一致）。 */
export function sortImageModels(models: readonly ModelEntry[]): ModelEntry[] {
  return sortModelsByMediaType(models, 'image');
}

function inferMediaType(mimeType: string, fileName: string): MediaType {
  const lower = mimeType.toLowerCase();
  if (lower.startsWith('image/')) return 'image';
  if (lower.startsWith('video/')) return 'video';
  if (lower.startsWith('audio/')) return 'audio';
  if (lower.startsWith('text/') || /\.(md|txt|json)$/i.test(fileName)) return 'text';
  return 'image';
}

function readLocalStorage(key: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocalStorage(key: string, value: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // 忽略隐私模式存储限制。
  }
}

function buildResultAssetFromRun(
  run: RunRecord,
  prompt: string,
  fallbackMediaType: 'image' | 'video' = 'image',
): Asset | undefined {
  const raw = run.result?.asset;
  if (!raw?.assetId) return undefined;
  const version = raw.version ?? 1;
  const isVideo =
    fallbackMediaType === 'video' || Boolean(raw.mimeType?.toLowerCase().startsWith('video/'));
  const ext = isVideo ? 'mp4' : 'png';
  const fallbackName = isVideo ? '工作台生成视频' : '工作台生成图';
  return {
    id: raw.assetId,
    name: `${prompt.slice(0, 24) || fallbackName}.${ext}`,
    mediaType: isVideo ? 'video' : 'image',
    mimeType: raw.mimeType ?? (isVideo ? 'video/mp4' : 'image/png'),
    sizeBytes: raw.sizeBytes ?? 0,
    latestVersion: version,
    status: 'ready',
    contentUrl: raw.contentUrl ?? `/v1/assets/${raw.assetId}/versions/${version}/content`,
    tags: [],
    metadata: raw.metadata,
  };
}

function isTerminalStatus(status: RunRecord['status']): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled';
}

function homeVideoProgress(run: ClientRunRecord, previousPlatformJobId?: string) {
  const platformJobId =
    run.platformJobId?.trim() || run.providerJob?.platformJobId?.trim() || previousPlatformJobId;
  return { platformJobId, videoProgress: platformJobId ? run.videoProgress : undefined };
}

function makeUniqueId(prefix: string, seqRef: { current: number }): string {
  seqRef.current += 1;
  return `${prefix}_${Date.now()}_${seqRef.current}`;
}

async function readFileBytes(file: File): Promise<Uint8Array<ArrayBuffer>> {
  const buffer =
    typeof file.arrayBuffer === 'function'
      ? await file.arrayBuffer()
      : await new Response(file).arrayBuffer();
  return new Uint8Array(buffer);
}

async function uploadSingleTempFile(
  file: File,
  signal: AbortSignal,
  onProgress: (percent: number) => void,
): Promise<Asset> {
  assertUploadSize(file);
  const content = await readFileBytes(file);
  const sha256 = await sha256Hex(content);
  const uploadSignal = () => AbortSignal.any([signal, AbortSignal.timeout(UPLOAD_TIMEOUT_MS)]);
  const mimeType = file.type || 'application/octet-stream';
  const metadata = {
    name: file.name,
    mimeType,
    sizeBytes: content.byteLength,
    sha256,
  };

  const initResponse = await apiFetch(`${API_BASE_URL}/v1/assets/uploads/init`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(buildUploadInitPayload(metadata)),
    signal: uploadSignal(),
  });
  const initResult = (await initResponse.json().catch(() => ({}))) as {
    uploadId?: string;
    uploadUrl?: string;
    completeUrl?: string;
    error?: string;
  };
  if (
    !initResponse.ok ||
    !initResult.uploadId ||
    !initResult.uploadUrl ||
    !initResult.completeUrl
  ) {
    throw new Error(uploadFailureMessage(file.name, initResponse.status, initResult.error));
  }

  const uploadUrl = resolveUploadUrl(initResult.uploadUrl, API_BASE_URL);
  const uploadGeneration = getAuthSessionGeneration();
  const uploadExpiresAt = readStoredAuthSession()?.expiresAt;
  signal.throwIfAborted();

  if (typeof XMLHttpRequest !== 'undefined') {
    await new Promise<void>((resolve, reject) => {
      const request = new XMLHttpRequest();
      request.open('PUT', uploadUrl);
      request.withCredentials = true;
      request.timeout = UPLOAD_TIMEOUT_MS;
      request.setRequestHeader('content-type', 'application/octet-stream');
      request.upload.onprogress = (event) => {
        if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 90));
      };
      request.onerror = () => reject(new Error(`${file.name} 上传请求失败`));
      request.ontimeout = () => reject(new Error(`${file.name} 上传超时，请检查网络后重试`));
      const abortUpload = () => request.abort();
      signal.addEventListener('abort', abortUpload, { once: true });
      request.onabort = () => reject(signal.reason);
      request.onloadend = () => signal.removeEventListener('abort', abortUpload);
      request.onload = () => {
        if (request.status < 200 || request.status >= 300) {
          if (request.status === 401) {
            void verifyUnauthorized(API_BASE_URL, uploadGeneration, uploadExpiresAt);
          }
          reject(new Error(uploadFailureMessage(file.name, request.status)));
          return;
        }
        onProgress(90);
        resolve();
      };
      request.send(content);
    });
  } else {
    const putResponse = await fetch(uploadUrl, {
      method: 'PUT',
      credentials: 'include',
      headers: { 'content-type': 'application/octet-stream' },
      body: content,
      signal: uploadSignal(),
    });
    if (!putResponse.ok) {
      if (putResponse.status === 401) {
        void verifyUnauthorized(API_BASE_URL, uploadGeneration, uploadExpiresAt);
      }
      throw new Error(uploadFailureMessage(file.name, putResponse.status));
    }
    onProgress(90);
  }

  signal.throwIfAborted();
  const completeResponse = await apiFetch(
    resolveCompleteUrl(initResult.completeUrl, API_BASE_URL),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(buildUploadCompletePayload(initResult.uploadId, metadata)),
      signal: uploadSignal(),
    },
  );
  const completeResult = (await completeResponse.json().catch(() => ({}))) as {
    asset?: Asset;
    error?: string;
  };
  if (!completeResponse.ok || !completeResult.asset) {
    throw new Error(uploadFailureMessage(file.name, completeResponse.status, completeResult.error));
  }
  onProgress(100);
  return completeResult.asset;
}

/**
 * 首页 `/` 直出制图工作台控制器：
 * - 复用画布的模型目录查询（平台 + 自定义分组），匿名访问不发任何网络请求；
 * - 支持上传临时参考文件（经既有上传链路写入个人资产库）；
 * - 生成时写入独立的「首页工作台出图」项目并直接调用既有 `/v1/nodes/:id/runs`，绝不修改用户其他画布或画布组件。
 */
export function useHomeImageStudio({
  userId,
  onRequestLogin,
  onRefreshCredits,
  onGenerationSucceeded,
}: {
  userId?: string;
  onRequestLogin?: () => void;
  onRefreshCredits?: () => void;
  onGenerationSucceeded?: () => void;
}): HomeImageStudioController {
  const platformQuery = usePlatformModelCatalogQuery(userId);
  const rawCustomConfig = useCustomApiGroupsStore((state) => state.config);
  const customConfig = userId ? rawCustomConfig : DISABLED_CUSTOM_API_GROUPS;
  const customQueries = useCustomGroupsModelQuery(customConfig);

  const allCatalogModels = useMemo(() => {
    if (!userId) return [];
    const merged: ModelEntry[] = [
      ...(platformQuery.data ?? []),
      ...customQueries
        .filter((query) => query.isSuccess && query.data)
        .flatMap((query) => query.data ?? []),
    ];
    return merged;
  }, [customQueries, platformQuery.data, userId]);

  const models = useMemo(
    () => sortModelsByMediaType(allCatalogModels, 'image'),
    [allCatalogModels],
  );
  const videoModels = useMemo(
    () => sortModelsByMediaType(allCatalogModels, 'video'),
    [allCatalogModels],
  );
  const textModels = useMemo(
    () => sortModelsByMediaType(allCatalogModels, 'text'),
    [allCatalogModels],
  );

  const modelsLoading = Boolean(
    userId && (platformQuery.isLoading || customQueries.some((query) => query.isLoading)),
  );
  const modelsError =
    userId && platformQuery.isError
      ? platformQuery.error instanceof Error
        ? platformQuery.error.message
        : '模型列表加载失败'
      : null;

  const modelStorageKey = userId ? `${SELECTED_MODEL_STORAGE_PREFIX}${userId}` : undefined;
  const [selectedKeyState, setSelectedKeyState] = useState<string | undefined>(() =>
    modelStorageKey ? (readLocalStorage(modelStorageKey) ?? undefined) : undefined,
  );

  useEffect(() => {
    setSelectedKeyState(
      modelStorageKey ? (readLocalStorage(modelStorageKey) ?? undefined) : undefined,
    );
  }, [modelStorageKey]);

  const selectedModel = useMemo(() => {
    if (models.length === 0) return null;
    if (selectedKeyState) {
      const matched = models.find((item) => modelSelectionKey(item) === selectedKeyState);
      if (matched) return matched;
    }
    return models.find((item) => !isMaintenanceModel(item)) ?? models[0] ?? null;
  }, [models, selectedKeyState]);

  const selectedModelKey = selectedModel ? modelSelectionKey(selectedModel) : undefined;

  const setSelectedModelKey = useCallback(
    (key: string) => {
      setSelectedKeyState(key);
      if (modelStorageKey) writeLocalStorage(modelStorageKey, key);
    },
    [modelStorageKey],
  );

  const videoModelStorageKey = userId
    ? `${SELECTED_VIDEO_MODEL_STORAGE_PREFIX}${userId}`
    : undefined;
  const [selectedVideoKeyState, setSelectedVideoKeyState] = useState<string | undefined>(() =>
    videoModelStorageKey ? (readLocalStorage(videoModelStorageKey) ?? undefined) : undefined,
  );

  useEffect(() => {
    setSelectedVideoKeyState(
      videoModelStorageKey ? (readLocalStorage(videoModelStorageKey) ?? undefined) : undefined,
    );
  }, [videoModelStorageKey]);

  const selectedVideoModel = useMemo(() => {
    if (videoModels.length === 0) return null;
    if (selectedVideoKeyState) {
      const matched = videoModels.find((item) => modelSelectionKey(item) === selectedVideoKeyState);
      if (matched) return matched;
    }
    return videoModels.find((item) => !isMaintenanceModel(item)) ?? videoModels[0] ?? null;
  }, [selectedVideoKeyState, videoModels]);

  const selectedVideoModelKey = selectedVideoModel
    ? modelSelectionKey(selectedVideoModel)
    : undefined;

  const setSelectedVideoModelKey = useCallback(
    (key: string) => {
      setSelectedVideoKeyState(key);
      if (videoModelStorageKey) writeLocalStorage(videoModelStorageKey, key);
    },
    [videoModelStorageKey],
  );

  const textModelStorageKey = userId ? `${SELECTED_TEXT_MODEL_STORAGE_PREFIX}${userId}` : undefined;
  const [selectedTextKeyState, setSelectedTextKeyState] = useState<string | undefined>(() =>
    textModelStorageKey ? (readLocalStorage(textModelStorageKey) ?? undefined) : undefined,
  );

  useEffect(() => {
    setSelectedTextKeyState(
      textModelStorageKey ? (readLocalStorage(textModelStorageKey) ?? undefined) : undefined,
    );
  }, [textModelStorageKey]);

  const selectedTextModel = useMemo(() => {
    if (textModels.length === 0) return null;
    if (selectedTextKeyState) {
      const matched = textModels.find((item) => modelSelectionKey(item) === selectedTextKeyState);
      if (matched) return matched;
    }
    return textModels.find((item) => !isMaintenanceModel(item)) ?? textModels[0] ?? null;
  }, [selectedTextKeyState, textModels]);

  const selectedTextModelKey = selectedTextModel ? modelSelectionKey(selectedTextModel) : undefined;

  const setSelectedTextModelKey = useCallback(
    (key: string) => {
      setSelectedTextKeyState(key);
      if (textModelStorageKey) writeLocalStorage(textModelStorageKey, key);
    },
    [textModelStorageKey],
  );

  const refreshModels = useCallback(() => {
    if (!userId) return;
    void platformQuery.refetch();
    for (const query of customQueries) {
      void query.refetch();
    }
  }, [customQueries, platformQuery, userId]);

  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  const uploadAbortRef = useRef<Map<string, AbortController>>(new Map());
  const optimizeAbortRef = useRef<AbortController | null>(null);
  const previewUrlsRef = useRef<Set<string>>(new Set());
  const pollTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const callbacksRef = useRef({ onRequestLogin, onRefreshCredits, onGenerationSucceeded });
  callbacksRef.current = { onRequestLogin, onRefreshCredits, onGenerationSucceeded };

  const [tempFiles, setTempFiles] = useState<HomeTempFile[]>([]);
  const [allJobs, setAllJobs] = useState<HomeGenerationJob[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [optimizingPrompt, setOptimizingPrompt] = useState(false);
  const [optimizeError, setOptimizeError] = useState<string | null>(null);

  const jobs = useMemo(() => allJobs.filter((job) => job.mediaType !== 'video'), [allJobs]);
  const videoJobs = useMemo(() => allJobs.filter((job) => job.mediaType === 'video'), [allJobs]);

  const revokePreviewUrl = useCallback((url: string | undefined) => {
    if (!url || !url.startsWith('blob:')) return;
    if (previewUrlsRef.current.has(url)) {
      previewUrlsRef.current.delete(url);
      URL.revokeObjectURL(url);
    }
  }, []);

  // 切换账户或卸载时清理所有本地预览 URL、上传请求与轮询定时器。
  useEffect(() => {
    mountedRef.current = true;
    const aborts = uploadAbortRef.current;
    const previews = previewUrlsRef.current;
    const timers = pollTimersRef.current;
    return () => {
      mountedRef.current = false;
      for (const controller of aborts.values()) controller.abort();
      aborts.clear();
      optimizeAbortRef.current?.abort();
      optimizeAbortRef.current = null;
      for (const url of previews) URL.revokeObjectURL(url);
      previews.clear();
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // 账号变化时清空会话相关临时文件与任务列表。
  const prevUserIdRef = useRef(userId);
  useEffect(() => {
    if (prevUserIdRef.current === userId) return;
    prevUserIdRef.current = userId;
    for (const controller of uploadAbortRef.current.values()) controller.abort();
    uploadAbortRef.current.clear();
    optimizeAbortRef.current?.abort();
    optimizeAbortRef.current = null;
    for (const url of previewUrlsRef.current) URL.revokeObjectURL(url);
    previewUrlsRef.current.clear();
    for (const timer of pollTimersRef.current.values()) clearTimeout(timer);
    pollTimersRef.current.clear();
    setTempFiles([]);
    setAllJobs([]);
    setSubmitError(null);
    setOptimizingPrompt(false);
    setOptimizeError(null);
  }, [userId]);

  const uploadTempFiles = useCallback(async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    if (!readAuthSession()) {
      callbacksRef.current.onRequestLogin?.();
      return;
    }
    const expectedAuthGeneration = getAuthSessionGeneration();
    setSubmitError(null);

    await Promise.all(
      list.map(async (file) => {
        const localId = makeUniqueId('home_file', seqRef);
        const mimeType = file.type || 'application/octet-stream';
        const mediaType = inferMediaType(mimeType, file.name);
        const previewUrl =
          mediaType === 'image' && typeof URL.createObjectURL === 'function'
            ? URL.createObjectURL(file)
            : undefined;
        if (previewUrl) previewUrlsRef.current.add(previewUrl);

        const initialEntry: HomeTempFile = {
          localId,
          name: file.name,
          mimeType,
          mediaType,
          previewUrl,
          status: 'uploading',
          progress: 0,
        };
        setTempFiles((current) => [...current, initialEntry]);

        const controller = new AbortController();
        uploadAbortRef.current.set(localId, controller);

        try {
          const asset = await uploadSingleTempFile(file, controller.signal, (progress) => {
            if (
              !mountedRef.current ||
              controller.signal.aborted ||
              getAuthSessionGeneration() !== expectedAuthGeneration
            ) {
              return;
            }
            setTempFiles((current) =>
              current.map((item) => (item.localId === localId ? { ...item, progress } : item)),
            );
          });
          if (
            !mountedRef.current ||
            controller.signal.aborted ||
            getAuthSessionGeneration() !== expectedAuthGeneration
          ) {
            return;
          }
          setTempFiles((current) =>
            current.map((item) =>
              item.localId === localId
                ? { ...item, status: 'ready', progress: 100, asset, error: undefined }
                : item,
            ),
          );
        } catch (error) {
          if (!mountedRef.current || controller.signal.aborted) return;
          const message = error instanceof Error ? error.message : `${file.name} 上传失败`;
          setTempFiles((current) =>
            current.map((item) =>
              item.localId === localId ? { ...item, status: 'error', error: message } : item,
            ),
          );
        } finally {
          uploadAbortRef.current.delete(localId);
        }
      }),
    );
  }, []);

  const attachExistingAsset = useCallback((asset: Asset) => {
    setTempFiles((current) => {
      const version = asset.latestVersion ?? 1;
      if (
        current.some(
          (item) => item.asset?.id === asset.id && (item.asset?.latestVersion ?? 1) === version,
        )
      ) {
        return current;
      }
      return [
        ...current,
        {
          localId: makeUniqueId('home_ref', seqRef),
          name: asset.name,
          mimeType: asset.mimeType,
          mediaType: asset.mediaType,
          status: 'ready',
          progress: 100,
          asset,
        },
      ];
    });
  }, []);

  const removeTempFile = useCallback(
    (localId: string) => {
      const controller = uploadAbortRef.current.get(localId);
      if (controller) {
        controller.abort();
        uploadAbortRef.current.delete(localId);
      }
      setTempFiles((current) => {
        const target = current.find((item) => item.localId === localId);
        if (target?.previewUrl) revokePreviewUrl(target.previewUrl);
        return current.filter((item) => item.localId !== localId);
      });
    },
    [revokePreviewUrl],
  );

  const clearTempFiles = useCallback(() => {
    for (const controller of uploadAbortRef.current.values()) controller.abort();
    uploadAbortRef.current.clear();
    setTempFiles((current) => {
      for (const item of current) {
        if (item.previewUrl) revokePreviewUrl(item.previewUrl);
      }
      return [];
    });
  }, [revokePreviewUrl]);

  const schedulePoll = useCallback(
    (
      runId: string,
      prompt: string,
      authGeneration: number,
      mediaType: 'image' | 'video' = 'image',
    ) => {
      const existing = pollTimersRef.current.get(runId);
      if (existing) clearTimeout(existing);

      const timer = setTimeout(async () => {
        pollTimersRef.current.delete(runId);
        if (!mountedRef.current || getAuthSessionGeneration() !== authGeneration) return;
        try {
          const response = await apiFetch(
            `${API_BASE_URL}/v1/runs/${encodeURIComponent(runId)}`,
            {},
            { expectedAuthGeneration: authGeneration },
          );
          if (!response.ok) {
            if (response.status === 404) return;
            schedulePoll(runId, prompt, authGeneration, mediaType);
            return;
          }
          const payload = (await response.json().catch(() => ({}))) as { run?: ClientRunRecord };
          const run = payload.run;
          if (!run || !mountedRef.current || getAuthSessionGeneration() !== authGeneration) return;
          if (mediaType === 'video' && run.id !== runId) {
            schedulePoll(runId, prompt, authGeneration, mediaType);
            return;
          }

          const resultAsset =
            run.status === 'succeeded'
              ? buildResultAssetFromRun(run, prompt, mediaType)
              : undefined;
          setAllJobs((current) =>
            current.map((job) =>
              job.runId === runId
                ? {
                    ...job,
                    status: run.status,
                    progress: run.progress,
                    error: run.error,
                    ...(mediaType === 'video' ? homeVideoProgress(run, job.platformJobId) : {}),
                    ...(resultAsset ? { resultAsset } : {}),
                  }
                : job,
            ),
          );

          if (isTerminalStatus(run.status)) {
            if (run.status === 'succeeded') {
              callbacksRef.current.onRefreshCredits?.();
              callbacksRef.current.onGenerationSucceeded?.();
            }
            return;
          }
          schedulePoll(runId, prompt, authGeneration, mediaType);
        } catch {
          if (!mountedRef.current || getAuthSessionGeneration() !== authGeneration) return;
          schedulePoll(runId, prompt, authGeneration, mediaType);
        }
      }, RUN_POLL_INTERVAL_MS);

      pollTimersRef.current.set(runId, timer);
    },
    [],
  );

  const resolveWorkbenchProject = useCallback(
    async (
      _currentUserId: string,
      authGeneration: number,
    ): Promise<{ projectId: string; canvas: CanvasDocument }> => {
      const response = await apiFetch(
        `${API_BASE_URL}/v1/workbench/project`,
        { method: 'POST' },
        { expectedAuthGeneration: authGeneration },
      );
      const payload = (await response.json().catch(() => ({}))) as {
        projectId?: string;
        canvas?: CanvasDocument;
        error?: string;
      };
      if (!response.ok || !payload.projectId) {
        throw new Error(payload.error ?? `工作台执行容器获取失败（${response.status}）`);
      }
      return {
        projectId: payload.projectId,
        canvas: payload.canvas ?? { revision: 0, nodes: [], edges: [], groups: [] },
      };
    },
    [],
  );

  const generateImage = useCallback(
    async ({ prompt, styleLabel, aspectRatio, resolution, midjourney }: HomeGenerateImageInput) => {
      const session = readAuthSession();
      if (!session) {
        callbacksRef.current.onRequestLogin?.();
        return false;
      }
      if (submitting) return false;
      if (tempFiles.some((item) => item.status === 'uploading')) {
        setSubmitError('参考文件仍在上传中，请稍候');
        return false;
      }
      if (!selectedModel) {
        setSubmitError('请先选择一个可用的图片模型（或前往设置配置模型连接）');
        return false;
      }
      if (isMaintenanceModel(selectedModel)) {
        setSubmitError('该模型正在维护中，请切换其他模型');
        return false;
      }
      const finalPrompt = [prompt.trim(), styleLabel?.trim()].filter(Boolean).join('，');
      if (!finalPrompt) {
        setSubmitError('请输入画面提示词后再生成');
        return false;
      }

      const authGeneration = getAuthSessionGeneration();
      const readyAssets = tempFiles
        .filter(
          (item): item is HomeTempFile & { asset: Asset } =>
            item.status === 'ready' && Boolean(item.asset),
        )
        .map((item) => item.asset);

      setSubmitting(true);
      setSubmitError(null);

      try {
        const buildGraph = (baseCanvas: CanvasDocument) => {
          const maxY = baseCanvas.nodes.reduce((acc, node) => Math.max(acc, node.position.y), -260);
          const baseY = baseCanvas.nodes.length === 0 ? 80 : maxY + 340;
          const targetNodeId = makeUniqueId('home_img', seqRef);

          const sourceNodes = readyAssets.map((asset, index) => ({
            id: makeUniqueId('home_src', seqRef),
            type: asset.mediaType,
            position: { x: 80, y: baseY + index * 220 },
            data: {
              label: asset.name.slice(0, 60) || '参考素材',
              mediaType: asset.mediaType,
              mode: 'source' as const,
              assetId: asset.id,
              assetVersion: asset.latestVersion ?? 1,
              mimeType: asset.mimeType,
              enabled: true,
            },
          }));

          const isMj = isMidjourneyModel(selectedModel.id);
          const rawParams: Record<string, unknown> = {
            prompt: finalPrompt,
            ...(aspectRatio ? { aspectRatio } : {}),
            ...(!isMj && resolution ? { resolution } : {}),
            ...(isMj && midjourney && Object.keys(midjourney).length > 0 ? { midjourney } : {}),
          };
          const parameters = normalizeImageOutputParameters(rawParams, selectedModel.id);

          const generateNode = {
            id: targetNodeId,
            type: 'image' as const,
            position: { x: readyAssets.length > 0 ? 440 : 80, y: baseY },
            data: {
              label: finalPrompt.slice(0, 24) || '工作台出图',
              mediaType: 'image' as const,
              mode: 'generate' as const,
              modelAlias: selectedModel.id,
              ...(selectedModel.credentialId ? { credentialId: selectedModel.credentialId } : {}),
              prompt: finalPrompt,
              parameters,
              enabled: true,
            },
          };

          const newEdges = sourceNodes.map((sourceNode, index) => {
            const asset = readyAssets[index]!;
            return {
              id: makeUniqueId('home_edge', seqRef),
              sourceNodeId: sourceNode.id,
              targetNodeId,
              sourceHandle: `output:${asset.mediaType}`,
              targetHandle: asset.mediaType === 'image' ? 'input:referenceImage' : 'input:content',
              order: index,
            };
          });

          const nextCanvas: CanvasDocument = {
            revision: baseCanvas.revision,
            nodes: [...baseCanvas.nodes, ...sourceNodes, generateNode],
            edges: [...baseCanvas.edges, ...newEdges],
            groups: baseCanvas.groups ?? [],
          };
          return { targetNodeId, parameters, nextCanvas };
        };

        const patchCanvas = async (projectId: string, canvasDoc: CanvasDocument) => {
          return apiFetch(
            `${API_BASE_URL}/v1/projects/${encodeURIComponent(projectId)}/canvas`,
            {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(canvasDoc),
            },
            { expectedAuthGeneration: authGeneration },
          );
        };

        const resolved = await resolveWorkbenchProject(session.user.id, authGeneration);
        let graph = buildGraph(resolved.canvas);
        let patchResponse = await patchCanvas(resolved.projectId, graph.nextCanvas);

        if (patchResponse.status === 409) {
          const retryGet = await apiFetch(
            `${API_BASE_URL}/v1/projects/${encodeURIComponent(resolved.projectId)}/canvas`,
            {},
            { expectedAuthGeneration: authGeneration },
          );
          const retryPayload = (await retryGet.json().catch(() => ({}))) as {
            canvas?: CanvasDocument;
          };
          if (!retryGet.ok || !retryPayload.canvas) {
            throw new Error('工作台画布版本冲突，请重试');
          }
          graph = buildGraph(retryPayload.canvas);
          patchResponse = await patchCanvas(resolved.projectId, graph.nextCanvas);
        }

        const patchResult = (await patchResponse.json().catch(() => ({}))) as {
          canvas?: CanvasDocument;
          error?: string;
        };
        if (!patchResponse.ok || !patchResult.canvas) {
          throw new Error(patchResult.error ?? '保存工作台生成节点失败');
        }

        const savedRevision = patchResult.canvas.revision;
        const runResponse = await submitGenerationRequest(API_BASE_URL, {
          path: `/v1/nodes/${encodeURIComponent(graph.targetNodeId)}/runs`,
          body: {
            projectId: resolved.projectId,
            canvasRevision: savedRevision,
            modelAlias: selectedModel.id,
            ...(selectedModel.credentialId ? { credentialId: selectedModel.credentialId } : {}),
            idempotencyKey: `home:${graph.targetNodeId}`,
            parameters: graph.parameters,
          },
        });
        const runResult = (await runResponse.json().catch(() => ({}))) as {
          run?: RunRecord;
          error?: string;
        };
        if (!runResponse.ok || !runResult.run) {
          throw new Error(runResult.error ?? `提交生成失败（${runResponse.status}）`);
        }

        const run = runResult.run;
        const resultAsset =
          run.status === 'succeeded' ? buildResultAssetFromRun(run, finalPrompt) : undefined;
        const nextJob: HomeGenerationJob = {
          runId: run.id,
          projectId: resolved.projectId,
          nodeId: graph.targetNodeId,
          modelName: selectedModel.name,
          modelAlias: selectedModel.id,
          prompt: finalPrompt,
          aspectRatio,
          resolution,
          status: run.status,
          progress: run.progress,
          error: run.error,
          resultAsset,
          createdAt: run.createdAt ?? new Date().toISOString(),
        };

        if (mountedRef.current && getAuthSessionGeneration() === authGeneration) {
          setAllJobs((current) => [{ ...nextJob, mediaType: 'image' }, ...current]);
          if (isTerminalStatus(run.status)) {
            if (run.status === 'succeeded') {
              callbacksRef.current.onRefreshCredits?.();
              callbacksRef.current.onGenerationSucceeded?.();
            }
          } else {
            schedulePoll(run.id, finalPrompt, authGeneration, 'image');
          }
        }
        return true;
      } catch (error) {
        if (mountedRef.current && getAuthSessionGeneration() === authGeneration) {
          setSubmitError(error instanceof Error ? error.message : '提交生成失败，请稍后重试');
        }
        return false;
      } finally {
        if (mountedRef.current) setSubmitting(false);
      }
    },
    [resolveWorkbenchProject, schedulePoll, selectedModel, submitting, tempFiles],
  );

  const generateVideo = useCallback(
    async ({
      prompt,
      aspectRatio,
      resolution,
      duration,
      referenceMode = 'omni',
    }: HomeGenerateVideoInput) => {
      const session = readAuthSession();
      if (!session) {
        callbacksRef.current.onRequestLogin?.();
        return false;
      }
      if (submitting) return false;
      if (tempFiles.some((item) => item.status === 'uploading')) {
        setSubmitError('参考文件仍在上传中，请稍候');
        return false;
      }
      if (!selectedVideoModel) {
        setSubmitError('请先选择一个可用的视频模型（或前往设置配置模型连接）');
        return false;
      }
      if (isMaintenanceModel(selectedVideoModel)) {
        setSubmitError('该模型正在维护中，请切换其他模型');
        return false;
      }
      const trimmedPrompt = prompt.trim();
      const readyAssets = tempFiles
        .filter(
          (item): item is HomeTempFile & { asset: Asset } =>
            item.status === 'ready' && Boolean(item.asset),
        )
        .map((item) => item.asset);
      if (!trimmedPrompt && readyAssets.length === 0) {
        setSubmitError('请输入运镜描述或上传参考素材后再生成视频');
        return false;
      }

      const authGeneration = getAuthSessionGeneration();
      setSubmitting(true);
      setSubmitError(null);

      try {
        const buildGraph = (baseCanvas: CanvasDocument) => {
          const maxY = baseCanvas.nodes.reduce((acc, node) => Math.max(acc, node.position.y), -260);
          const baseY = baseCanvas.nodes.length === 0 ? 80 : maxY + 340;
          const targetNodeId = makeUniqueId('home_vid', seqRef);

          const sourceNodes = readyAssets.map((asset, index) => ({
            id: makeUniqueId('home_src', seqRef),
            type: asset.mediaType,
            position: { x: 80, y: baseY + index * 220 },
            data: {
              label: asset.name.slice(0, 60) || '参考素材',
              mediaType: asset.mediaType,
              mode: 'source' as const,
              assetId: asset.id,
              assetVersion: asset.latestVersion ?? 1,
              mimeType: asset.mimeType,
              enabled: true,
            },
          }));

          let firstFrameAssigned = false;
          const newEdges = sourceNodes.map((sourceNode, index) => {
            const asset = readyAssets[index]!;
            let targetHandle = 'input:content';
            if (asset.mediaType === 'image') {
              if (referenceMode === 'firstFrame' && !firstFrameAssigned) {
                targetHandle = 'input:firstFrame';
                firstFrameAssigned = true;
              } else {
                targetHandle = 'input:referenceImage';
              }
            } else if (asset.mediaType === 'audio') {
              targetHandle = 'input:audioTrack';
            } else if (asset.mediaType === 'text') {
              targetHandle = 'input:prompt';
            }
            return {
              id: makeUniqueId('home_edge', seqRef),
              sourceNodeId: sourceNode.id,
              targetNodeId,
              sourceHandle: `output:${asset.mediaType}`,
              targetHandle,
              order: index,
            };
          });

          const videoMode =
            readyAssets.length === 0
              ? ('text_to_video' as const)
              : newEdges.length === 1 && newEdges[0]?.targetHandle === 'input:firstFrame'
                ? ('first_frame' as const)
                : ('omni_reference' as const);

          const parameters: Record<string, unknown> = {
            ...(trimmedPrompt ? { prompt: trimmedPrompt } : {}),
            ...(aspectRatio ? { aspectRatio } : {}),
            ...(resolution ? { resolution } : {}),
            ...(typeof duration === 'number' && Number.isFinite(duration) ? { duration } : {}),
          };

          const generateNode = {
            id: targetNodeId,
            type: 'video' as const,
            position: { x: readyAssets.length > 0 ? 440 : 80, y: baseY },
            data: {
              label: trimmedPrompt.slice(0, 24) || '短漫剧视频',
              mediaType: 'video' as const,
              mode: 'generate' as const,
              videoMode,
              modelAlias: selectedVideoModel.id,
              ...(selectedVideoModel.credentialId
                ? { credentialId: selectedVideoModel.credentialId }
                : {}),
              ...(trimmedPrompt ? { prompt: trimmedPrompt } : {}),
              parameters,
              enabled: true,
            },
          };

          const nextCanvas: CanvasDocument = {
            revision: baseCanvas.revision,
            nodes: [...baseCanvas.nodes, ...sourceNodes, generateNode],
            edges: [...baseCanvas.edges, ...newEdges],
            groups: baseCanvas.groups ?? [],
          };
          return { targetNodeId, parameters, nextCanvas };
        };

        const patchCanvas = async (projectId: string, canvasDoc: CanvasDocument) => {
          return apiFetch(
            `${API_BASE_URL}/v1/projects/${encodeURIComponent(projectId)}/canvas`,
            {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(canvasDoc),
            },
            { expectedAuthGeneration: authGeneration },
          );
        };

        const resolved = await resolveWorkbenchProject(session.user.id, authGeneration);
        let graph = buildGraph(resolved.canvas);
        let patchResponse = await patchCanvas(resolved.projectId, graph.nextCanvas);

        if (patchResponse.status === 409) {
          const retryGet = await apiFetch(
            `${API_BASE_URL}/v1/projects/${encodeURIComponent(resolved.projectId)}/canvas`,
            {},
            { expectedAuthGeneration: authGeneration },
          );
          const retryPayload = (await retryGet.json().catch(() => ({}))) as {
            canvas?: CanvasDocument;
          };
          if (!retryGet.ok || !retryPayload.canvas) {
            throw new Error('工作台画布版本冲突，请重试');
          }
          graph = buildGraph(retryPayload.canvas);
          patchResponse = await patchCanvas(resolved.projectId, graph.nextCanvas);
        }

        const patchResult = (await patchResponse.json().catch(() => ({}))) as {
          canvas?: CanvasDocument;
          error?: string;
        };
        if (!patchResponse.ok || !patchResult.canvas) {
          throw new Error(patchResult.error ?? '保存短漫剧视频节点失败');
        }

        const savedRevision = patchResult.canvas.revision;
        const runResponse = await submitGenerationRequest(API_BASE_URL, {
          path: `/v1/nodes/${encodeURIComponent(graph.targetNodeId)}/runs`,
          body: {
            projectId: resolved.projectId,
            canvasRevision: savedRevision,
            modelAlias: selectedVideoModel.id,
            ...(selectedVideoModel.credentialId
              ? { credentialId: selectedVideoModel.credentialId }
              : {}),
            idempotencyKey: `home:${graph.targetNodeId}`,
            parameters: graph.parameters,
          },
        });
        const runResult = (await runResponse.json().catch(() => ({}))) as {
          run?: ClientRunRecord;
          error?: string;
        };
        if (!runResponse.ok || !runResult.run) {
          throw new Error(runResult.error ?? `提交视频生成失败（${runResponse.status}）`);
        }

        const run = runResult.run;
        const resultAsset =
          run.status === 'succeeded'
            ? buildResultAssetFromRun(run, trimmedPrompt, 'video')
            : undefined;
        const nextJob: HomeGenerationJob = {
          runId: run.id,
          projectId: resolved.projectId,
          nodeId: graph.targetNodeId,
          mediaType: 'video',
          modelName: selectedVideoModel.name,
          modelAlias: selectedVideoModel.id,
          prompt: trimmedPrompt || '参考素材生成视频',
          aspectRatio,
          resolution,
          duration,
          status: run.status,
          progress: run.progress,
          ...homeVideoProgress(run),
          error: run.error,
          resultAsset,
          createdAt: run.createdAt ?? new Date().toISOString(),
        };

        if (mountedRef.current && getAuthSessionGeneration() === authGeneration) {
          setAllJobs((current) => [nextJob, ...current]);
          if (isTerminalStatus(run.status)) {
            if (run.status === 'succeeded') {
              callbacksRef.current.onRefreshCredits?.();
              callbacksRef.current.onGenerationSucceeded?.();
            }
          } else {
            schedulePoll(run.id, trimmedPrompt, authGeneration, 'video');
          }
        }
        return true;
      } catch (error) {
        if (mountedRef.current && getAuthSessionGeneration() === authGeneration) {
          setSubmitError(error instanceof Error ? error.message : '提交视频生成失败，请稍后重试');
        }
        return false;
      } finally {
        if (mountedRef.current) setSubmitting(false);
      }
    },
    [resolveWorkbenchProject, schedulePoll, selectedVideoModel, submitting, tempFiles],
  );

  const optimizePromptWithSkill = useCallback(
    async ({
      prompt,
      skillId,
      guidance,
      mediaType = 'image',
    }: HomeOptimizePromptInput): Promise<HomeOptimizePromptResult> => {
      const session = readAuthSession();
      if (!session) {
        callbacksRef.current.onRequestLogin?.();
        return { ok: false, error: '请先登录后再使用 Skill 优化提示词' };
      }
      const trimmed = prompt.trim();
      if (!trimmed) {
        const message = '请先输入画面想法或角色关键词（如：校园男子），再点击优化提示词';
        setOptimizeError(message);
        return { ok: false, error: message };
      }
      const skill = getPromptSkill(skillId);
      if (!skill || skill.kind === 'text') {
        const message = '当前 Skill 暂不支持提示词优化';
        setOptimizeError(message);
        return { ok: false, error: message };
      }

      optimizeAbortRef.current?.abort();
      const controller = new AbortController();
      optimizeAbortRef.current = controller;
      const authGeneration = getAuthSessionGeneration();
      setOptimizingPrompt(true);
      setOptimizeError(null);

      try {
        const { projectId } = await resolveWorkbenchProject(session.user.id, authGeneration);
        controller.signal.throwIfAborted();
        const promptDocument: PromptDocument = {
          version: 1,
          blocks: [{ type: 'text', text: trimmed }],
        };
        const request: PromptOptimizationRequest = {
          projectId,
          nodeId: 'home-composer',
          skillId: skill.id,
          skillVersion: skill.version,
          ...(guidance?.trim() ? { guidance: guidance.trim().slice(0, 4_000) } : {}),
          mediaType,
          promptDocument,
          idempotencyKey: makeUniqueId('home_opt', seqRef),
          ...(selectedTextModel
            ? {
                modelAlias: selectedTextModel.id,
                ...(selectedTextModel.credentialId
                  ? { credentialId: selectedTextModel.credentialId }
                  : {}),
              }
            : {}),
        };

        let result = await submitPromptOptimization(request, API_BASE_URL, {
          signal: controller.signal,
        });
        const resolvedModel = {
          modelAlias: result.modelAlias,
          credentialId: request.credentialId,
        };

        for (let attempt = 0; attempt < OPTIMIZE_MAX_POLLS; attempt += 1) {
          if (result.status !== 'queued' && result.status !== 'running') break;
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, OPTIMIZE_POLL_INTERVAL_MS);
            const onAbort = () => {
              clearTimeout(timer);
              reject(controller.signal.reason);
            };
            controller.signal.addEventListener('abort', onAbort, { once: true });
          });
          if (!mountedRef.current || controller.signal.aborted) {
            return { ok: false, error: '已取消优化' };
          }
          if (getAuthSessionGeneration() !== authGeneration) {
            return { ok: false, error: '登录状态已变更，请重试' };
          }
          result = await fetchPromptOptimization(
            { request, runId: result.runId, model: resolvedModel },
            API_BASE_URL,
            { signal: controller.signal },
          );
        }

        if (result.status === 'succeeded' && result.promptDocument) {
          const rewritten = renderPromptDocument(result.promptDocument).trim();
          if (!rewritten) {
            const message = '文本模型返回了空提示词，请重试';
            setOptimizeError(message);
            return { ok: false, error: message };
          }
          return { ok: true, prompt: rewritten, modelAlias: result.modelAlias };
        }

        const message =
          result.status === 'queued' || result.status === 'running'
            ? '提示词优化超时，请稍后重试或切换文本模型'
            : result.error?.trim() || '提示词优化失败，请检查文本模型配置';
        setOptimizeError(message);
        return { ok: false, error: message };
      } catch (error) {
        if (controller.signal.aborted) {
          return { ok: false, error: '已取消优化' };
        }
        const message =
          error instanceof Error ? error.message : '提示词优化失败，请检查文本模型配置';
        if (mountedRef.current) setOptimizeError(message);
        return { ok: false, error: message };
      } finally {
        if (optimizeAbortRef.current === controller) {
          optimizeAbortRef.current = null;
        }
        if (mountedRef.current) setOptimizingPrompt(false);
      }
    },
    [resolveWorkbenchProject, selectedTextModel],
  );

  const cancelJob = useCallback(async (runId: string) => {
    const authGeneration = getAuthSessionGeneration();
    try {
      const response = await apiFetch(
        `${API_BASE_URL}/v1/runs/${encodeURIComponent(runId)}/cancel`,
        { method: 'POST' },
        { expectedAuthGeneration: authGeneration },
      );
      if (!response.ok) return;
      const payload = (await response.json().catch(() => ({}))) as { run?: RunRecord };
      const timer = pollTimersRef.current.get(runId);
      if (timer) {
        clearTimeout(timer);
        pollTimersRef.current.delete(runId);
      }
      setAllJobs((current) =>
        current.map((job) =>
          job.runId === runId
            ? {
                ...job,
                status: payload.run?.status ?? 'cancelled',
                progress: payload.run?.progress ?? job.progress,
              }
            : job,
        ),
      );
    } catch {
      // 取消失败不清除已有状态。
    }
  }, []);

  const removeJob = useCallback((runId: string) => {
    const timer = pollTimersRef.current.get(runId);
    if (timer) {
      clearTimeout(timer);
      pollTimersRef.current.delete(runId);
    }
    setAllJobs((current) => current.filter((job) => job.runId !== runId));
  }, []);

  return {
    models,
    videoModels,
    textModels,
    modelsLoading,
    modelsError,
    selectedModelKey,
    selectedModel,
    setSelectedModelKey,
    selectedVideoModelKey,
    selectedVideoModel,
    setSelectedVideoModelKey,
    selectedTextModelKey,
    selectedTextModel,
    setSelectedTextModelKey,
    refreshModels,
    tempFiles,
    uploadTempFiles,
    attachExistingAsset,
    removeTempFile,
    clearTempFiles,
    jobs,
    videoJobs,
    submitting,
    submitError,
    clearSubmitError: () => setSubmitError(null),
    optimizingPrompt,
    optimizeError,
    clearOptimizeError: () => setOptimizeError(null),
    optimizePromptWithSkill,
    generateImage,
    generateVideo,
    cancelJob,
    removeJob,
  };
}
