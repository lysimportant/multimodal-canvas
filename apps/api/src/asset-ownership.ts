import {
  assetPageOptions,
  type AssetBatchDeleteOptions,
  type AssetDeletionTarget,
  type AssetScope,
  type AssetStore,
  type AssetListOptions,
  type AuthorizedProjectAssetPageInput,
} from './assets';
import type { ProjectStore } from './projects';

/**
 * 在现有资产存储外统一验证 owner/project 一致性，使列表、字节、版本、导出和引用
 * 共用权限规则。明确属于已授权项目的历史 owner=null 资源继续兼容；冲突只允许管理员
 * 通过无用户范围的专用管理接口访问。旧自定义适配器缺少归属索引时保留其原鉴权。
 */
export function withAssetOwnershipPolicy(store: AssetStore, projects: ProjectStore): AssetStore {
  if (!store.getOwnership) return store;
  /** 对单项操作和批量删除使用同一归属校验。批量写入还需复核授权时的归属。 */
  const resolveAccess = async (
    id: string,
    scope: AssetScope = {},
    readProject = (projectId: string) => projects.get(projectId),
  ): Promise<AssetDeletionTarget | null> => {
    if (!scope.ownerId && !scope.projectId) return { id, scope };
    const ownership = await store.getOwnership!(id);
    if (!ownership) return null;
    if (scope.projectId !== undefined && scope.projectId !== ownership.projectId) return null;
    if (!ownership.projectId) {
      if (scope.ownerId && ownership.ownerId !== scope.ownerId) return null;
      return { id, scope, verifiedOwnership: { ...ownership, projectOwnerId: null } };
    }
    const project = await readProject(ownership.projectId);
    if (!project) return null;
    if (ownership.ownerId && project.ownerId && ownership.ownerId !== project.ownerId) return null;
    if (scope.ownerId && (ownership.ownerId ?? project.ownerId) !== scope.ownerId) return null;
    return {
      id,
      scope: scope.ownerId && !ownership.ownerId ? { projectId: ownership.projectId } : scope,
      verifiedOwnership: { ...ownership, projectOwnerId: project.ownerId ?? null },
    };
  };
  const resolveScope = async (id: string, scope?: AssetScope) =>
    (await resolveAccess(id, scope))?.scope ?? null;
  const resolveScopesBatch = async (
    ids: readonly string[],
    scope: AssetScope = {},
  ): Promise<Map<string, AssetScope>> => {
    const uniqueIds = [...new Set(ids)];
    const resolved = new Map<string, AssetScope>();
    if (uniqueIds.length === 0) return resolved;
    if (!scope.ownerId && !scope.projectId) {
      for (const id of uniqueIds) resolved.set(id, scope);
      return resolved;
    }
    const ownerships = store.getOwnershipMany
      ? await store.getOwnershipMany(uniqueIds)
      : new Map(
          (
            await Promise.all(
              uniqueIds.map(async (id) => [id, await store.getOwnership!(id)] as const),
            )
          ).filter((entry): entry is readonly [string, NonNullable<(typeof entry)[1]>] =>
            Boolean(entry[1]),
          ),
        );
    const projectReads = new Map<string, ReturnType<ProjectStore['get']>>();
    const readProject = (projectId: string) => {
      let pending = projectReads.get(projectId);
      if (!pending) {
        pending = projects.get(projectId);
        projectReads.set(projectId, pending);
      }
      return pending;
    };
    for (const id of uniqueIds) {
      const ownership = ownerships.get(id);
      if (!ownership) continue;
      if (scope.projectId !== undefined && scope.projectId !== ownership.projectId) continue;
      if (!ownership.projectId) {
        if (scope.ownerId && ownership.ownerId !== scope.ownerId) continue;
        resolved.set(id, scope);
        continue;
      }
      const project = await readProject(ownership.projectId);
      if (!project) continue;
      if (ownership.ownerId && project.ownerId && ownership.ownerId !== project.ownerId) continue;
      if (scope.ownerId && (ownership.ownerId ?? project.ownerId) !== scope.ownerId) continue;
      resolved.set(
        id,
        scope.ownerId && !ownership.ownerId ? { projectId: ownership.projectId } : scope,
      );
    }
    return resolved;
  };
  /** 先在完整已授权列表过滤再分页，使总数与页面内容不会泄露冲突资产。 */
  const filtered = async (scope: AssetScope = {}, options: AssetListOptions = {}) => {
    const entries = await store.list(scope, { ...options, page: undefined, pageSize: undefined });
    const scopes = await Promise.all(entries.map((asset) => resolveScope(asset.id, scope)));
    return entries.filter((_asset, index) => scopes[index] !== null);
  };
  return {
    // 路由已核验请求人是该项目所有者，仓库还会在计数和取页时核对项目关系。
    ...(store.listAuthorizedProjectOnlyPage
      ? { listAuthorizedProjectOnlyPage: store.listAuthorizedProjectOnlyPage.bind(store) }
      : {}),
    ...(typeof store.listAuthorizedProjectPage === 'function'
      ? {
          /** 只把已核验的标准 project + personal 查询交给 SQL 权限分页；其它组合沿用逐项鉴权。 */
          async listPage(scopes: readonly AssetScope[], options: AssetListOptions = {}) {
            const input = authorizedProjectPageInput(scopes);
            if (input) {
              const project = await projects.get(input.projectId, { ownerId: input.ownerId });
              if (project?.id === input.projectId && project.ownerId === input.ownerId) {
                return store.listAuthorizedProjectPage!(input, options);
              }
            }
            const { page, pageSize } = assetPageOptions(options);
            const lists = await Promise.all(scopes.map((scope) => filtered(scope, options)));
            const assets = [...new Map(lists.flat().map((asset) => [asset.id, asset])).values()];
            const start = (page - 1) * pageSize;
            return {
              assets: assets.slice(start, start + pageSize),
              total: assets.length,
              page,
              pageSize,
            };
          },
        }
      : {}),
    create: (input) => store.create(input),
    ...(store.createFromUploadFile
      ? { createFromUploadFile: store.createFromUploadFile.bind(store) }
      : {}),
    // 到期清理与孤儿回收是全库维护动作，不经过单资源授权检查，直接透传给底层仓库。
    ...(store.expireGeneratedAssets
      ? { expireGeneratedAssets: (now?: number) => store.expireGeneratedAssets!(now) }
      : {}),
    ...(store.pruneOrphanAssets
      ? { pruneOrphanAssets: (now?: number) => store.pruneOrphanAssets!(now) }
      : {}),
    async list(scope, options = {}) {
      const entries = await filtered(scope, options);
      return options.page && options.pageSize
        ? entries.slice((options.page - 1) * options.pageSize, options.page * options.pageSize)
        : entries;
    },
    async count(scope, options) {
      return (await filtered(scope, options)).length;
    },
    ...(store.getMetadata
      ? {
          async getMetadata(id, scope) {
            const resolved = await resolveScope(id, scope);
            return resolved ? store.getMetadata!(id, resolved) : undefined;
          },
        }
      : {}),
    ...(store.getMetadataMany
      ? {
          async getMetadataMany(ids, scope) {
            const resolved = await resolveScopesBatch(ids, scope);
            const result = new Map();
            for (const group of groupIdsByScope(resolved)) {
              const batch = await store.getMetadataMany!(group.ids, group.scope);
              for (const [id, asset] of batch) result.set(id, asset);
            }
            return result;
          },
        }
      : {}),
    ...(store.hasContent
      ? {
          async hasContent(id, selector, scope) {
            const resolved = await resolveScope(id, scope);
            return resolved ? store.hasContent!(id, selector, resolved) : false;
          },
        }
      : {}),
    async get(id, scope) {
      const resolved = await resolveScope(id, scope);
      return resolved ? store.get(id, resolved) : undefined;
    },
    ...(store.getContentSource
      ? {
          async getContentSource(id, scope) {
            const resolved = await resolveScope(id, scope);
            return resolved ? store.getContentSource!(id, resolved) : undefined;
          },
        }
      : {}),
    async delete(id, scope) {
      const resolved = await resolveScope(id, scope);
      return resolved ? store.delete(id, resolved) : false;
    },
    ...(store.deleteBatch
      ? {
          async deleteBatch(
            targets: readonly AssetDeletionTarget[],
            options?: AssetBatchDeleteOptions,
          ) {
            // 逐项沿用单删的授权规则。只在本次请求内合并同一项目的归属查询。
            const projectReads = new Map<string, ReturnType<ProjectStore['get']>>();
            const readProject = (projectId: string) => {
              let pending = projectReads.get(projectId);
              if (!pending) {
                pending = projects.get(projectId);
                projectReads.set(projectId, pending);
              }
              return pending;
            };
            const allowed: AssetDeletionTarget[] = [];
            // 同一批并发的 findUnique 可由 Prisma 合并，限制旧适配器的同时查询数。
            const batchSize = 32;
            for (let i = 0; i < targets.length; i += batchSize) {
              const batch = targets.slice(i, i + batchSize);
              const checked = await Promise.all(
                batch.map(({ id, scope }) => resolveAccess(id, scope, readProject)),
              );
              for (const target of checked) if (target) allowed.push(target);
            }
            return allowed.length ? store.deleteBatch!(allowed, options) : [];
          },
        }
      : {}),
    async createVersion(id, input, scope) {
      const resolved = await resolveScope(id, scope);
      return resolved ? store.createVersion(id, input, resolved) : undefined;
    },
    async listVersions(id, scope) {
      const resolved = await resolveScope(id, scope);
      return resolved ? store.listVersions(id, resolved) : [];
    },
    ...(store.listVersionsMany
      ? {
          async listVersionsMany(ids, scope) {
            const resolved = await resolveScopesBatch(ids, scope);
            const result = new Map();
            for (const group of groupIdsByScope(resolved)) {
              const batch = await store.listVersionsMany!(group.ids, group.scope);
              for (const [id, versions] of batch) result.set(id, versions);
            }
            return result;
          },
        }
      : {}),
    async getVersionContent(id, version, scope) {
      const resolved = await resolveScope(id, scope);
      return resolved ? store.getVersionContent(id, version, resolved) : undefined;
    },
    ...(store.getVideoPreviewSource
      ? {
          async getVideoPreviewSource(id, version, scope) {
            const resolved = await resolveScope(id, scope);
            return resolved ? store.getVideoPreviewSource!(id, version, resolved) : undefined;
          },
        }
      : {}),
    ...(store.getVersionContentSource
      ? {
          async getVersionContentSource(id, version, scope) {
            const resolved = await resolveScope(id, scope);
            return resolved ? store.getVersionContentSource!(id, version, resolved) : undefined;
          },
        }
      : {}),
    async getDerivative(id, kind, scope) {
      const resolved = await resolveScope(id, scope);
      return resolved ? store.getDerivative(id, kind, resolved) : undefined;
    },
    ...(store.getDerivativeForVersion
      ? {
          async getDerivativeForVersion(id, kind, version, scope) {
            const resolved = await resolveScope(id, scope);
            return resolved
              ? store.getDerivativeForVersion!(id, kind, version, resolved)
              : undefined;
          },
        }
      : {}),
    ...(store.putDerivative
      ? {
          async putDerivative(id, kind, input, scope) {
            const resolved = await resolveScope(id, scope);
            return resolved ? store.putDerivative!(id, kind, input, resolved) : undefined;
          },
        }
      : {}),
    async update(id, input, scope) {
      const resolved = await resolveScope(id, scope);
      return resolved ? store.update(id, input, resolved) : undefined;
    },
    async setArchived(id, archived, scope) {
      const resolved = await resolveScope(id, scope);
      return resolved ? store.setArchived(id, archived, resolved) : undefined;
    },
    ...(store.createPresignedGetUrl
      ? {
          async createPresignedGetUrl(id, options, scope) {
            const resolved = await resolveScope(id, scope);
            return resolved ? store.createPresignedGetUrl!(id, options, resolved) : undefined;
          },
        }
      : {}),
    ...(store.listManagement
      ? { listManagement: (scope?: AssetScope) => store.listManagement!(scope) }
      : {}),
    getOwnership: (id) => store.getOwnership!(id),
    ...(store.getOwnershipMany
      ? { getOwnershipMany: (ids: readonly string[]) => store.getOwnershipMany!(ids) }
      : {}),
  };
}

function groupIdsByScope(
  resolved: Map<string, AssetScope>,
): Array<{ scope: AssetScope; ids: string[] }> {
  const buckets = new Map<string, { scope: AssetScope; ids: string[] }>();
  for (const [id, scope] of resolved) {
    const key = JSON.stringify([
      scope.projectId ?? null,
      scope.projectId === undefined,
      scope.ownerId ?? '',
    ]);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { scope, ids: [] };
      buckets.set(key, bucket);
    }
    bucket.ids.push(id);
  }
  return [...buckets.values()];
}

/**
 * 只识别路由的精确双范围合同，拒绝缺少身份、空项目、多余授权字段和不同的 scope 顺序。
 * 未匹配只表示无法证明快路径等价，调用方仍需走原有权限过滤，不能直接调用底层 listPage。
 */
function authorizedProjectPageInput(
  scopes: readonly AssetScope[],
): AuthorizedProjectAssetPageInput | undefined {
  if (scopes.length !== 2) return undefined;
  const [project, personal] = scopes;
  if (
    !project ||
    !personal ||
    Object.keys(project).length !== 1 ||
    Object.keys(project).some((key) => key !== 'projectId') ||
    typeof project.projectId !== 'string' ||
    !project.projectId.trim() ||
    Object.keys(personal).length !== 2 ||
    Object.keys(personal).some((key) => key !== 'projectId' && key !== 'ownerId') ||
    personal.projectId !== null ||
    typeof personal.ownerId !== 'string' ||
    !personal.ownerId.trim()
  )
    return undefined;
  return { projectId: project.projectId, ownerId: personal.ownerId };
}
