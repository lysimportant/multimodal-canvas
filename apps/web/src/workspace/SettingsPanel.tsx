import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Select, Table, Tabs, Typography } from 'antd';
import {
  AudioLines,
  ExternalLink,
  FileText,
  ImageIcon,
  LoaderCircle,
  RefreshCw,
  Video,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { Button, Dialog, DialogContent, DialogTitle, Input } from '@multimodal-canvas/ui';
import type { MediaType, ModelSelection } from '@multimodal-canvas/domain';
import { GENERATION_COUNT_MAX, isValidGenerationCount } from '@multimodal-canvas/domain';

import {
  apiFetch,
  getAuthSessionGeneration,
  startNewApiLogin,
  readStoredAuthSession,
} from '../auth-client';
import {
  useModelCatalogQuery,
  fetchCustomGroupModels,
  fetchGlobalStoreConfiguration,
  saveGlobalStoreConfiguration,
  modelCatalogQueryKey,
} from '../query/models';
import { synchronizeNewApiAccount, useNewApiAccountQuery } from '../query/account-sync';
import {
  useWorkspacePreferences,
  useCustomApiGroupsStore,
  getCustomApiVisibleForUsers,
  setCustomApiVisibleForUsers,
} from '../state/workspace-preferences';
import { isImeKeyboardEvent } from '../ime';
import { GenerationConcurrencySettings } from './GenerationConcurrencySettings';
import { getDiskVideoCacheStats } from './video-disk-cache';
import { clearVideoCache } from './video-replay';
import { formatAssetFileSize } from './asset-file-size';
import {
  appearanceBackgroundOptions,
  appearanceEdgeEffectOptions,
  appearanceEdgePathOptions,
  appearanceThemeOptions,
  ThemeExposureControl,
} from './AppearancePicker';
import { CanvasBackgroundImageControl } from './CanvasBackgroundImage';
import {
  API_BASE_URL,
  mediaLabels,
  type AiSettings,
  type ModelDefaults,
  type ModelEntry,
} from './contracts';
import './settings-automation.css';
import './settings-panel.css';

const DEFAULT_PROVIDER_TIMEOUT_MS = 900_000;
const MIN_PROVIDER_TIMEOUT_MS = 1_000;
const MAX_PROVIDER_TIMEOUT_MS = 2_147_483_647;
const mediaOrder: MediaType[] = ['text', 'image', 'audio', 'video'];

type SettingsCategory =
  'overview' | 'defaults' | 'generation' | 'appearance' | 'video-cache' | 'custom-api';
const settingsCategories: Array<{ id: SettingsCategory; label: string }> = [
  { id: 'overview', label: 'New API 账号' },
  { id: 'defaults', label: '节点默认' },
  { id: 'generation', label: '生成并发' },
  { id: 'appearance', label: '画布外观' },
  { id: 'video-cache', label: '视频缓存' },
  { id: 'custom-api', label: '自定义 API' },
];

function VideoCacheSettings() {
  const [state, setState] = useState<'idle' | 'confirm' | 'busy' | 'success' | 'error'>('idle');
  const { data, refetch, isPending } = useQuery({
    queryKey: ['local-video-cache'],
    queryFn: async () => (await getDiskVideoCacheStats()) ?? null,
    gcTime: 0,
    retry: false,
    networkMode: 'always',
  });
  const clear = async () => {
    setState('busy');
    const ok = await clearVideoCache().catch(() => false);
    await refetch();
    setState(ok ? 'success' : 'error');
  };
  const size = (bytes: number) => (bytes ? formatAssetFileSize(bytes) : '0 B');
  const status = {
    idle: data ? '' : '当前浏览器无法读取缓存用量。',
    busy: '正在清理…',
    confirm: '确定清理此浏览器的视频缓存？画布和云端原件会保留，下次播放可能需要重新下载。',
    success: '已清理本机视频缓存。',
    error: '清理未完成，请稍后重试。',
  };
  return (
    <section className="settings-section video-cache-settings" aria-labelledby="video-cache-title">
      <div className="settings-section-heading">
        <h2 id="video-cache-title">本机视频缓存</h2>
        <p className="settings-status">
          完整原画保存在此浏览器，重播和下载时可复用。空间不足时优先清理最久未使用的视频。
        </p>
      </div>
      {data && (
        <div className="video-cache-usage">
          <div>
            已使用 {size(data.bytes)} · 当前上限 {size(data.limit)}
          </div>
          <progress
            aria-label="视频缓存占用"
            value={Math.min(data.bytes, data.limit)}
            max={data.limit || 1}
          />
          <p className="settings-status">
            上限随浏览器可用空间调整。退出登录或切换账号会清理缓存。
          </p>
        </div>
      )}
      <div role="status" className="settings-status">
        {isPending ? '正在读取缓存用量…' : status[state]}
      </div>
      <div className="settings-actions">
        {state === 'confirm' ? (
          <>
            <Button type="button" variant="secondary" onClick={() => setState('idle')}>
              取消
            </Button>
            <Button type="button" onClick={() => void clear()}>
              确认清理
            </Button>
          </>
        ) : (
          <Button
            type="button"
            variant="secondary"
            disabled={state === 'busy' || isPending}
            onClick={() => setState('confirm')}
          >
            {state === 'busy' ? '正在清理…' : '清理视频缓存'}
          </Button>
        )}
      </div>
    </section>
  );
}

/** 将服务端默认值转换成完整模型身份；旧字符串没有分组身份时保持失效提示。 */
function readSelection(value: string | ModelSelection | undefined): ModelSelection | undefined {
  return typeof value === 'string' ? { modelAlias: value } : value;
}

/** 用模型与分组凭据组成稳定选择值，防止同名模型被合并。 */
function modelOptionValue(model: ModelEntry): string {
  return JSON.stringify([model.credentialId ?? '', model.id]);
}

/** 解析模型选择值；格式损坏时返回 undefined，不回退到其他分组。 */
function parseModelOption(value: string): ModelSelection | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.length !== 2) return undefined;
    const [credentialId, modelAlias] = parsed;
    if (typeof modelAlias !== 'string' || !modelAlias) return undefined;
    return {
      modelAlias,
      ...(typeof credentialId === 'string' && credentialId ? { credentialId } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * 自定义 API 配置面板 — 四个节点类型各一行，固定对应文字/图片/音频/视频节点。
 * 每行独立填写 Base URL 和 API Key，拉取的模型只注入到对应媒体类型的节点选择器。
 */
function CustomApiSection() {
  const config = useCustomApiGroupsStore((s) => s.config);
  const updateGroup = useCustomApiGroupsStore((s) => s.updateGroup);
  const queryClient = useQueryClient();
  const globalStoreQuery = useQuery({
    queryKey: ['globalstore-configuration', readStoredAuthSession()?.user.id],
    queryFn: ({ signal }) => fetchGlobalStoreConfiguration(signal),
    retry: false,
  });
  const [globalStoreBaseUrl, setGlobalStoreBaseUrl] = useState('');
  const [globalStoreApiKey, setGlobalStoreApiKey] = useState('');
  const [globalStoreModelId, setGlobalStoreModelId] = useState('');
  const [globalStoreModelMediaType, setGlobalStoreModelMediaType] = useState<'image' | 'video'>(
    'image',
  );
  const [globalStoreBusy, setGlobalStoreBusy] = useState(false);
  const [globalStoreStatus, setGlobalStoreStatus] = useState<{
    error: boolean;
    message: string;
  } | null>(null);
  useEffect(() => {
    if (globalStoreQuery.data?.baseUrl) setGlobalStoreBaseUrl(globalStoreQuery.data.baseUrl);
  }, [globalStoreQuery.data?.baseUrl]);

  type MediaType = 'text' | 'image' | 'audio' | 'video';
  const rows: {
    mediaType: MediaType;
    label: string;
    icon: typeof import('lucide-react').FileText;
  }[] = [
    { mediaType: 'text', label: '文字节点', icon: FileText },
    { mediaType: 'image', label: '图片节点', icon: ImageIcon },
    { mediaType: 'audio', label: '音频节点', icon: AudioLines },
    { mediaType: 'video', label: '视频节点', icon: Video },
  ];

  const [testResults, setTestResults] = useState<
    Record<string, { status: 'ok' | 'err'; message: string }>
  >({});
  const [testingKeys, setTestingKeys] = useState<Set<string>>(new Set());

  const testEntry = async (mediaType: MediaType) => {
    const entry = config[mediaType];
    if (!entry.baseUrl.trim() || !entry.apiKey.trim()) return;
    setTestingKeys((prev) => new Set([...prev, mediaType]));
    try {
      const { fetchCustomGroupModels } = await import('../query/models');
      const models = await fetchCustomGroupModels({
        mediaType,
        baseUrl: entry.baseUrl,
        apiKey: entry.apiKey,
      });
      setTestResults((prev) => ({
        ...prev,
        [mediaType]: { status: 'ok', message: `加载成功，共 ${models.length} 个模型` },
      }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [mediaType]: {
          status: 'err',
          message: err instanceof Error ? err.message : '连接失败',
        },
      }));
    } finally {
      setTestingKeys((prev) => {
        const next = new Set(prev);
        next.delete(mediaType);
        return next;
      });
    }
  };

  const [allowForUsers, setAllowForUsers] = useState(() => getCustomApiVisibleForUsers());

  const handleAllowForUsersChange = (value: string) => {
    const allow = value === 'on';
    setAllowForUsers(allow);
    setCustomApiVisibleForUsers(allow);
  };

  const addConfiguredGlobalStoreModel = async () => {
    const id = globalStoreModelId.trim();
    if (
      !id ||
      !globalStoreBaseUrl.trim() ||
      !globalStoreApiKey.trim() ||
      globalStoreBusy ||
      !globalStoreQuery.isSuccess
    )
      return;
    setGlobalStoreBusy(true);
    setGlobalStoreStatus(null);
    try {
      const models = (globalStoreQuery.data?.models ?? []).flatMap((model) =>
        model.mediaTypes.flatMap((mediaType) =>
          mediaType === 'image' || mediaType === 'video' ? [{ id: model.id, mediaType }] : [],
        ),
      );
      if (!models.some((model) => model.id === id && model.mediaType === globalStoreModelMediaType))
        models.push({ id, mediaType: globalStoreModelMediaType });
      const result = await saveGlobalStoreConfiguration({
        baseUrl: globalStoreBaseUrl.trim(),
        apiKey: globalStoreApiKey,
        models,
      });
      setGlobalStoreApiKey('');
      setGlobalStoreModelId('');
      queryClient.setQueryData(
        ['globalstore-configuration', readStoredAuthSession()?.user.id],
        result,
      );
      await queryClient.invalidateQueries({ queryKey: modelCatalogQueryKey });
      setGlobalStoreStatus({
        error: false,
        message: `已保存，${globalStoreModelMediaType === 'video' ? '视频' : '图片'}模型已加入画布目录`,
      });
    } catch (error) {
      setGlobalStoreStatus({
        error: true,
        message: error instanceof Error ? error.message : '保存失败',
      });
    } finally {
      setGlobalStoreBusy(false);
    }
  };

  return (
    <section className="settings-section" aria-labelledby="custom-api-title">
      <div className="settings-section-heading">
        <h2 id="custom-api-title">自定义 API</h2>
        <p className="settings-status">
          为每种节点配置独立的 OpenAI 兼容 API。启用后模型自动出现在对应节点的选择器里。
        </p>
      </div>
      <div className="settings-custom-api-group">
        <div className="settings-custom-api-group-header">
          <span className="settings-custom-api-media-label">普通用户可见性</span>
          <label className="settings-field settings-custom-api-toggle-field">
            <span>允许普通用户查看此设置</span>
            <Select
              aria-label="允许普通用户查看自定义 API 设置"
              value={allowForUsers ? 'on' : 'off'}
              onChange={handleAllowForUsersChange}
              options={[
                { value: 'on', label: '允许' },
                { value: 'off', label: '仅管理员' },
              ]}
              virtual={false}
              styles={{ popup: { root: { pointerEvents: 'auto' } } }}
            />
          </label>
        </div>
        <p className="settings-status">
          开启后，普通用户也能在设置页面看到并填写自定义 API，拉取的模型只在他们自己的浏览器里生效。
        </p>
      </div>
      <div className="settings-custom-api-grid">
        {rows.map(({ mediaType, label, icon: Icon }) => {
          const entry = config[mediaType];
          const isTesting = testingKeys.has(mediaType);
          const canTest = entry.baseUrl.trim() !== '' && entry.apiKey.trim() !== '';
          const result = testResults[mediaType];
          return (
            <div key={mediaType} className="settings-custom-api-group">
              <div className="settings-custom-api-group-header">
                <span className="settings-custom-api-media-label">
                  <Icon size={15} aria-hidden="true" />
                  {label}
                </span>
                <label className="settings-field settings-custom-api-toggle-field">
                  <span>启用</span>
                  <Select
                    aria-label={`启用 ${label} 自定义 API`}
                    value={entry.enabled ? 'on' : 'off'}
                    onChange={(value) => updateGroup(mediaType, { enabled: value === 'on' })}
                    options={[
                      { value: 'on', label: '启用' },
                      { value: 'off', label: '停用' },
                    ]}
                    virtual={false}
                    styles={{ popup: { root: { pointerEvents: 'auto' } } }}
                  />
                </label>
              </div>
              <label className="settings-field">
                <span>API Base URL</span>
                <Input
                  aria-label={`${label} API Base URL`}
                  value={entry.baseUrl}
                  onChange={(e) => updateGroup(mediaType, { baseUrl: e.target.value })}
                  placeholder="https://api.example.com"
                />
              </label>
              <label className="settings-field">
                <span>API Key</span>
                <Input
                  aria-label={`${label} API Key`}
                  type="password"
                  value={entry.apiKey}
                  onChange={(e) => updateGroup(mediaType, { apiKey: e.target.value })}
                  placeholder="sk-..."
                />
              </label>
              <div className="settings-custom-api-group-footer">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={isTesting || !canTest}
                  onClick={() => void testEntry(mediaType)}
                >
                  {isTesting ? (
                    <>
                      <LoaderCircle className="spin" size={15} />
                      正在测试连通性
                    </>
                  ) : (
                    '测试连通性'
                  )}
                </Button>
                {result && (
                  <span
                    className={result.status === 'ok' ? 'settings-status' : 'settings-field-error'}
                  >
                    {result.message}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <section
        className="settings-custom-api-group"
        aria-labelledby="globalstore-model-center-title"
      >
        <div className="settings-section-heading">
          <h3 id="globalstore-model-center-title">GlobalStore Model Center</h3>
          <p className="settings-status">
            Model Center 没有标准 <code>/v1/models</code> 目录接口，请手工登记文档中的精确模型 ID
            和媒体类型；密钥提交后由服务端保存，不写入浏览器存储。
          </p>
        </div>
        <label className="settings-field">
          <span>GlobalStore Model Center API Base URL</span>
          <Input
            aria-label="GlobalStore Model Center API Base URL"
            value={globalStoreBaseUrl}
            onChange={(event) => setGlobalStoreBaseUrl(event.target.value)}
            placeholder="https://saas.globalstore.ai/kyyReactApiServer/v2/model-center"
          />
        </label>
        <label className="settings-field">
          <span>GlobalStore Model Center API Key</span>
          <Input
            aria-label="GlobalStore Model Center API Key"
            type="password"
            value={globalStoreApiKey}
            onChange={(event) => setGlobalStoreApiKey(event.target.value)}
            placeholder="Bearer token"
          />
        </label>
        <div className="settings-custom-api-group-header">
          <span className="settings-custom-api-media-label">登记模型</span>
        </div>
        <div className="settings-custom-api-grid">
          <label className="settings-field">
            <span>模型 ID</span>
            <Input
              aria-label="GlobalStore 模型 ID"
              value={globalStoreModelId}
              onChange={(event) => setGlobalStoreModelId(event.target.value)}
              placeholder="例如 seedream-5.0"
              onKeyDown={(event) => {
                if (event.key === 'Enter') void addConfiguredGlobalStoreModel();
              }}
            />
          </label>
          <label className="settings-field">
            <span>媒体类型</span>
            <Select
              aria-label="GlobalStore 模型媒体类型"
              value={globalStoreModelMediaType}
              onChange={(value: 'image' | 'video') => setGlobalStoreModelMediaType(value)}
              options={[
                { value: 'image', label: '图片' },
                { value: 'video', label: '视频' },
              ]}
              virtual={false}
            />
          </label>
        </div>
        <Button
          type="button"
          variant="secondary"
          disabled={
            globalStoreBusy ||
            !globalStoreQuery.isSuccess ||
            !globalStoreModelId.trim() ||
            !globalStoreApiKey.trim() ||
            !globalStoreBaseUrl.trim()
          }
          onClick={() => void addConfiguredGlobalStoreModel()}
        >
          {globalStoreBusy ? '正在保存 GlobalStore 模型' : '添加 GlobalStore 模型'}
        </Button>
        {globalStoreQuery.isLoading && <p role="status">正在加载 GlobalStore 配置</p>}
        {globalStoreQuery.isError && <p role="alert">{globalStoreQuery.error.message}</p>}
        {globalStoreStatus && (
          <p role={globalStoreStatus.error ? 'alert' : 'status'}>{globalStoreStatus.message}</p>
        )}
        {(globalStoreQuery.data?.models.length ?? 0) > 0 && (
          <ul aria-label="GlobalStore 已登记模型">
            {globalStoreQuery.data?.models.map((model) => (
              <li key={`${model.id}:${model.mediaTypes.join(',')}`}>
                {model.id} ·{' '}
                {model.mediaTypes
                  .map((type) => (type === 'video' ? '视频' : type === 'image' ? '图片' : type))
                  .join('、')}
              </li>
            ))}
          </ul>
        )}
      </section>
    </section>
  );
}

/**
 * 显示 New API 账号分组、模型默认值和本机画布偏好。
 *
 * @param projectId 当前项目 ID；存在时可编辑项目默认模型。
 * @param projectName 当前项目名称，仅用于范围说明。
 * @param onClose 关闭设置面板。
 * @param onNotice 向外层报告保存或同步结果。
 * @param presentation 对话框或独立页面。
 */
export function SettingsPanel({
  projectId,
  projectName,
  onClose,
  onNotice,
  presentation = 'dialog',
  isAdmin = false,
}: {
  projectId?: string | null;
  projectName?: string;
  onClose: () => void;
  onNotice: (notice: { kind: 'error' | 'success'; message: string }) => void;
  presentation?: 'dialog' | 'page';
  /** 当前用户是否为管理员；true 时显示"自定义 API"tab，false 时隐藏。 */
  isAdmin?: boolean;
}) {
  const [category, setCategory] = useState<SettingsCategory>('overview');
  const queryClient = useQueryClient();
  const userId = readStoredAuthSession()?.user.id;
  const accountQuery = useNewApiAccountQuery(userId);
  const account = accountQuery.data;
  const [globalDefaults, setGlobalDefaults] = useState<ModelDefaults>({});
  const [projectDefaults, setProjectDefaults] = useState<ModelDefaults>({});
  const [scope, setScope] = useState<'global' | 'project'>(projectId ? 'project' : 'global');
  const [timeoutMs, setTimeoutMs] = useState(String(DEFAULT_PROVIDER_TIMEOUT_MS));
  const [settingsLoading, setLoading] = useState(true);
  const loading = settingsLoading || accountQuery.isPending;
  const [busy, setBusy] = useState<'save' | 'sync' | 'login' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  const generation = useRef(getAuthSessionGeneration());
  const modelsQuery = useModelCatalogQuery(undefined, true);

  const canvasTheme = useWorkspacePreferences((state) => state.canvasTheme);
  const setCanvasTheme = useWorkspacePreferences((state) => state.setCanvasTheme);
  const priceUnit = useWorkspacePreferences((state) => state.canvasPriceUnit);
  const setPriceUnit = useWorkspacePreferences((state) => state.setCanvasPriceUnit);
  const canvasBackground = useWorkspacePreferences((state) => state.canvasBackground);
  const setCanvasBackground = useWorkspacePreferences((state) => state.setCanvasBackground);
  const nodeCorners = useWorkspacePreferences((state) => state.nodeCorners);
  const setNodeCorners = useWorkspacePreferences((state) => state.setNodeCorners);
  const canvasEdgePathStyle = useWorkspacePreferences((state) => state.canvasEdgePathStyle);
  const setCanvasEdgePathStyle = useWorkspacePreferences((state) => state.setCanvasEdgePathStyle);
  const canvasEdgeEffect = useWorkspacePreferences((state) => state.canvasEdgeEffect);
  const setCanvasEdgeEffect = useWorkspacePreferences((state) => state.setCanvasEdgeEffect);
  const showImageEditSourceCard = useWorkspacePreferences((state) => state.showImageEditSourceCard);
  const setShowImageEditSourceCard = useWorkspacePreferences(
    (state) => state.setShowImageEditSourceCard,
  );
  const defaultGenerationCount = useWorkspacePreferences((state) => state.defaultGenerationCount);
  const setDefaultGenerationCount = useWorkspacePreferences(
    (state) => state.setDefaultGenerationCount,
  );
  const autoFocusNewNodes = useWorkspacePreferences((state) => state.autoFocusNewNodes);
  const setAutoFocusNewNodes = useWorkspacePreferences((state) => state.setAutoFocusNewNodes);
  const [generationCountDraft, setGenerationCountDraft] = useState(String(defaultGenerationCount));

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const requestGeneration = getAuthSessionGeneration();
    generation.current = requestGeneration;
    setLoading(true);
    setError(null);
    const settingsRequest = apiFetch(
      `${API_BASE_URL}/v1/settings/ai`,
      { signal: controller.signal },
      { expectedAuthGeneration: requestGeneration },
    ).then(async (response) => {
      const result = (await response.json().catch(() => ({}))) as {
        settings?: Partial<AiSettings>;
        error?: string;
      };
      if (!response.ok || !result.settings) throw new Error(result.error ?? '设置加载失败');
      return result.settings;
    });
    const projectRequest = projectId
      ? apiFetch(
          `${API_BASE_URL}/v1/projects/${encodeURIComponent(projectId)}/models/defaults`,
          { signal: controller.signal },
          { expectedAuthGeneration: requestGeneration },
        ).then(async (response) => {
          const result = (await response.json().catch(() => ({}))) as {
            defaults?: ModelDefaults;
            error?: string;
          };
          if (!response.ok || !result.defaults)
            throw new Error(result.error ?? '项目默认模型加载失败');
          return result.defaults;
        })
      : Promise.resolve({} as ModelDefaults);

    void Promise.all([settingsRequest, projectRequest])
      .then(([settings, nextProjectDefaults]) => {
        if (!mounted.current || requestGeneration !== getAuthSessionGeneration()) return;
        setGlobalDefaults(settings.defaultModels ?? {});
        setProjectDefaults(nextProjectDefaults);
        setTimeoutMs(String(settings.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS));
      })
      .catch((reason: unknown) => {
        if (!mounted.current || controller.signal.aborted) return;
        setError(reason instanceof Error ? reason.message : '设置加载失败');
      })
      .finally(() => {
        if (mounted.current && !controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [projectId]);

  const models = modelsQuery.data ?? [];
  const modelsByMedia = useMemo(
    () =>
      Object.fromEntries(mediaOrder.map((mediaType) => [mediaType, models])) as Record<
        MediaType,
        ModelEntry[]
      >,
    [models],
  );
  const editedDefaults = scope === 'project' ? projectDefaults : globalDefaults;

  const updateDefault = (mediaType: MediaType, value: string) => {
    const selection = value ? parseModelOption(value) : undefined;
    const setter = scope === 'project' ? setProjectDefaults : setGlobalDefaults;
    setter((current) => ({ ...current, [mediaType]: selection ?? undefined }));
  };

  const syncAccount = async () => {
    if (busy) return;
    const requestGeneration = getAuthSessionGeneration();
    const hadAutomaticRecovery = Boolean(
      account?.groups.some(
        (group) =>
          group.repairable === true || group.repairPending === true || group.status === 'missing',
      ),
    );
    generation.current = requestGeneration;
    setBusy('sync');
    setError(null);
    try {
      if (!userId) throw new Error('请先登录后同步分组与模型');
      const value = await synchronizeNewApiAccount(queryClient, userId);
      if (!mounted.current || requestGeneration !== getAuthSessionGeneration()) return;
      const refreshed = await modelsQuery.refetch();
      if (!mounted.current || requestGeneration !== getAuthSessionGeneration()) return;
      if (
        value.status !== 'active' ||
        value.error ||
        value.groups.some((group) => group.status !== 'active') ||
        refreshed.isError
      ) {
        const message = '账号或部分分组未同步成功，请查看状态后重试。';
        setError(message);
        onNotice({ kind: 'error', message });
        return;
      }
      onNotice({
        kind: 'success',
        message: hadAutomaticRecovery
          ? 'New API 分组已自动恢复，模型已同步'
          : 'New API 分组与模型已同步',
      });
    } catch (reason) {
      if (!mounted.current || requestGeneration !== getAuthSessionGeneration()) return;
      const message = reason instanceof Error ? reason.message : '分组同步失败';
      setError(message);
      onNotice({ kind: 'error', message });
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  /** 重新登录后自动同步本人分组；显式换号不会提前撤销当前作品会话。 */
  const loginAccount = (prompt?: 'select_account') => {
    if (busy) return;
    setBusy('login');
    setError(null);
    try {
      startNewApiLogin(API_BASE_URL, '/settings', prompt);
    } catch (reason) {
      setBusy(null);
      setError(reason instanceof Error ? reason.message : '无法打开 New API 登录页');
    }
  };

  const save = async () => {
    if (busy) return;
    const parsedTimeout = Number(timeoutMs);
    if (
      !Number.isSafeInteger(parsedTimeout) ||
      parsedTimeout < MIN_PROVIDER_TIMEOUT_MS ||
      parsedTimeout > MAX_PROVIDER_TIMEOUT_MS
    ) {
      setError(`超时时间必须是 ${MIN_PROVIDER_TIMEOUT_MS} 至 ${MAX_PROVIDER_TIMEOUT_MS} 的整数`);
      return;
    }
    const requestGeneration = getAuthSessionGeneration();
    setBusy('save');
    setError(null);
    try {
      const response =
        scope === 'project' && projectId
          ? await apiFetch(
              `${API_BASE_URL}/v1/projects/${encodeURIComponent(projectId)}/models/defaults`,
              {
                method: 'PATCH',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(projectDefaults),
              },
            )
          : await apiFetch(`${API_BASE_URL}/v1/settings/ai`, {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ defaultModels: globalDefaults, timeoutMs: parsedTimeout }),
            });
      const result = (await response.json().catch(() => ({}))) as {
        settings?: Partial<AiSettings>;
        defaults?: ModelDefaults;
        error?: string;
      };
      if (!response.ok) throw new Error(result.error ?? '设置保存失败');
      if (!mounted.current || requestGeneration !== getAuthSessionGeneration()) return;
      if (result.settings?.defaultModels) setGlobalDefaults(result.settings.defaultModels);
      if (result.defaults) setProjectDefaults(result.defaults);
      onNotice({ kind: 'success', message: '模型默认值已保存' });
    } catch (reason) {
      if (!mounted.current || requestGeneration !== getAuthSessionGeneration()) return;
      const message = reason instanceof Error ? reason.message : '设置保存失败';
      setError(message);
      onNotice({ kind: 'error', message });
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const settingsContent = (
    <div className="settings-content">
      {loading && category !== 'generation' && (
        <p className="settings-status">正在加载 New API 账号与模型…</p>
      )}
      {(error || accountQuery.error) && category !== 'generation' && (
        <Typography.Text type="danger" className="settings-field-error" role="alert">
          {error || accountQuery.error?.message}
        </Typography.Text>
      )}
      {!loading && category === 'overview' && (
        <section className="settings-section" aria-labelledby="newapi-account-title">
          <div className="settings-section-heading">
            <h2 id="newapi-account-title">New API 账号</h2>
            <p className="settings-status">
              {account?.displayName || account?.externalUserId || '当前账号'} ·{' '}
              {account?.status ?? '状态未知'}
            </p>
            <p className="settings-status">
              上次同步：
              {account?.syncedAt ? (
                <time dateTime={account.syncedAt} title={account.syncedAt}>
                  {new Date(account.syncedAt).toLocaleString('zh-CN', { hour12: false })}
                </time>
              ) : (
                '暂无记录'
              )}
            </p>
            {account?.error && (
              <Typography.Text type="danger" className="settings-field-error">
                {account.error}
              </Typography.Text>
            )}
          </div>
          <div className="settings-actions">
            <Button
              type="button"
              variant="secondary"
              disabled={Boolean(busy)}
              onClick={() => void syncAccount()}
            >
              {busy === 'sync' ? (
                <LoaderCircle className="spin" size={15} />
              ) : (
                <RefreshCw size={15} />
              )}
              {busy === 'sync' ? '正在同步' : '同步分组与模型'}
            </Button>
            {account?.links?.models && (
              <a
                className="button button-secondary"
                href={account.links.models}
                target="_blank"
                rel="noopener noreferrer"
              >
                在 New API 查看模型
                <ExternalLink size={14} />
              </a>
            )}
            <Button
              type="button"
              variant="secondary"
              disabled={Boolean(busy)}
              onClick={() => loginAccount()}
            >
              重新登录
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={Boolean(busy)}
              onClick={() => loginAccount('select_account')}
            >
              切换账号
            </Button>
          </div>
          <div className="settings-models-table-wrap">
            <Table
              className="settings-models-table"
              size="small"
              rowKey="group"
              pagination={false}
              dataSource={account?.groups ?? []}
              locale={{ emptyText: '当前没有可用分组。' }}
              columns={[
                {
                  title: '分组',
                  dataIndex: 'group',
                  render: (value: string) => <Typography.Text code>{value}</Typography.Text>,
                },
                { title: '状态', render: (_, group) => group.error || group.status },
                { title: '模型', dataIndex: 'modelCount', render: (value?: number) => value ?? 0 },
              ]}
            />
          </div>
          <label className="settings-field">
            <span>节点超时时间（毫秒）</span>
            <Input
              aria-label="节点超时时间（毫秒）"
              type="number"
              min={MIN_PROVIDER_TIMEOUT_MS}
              max={MAX_PROVIDER_TIMEOUT_MS}
              value={timeoutMs}
              onChange={(event) => setTimeoutMs(event.target.value)}
            />
          </label>
        </section>
      )}
      {!loading && category === 'defaults' && (
        <section className="settings-section" aria-labelledby="settings-defaults-title">
          <div className="settings-section-heading">
            <h2 id="settings-defaults-title">节点默认模型</h2>
            <p className="settings-status">同名模型按分组分别显示；失效选择不会自动换组。</p>
          </div>
          {projectId && (
            <div className="settings-scope" role="group" aria-label="默认模型范围">
              <Button
                type="button"
                aria-pressed={scope === 'global'}
                onClick={() => setScope('global')}
              >
                个人默认
              </Button>
              <Button
                type="button"
                aria-pressed={scope === 'project'}
                onClick={() => setScope('project')}
              >
                当前项目
              </Button>
            </div>
          )}
          <div className="settings-default-grid">
            {mediaOrder.map((mediaType) => {
              const current = readSelection(editedDefaults[mediaType]);
              const currentValue = current
                ? JSON.stringify([current.credentialId ?? '', current.modelAlias])
                : '';
              const currentExists =
                !current ||
                modelsByMedia[mediaType].some((model) => modelOptionValue(model) === currentValue);
              return (
                <label key={mediaType} className="settings-field">
                  <span>{mediaLabels[mediaType]}</span>
                  <Select
                    aria-label={mediaLabels[mediaType]}
                    value={currentExists ? currentValue : ''}
                    onChange={(value) => updateDefault(mediaType, value)}
                    options={[
                      { value: '', label: '未选择' },
                      ...modelsByMedia[mediaType].map((model) => ({
                        value: modelOptionValue(model),
                        label:
                          (model.name || model.id) +
                          ' · ' +
                          (model.group ?? model.credentialLabel ?? '未知分组'),
                      })),
                    ]}
                    virtual={false}
                    styles={{ popup: { root: { pointerEvents: 'auto' } } }}
                    getPopupContainer={(trigger: HTMLElement) =>
                      trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body
                    }
                  />
                  {!currentExists && (
                    <Typography.Text type="danger" className="settings-field-error">
                      原选择 {current?.modelAlias} 已失效，请明确选择新的分组模型。
                    </Typography.Text>
                  )}
                </label>
              );
            })}
            <label className="settings-field settings-generation-count-field">
              <span>新节点默认生成数量</span>
              <Input
                type="number"
                min="1"
                max={GENERATION_COUNT_MAX}
                value={generationCountDraft}
                onChange={(event) => {
                  const value = event.target.value;
                  setGenerationCountDraft(value);
                  const count = Number(value);
                  if (isValidGenerationCount(count)) setDefaultGenerationCount(count);
                }}
              />
            </label>
          </div>
          {modelsQuery.isError && (
            <Typography.Text type="danger" className="settings-field-error">
              模型目录加载失败，请同步后重试。
            </Typography.Text>
          )}
        </section>
      )}
      {category === 'generation' && <GenerationConcurrencySettings onNotice={onNotice} />}
      {category === 'video-cache' && <VideoCacheSettings />}
      {category === 'custom-api' && <CustomApiSection />}
      {!loading && category === 'appearance' && (
        <section className="settings-section" aria-labelledby="appearance-title">
          <div className="settings-section-heading">
            <h2 id="appearance-title">画布外观</h2>
          </div>
          <div className="settings-appearance-grid">
            <label className="settings-field">
              <span>主题</span>
              <Select
                aria-label={'主题'}
                value={canvasTheme}
                onChange={(value) => setCanvasTheme(value)}
                options={appearanceThemeOptions}
                virtual={false}
                styles={{ popup: { root: { pointerEvents: 'auto' } } }}
                getPopupContainer={(trigger: HTMLElement) =>
                  trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body
                }
              />
            </label>
            <label className="settings-field">
              <span>画布背景</span>
              <Select
                aria-label={'画布背景'}
                value={canvasBackground}
                onChange={(value) => setCanvasBackground(value)}
                options={appearanceBackgroundOptions}
                labelRender={({ value, label }) => (value === 'image' ? '图片背景' : label)}
                virtual={false}
                styles={{ popup: { root: { pointerEvents: 'auto' } } }}
                getPopupContainer={(trigger: HTMLElement) =>
                  trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body
                }
              />
            </label>
            <ThemeExposureControl />
            <CanvasBackgroundImageControl
              canvasBackground={canvasBackground}
              onBackgroundChange={setCanvasBackground}
            />
            <label className="settings-field">
              <span>节点形状</span>
              <Select
                aria-label="节点形状"
                value={nodeCorners}
                onChange={setNodeCorners}
                options={[
                  { value: 'rounded', label: '圆角' },
                  { value: 'square', label: '直角' },
                ]}
                virtual={false}
                styles={{ popup: { root: { pointerEvents: 'auto' } } }}
                getPopupContainer={(trigger: HTMLElement) =>
                  trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body
                }
              />
            </label>
            <label className="settings-field">
              <span>画布价格单位</span>
              <Select
                aria-label="画布价格单位"
                value={priceUnit}
                onChange={setPriceUnit}
                options={[
                  { value: 'yuan', label: '元' },
                  { value: 'credits', label: '积分' },
                ]}
                virtual={false}
                styles={{ popup: { root: { pointerEvents: 'auto' } } }}
                getPopupContainer={(trigger: HTMLElement) =>
                  trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body
                }
              />
            </label>
            <label className="settings-field">
              <span>图片修改来源图</span>
              <Select
                aria-label={'图片修改来源图'}
                value={showImageEditSourceCard ? 'show' : 'hide'}
                onChange={(value) => setShowImageEditSourceCard(value === 'show')}
                options={[
                  { value: 'show', label: '显示' },
                  { value: 'hide', label: '隐藏' },
                ]}
                virtual={false}
                styles={{ popup: { root: { pointerEvents: 'auto' } } }}
                getPopupContainer={(trigger: HTMLElement) =>
                  trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body
                }
              />
            </label>
            <label className="settings-field">
              <span>连接线路径</span>
              <Select
                aria-label={'连接线路径'}
                value={canvasEdgePathStyle}
                onChange={(value) => setCanvasEdgePathStyle(value)}
                options={appearanceEdgePathOptions}
                virtual={false}
                styles={{ popup: { root: { pointerEvents: 'auto' } } }}
                getPopupContainer={(trigger: HTMLElement) =>
                  trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body
                }
              />
            </label>
            <label className="settings-field">
              <span>连接线特效</span>
              <Select
                aria-label={'连接线特效'}
                value={canvasEdgeEffect}
                onChange={(value) => setCanvasEdgeEffect(value)}
                options={appearanceEdgeEffectOptions}
                virtual={false}
                styles={{ popup: { root: { pointerEvents: 'auto' } } }}
                getPopupContainer={(trigger: HTMLElement) =>
                  trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body
                }
              />
            </label>
            <label className="settings-field">
              <span>新增节点自动聚焦</span>
              <Select
                aria-label={'新增节点自动聚焦'}
                value={autoFocusNewNodes ? 'focus' : 'keep'}
                onChange={(value) => setAutoFocusNewNodes(value === 'focus')}
                options={[
                  { value: 'focus', label: '自动聚焦' },
                  { value: 'keep', label: '保持视口' },
                ]}
                virtual={false}
                styles={{ popup: { root: { pointerEvents: 'auto' } } }}
                getPopupContainer={(trigger: HTMLElement) =>
                  trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body
                }
              />
            </label>
          </div>
        </section>
      )}
    </div>
  );

  const content = (
    <>
      <header className="settings-header">
        <div className="settings-header-copy">
          <p className="eyebrow">设置</p>
          {presentation === 'dialog' ? (
            <DialogTitle id="settings-title">New API 与模型</DialogTitle>
          ) : (
            <h1 id="settings-title">New API 与模型</h1>
          )}
          <p className="settings-status settings-header-status">
            {projectId ? `当前项目：${projectName ?? projectId}` : '当前账号的个人设置'}
          </p>
        </div>
        {presentation === 'dialog' && (
          <Button variant="ghost" size="icon" type="button" aria-label="关闭设置" onClick={onClose}>
            <X size={17} />
          </Button>
        )}
      </header>
      <Tabs
        className="settings-tabs"
        tabPlacement="start"
        activeKey={category}
        onChange={(key) => setCategory(key as SettingsCategory)}
        destroyOnHidden
        items={settingsCategories
          .filter((entry) => entry.id !== 'custom-api' || isAdmin)
          .map((entry) => ({
            key: entry.id,
            label: entry.label,
            children: settingsContent,
          }))}
      />
      <footer className="settings-footer">
        <span className="settings-footer-spacer" />
        <Button type="button" variant="secondary" onClick={onClose} disabled={Boolean(busy)}>
          关闭
        </Button>
        {category !== 'generation' && category !== 'video-cache' && (
          <Button type="button" onClick={() => void save()} disabled={Boolean(busy)}>
            {busy === 'save' && <LoaderCircle className="spin" size={15} />}
            {busy === 'save' ? '正在保存' : '保存'}
          </Button>
        )}
      </footer>
    </>
  );

  if (presentation === 'page') {
    return (
      <section
        className="settings-panel settings-panel-page"
        aria-busy={loading || Boolean(busy)}
        aria-labelledby="settings-title"
      >
        {content}
      </section>
    );
  }

  return (
    <Dialog modal open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        overlayClassName="settings-backdrop"
        className="settings-panel settings-dialog-panel"
        style={{ display: 'inline-flex', padding: 0, width: 'min(1080px, calc(100vw - 48px))' }}
        aria-busy={loading || Boolean(busy)}
        onEscapeKeyDown={(event) => (busy || isImeKeyboardEvent(event)) && event.preventDefault()}
        onPointerDownOutside={(event) => busy && event.preventDefault()}
      >
        {content}
      </DialogContent>
    </Dialog>
  );
}
