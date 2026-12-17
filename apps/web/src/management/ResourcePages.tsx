/** 用户分组资源库、受控媒体预览和任务中心。 */
import { Button, Input } from '@multimodal-canvas/ui';
import { brandDownloadFilename, sanitizeDownloadFilename } from '../export-utils';
import type { Asset, RequestPromptRecord } from '@multimodal-canvas/domain';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Progress, Select, Table } from 'antd';
import {
  Archive,
  ArrowLeft,
  ArrowRight,
  Check,
  Database,
  Download,
  FileImage,
  FileText,
  Film,
  FolderOpen,
  HardDrive,
  Headphones,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Tags,
} from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { apiFetch } from '../auth-client';
import { AppLink } from '../routing';
import { API_BASE_URL } from '../workspace/contracts';
import { ManagementError, managementRequest, queryString, type ManagedUser } from './client';
import {
  formatBytes,
  formatDate,
  Modal,
  Notice,
  Pagination,
  QueryState,
  StatusBadge,
  useAction,
  UserIdentity,
} from './primitives';

/** 管理 DTO 为既有资源补充归属和产生时间，不改变画布资源契约。 */
type ManagementAsset = Asset & {
  ownerId: string | null;
  projectId: string | null;
  createdAt: string;
  updatedAt: string;
  source: 'upload' | 'generated';
};

/** 资源组由服务端汇总，无归属历史资源仅在管理员范围展示。 */
type ResourceGroup = {
  ownerId: string | null;
  user: ManagedUser | null;
  resourceCount: number;
  storageBytes: number;
};

/** 跨用户资源入口固定为分组视图，不默认平铺混合资源。 */
export function ResourceGroupsPage({ userId }: { userId: string }) {
  const [search, setSearch] = useState('');
  const query = useQuery({
    queryKey: ['management', userId, 'resource-groups'],
    queryFn: ({ signal }) =>
      managementRequest<{ groups: ResourceGroup[] }>('/admin/resource-groups', { signal }),
  });
  const groups = query.data?.groups.filter(
    (group) =>
      !search.trim() ||
      `${group.user?.displayName ?? ''} ${group.user?.email ?? ''} ${group.ownerId ?? ''} ${group.user ? '' : '待确认归属'}`
        .toLocaleLowerCase()
        .includes(search.trim().toLocaleLowerCase()),
  );
  return (
    <>
      <header className="mg-heading">
        <div>
          <p>RESOURCE OWNERS</p>
          <h1>用户资源</h1>
        </div>
        <Button
          type="button"
          className="mg-icon"
          title="刷新资源分组"
          aria-label="刷新资源分组"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          <RefreshCw size={17} />
        </Button>
      </header>
      <div className="mg-toolbar">
        <label className="mg-search">
          <Search size={17} />
          <Input
            type="search"
            aria-label="搜索资源所属用户"
            placeholder="搜索昵称、邮箱或用户 ID"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <span className="mg-muted">{groups?.length ?? 0} 个用户分组</span>
      </div>
      <QueryState
        loading={query.isLoading}
        error={query.error}
        onRetry={() => void query.refetch()}
        empty={groups?.length === 0 ? (search ? '没有匹配的用户分组' : '暂无用户资源') : undefined}
      >
        <div className="mg-owner-list">
          {groups?.map((group) => (
            <AppLink
              key={group.ownerId ?? 'unassigned'}
              to={`/admin/users/${encodeURIComponent(group.ownerId ?? 'unassigned')}/resources`}
              className="mg-owner-row"
            >
              {group.user ? (
                <UserIdentity
                  name={group.user.displayName}
                  email={group.user.email}
                  avatarUrl={group.user.avatarUrl}
                />
              ) : (
                <span className="mg-identity">
                  <span className="mg-avatar">
                    <HardDrive size={22} />
                  </span>
                  <span>
                    <strong>待确认归属</strong>
                    <small>历史资源</small>
                  </span>
                </span>
              )}
              <span className="mg-owner-count">
                <Database size={16} />
                {group.resourceCount} 项资源
              </span>
              <span className="mg-owner-size">{formatBytes(group.storageBytes)}</span>
              <ArrowRight size={18} />
            </AppLink>
          ))}
        </div>
      </QueryState>
    </>
  );
}

/** 资源列表分页契约。 */
type ResourcesResult = { assets: ManagementAsset[]; total: number; page: number; pageSize: number };

/** 资源类型的本地标签，保留一致的图标与筛选文本。 */
const mediaLabels = { text: '文本', image: '图片', audio: '音频', video: '视频' };

/** 资源类型图标固定尺寸，内容长度不会改变预览区域。 */
function MediaIcon({ type, size = 24 }: { type: string; size?: number }) {
  if (type === 'image') return <FileImage size={size} />;
  if (type === 'audio') return <Headphones size={size} />;
  if (type === 'video') return <Film size={size} />;
  return <FileText size={size} />;
}

/**
 * 个人资源只调用 account API，管理员资源必须传入明确 ownerId。
 * 用户切换时组件按 ownerId 重建，避免旧资源和旧选择短暂出现。
 */
export function ResourcesPage({ userId, ownerId }: { userId: string; ownerId?: string }) {
  const admin = ownerId !== undefined;
  /** 同页筛选器使用独立标识，确保选项列表与输入的无障碍关联不串页。 */
  const filterId = useId();
  const [search, setSearch] = useState('');
  const [queryText, setQueryText] = useState('');
  const [mediaType, setMediaType] = useState('');
  const [source, setSource] = useState('');
  const [tagDraft, setTagDraft] = useState('');
  const [tags, setTags] = useState('');
  const [status, setStatus] = useState('ready');
  const [projectId, setProjectId] = useState(
    () => new URLSearchParams(window.location.search).get('projectId') ?? '',
  );
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<ManagementAsset | null>(null);
  const basePath = admin ? '/admin/resources' : '/account/resources';
  const query = useQuery({
    queryKey: [
      'management',
      userId,
      'resources',
      ownerId ?? 'mine',
      queryText,
      mediaType,
      source,
      tags,
      status,
      projectId,
      page,
    ],
    queryFn: ({ signal }) =>
      managementRequest<ResourcesResult>(
        `${basePath}${queryString({ ...(admin ? { ownerId } : {}), query: queryText, mediaType, source, tags, status, projectId, page, pageSize: 24 })}`,
        { signal },
      ),
    refetchInterval: 30_000,
  });
  useEffect(() => {
    if (!query.data || query.isFetching) return;
    const lastPage = Math.max(1, Math.ceil(query.data.total / 24));
    if (page > lastPage) setPage(lastPage);
  }, [page, query.data, query.isFetching]);
  const owner = useQuery({
    queryKey: ['management', userId, 'resource-owner', ownerId],
    queryFn: ({ signal }) =>
      managementRequest<{
        user: ManagedUser;
        projects: { id: string; name: string }[];
        stats: { resourceCount: number; storageBytes: number; runCount: number };
      }>(`/admin/resource-owners/${encodeURIComponent(ownerId!)}`, { signal }),
    enabled: admin && ownerId !== 'unassigned',
  });
  const ownProjects = useQuery({
    queryKey: ['management', userId, 'own-projects'],
    queryFn: ({ signal }) =>
      managementRequest<{ projects: { id: string; name: string }[] }>(
        '/projects?includeArchived=true',
        { signal },
      ),
    enabled: !admin,
  });
  const projects = admin ? owner.data?.projects : ownProjects.data?.projects;
  /** 详情切换只沿当前筛选页顺序，资源已移出列表时不自动跳到无关项目。 */
  const selectedIndex = query.data?.assets.findIndex((item) => item.id === selected?.id) ?? -1;
  return (
    <>
      {admin && (
        <AppLink to="/admin/resources" className="mg-back">
          <ArrowLeft size={16} />
          全部用户分组
        </AppLink>
      )}
      <header className="mg-heading">
        <div>
          <p>{admin ? 'USER RESOURCES' : 'MY RESOURCES'}</p>
          <h1>
            {admin
              ? ownerId === 'unassigned'
                ? '待确认归属的资源'
                : `${owner.data?.user.displayName || owner.data?.user.email || ownerId || '用户'}的资源`
              : '我的资源'}
          </h1>
          {owner.data?.user.email && <span className="mg-muted">{owner.data.user.email}</span>}
        </div>
        <Button
          className="mg-icon"
          type="button"
          title="刷新资源"
          aria-label="刷新资源"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          <RefreshCw size={17} />
        </Button>
      </header>
      <div className="mg-toolbar is-wrap">
        <form
          className="mg-search"
          onSubmit={(event) => {
            event.preventDefault();
            setQueryText(search.trim());
            setPage(1);
          }}
        >
          <Search size={17} />
          <Input
            type="search"
            value={search}
            aria-label="搜索资源"
            placeholder="搜索资源名称"
            onChange={(event) => {
              setSearch(event.target.value);
              if (!event.target.value) {
                setQueryText('');
                setPage(1);
              }
            }}
          />
          <Button type="submit" className="mg-icon" title="搜索" aria-label="提交资源搜索">
            <ArrowRight size={16} />
          </Button>
        </form>
        <Select
          virtual={false}
          className="mg-select"
          value={mediaType}
          id={filterId + '-type'}
          aria-label="资源类型"
          onChange={(value) => {
            setMediaType(value);
            setPage(1);
          }}
          options={[
            { value: '', label: '全部类型' },
            ...Object.entries(mediaLabels).map(([value, label]) => ({ value, label })),
          ]}
        />
        <Select
          virtual={false}
          className="mg-select"
          value={source}
          id={filterId + '-source'}
          aria-label="资源来源"
          onChange={(value) => {
            setSource(value);
            setPage(1);
          }}
          options={[
            { value: '', label: '全部来源' },
            { value: 'upload', label: '上传资源' },
            { value: 'generated', label: '生成资源' },
          ]}
        />
        <Select
          virtual={false}
          className="mg-select"
          value={status}
          id={filterId + '-status'}
          aria-label="资源状态"
          onChange={(value) => {
            setStatus(value);
            setPage(1);
          }}
          options={[
            { value: 'ready', label: '正常资源' },
            { value: 'archived', label: '已归档' },
            { value: '', label: '全部状态' },
          ]}
        />
        {projects && (
          <Select
            virtual={false}
            className="mg-select"
            value={projectId}
            id={filterId + '-project'}
            aria-label="所属项目"
            onChange={(value) => {
              setProjectId(value);
              setPage(1);
            }}
            options={[
              { value: '', label: '全部项目' },
              ...projects.map((project) => ({ value: project.id, label: project.name })),
            ]}
          />
        )}
        <form
          className="mg-search mg-tag-filter"
          onSubmit={(event) => {
            event.preventDefault();
            setTags(
              tagDraft
                .split(/[,，]/)
                .map((tag) => tag.trim())
                .filter(Boolean)
                .join(','),
            );
            setPage(1);
          }}
        >
          <Tags size={16} />
          <Input
            type="search"
            value={tagDraft}
            maxLength={2048}
            aria-label="筛选资源标签"
            placeholder="筛选标签"
            onChange={(event) => {
              setTagDraft(event.target.value);
              if (!event.target.value) {
                setTags('');
                setPage(1);
              }
            }}
          />
          <Button type="submit" className="mg-icon" title="应用标签筛选" aria-label="应用标签筛选">
            <ArrowRight size={16} />
          </Button>
        </form>
        {projectId && !projects && (
          <Button
            className="mg-text-button"
            onClick={() => {
              setProjectId('');
              setPage(1);
            }}
          >
            清除项目筛选
          </Button>
        )}
      </div>
      <QueryState
        loading={query.isLoading}
        error={query.error}
        onRetry={() => void query.refetch()}
        empty={
          query.data?.assets.length === 0
            ? queryText || mediaType || source || tags || projectId || status === 'archived'
              ? '没有符合条件的资源'
              : '暂无资源'
            : undefined
        }
      >
        <div className="mg-resource-grid">
          {query.data?.assets.map((asset) => (
            <Button
              key={asset.id}
              type="button"
              className="mg-resource-item"
              onClick={() => setSelected(asset)}
            >
              <div
                className={`mg-resource-preview is-${asset.mediaType}`}
                style={{ aspectRatio: resourceAspectRatio(asset) }}
              >
                <ResourceThumbnail asset={asset} basePath={basePath} />
                <span className="mg-resource-type">{mediaLabels[asset.mediaType]}</span>
              </div>
              <div className="mg-resource-info">
                <strong title={asset.name}>{asset.name}</strong>
                <span>
                  {asset.source === 'generated' ? '生成资源' : '上传资源'}
                  <span>{formatBytes(asset.sizeBytes)}</span>
                </span>
                <small>{formatDate(asset.createdAt)}</small>
                <div className="mg-resource-tags">
                  {asset.status === 'archived' && <StatusBadge value="archived" />}
                  {asset.tags.slice(0, 3).map((tag) => (
                    <span key={tag}>{tag}</span>
                  ))}
                </div>
              </div>
            </Button>
          ))}
        </div>
      </QueryState>
      {query.data && (
        <Pagination
          page={page}
          pageSize={24}
          total={query.data.total}
          onChange={setPage}
          busy={query.isFetching}
        />
      )}
      {selected && (
        <ResourceModal
          key={selected.id}
          asset={selected}
          basePath={basePath}
          userId={userId}
          ownerLabel={
            owner.data?.user.email ?? (ownerId === 'unassigned' ? '待确认归属' : undefined)
          }
          onClose={() => setSelected(null)}
          onChanged={() => void query.refetch()}
          previous={selectedIndex > 0 ? query.data?.assets[selectedIndex - 1] : undefined}
          next={selectedIndex >= 0 ? query.data?.assets[selectedIndex + 1] : undefined}
          onSelect={setSelected}
        />
      )}
    </>
  );
}

/** 字节读取使用 Bearer 鉴权，不把令牌放进图片或下载 URL。 */
async function fetchResourceBlob(
  path: string,
  signal?: AbortSignal,
  maxBytes?: number,
): Promise<Blob> {
  const response = await apiFetch(`${API_BASE_URL.replace(/\/$/, '')}/v1${path}`, {
    signal,
    ...(maxBytes ? { headers: { Range: `bytes=0-${maxBytes - 1}` } } : {}),
  });
  if (!response.ok)
    throw new ManagementError(`资源内容读取失败（${response.status}）`, response.status);
  return response.blob();
}

/** 使用服务端尺寸预留稳定比例；极端长图约束在 1:2 到 2:1，音频采用波形比例。 */
function resourceAspectRatio(asset: ManagementAsset): number {
  const width = asset.metadata?.width;
  const height = asset.metadata?.height;
  if (
    typeof width === 'number' &&
    typeof height === 'number' &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    return Math.max(0.5, Math.min(2, width / height));
  }
  return asset.mediaType === 'audio' ? 2 : asset.mediaType === 'text' ? 1 : 1.6;
}

/** 可见卡片只读取对应衍生图或前 4 KiB 文本；离开可见区域立即取消并释放 URL。 */
function ResourceThumbnail({ asset, basePath }: { asset: ManagementAsset; basePath: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        setVisible(entries.some((entry) => entry.isIntersecting));
      },
      { rootMargin: '120px' },
    );
    if (containerRef.current) observer.observe(containerRef.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    setUrl(null);
    setText(null);
    setFailed(false);
    if (!visible) return;
    if (asset.mediaType === 'text' && asset.sizeBytes === 0) {
      setText('');
      return;
    }
    const abort = new AbortController();
    let objectUrl: string | undefined;
    const derivative =
      asset.mediaType === 'image'
        ? 'thumbnail'
        : asset.mediaType === 'video'
          ? 'poster'
          : 'waveform';
    void fetchResourceBlob(
      `${basePath}/${encodeURIComponent(asset.id)}/content${asset.mediaType === 'text' ? '' : `?derivative=${derivative}`}`,
      abort.signal,
      asset.mediaType === 'text' ? 4096 : undefined,
    )
      .then(async (blob) => {
        if (asset.mediaType === 'text') {
          const excerpt = await blob.slice(0, 4096).text();
          if (!abort.signal.aborted) setText(excerpt.slice(0, 700));
          return;
        }
        if (!abort.signal.aborted) {
          objectUrl = URL.createObjectURL(blob);
          setUrl(objectUrl);
        }
      })
      .catch(() => {
        if (!abort.signal.aborted) setFailed(true);
      });
    return () => {
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [
    asset.id,
    asset.latestVersion,
    asset.updatedAt,
    asset.mediaType,
    asset.sizeBytes,
    basePath,
    visible,
  ]);
  return (
    <div
      ref={containerRef}
      className={`mg-thumbnail${!url && text === null && !failed ? ' is-loading' : ''}`}
    >
      {text !== null ? (
        <p className="mg-resource-excerpt">{text || '空文本'}</p>
      ) : url ? (
        <img
          src={url}
          alt=""
          loading="lazy"
          onError={() => {
            setUrl(null);
            setFailed(true);
          }}
        />
      ) : failed ? (
        <span className="mg-resource-fallback" title="预览不可用，可打开详情重试">
          <MediaIcon type={asset.mediaType} size={35} />
          <small>预览不可用</small>
        </span>
      ) : (
        <span className="mg-resource-skeleton" aria-label="正在加载预览" />
      )}
    </div>
  );
}

/** 资源详情包含版本记录与项目名称，不返回存储密钥。 */
type ResourceDetail = {
  asset: ManagementAsset;
  versions: { version: number; sizeBytes: number; createdAt: string }[];
  project?: { id: string; name: string } | null;
};

/** 媒体详情和可恢复归档，在用户确认后才写入资源信息。 */
function ResourceModal({
  asset,
  basePath,
  userId,
  ownerLabel,
  onClose,
  onChanged,
  previous,
  next,
  onSelect,
}: {
  asset: ManagementAsset;
  basePath: string;
  userId: string;
  ownerLabel?: string;
  onClose: () => void;
  onChanged: () => void;
  previous?: ManagementAsset;
  next?: ManagementAsset;
  onSelect: (asset: ManagementAsset) => void;
}) {
  const queryClient = useQueryClient();
  const versionId = useId();
  const query = useQuery({
    queryKey: ['management', userId, basePath, 'resource', asset.id],
    queryFn: ({ signal }) =>
      managementRequest<ResourceDetail>(`${basePath}/${encodeURIComponent(asset.id)}`, { signal }),
  });
  const current = query.data?.asset ?? asset;
  const [version, setVersion] = useState('');
  const [confirmArchive, setConfirmArchive] = useState(false);
  const action = useAction();
  /** 输入框及播放器的方向键保持原生语义，非编辑区域允许逐项切换。 */
  const handlePreviewKey = useCallback(
    (event: KeyboardEvent) => {
      if (
        action.busy ||
        confirmArchive ||
        event.isComposing ||
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      )
        return;
      if (
        event.target instanceof Element &&
        event.target.closest(
          'input, textarea, select, video, audio, [role="combobox"], [role="listbox"], [role="option"], [contenteditable="true"]',
        )
      )
        return;
      const target =
        event.key === 'ArrowLeft' ? previous : event.key === 'ArrowRight' ? next : undefined;
      if (target) {
        event.preventDefault();
        onSelect(target);
      }
    },
    [action.busy, confirmArchive, previous, next, onSelect],
  );
  useEffect(() => {
    document.addEventListener('keydown', handlePreviewKey);
    return () => document.removeEventListener('keydown', handlePreviewKey);
  }, [handlePreviewKey]);
  /** 保存和归档只提交白名单字段，刷新当前用户作用域的服务端数据。 */
  const update = async (body: {
    name?: string;
    tags?: string[];
    status?: 'ready' | 'archived';
  }) => {
    await managementRequest(`${basePath}/${encodeURIComponent(asset.id)}`, {
      method: 'PATCH',
      body,
    });
    await query.refetch();
    await queryClient.invalidateQueries({ queryKey: ['management', userId, 'resource-groups'] });
    onChanged();
  };
  return (
    <Modal title={current.name} onClose={onClose} busy={action.busy} width={1000}>
      <div className="mg-resource-navigation" aria-label="资源切换">
        <Button
          type="button"
          className="mg-icon"
          title="上一个资源"
          aria-label="上一个资源"
          disabled={!previous || action.busy || confirmArchive}
          onClick={() => previous && onSelect(previous)}
        >
          <ArrowLeft size={18} />
        </Button>
        <Button
          type="button"
          className="mg-icon"
          title="下一个资源"
          aria-label="下一个资源"
          disabled={!next || action.busy || confirmArchive}
          onClick={() => next && onSelect(next)}
        >
          <ArrowRight size={18} />
        </Button>
      </div>
      <div className="mg-resource-detail">
        <section className="mg-media-region">
          <ResourceContent
            key={version}
            path={`${basePath}/${encodeURIComponent(asset.id)}/content${queryString({ version })}`}
            asset={current}
          />
          <div className="mg-form-actions">
            <Button
              type="button"
              className="mg-button"
              disabled={action.busy}
              onClick={() =>
                void action.execute(async () => {
                  const blob = await fetchResourceBlob(
                    `${basePath}/${encodeURIComponent(asset.id)}/content${queryString({ version })}`,
                  );
                  const url = URL.createObjectURL(blob);
                  const link = document.createElement('a');
                  link.href = url;
                  link.download = brandDownloadFilename(
                    sanitizeDownloadFilename(current.name, '资源'),
                  );
                  link.click();
                  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
                }, '下载已开始')
              }
            >
              <Download size={16} />
              下载
            </Button>
            {Boolean(query.data?.versions.length) && (
              <Select
                virtual={false}
                className="mg-select"
                value={version}
                id={versionId}
                aria-label="资源版本"
                onChange={(value) => setVersion(value)}
                options={[
                  { value: '', label: '最新版本' },
                  ...(query.data?.versions.map((item) => ({
                    value: String(item.version),
                    label: '版本 ' + item.version + ' · ' + formatDate(item.createdAt),
                  })) ?? []),
                ]}
              />
            )}
          </div>
        </section>
        <section>
          <QueryState
            loading={query.isLoading}
            error={query.error}
            onRetry={() => void query.refetch()}
          >
            <dl className="mg-details">
              <div>
                <dt>所属用户</dt>
                <dd>
                  {ownerLabel ??
                    (basePath.startsWith('/admin') ? current.ownerId || '待确认归属' : '我')}
                </dd>
              </div>
              <div>
                <dt>项目</dt>
                <dd>{query.data?.project?.name || current.projectId || '个人资源'}</dd>
              </div>
              <div>
                <dt>类型与来源</dt>
                <dd>
                  {mediaLabels[current.mediaType]} ·{' '}
                  {current.source === 'generated' ? '生成' : '上传'}
                </dd>
              </div>
              <div>
                <dt>文件大小</dt>
                <dd>{formatBytes(current.sizeBytes)}</dd>
              </div>
              <div>
                <dt>创建时间</dt>
                <dd>{formatDate(current.createdAt)}</dd>
              </div>
              <div>
                <dt>状态</dt>
                <dd>
                  <StatusBadge value={current.status} />
                </dd>
              </div>
            </dl>
          </QueryState>
          <form
            className="mg-form"
            key={`${current.name}:${current.tags.join(',')}`}
            onSubmit={(event) => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              const tags = [
                ...new Set(
                  String(data.get('tags') ?? '')
                    .split(/[,，]/)
                    .map((tag) => tag.trim())
                    .filter(Boolean),
                ),
              ];
              if (tags.length > 32 || tags.some((tag) => tag.length > 64)) {
                action.setNotice({
                  kind: 'error',
                  text: '最多添加 32 个标签，每个标签不超过 64 个字符',
                });
                return;
              }
              void action.execute(
                () =>
                  update({
                    name: String(data.get('name') ?? '').trim(),
                    tags,
                  }),
                '资源信息已保存',
              );
            }}
          >
            <label className="mg-field">
              <span>资源名称</span>
              <Input name="name" defaultValue={current.name} required maxLength={240} />
            </label>
            <label className="mg-field">
              <span>标签</span>
              <Input
                name="tags"
                defaultValue={current.tags.join(', ')}
                maxLength={1000}
                placeholder="用逗号分隔"
              />
            </label>
            <Notice value={action.notice} />
            <div className="mg-form-actions">
              <Button type="submit" className="mg-button is-primary" disabled={action.busy}>
                <Save size={16} />
                保存
              </Button>
              <Button
                className="mg-button"
                type="button"
                disabled={action.busy}
                onClick={() =>
                  current.status === 'archived'
                    ? void action.execute(() => update({ status: 'ready' }), '资源已恢复')
                    : setConfirmArchive(true)
                }
              >
                {current.status === 'archived' ? <RotateCcw size={16} /> : <Archive size={16} />}
                {current.status === 'archived' ? '恢复' : '归档'}
              </Button>
            </div>
          </form>
          {confirmArchive && (
            <Alert
              className="mg-confirm-inline"
              type="warning"
              showIcon
              title={<>确认归档“{current.name}”？资源将从正常列表移入归档，可随时恢复。</>}
              description={
                <div className="mg-form-actions">
                  <Button
                    type="button"
                    className="mg-button"
                    disabled={action.busy}
                    onClick={() =>
                      void action.execute(async () => {
                        await update({ status: 'archived' });
                        setConfirmArchive(false);
                      }, '资源已归档')
                    }
                  >
                    <Archive size={16} />
                    确认归档
                  </Button>
                  <Button
                    type="button"
                    className="mg-text-button"
                    disabled={action.busy}
                    onClick={() => setConfirmArchive(false)}
                  >
                    取消
                  </Button>
                </div>
              }
            />
          )}
        </section>
      </div>
    </Modal>
  );
}

/** 预览内容使用受限容器，文本按纯文本渲染，不执行上传脚本或 HTML。 */
function ResourceContent({ path, asset }: { path: string; asset: ManagementAsset }) {
  const [preview, setPreview] = useState<{ url?: string; text?: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    let objectUrl: string | undefined;
    setPreview(null);
    setError(null);
    void fetchResourceBlob(path, abort.signal)
      .then(async (blob) => {
        if (abort.signal.aborted) return;
        if (asset.mediaType === 'text') {
          const text = await blob.slice(0, 256 * 1024).text();
          if (!abort.signal.aborted) setPreview({ text });
        } else {
          objectUrl = URL.createObjectURL(blob);
          setPreview({ url: objectUrl });
        }
      })
      .catch((reason: unknown) => {
        if (!abort.signal.aborted) setError(reason);
      });
    return () => {
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path, asset.mediaType, retry]);
  let content: ReactNode = null;
  if (preview) {
    if (asset.mediaType === 'text') content = <pre>{preview.text || '空文本'}</pre>;
    else if (asset.mediaType === 'image')
      content = (
        <img
          src={preview.url}
          alt={asset.name}
          onError={() => setError(new Error('此图片无法预览，可以尝试下载原文件'))}
        />
      );
    else if (asset.mediaType === 'video')
      content = (
        <video
          src={preview.url}
          controls
          playsInline
          preload="metadata"
          onError={() => setError(new Error('此视频格式无法预览，可以下载原文件'))}
        />
      );
    else
      content = (
        <div className="mg-audio-preview">
          <Headphones size={45} />
          <audio
            src={preview.url}
            controls
            preload="metadata"
            onError={() => setError(new Error('此音频格式无法预览，可以下载原文件'))}
          />
        </div>
      );
  }
  return (
    <div className="mg-media-preview">
      <QueryState loading={!preview && !error} error={error} onRetry={() => setRetry(retry + 1)}>
        {content}
      </QueryState>
    </div>
  );
}

/** 任务列表省略冻结输入和 Provider 凭据，只保留可展示状态。 */
type ManagedRun = {
  id: string;
  projectId: string;
  targetNodeId: string;
  targetNodeName: string;
  status: string;
  progress: number;
  provider: string;
  modelAlias: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
  ownerId?: string | null;
  user?: ManagedUser | null;
  recoverableVideo: boolean;
  platformJobId?: string;
  result?: { summary?: string; asset?: { assetId: string } };
};

/** 列表只包含请求身份；完整提示词及冻结资源在用户展开单条记录时读取。 */
type ManagedRequestPromptSummary = {
  id: string;
  nodeId: string;
  requestIdentity: string;
  modelAlias: string;
  sendStatus: RequestPromptRecord['sendStatus'];
  createdAt: string;
};

/** 任务中心只在用户显式点击时查询原视频任务；详情轮询从不发起生成。 */
export function RunsPage({ userId, admin = false }: { userId: string; admin?: boolean }) {
  const queryClient = useQueryClient();
  const filterId = useId();
  const [status, setStatus] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [page, setPage] = useState(1);
  const [selectedSnapshot, setSelected] = useState<ManagedRun | null>(null);
  const [selectedRequestRecordId, setSelectedRequestRecordId] = useState<string | null>(null);
  const [recovering, setRecovering] = useState<{ id: string; updatedAt: string } | null>(null);
  const action = useAction();
  const basePath = `${admin ? '/admin' : '/account'}/runs`;
  const query = useQuery({
    queryKey: ['management', userId, 'runs', admin, ownerId, status, page],
    queryFn: ({ signal }) =>
      managementRequest<{ runs: ManagedRun[]; total: number; page: number; pageSize: number }>(
        `${basePath}${queryString({ ...(admin ? { ownerId } : {}), status, page, pageSize: 20 })}`,
        { signal },
      ),
    refetchInterval: 10_000,
  });
  const groups = useQuery({
    queryKey: ['management', userId, 'resource-groups'],
    queryFn: ({ signal }) =>
      managementRequest<{ groups: ResourceGroup[] }>('/admin/resource-groups', { signal }),
    enabled: admin,
  });
  const detail = useQuery({
    queryKey: ['management', userId, 'run', admin, selectedSnapshot?.id],
    queryFn: ({ signal }) =>
      managementRequest<{ run: ManagedRun }>(
        `${basePath}/${encodeURIComponent(selectedSnapshot!.id)}`,
        { signal },
      ),
    enabled: Boolean(selectedSnapshot),
    retry: false,
    refetchInterval: selectedSnapshot ? 5_000 : false,
  });
  const selected = detail.data?.run ?? selectedSnapshot;
  const requestPrompts = useQuery({
    queryKey: ['management', userId, 'run-request-prompts', selectedSnapshot?.id],
    queryFn: ({ signal }) =>
      managementRequest<{ records: ManagedRequestPromptSummary[] }>(
        `/runs/${encodeURIComponent(selectedSnapshot!.id)}/request-prompts`,
        { signal },
      ),
    enabled: Boolean(selectedSnapshot && !admin && !detail.error),
    retry: false,
    refetchInterval: selectedSnapshot && !admin ? 5_000 : false,
  });
  const selectedRequestPrompt = useQuery({
    queryKey: [
      'management',
      userId,
      'run-request-prompt',
      selectedSnapshot?.id,
      selectedRequestRecordId,
    ],
    queryFn: ({ signal }) =>
      managementRequest<{ record: RequestPromptRecord }>(
        `/runs/${encodeURIComponent(selectedSnapshot!.id)}/request-prompts/${encodeURIComponent(selectedRequestRecordId!)}`,
        { signal },
      ),
    enabled: Boolean(selectedSnapshot && selectedRequestRecordId && !admin && !detail.error),
    retry: false,
  });
  useEffect(() => {
    if (!recovering || detail.data?.run.id !== recovering.id) return;
    const current = detail.data.run;
    if (current.result?.asset?.assetId) {
      setRecovering(null);
      action.setNotice({ kind: 'success', text: '视频资源已归档，可在资源库查看' });
      void queryClient.invalidateQueries({ queryKey: ['management', userId, 'runs'] });
      void queryClient.invalidateQueries({ queryKey: ['management', userId, 'resources'] });
      void queryClient.invalidateQueries({ queryKey: ['management', userId, 'resource-groups'] });
    } else if (
      ['failed', 'cancelled', 'succeeded'].includes(current.status) &&
      (current.updatedAt !== recovering.updatedAt || current.status === 'succeeded')
    ) {
      setRecovering(null);
      action.setNotice({
        kind: 'error',
        text: current.error || '原视频任务查询未得到可归档资源',
      });
    }
  }, [action.setNotice, detail.data, queryClient, recovering, userId]);
  return (
    <>
      <header className="mg-heading">
        <div>
          <p>RUNS</p>
          <h1>{admin ? '全站任务' : '我的任务'}</h1>
        </div>
        <Button
          className="mg-icon"
          type="button"
          title="刷新任务"
          aria-label="刷新任务"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          <RefreshCw size={17} />
        </Button>
      </header>
      <div className="mg-toolbar">
        <Select
          virtual={false}
          className="mg-select"
          value={status}
          id={filterId + '-status'}
          aria-label="任务状态"
          onChange={(value) => {
            setStatus(value);
            setPage(1);
          }}
          options={[
            { value: '', label: '全部状态' },
            { value: 'queued', label: '排队中' },
            { value: 'running', label: '运行中' },
            { value: 'succeeded', label: '已完成' },
            { value: 'failed', label: '失败' },
            { value: 'cancelled', label: '已取消' },
          ]}
        />
        {admin && (
          <Select
            virtual={false}
            className="mg-select"
            value={ownerId}
            id={filterId + '-owner'}
            aria-label="任务所属用户"
            onChange={(value) => {
              setOwnerId(value);
              setPage(1);
            }}
            options={[
              { value: '', label: '全部用户' },
              ...(groups.data?.groups
                .filter((group) => group.ownerId)
                .map((group) => ({
                  value: group.ownerId!,
                  label: group.user?.displayName || group.user?.email || group.ownerId,
                })) ?? []),
            ]}
          />
        )}
      </div>
      <QueryState
        loading={query.isLoading}
        error={query.error}
        onRetry={() => void query.refetch()}
        empty={
          query.data?.runs.length === 0
            ? status || ownerId
              ? '没有符合条件的任务'
              : '暂无运行任务'
            : undefined
        }
      >
        <Table<ManagedRun>
          className="mg-table mg-runs-table"
          rowKey="id"
          dataSource={query.data?.runs ?? []}
          pagination={false}
          size="middle"
          scroll={{ x: 690 }}
          columns={[
            {
              title: '任务与模型',
              key: 'model',
              render: (_, run) => (
                <>
                  <strong>{run.targetNodeName}</strong>
                  <strong>{run.modelAlias || run.provider}</strong>
                  <small className="mg-truncate" title={run.id}>
                    {run.id}
                  </small>
                </>
              ),
            },
            {
              title: '所属用户',
              key: 'owner',
              hidden: !admin,
              render: (_, run) =>
                run.user?.displayName || run.user?.email || run.ownerId || '待确认归属',
            },
            {
              title: '状态',
              key: 'status',
              render: (_, run) => <StatusBadge value={run.status} />,
            },
            {
              title: '进度',
              key: 'progress',
              render: (_, run) => (
                <span className="mg-run-progress">
                  <Progress
                    percent={run.progress}
                    size="small"
                    showInfo={false}
                    aria-label={run.modelAlias + '的进度'}
                  />
                  <span>{run.progress}%</span>
                </span>
              ),
            },
            {
              title: '更新时间',
              key: 'updatedAt',
              render: (_, run) => formatDate(run.updatedAt),
            },
            {
              title: '操作',
              key: 'actions',
              render: (_, run) => (
                <Button
                  type="button"
                  className="mg-text-button"
                  onClick={() => {
                    action.setNotice(null);
                    setRecovering(null);
                    setSelectedRequestRecordId(null);
                    setSelected(run);
                  }}
                >
                  详情
                  <ArrowRight size={15} />
                </Button>
              ),
            },
          ]}
        />
      </QueryState>
      {query.data && (
        <Pagination
          page={page}
          pageSize={20}
          total={query.data.total}
          onChange={setPage}
          busy={query.isFetching}
        />
      )}
      {selected && (
        <Modal
          title="任务详情"
          busy={action.busy}
          onClose={() => {
            setSelectedRequestRecordId(null);
            setSelected(null);
          }}
        >
          {detail.error && (
            <QueryState error={detail.error} onRetry={() => void detail.refetch()} />
          )}
          <dl className="mg-details is-horizontal">
            <div>
              <dt>任务</dt>
              <dd>{selected.id}</dd>
            </div>
            <div>
              <dt>模型</dt>
              <dd>{selected.modelAlias}</dd>
            </div>
            <div>
              <dt>节点</dt>
              <dd>{selected.targetNodeName}</dd>
            </div>
            <div>
              <dt>状态</dt>
              <dd>
                <StatusBadge value={selected.status} />
              </dd>
            </div>
            <div>
              <dt>进度</dt>
              <dd>{selected.progress}%</dd>
            </div>
            <div>
              <dt>上游任务 ID</dt>
              <dd>{selected.platformJobId || '未记录'}</dd>
            </div>
            <div>
              <dt>创建时间</dt>
              <dd>{formatDate(selected.createdAt)}</dd>
            </div>
          </dl>
          <Notice value={action.notice} />
          {!action.notice && selected.error && (
            <Notice value={{ kind: 'error', text: selected.error }} />
          )}
          {selected.result?.summary && (
            <pre className="mg-run-result">{selected.result.summary}</pre>
          )}
          {!admin && !detail.error && (
            <section aria-label="请求提示词与引用资源">
              <h3>请求提示词与引用资源</h3>
              <QueryState
                loading={requestPrompts.isLoading}
                error={requestPrompts.error}
                onRetry={() => void requestPrompts.refetch()}
              >
                {requestPrompts.data?.records?.length ? (
                  <div className="mg-form-actions">
                    {requestPrompts.data.records.map((record) => (
                      <Button
                        key={record.id}
                        type="button"
                        className="mg-button"
                        onClick={() => setSelectedRequestRecordId(record.id)}
                      >
                        查看请求内容 · {record.modelAlias} · {record.nodeId}
                      </Button>
                    ))}
                  </div>
                ) : !requestPrompts.isLoading && !requestPrompts.error ? (
                  <p>暂无已保存的请求内容。</p>
                ) : null}
              </QueryState>
              {selectedRequestRecordId && (
                <QueryState
                  loading={selectedRequestPrompt.isLoading}
                  error={selectedRequestPrompt.error}
                  onRetry={() => void selectedRequestPrompt.refetch()}
                >
                  {selectedRequestPrompt.data?.record && (
                    <div>
                      <pre className="mg-run-result">
                        {selectedRequestPrompt.data.record.parts
                          .map((part) => part.text)
                          .join('\n\n')}
                      </pre>
                      {selectedRequestPrompt.data.record.negativeText && (
                        <dl className="mg-details is-horizontal">
                          <div>
                            <dt>负向提示词</dt>
                            <dd>{selectedRequestPrompt.data.record.negativeText}</dd>
                          </div>
                        </dl>
                      )}
                      <dl className="mg-details is-horizontal">
                        {selectedRequestPrompt.data.record.resources.map((resource, index) => (
                          <div key={`${resource.assetId ?? 'unknown'}-${index}`}>
                            <dt>
                              引用资源 {index + 1} · {resource.role}
                            </dt>
                            <dd>
                              {resource.name || resource.assetId || '未记录资源名称'}
                              {resource.name && resource.assetId ? ` · ${resource.assetId}` : ''}
                              {resource.assetVersion ? ` · v${resource.assetVersion}` : ''}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    </div>
                  )}
                </QueryState>
              )}
            </section>
          )}
          <div className="mg-form-actions">
            {!detail.error && detail.data?.run.recoverableVideo && (
              <Button
                className="mg-button is-primary"
                type="button"
                disabled={action.busy || recovering?.id === selected.id}
                onClick={() =>
                  void action.execute(async () => {
                    const response = await managementRequest<{
                      run: ManagedRun;
                      accepted: boolean;
                    }>(`${basePath}/${encodeURIComponent(selected.id)}/recover`, {
                      method: 'POST',
                    });
                    if (!response.accepted) throw new Error('查询请求未被受理');
                    await queryClient.cancelQueries({
                      queryKey: ['management', userId, 'run', admin, selected.id],
                    });
                    action.setNotice({ kind: 'info', text: '已受理，正在查询原视频任务' });
                    setRecovering({ id: selected.id, updatedAt: response.run.updatedAt });
                    queryClient.setQueryData(['management', userId, 'run', admin, selected.id], {
                      run: response.run,
                    });
                    await queryClient.invalidateQueries({
                      queryKey: ['management', userId, 'runs'],
                    });
                  })
                }
              >
                <RefreshCw size={16} />
                查询并获取视频
              </Button>
            )}
            {(!admin || selected.ownerId === userId) && (
              <AppLink
                className="mg-button is-primary"
                to={`/projects/${encodeURIComponent(selected.projectId)}`}
              >
                <FolderOpen size={16} />
                返回画布
              </AppLink>
            )}
            <AppLink
              className="mg-button"
              to={
                admin
                  ? `/admin/users/${encodeURIComponent(selected.ownerId || 'unassigned')}/resources`
                  : '/resources'
              }
            >
              <Database size={16} />
              查看结果资源
            </AppLink>
            <Button
              className="mg-button"
              type="button"
              disabled={action.busy}
              onClick={() => setSelected(null)}
            >
              <Check size={16} />
              关闭
            </Button>
          </div>
        </Modal>
      )}
    </>
  );
}
