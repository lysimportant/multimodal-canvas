import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { Prisma, PrismaClient } from '@prisma/client';
import { canvasGroupSchema, nodeDataSchema } from '@multimodal-canvas/domain';
import type {
  CanvasDocument,
  CanvasGroup,
  CanvasNode,
  MediaType,
  ModelSelection,
  NodeMode,
} from '@multimodal-canvas/domain';

export type Project = {
  id: string;
  name: string;
  /** 资源授权与后台分组使用的实际项目所有者；历史无归属项目省略。 */
  ownerId?: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
};

export type StoredProject = Project & {
  canvas: CanvasDocument;
  modelDefaults?: ProjectModelDefaults;
};

export type CreateProjectInput = {
  name: string;
};

export type UpdateProjectInput = {
  name?: string;
};

export const INTERNAL_WORKBENCH_PROJECT_NAME = '__lovetv_workbench_internal__';

export type ProjectListOptions = {
  includeArchived?: boolean;
  includeInternal?: boolean;
};

/** Project-scoped model aliases. Omitted media types inherit global settings. */
export type ProjectModelDefaults = Partial<Record<MediaType, string | ModelSelection>>;

/** PATCH input; null or an empty string removes a project override. */
export type UpdateProjectModelDefaultsInput = Partial<
  Record<MediaType, string | ModelSelection | null>
>;

/** Optional request scope used by authenticated API callers. */
export type ProjectScope = {
  ownerId?: string;
};

export type CanvasPositionsPatch = {
  revision: number;
  positions: { id: string; x: number; y: number }[];
};

export type CanvasLayoutPatch = CanvasPositionsPatch & {
  groupPositions: CanvasPositionsPatch['positions'];
};

export type CanvasNodeChangeCounts = {
  updated: number;
  moved: number;
  resized: number;
  removedStale: number;
  parametersPresenceChanged: number;
};

type UpdateCanvasOptions = {
  assetValidation: 'changed';
  /** 每个请求传入全零计数，Prisma 在差异写入事务成功后回填。 */
  nodeChanges?: CanvasNodeChangeCounts;
};

export interface ProjectStore {
  create(input: CreateProjectInput, scope?: ProjectScope): Promise<Project>;
  list(scope?: ProjectScope, options?: ProjectListOptions): Promise<Project[]>;
  get(id: string, scope?: ProjectScope): Promise<Project | undefined>;
  update(id: string, input: UpdateProjectInput, scope?: ProjectScope): Promise<Project | undefined>;
  setArchived(id: string, archived: boolean, scope?: ProjectScope): Promise<Project | undefined>;
  delete(id: string, scope?: ProjectScope): Promise<boolean>;
  getCanvas(id: string, scope?: ProjectScope): Promise<CanvasDocument | undefined>;
  getCanvasRevision?(id: string, scope?: ProjectScope): Promise<number | undefined>;
  /** 按 revision 保存画布；导入传入的默认模型与画布一并提交，任一写入失败不得部分生效。 */
  updateCanvas(
    id: string,
    document: CanvasDocument,
    scope?: ProjectScope,
    modelDefaults?: UpdateProjectModelDefaultsInput,
    options?: UpdateCanvasOptions,
  ): Promise<CanvasDocument>;
  updateCanvasPositions?(
    id: string,
    patch: CanvasPositionsPatch,
    scope?: ProjectScope,
  ): Promise<number>;
  updateCanvasLayout?(id: string, patch: CanvasLayoutPatch, scope?: ProjectScope): Promise<number>;
  getModelDefaults(id: string, scope?: ProjectScope): Promise<ProjectModelDefaults | undefined>;
  updateModelDefaults(
    id: string,
    defaults: UpdateProjectModelDefaultsInput,
    scope?: ProjectScope,
  ): Promise<ProjectModelDefaults>;
  close?(): Promise<void>;
}

export class ProjectStoreError extends Error {
  constructor(
    public readonly code:
      | 'not_found'
      | 'revision_conflict'
      | 'invalid_asset'
      | 'incompatible_canvas'
      | 'invalid_positions',
    message: string,
    public readonly revision?: number,
  ) {
    super(message);
  }
}

function assertValidCanvasPositions(positions: CanvasPositionsPatch['positions']): void {
  if (positions.length === 0) {
    throw new ProjectStoreError('invalid_positions', 'canvas positions are empty');
  }

  const ids = new Set<string>();
  for (const { id, x, y } of positions) {
    if (!id || ids.has(id) || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new ProjectStoreError(
        'invalid_positions',
        'canvas positions require unique IDs and finite coordinates',
      );
    }
    ids.add(id);
  }
}

function moveCanvasGroups(
  stored: unknown,
  positions: CanvasLayoutPatch['groupPositions'],
): CanvasGroup[] {
  if (!canvasGroupSchema.array().safeParse(stored).success) {
    throw new ProjectStoreError('invalid_positions', 'canvas groups are missing or invalid');
  }
  // 校验后仍从原始 JSON 复制，避免解析器裁掉扩展字段或规范化组名。
  const pending = new Map(positions.map(({ id, x, y }) => [id, { x, y }]));
  const seen = new Set<string>();
  const groups = (stored as CanvasGroup[]).map((group) => {
    if (seen.has(group.id)) {
      throw new ProjectStoreError('invalid_positions', 'canvas group IDs must be unique');
    }
    seen.add(group.id);
    const position = pending.get(group.id);
    if (!position) return group;
    pending.delete(group.id);
    return { ...group, position: { ...group.position, ...position } };
  });
  if (pending.size) {
    throw new ProjectStoreError('invalid_positions', 'canvas positions reference a missing group');
  }
  return groups;
}

/** 标签和位置不改变素材绑定；同一 ID 换固定版本、类型或模式则是新绑定。 */
export function isSameCanvasAssetBinding(
  previous: Pick<CanvasNode['data'], 'assetId' | 'contentUrl' | 'mediaType' | 'mode'> | undefined,
  next: Pick<CanvasNode['data'], 'assetId' | 'contentUrl' | 'mediaType' | 'mode'>,
): boolean {
  return (
    previous !== undefined &&
    previous.assetId === next.assetId &&
    previous.contentUrl === next.contentUrl &&
    previous.mediaType === next.mediaType &&
    previous.mode === next.mode
  );
}

export class MemoryProjectStore implements ProjectStore {
  private readonly projects = new Map<string, StoredProject>();
  private readonly modelDefaults = new Map<string, ProjectModelDefaults>();
  private lastTimestamp = 0;

  async create(input: CreateProjectInput, scope: ProjectScope = {}): Promise<Project> {
    const timestamp = this.nextTimestamp();
    const project: StoredProject = {
      id: `project_${randomUUID()}`,
      name: input.name,
      createdAt: timestamp,
      updatedAt: timestamp,
      canvas: { revision: 0, nodes: [], edges: [] },
      ...(scope.ownerId ? { ownerId: scope.ownerId } : {}),
    };
    this.projects.set(project.id, project);
    return project;
  }

  async list(scope: ProjectScope = {}, options: ProjectListOptions = {}): Promise<Project[]> {
    return [...this.projects.values()]
      .filter(
        (project) =>
          (!scope.ownerId || project.ownerId === scope.ownerId) &&
          (options.includeArchived || !project.archivedAt) &&
          (options.includeInternal || project.name !== INTERNAL_WORKBENCH_PROJECT_NAME),
      )
      .sort((left, right) => {
        const updatedOrder = right.updatedAt.localeCompare(left.updatedAt);
        if (updatedOrder !== 0) return updatedOrder;
        const createdOrder = right.createdAt.localeCompare(left.createdAt);
        return createdOrder !== 0 ? createdOrder : right.id.localeCompare(left.id);
      })
      .map(({ canvas: _canvas, ...summary }) => summary);
  }

  async get(id: string, scope: ProjectScope = {}): Promise<Project | undefined> {
    const project = this.projects.get(id);
    if (!project || (scope.ownerId && project.ownerId !== scope.ownerId)) return undefined;
    const { canvas: _canvas, ...summary } = project;
    return summary;
  }

  async update(
    id: string,
    input: UpdateProjectInput,
    scope: ProjectScope = {},
  ): Promise<Project | undefined> {
    const project = this.projects.get(id);
    if (!project || (scope.ownerId && project.ownerId !== scope.ownerId)) return undefined;
    const next: StoredProject = {
      ...project,
      ...(input.name === undefined ? {} : { name: input.name }),
      updatedAt: this.nextTimestamp(),
    };
    this.projects.set(id, next);
    const { canvas: _canvas, ...summary } = next;
    return summary;
  }

  async setArchived(
    id: string,
    archived: boolean,
    scope: ProjectScope = {},
  ): Promise<Project | undefined> {
    const project = this.projects.get(id);
    if (!project || (scope.ownerId && project.ownerId !== scope.ownerId)) return undefined;
    const next: StoredProject = {
      ...project,
      updatedAt: this.nextTimestamp(),
      ...(archived ? { archivedAt: new Date().toISOString() } : { archivedAt: undefined }),
    };
    this.projects.set(id, next);
    const { canvas: _canvas, ...summary } = next;
    return summary;
  }

  async delete(id: string, scope: ProjectScope = {}): Promise<boolean> {
    const project = this.projects.get(id);
    if (
      !project ||
      (scope.ownerId && project.ownerId !== scope.ownerId) ||
      project.name === INTERNAL_WORKBENCH_PROJECT_NAME
    ) {
      return false;
    }
    this.projects.delete(id);
    this.modelDefaults.delete(id);
    return true;
  }

  async getCanvas(id: string, scope: ProjectScope = {}): Promise<CanvasDocument | undefined> {
    const project = this.projects.get(id);
    if (!project || (scope.ownerId && project.ownerId !== scope.ownerId)) return undefined;
    return project.canvas;
  }

  async getCanvasRevision(id: string, scope: ProjectScope = {}): Promise<number | undefined> {
    const project = this.projects.get(id);
    if (!project || (scope.ownerId && project.ownerId !== scope.ownerId)) return undefined;
    return project.canvas.revision;
  }

  async updateCanvas(
    id: string,
    document: CanvasDocument,
    scope: ProjectScope = {},
    modelDefaults?: UpdateProjectModelDefaultsInput,
  ): Promise<CanvasDocument> {
    const project = this.projects.get(id);
    if (!project || (scope.ownerId && project.ownerId !== scope.ownerId)) {
      throw new ProjectStoreError('not_found', 'project not found');
    }
    if (document.revision !== project.canvas.revision) {
      throw new ProjectStoreError(
        'revision_conflict',
        'canvas revision is stale',
        project.canvas.revision,
      );
    }
    assertCanvasGroupsPreserved(project.canvas.groups, document);

    const nextCanvas: CanvasDocument = {
      ...document,
      revision: project.canvas.revision + 1,
    };
    const nextDefaults = modelDefaults
      ? applyModelDefaults(this.modelDefaults.get(id) ?? {}, modelDefaults)
      : undefined;
    const updatedAt = this.nextTimestamp();
    this.projects.set(id, { ...project, updatedAt, canvas: nextCanvas });
    if (nextDefaults) this.modelDefaults.set(id, nextDefaults);
    return nextCanvas;
  }

  updateCanvasPositions(id: string, patch: CanvasPositionsPatch, scope?: ProjectScope) {
    return this.writeCanvasPositions(id, patch, scope);
  }

  updateCanvasLayout(id: string, patch: CanvasLayoutPatch, scope?: ProjectScope) {
    return this.writeCanvasPositions(id, patch, scope, patch.groupPositions);
  }

  private async writeCanvasPositions(
    id: string,
    patch: CanvasPositionsPatch,
    scope: ProjectScope = {},
    groupPositions?: CanvasLayoutPatch['groupPositions'],
  ): Promise<number> {
    if (groupPositions) assertValidCanvasPositions(groupPositions);
    if (!groupPositions || patch.positions.length) assertValidCanvasPositions(patch.positions);
    const project = this.projects.get(id);
    if (!project || (scope.ownerId && project.ownerId !== scope.ownerId)) {
      throw new ProjectStoreError('not_found', 'project not found');
    }
    if (patch.revision !== project.canvas.revision) {
      throw new ProjectStoreError(
        'revision_conflict',
        'canvas revision is stale',
        project.canvas.revision,
      );
    }

    const groups = groupPositions && moveCanvasGroups(project.canvas.groups, groupPositions);
    const positionsById = new Map(patch.positions.map(({ id, x, y }) => [id, { x, y }]));
    const nodes = project.canvas.nodes.map((node) => {
      const position = positionsById.get(node.id);
      if (!position) return node;
      positionsById.delete(node.id);
      return { ...node, position };
    });
    if (positionsById.size !== 0) {
      throw new ProjectStoreError('invalid_positions', 'canvas positions reference a missing node');
    }

    const revision = patch.revision + 1;
    this.projects.set(id, {
      ...project,
      canvas: { ...project.canvas, revision, nodes, ...(groups && { groups }) },
      updatedAt: this.nextTimestamp(),
    });
    return revision;
  }

  async getModelDefaults(
    id: string,
    scope: ProjectScope = {},
  ): Promise<ProjectModelDefaults | undefined> {
    const project = this.projects.get(id);
    if (!project || (scope.ownerId && project.ownerId !== scope.ownerId)) return undefined;
    return cloneModelDefaults(this.modelDefaults.get(id) ?? {});
  }

  async updateModelDefaults(
    id: string,
    defaults: UpdateProjectModelDefaultsInput,
    scope: ProjectScope = {},
  ): Promise<ProjectModelDefaults> {
    const project = this.projects.get(id);
    if (!project || (scope.ownerId && project.ownerId !== scope.ownerId)) {
      throw new ProjectStoreError('not_found', 'project not found');
    }
    const next = applyModelDefaults(this.modelDefaults.get(id) ?? {}, defaults);
    this.modelDefaults.set(id, next);
    this.projects.set(id, { ...project, updatedAt: this.nextTimestamp() });
    return cloneModelDefaults(next);
  }

  private nextTimestamp(): string {
    this.lastTimestamp = Math.max(Date.now(), this.lastTimestamp + 1);
    return new Date(this.lastTimestamp).toISOString();
  }
}

type FileProjectStoreOptions = {
  /** JSON file used when PostgreSQL is not configured (defaults to .data/projects.json). */
  filePath?: string;
};

type PersistedProjectStore = {
  version: 1;
  projects: StoredProject[];
};

/**
 * Small durable project store for local development without PostgreSQL.
 *
 * The API's default test store remains in-memory; this adapter is only wired
 * by the production entrypoint when DATABASE_URL is absent, so an API restart
 * does not invalidate the project id kept by the Web client.
 */
export class FileProjectStore implements ProjectStore {
  private readonly projects = new Map<string, StoredProject>();
  private readonly filePath: string;
  private readonly ready: Promise<void>;
  private writeChain: Promise<void> = Promise.resolve();
  private lastTimestamp = 0;

  constructor(options: FileProjectStoreOptions = {}) {
    this.filePath = resolve(
      options.filePath ?? process.env.PROJECT_STORAGE_FILE ?? '.data/projects.json',
    );
    this.ready = this.load();
  }

  async create(input: CreateProjectInput, scope: ProjectScope = {}): Promise<Project> {
    await this.ready;
    const timestamp = this.nextTimestamp();
    const project: StoredProject = {
      id: `project_${randomUUID()}`,
      name: input.name,
      createdAt: timestamp,
      updatedAt: timestamp,
      canvas: { revision: 0, nodes: [], edges: [] },
      ...(scope.ownerId ? { ownerId: scope.ownerId } : {}),
    };
    this.projects.set(project.id, project);
    await this.persist();
    return this.summary(project);
  }

  async list(scope: ProjectScope = {}, options: ProjectListOptions = {}): Promise<Project[]> {
    await this.ready;
    return [...this.projects.values()]
      .filter(
        (project) =>
          (!scope.ownerId || project.ownerId === scope.ownerId) &&
          (options.includeArchived || !project.archivedAt) &&
          (options.includeInternal || project.name !== INTERNAL_WORKBENCH_PROJECT_NAME),
      )
      .sort(compareProjects)
      .map((project) => this.summary(project));
  }

  async get(id: string, scope: ProjectScope = {}): Promise<Project | undefined> {
    await this.ready;
    const project = this.projects.get(id);
    if (!project || (scope.ownerId && project.ownerId !== scope.ownerId)) return undefined;
    return this.summary(project);
  }

  async update(
    id: string,
    input: UpdateProjectInput,
    scope: ProjectScope = {},
  ): Promise<Project | undefined> {
    await this.ready;
    const project = this.projects.get(id);
    if (!project || (scope.ownerId && project.ownerId !== scope.ownerId)) return undefined;
    const updated: StoredProject = {
      ...project,
      ...(input.name === undefined ? {} : { name: input.name }),
      updatedAt: this.nextTimestamp(),
    };
    this.projects.set(id, updated);
    await this.persist();
    return this.summary(updated);
  }

  async setArchived(
    id: string,
    archived: boolean,
    scope: ProjectScope = {},
  ): Promise<Project | undefined> {
    await this.ready;
    const project = this.projects.get(id);
    if (!project || (scope.ownerId && project.ownerId !== scope.ownerId)) return undefined;
    const updated: StoredProject = {
      ...project,
      updatedAt: this.nextTimestamp(),
      ...(archived ? { archivedAt: new Date().toISOString() } : { archivedAt: undefined }),
    };
    this.projects.set(id, updated);
    await this.persist();
    return this.summary(updated);
  }

  async delete(id: string, scope: ProjectScope = {}): Promise<boolean> {
    await this.ready;
    const project = this.projects.get(id);
    if (
      !project ||
      (scope.ownerId && project.ownerId !== scope.ownerId) ||
      project.name === INTERNAL_WORKBENCH_PROJECT_NAME
    ) {
      return false;
    }
    this.projects.delete(id);
    await this.persist();
    return true;
  }

  async getCanvas(id: string, scope: ProjectScope = {}): Promise<CanvasDocument | undefined> {
    await this.ready;
    const project = this.projects.get(id);
    if (!project || (scope.ownerId && project.ownerId !== scope.ownerId)) return undefined;
    return structuredClone(project.canvas);
  }

  async getCanvasRevision(id: string, scope: ProjectScope = {}): Promise<number | undefined> {
    await this.ready;
    const project = this.projects.get(id);
    if (!project || (scope.ownerId && project.ownerId !== scope.ownerId)) return undefined;
    return project.canvas.revision;
  }

  async updateCanvas(
    id: string,
    document: CanvasDocument,
    scope: ProjectScope = {},
    modelDefaults?: UpdateProjectModelDefaultsInput,
  ): Promise<CanvasDocument> {
    await this.ready;
    const project = this.projects.get(id);
    if (!project || (scope.ownerId && project.ownerId !== scope.ownerId)) {
      throw new ProjectStoreError('not_found', 'project not found');
    }
    if (document.revision !== project.canvas.revision) {
      throw new ProjectStoreError(
        'revision_conflict',
        'canvas revision is stale',
        project.canvas.revision,
      );
    }
    assertCanvasGroupsPreserved(project.canvas.groups, document);

    const nextCanvas: CanvasDocument = {
      ...structuredClone(document),
      revision: project.canvas.revision + 1,
    };
    const updated = {
      ...project,
      updatedAt: this.nextTimestamp(),
      canvas: nextCanvas,
      ...(modelDefaults
        ? { modelDefaults: applyModelDefaults(project.modelDefaults ?? {}, modelDefaults) }
        : {}),
    };
    this.projects.set(id, updated);
    try {
      await this.persist();
    } catch (error) {
      // 单次导入失败恢复内存快照；不能覆盖随后已排队的更新。
      if (this.projects.get(id) === updated) this.projects.set(id, project);
      throw error;
    }
    return structuredClone(nextCanvas);
  }

  async getModelDefaults(
    id: string,
    scope: ProjectScope = {},
  ): Promise<ProjectModelDefaults | undefined> {
    await this.ready;
    const project = this.projects.get(id);
    if (!project || (scope.ownerId && project.ownerId !== scope.ownerId)) return undefined;
    return cloneModelDefaults(project.modelDefaults ?? {});
  }

  async updateModelDefaults(
    id: string,
    defaults: UpdateProjectModelDefaultsInput,
    scope: ProjectScope = {},
  ): Promise<ProjectModelDefaults> {
    await this.ready;
    const project = this.projects.get(id);
    if (!project || (scope.ownerId && project.ownerId !== scope.ownerId)) {
      throw new ProjectStoreError('not_found', 'project not found');
    }
    const next = applyModelDefaults(project.modelDefaults ?? {}, defaults);
    this.projects.set(id, {
      ...project,
      updatedAt: this.nextTimestamp(),
      modelDefaults: next,
    });
    await this.persist();
    return cloneModelDefaults(next);
  }

  async close(): Promise<void> {
    await this.ready;
    await this.writeChain;
  }

  private async load(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!isPersistedProjectStore(parsed)) {
        throw new Error(`invalid project storage file: ${this.filePath}`);
      }
      for (const project of parsed.projects) {
        this.projects.set(project.id, project);
        this.lastTimestamp = Math.max(this.lastTimestamp, Date.parse(project.updatedAt));
      }
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return;
      throw error;
    }
  }

  private async persist(): Promise<void> {
    const snapshot = JSON.stringify(
      { version: 1, projects: [...this.projects.values()] } satisfies PersistedProjectStore,
      null,
      2,
    );
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`;
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(this.filePath), { recursive: true });
        await writeFile(tempPath, snapshot, 'utf8');
        try {
          await rename(tempPath, this.filePath);
        } catch (error) {
          // Windows may reject replacing an existing file. Remove only this
          // known target and retry; the temporary snapshot remains recoverable
          // until the rename succeeds.
          if (!isNodeError(error) || !['EEXIST', 'EPERM'].includes(error.code ?? '')) throw error;
          await rm(this.filePath, { force: true });
          await rename(tempPath, this.filePath);
        } finally {
          await rm(tempPath, { force: true });
        }
      });
    await this.writeChain;
  }

  private summary(project: StoredProject): Project {
    return {
      id: project.id,
      name: project.name,
      ...(project.ownerId ? { ownerId: project.ownerId } : {}),
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      ...(project.archivedAt ? { archivedAt: project.archivedAt } : {}),
    };
  }

  private nextTimestamp(): string {
    this.lastTimestamp = Math.max(Date.now(), this.lastTimestamp + 1);
    return new Date(this.lastTimestamp).toISOString();
  }
}

function compareProjects(left: Project, right: Project): number {
  const updatedOrder = right.updatedAt.localeCompare(left.updatedAt);
  if (updatedOrder !== 0) return updatedOrder;
  const createdOrder = right.createdAt.localeCompare(left.createdAt);
  return createdOrder !== 0 ? createdOrder : right.id.localeCompare(left.id);
}

function cloneModelDefaults(defaults: ProjectModelDefaults): ProjectModelDefaults {
  return Object.fromEntries(
    Object.entries(defaults).map(([mediaType, value]) => {
      const selection = normalizeSelection(value);
      return [mediaType, selection.credentialId ? selection : selection.modelAlias];
    }),
  ) as ProjectModelDefaults;
}

function normalizeSelection(value: string | ModelSelection): ModelSelection {
  return typeof value === 'string'
    ? { modelAlias: value.trim() }
    : {
        modelAlias: value.modelAlias.trim(),
        ...(value.credentialId ? { credentialId: value.credentialId } : {}),
      };
}

function applyModelDefaults(
  current: ProjectModelDefaults,
  input: UpdateProjectModelDefaultsInput,
): ProjectModelDefaults {
  const next = cloneModelDefaults(current);
  for (const mediaType of ['text', 'image', 'audio', 'video'] as const) {
    if (!(mediaType in input)) continue;
    const value = input[mediaType];
    if (
      value === null ||
      value === undefined ||
      (typeof value === 'string' && value.trim() === '') ||
      (typeof value !== 'string' && value.modelAlias.trim() === '')
    )
      delete next[mediaType];
    else next[mediaType] = normalizeSelection(value);
  }
  return next;
}

function mapProjectModelDefaults(
  rows: Array<{
    mediaType: string;
    modelAlias: string;
    credentialId?: string | null;
  }>,
): ProjectModelDefaults {
  const defaults: ProjectModelDefaults = {};
  for (const row of rows) {
    const mediaType = row.mediaType.toLowerCase() as MediaType;
    if (['text', 'image', 'audio', 'video'].includes(mediaType) && row.modelAlias.trim()) {
      defaults[mediaType] = row.credentialId
        ? {
            modelAlias: row.modelAlias,
            ...(row.credentialId ? { credentialId: row.credentialId } : {}),
          }
        : row.modelAlias;
    }
  }
  return defaults;
}

function isPersistedProjectStore(value: unknown): value is PersistedProjectStore {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { version?: unknown; projects?: unknown };
  return (
    candidate.version === 1 &&
    Array.isArray(candidate.projects) &&
    candidate.projects.every(isStoredProject)
  );
}

function isStoredProject(value: unknown): value is StoredProject {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<StoredProject>;
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.name === 'string' &&
    typeof candidate.createdAt === 'string' &&
    typeof candidate.updatedAt === 'string' &&
    Number.isFinite(Date.parse(candidate.createdAt)) &&
    Number.isFinite(Date.parse(candidate.updatedAt)) &&
    (candidate.archivedAt === undefined ||
      (typeof candidate.archivedAt === 'string' &&
        Number.isFinite(Date.parse(candidate.archivedAt)))) &&
    Boolean(candidate.canvas) &&
    typeof candidate.canvas === 'object'
  );
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

const mediaTypeToPrisma = {
  text: 'TEXT',
  image: 'IMAGE',
  audio: 'AUDIO',
  video: 'VIDEO',
} as const satisfies Record<MediaType, string>;

const nodeModeToPrisma = {
  source: 'SOURCE',
  generate: 'GENERATE',
} as const satisfies Record<NodeMode, string>;

/** PostgreSQL-backed project and canvas store used by the production API entrypoint. */
export class PrismaProjectStore implements ProjectStore {
  constructor(private readonly prisma: PrismaClient) {}

  async create(input: CreateProjectInput, scope: ProjectScope = {}): Promise<Project> {
    const project = await this.prisma.project.create({
      data: {
        name: input.name,
        ...(scope.ownerId ? { ownerId: scope.ownerId } : {}),
        canvas: { create: {} },
      },
      select: { id: true, ownerId: true, name: true, createdAt: true, updatedAt: true },
    });
    return mapProject(project);
  }

  async list(scope: ProjectScope = {}, options: ProjectListOptions = {}): Promise<Project[]> {
    const projects = await this.prisma.project.findMany({
      where: {
        ...(scope.ownerId ? { ownerId: scope.ownerId } : {}),
        ...(options.includeArchived ? {} : { archivedAt: null }),
        ...(options.includeInternal ? {} : { name: { not: INTERNAL_WORKBENCH_PROJECT_NAME } }),
      },
      orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        ownerId: true,
        name: true,
        createdAt: true,
        updatedAt: true,
        archivedAt: true,
      },
    });
    return projects.map(mapProject);
  }

  async get(id: string, scope: ProjectScope = {}): Promise<Project | undefined> {
    const project = scope.ownerId
      ? await this.prisma.project.findFirst({ where: { id, ownerId: scope.ownerId } })
      : await this.prisma.project.findUnique({
          where: { id },
          select: {
            id: true,
            ownerId: true,
            name: true,
            createdAt: true,
            updatedAt: true,
            archivedAt: true,
          },
        });
    return project ? mapProject(project) : undefined;
  }

  async update(
    id: string,
    input: UpdateProjectInput,
    scope: ProjectScope = {},
  ): Promise<Project | undefined> {
    const project = scope.ownerId
      ? await this.prisma.project.findFirst({ where: { id, ownerId: scope.ownerId } })
      : await this.prisma.project.findUnique({ where: { id } });
    if (!project) return undefined;
    const updated = await this.prisma.project.update({
      where: { id },
      data: { ...(input.name === undefined ? {} : { name: input.name }) },
      select: {
        id: true,
        ownerId: true,
        name: true,
        createdAt: true,
        updatedAt: true,
        archivedAt: true,
      },
    });
    return mapProject(updated);
  }

  async setArchived(
    id: string,
    archived: boolean,
    scope: ProjectScope = {},
  ): Promise<Project | undefined> {
    const project = scope.ownerId
      ? await this.prisma.project.findFirst({ where: { id, ownerId: scope.ownerId } })
      : await this.prisma.project.findUnique({ where: { id } });
    if (!project) return undefined;
    const updated = await this.prisma.project.update({
      where: { id },
      data: { archivedAt: archived ? new Date() : null },
      select: {
        id: true,
        ownerId: true,
        name: true,
        createdAt: true,
        updatedAt: true,
        archivedAt: true,
      },
    });
    return mapProject(updated);
  }

  async delete(id: string, scope: ProjectScope = {}): Promise<boolean> {
    const project = await this.prisma.project.findFirst({
      where: { id, ...(scope.ownerId ? { ownerId: scope.ownerId } : {}) },
      select: { id: true, name: true },
    });
    if (!project || project.name === INTERNAL_WORKBENCH_PROJECT_NAME) return false;
    await this.prisma.project.delete({ where: { id: project.id } });
    return true;
  }

  async getCanvas(id: string, scope: ProjectScope = {}): Promise<CanvasDocument | undefined> {
    const canvas = scope.ownerId
      ? await this.prisma.canvas.findFirst({
          where: { projectId: id, project: { ownerId: scope.ownerId } },
          include: { nodes: true, edges: true },
        })
      : await this.prisma.canvas.findUnique({
          where: { projectId: id },
          include: { nodes: true, edges: true },
        });
    return canvas ? mapCanvas(canvas) : undefined;
  }

  async getCanvasRevision(id: string, scope: ProjectScope = {}): Promise<number | undefined> {
    const canvas = scope.ownerId
      ? await this.prisma.canvas.findFirst({
          where: { projectId: id, project: { ownerId: scope.ownerId } },
          select: { revision: true },
        })
      : await this.prisma.canvas.findUnique({
          where: { projectId: id },
          select: { revision: true },
        });
    return canvas?.revision;
  }

  async updateCanvas(
    id: string,
    document: CanvasDocument,
    scope: ProjectScope = {},
    modelDefaults?: UpdateProjectModelDefaultsInput,
    options?: UpdateCanvasOptions,
  ): Promise<CanvasDocument> {
    const nextRevision = document.revision + 1;
    const nextDocument: CanvasDocument = { ...document, revision: nextRevision };
    const requestedNodeChanges = options?.nodeChanges;
    let nodeChanges: CanvasNodeChangeCounts | undefined;

    await this.prisma.$transaction(
      async (transaction) => {
        if (scope.ownerId) {
          const project = await transaction.project.findFirst({
            where: { id, ownerId: scope.ownerId },
            select: { id: true },
          });
          if (!project) throw new ProjectStoreError('not_found', 'project not found');
        }
        const canvas = await transaction.canvas.findUnique({
          where: { projectId: id },
          select: { id: true, revision: true, groups: true },
        });
        if (!canvas) throw new ProjectStoreError('not_found', 'project not found');
        if (canvas.revision !== document.revision) {
          throw new ProjectStoreError(
            'revision_conflict',
            'canvas revision is stale',
            canvas.revision,
          );
        }
        assertCanvasGroupsPreserved(readStoredGroups(canvas.groups)?.groups, document);

        const canIncrementalDiff =
          typeof transaction.canvasNode?.findMany === 'function' &&
          typeof transaction.canvasEdge?.findMany === 'function' &&
          typeof transaction.canvasNode?.update === 'function' &&
          typeof transaction.canvasEdge?.update === 'function';

        type ExistingNodeRow = {
          id: string;
          type: string;
          mode: string;
          label: string;
          positionX?: number;
          positionY?: number;
          assetId: string | null;
          contentUrl: string | null;
          data: unknown;
        };
        type ExistingEdgeRow = {
          id: string;
          sourceNodeId: string;
          sourceHandle: string;
          targetNodeId: string;
          targetHandle: string;
          sortOrder: number;
        };

        const boundNodes = document.nodes.filter((node) => node.data.assetId !== undefined);
        const previousBindings = new Map<
          string,
          {
            assetId: string | null;
            data: Pick<CanvasNode['data'], 'assetId' | 'contentUrl' | 'mediaType' | 'mode'>;
          }
        >();
        let existingNodeRows: ExistingNodeRow[] = [];
        let existingEdgeRows: ExistingEdgeRow[] = [];
        if (canIncrementalDiff) {
          [existingNodeRows, existingEdgeRows] = await Promise.all([
            transaction.canvasNode.findMany({
              where: { canvasId: canvas.id },
              select: {
                id: true,
                type: true,
                mode: true,
                label: true,
                positionX: true,
                positionY: true,
                assetId: true,
                contentUrl: true,
                data: true,
              },
            }),
            transaction.canvasEdge.findMany({
              where: { canvasId: canvas.id },
              select: {
                id: true,
                sourceNodeId: true,
                sourceHandle: true,
                targetNodeId: true,
                targetHandle: true,
                sortOrder: true,
              },
            }),
          ]);
          if (options?.assetValidation === 'changed' && boundNodes.length > 0) {
            const existingById = new Map(existingNodeRows.map((row) => [row.id, row]));
            for (const node of boundNodes) {
              const row = existingById.get(node.id);
              if (row) {
                previousBindings.set(row.id, {
                  assetId: row.assetId,
                  data: readExistingAssetBinding(row),
                });
              }
            }
          }
        } else if (options?.assetValidation === 'changed' && boundNodes.length > 0) {
          const rows = await transaction.canvasNode.findMany({
            where: { canvasId: canvas.id, id: { in: boundNodes.map((node) => node.id) } },
            select: {
              id: true,
              type: true,
              mode: true,
              label: true,
              assetId: true,
              contentUrl: true,
              data: true,
            },
          });
          for (const row of rows) {
            previousBindings.set(row.id, {
              assetId: row.assetId,
              data: readExistingAssetBinding(row),
            });
          }
        }
        const existingNodeById = new Map(existingNodeRows.map((row) => [row.id, row]));
        const existingEdgeById = new Map(existingEdgeRows.map((row) => [row.id, row]));
        const unchangedNodeIds = new Set(
          boundNodes
            .filter((node) =>
              isSameCanvasAssetBinding(previousBindings.get(node.id)?.data, node.data),
            )
            .map((node) => node.id),
        );
        const assetIds = [
          ...new Set(
            boundNodes
              .filter((node) => !unchangedNodeIds.has(node.id))
              .map((node) => node.data.assetId!),
          ),
        ];
        if (assetIds.some((assetId) => !isUuid(assetId))) {
          throw new ProjectStoreError('invalid_asset', 'canvas references an invalid asset id');
        }
        if (assetIds.length > 0) {
          const assets = await transaction.asset.findMany({
            where: {
              id: { in: assetIds },
              OR: [
                {
                  projectId: id,
                  // 项目身份已经核验；空 owner 历史资源只能随该项目接续，明确属于他人的资源仍拒绝。
                  ...(scope.ownerId
                    ? {
                        OR: [
                          { ownerId: scope.ownerId },
                          { ownerId: null, project: { ownerId: scope.ownerId } },
                        ],
                      }
                    : {}),
                },
                {
                  projectId: null,
                  ...(scope.ownerId ? { ownerId: scope.ownerId } : {}),
                },
              ],
            },
            select: { id: true },
          });
          if (assets.length !== assetIds.length) {
            throw new ProjectStoreError(
              'invalid_asset',
              'canvas references a missing or unauthorized asset',
            );
          }
        }

        const updated = await transaction.canvas.updateMany({
          where: { id: canvas.id, revision: document.revision },
          data: {
            revision: { increment: 1 },
            // 组与节点、边在同一次 revision 事务里写入，避免任一存储路径静默丢组。
            // 已有分组时拒绝省略 groups 的旧客户端；显式空数组表示解除全部分组。
            groups: (document.groups ?? []) as Prisma.InputJsonValue,
          },
        });
        if (updated.count !== 1) {
          throw new ProjectStoreError(
            'revision_conflict',
            'canvas revision is stale',
            canvas.revision,
          );
        }

        const nextNodeRows = document.nodes.map((node) => ({
          id: node.id,
          canvasId: canvas.id,
          type: mediaTypeToPrisma[node.data.mediaType],
          mode: nodeModeToPrisma[node.data.mode],
          label: node.data.label,
          positionX: node.position.x,
          positionY: node.position.y,
          // 保留数据库已置空的外键及 JSON 中的历史引用。
          assetId: unchangedNodeIds.has(node.id)
            ? previousBindings.get(node.id)!.assetId
            : (node.data.assetId ?? null),
          contentUrl: node.data.contentUrl ?? null,
          data: {
            ...node.data,
            ...(node.width !== undefined ? { __canvasWidth: node.width } : {}),
            ...(node.height !== undefined ? { __canvasHeight: node.height } : {}),
          } as Prisma.InputJsonObject,
        }));
        const nextEdgeRows = document.edges.map((edge) => ({
          id: edge.id,
          canvasId: canvas.id,
          sourceNodeId: edge.sourceNodeId,
          sourceHandle: edge.sourceHandle,
          targetNodeId: edge.targetNodeId,
          targetHandle: edge.targetHandle,
          sortOrder: edge.order,
        }));

        if (!canIncrementalDiff) {
          await transaction.canvasEdge.deleteMany({ where: { canvasId: canvas.id } });
          await transaction.canvasNode.deleteMany({ where: { canvasId: canvas.id } });
          if (nextNodeRows.length > 0) {
            await transaction.canvasNode.createMany({ data: nextNodeRows });
          }
          if (nextEdgeRows.length > 0) {
            await transaction.canvasEdge.createMany({ data: nextEdgeRows });
          }
        } else {
          // 增量差异写入：只删除移除项、插入新增项、更新变更项，避免 100+ 节点画布每次保存全删全插。
          if (requestedNodeChanges) {
            nodeChanges = {
              updated: 0,
              moved: 0,
              resized: 0,
              removedStale: 0,
              parametersPresenceChanged: 0,
            };
          }
          const incomingNodeIds = new Set(document.nodes.map((node) => node.id));
          const incomingEdgeIds = new Set(document.edges.map((edge) => edge.id));
          const deletedEdgeIds = existingEdgeRows
            .filter((edge) => !incomingEdgeIds.has(edge.id))
            .map((edge) => edge.id);
          const deletedNodeIds = existingNodeRows
            .filter((node) => !incomingNodeIds.has(node.id))
            .map((node) => node.id);

          const createdNodes: typeof nextNodeRows = [];
          const updatedNodes: typeof nextNodeRows = [];
          for (const nextRow of nextNodeRows) {
            const existingRow = existingNodeById.get(nextRow.id);
            if (!existingRow) {
              createdNodes.push(nextRow);
              continue;
            }
            const moved =
              existingRow.positionX !== nextRow.positionX ||
              existingRow.positionY !== nextRow.positionY;
            if (
              existingRow.type !== nextRow.type ||
              existingRow.mode !== nextRow.mode ||
              existingRow.label !== nextRow.label ||
              moved ||
              existingRow.assetId !== nextRow.assetId ||
              existingRow.contentUrl !== nextRow.contentUrl ||
              !deepJsonEqual(existingRow.data, nextRow.data)
            ) {
              updatedNodes.push(nextRow);
              if (nodeChanges) {
                nodeChanges.updated += 1;
                if (moved) nodeChanges.moved += 1;
                const previous = isRecord(existingRow.data) ? existingRow.data : undefined;
                const next = nextRow.data;
                if (
                  previous?.__canvasWidth !== next.__canvasWidth ||
                  previous?.__canvasHeight !== next.__canvasHeight
                ) {
                  nodeChanges.resized += 1;
                }
                if (typeof previous?.stale === 'boolean' && next.stale === undefined) {
                  nodeChanges.removedStale += 1;
                }
                if (isRecord(previous?.parameters) !== isRecord(next.parameters)) {
                  nodeChanges.parametersPresenceChanged += 1;
                }
              }
            }
          }

          const createdEdges: typeof nextEdgeRows = [];
          const updatedEdges: typeof nextEdgeRows = [];
          for (const nextEdge of nextEdgeRows) {
            const existingEdge = existingEdgeById.get(nextEdge.id);
            if (!existingEdge) {
              createdEdges.push(nextEdge);
              continue;
            }
            if (
              existingEdge.sourceNodeId !== nextEdge.sourceNodeId ||
              existingEdge.sourceHandle !== nextEdge.sourceHandle ||
              existingEdge.targetNodeId !== nextEdge.targetNodeId ||
              existingEdge.targetHandle !== nextEdge.targetHandle ||
              existingEdge.sortOrder !== nextEdge.sortOrder
            ) {
              updatedEdges.push(nextEdge);
            }
          }

          // 外键安全顺序：先删移除边 -> 再删移除节点 -> 再插新节点 -> 更新变更节点 -> 插新边 -> 更新变更边。
          if (deletedEdgeIds.length > 0) {
            await transaction.canvasEdge.deleteMany({
              where: { canvasId: canvas.id, id: { in: deletedEdgeIds } },
            });
          }
          if (deletedNodeIds.length > 0) {
            await transaction.canvasNode.deleteMany({
              where: { canvasId: canvas.id, id: { in: deletedNodeIds } },
            });
          }
          if (createdNodes.length > 0) {
            await transaction.canvasNode.createMany({ data: createdNodes });
          }
          const UPDATE_BATCH_SIZE = 500;
          if (updatedNodes.length > 1 && typeof transaction.$executeRaw === 'function') {
            for (let i = 0; i < updatedNodes.length; i += UPDATE_BATCH_SIZE) {
              const batch = updatedNodes.slice(i, i + UPDATE_BATCH_SIZE).map((row) => ({
                id: row.id,
                type: row.type,
                mode: row.mode,
                label: row.label,
                positionX: row.positionX,
                positionY: row.positionY,
                assetId: row.assetId,
                contentUrl: row.contentUrl,
                data: row.data,
              }));
              await transaction.$executeRaw(Prisma.sql`
              UPDATE "nodes" AS n
              SET
                "type" = v."type"::"MediaType",
                "mode" = v."mode"::"NodeMode",
                "label" = v."label",
                "positionX" = v."positionX",
                "positionY" = v."positionY",
                "assetId" = v."assetId"::uuid,
                "contentUrl" = v."contentUrl",
                "data" = v."data",
                "updatedAt" = NOW()::timestamp(3)
              FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) AS v(
                "id" text,
                "type" text,
                "mode" text,
                "label" text,
                "positionX" double precision,
                "positionY" double precision,
                "assetId" text,
                "contentUrl" text,
                "data" jsonb
              )
              WHERE n."id" = v."id" AND n."canvasId" = ${canvas.id}::uuid
            `);
            }
          } else {
            for (let i = 0; i < updatedNodes.length; i += 16) {
              await Promise.all(
                updatedNodes.slice(i, i + 16).map((row) =>
                  transaction.canvasNode.update({
                    where: { id: row.id },
                    data: {
                      type: row.type,
                      mode: row.mode,
                      label: row.label,
                      positionX: row.positionX,
                      positionY: row.positionY,
                      assetId: row.assetId,
                      contentUrl: row.contentUrl,
                      data: row.data,
                    },
                  }),
                ),
              );
            }
          }
          if (createdEdges.length > 0) {
            await transaction.canvasEdge.createMany({ data: createdEdges });
          }
          if (updatedEdges.length > 1 && typeof transaction.$executeRaw === 'function') {
            for (let i = 0; i < updatedEdges.length; i += UPDATE_BATCH_SIZE) {
              const batch = updatedEdges.slice(i, i + UPDATE_BATCH_SIZE).map((edge) => ({
                id: edge.id,
                sourceNodeId: edge.sourceNodeId,
                sourceHandle: edge.sourceHandle,
                targetNodeId: edge.targetNodeId,
                targetHandle: edge.targetHandle,
                sortOrder: edge.sortOrder,
              }));
              await transaction.$executeRaw(Prisma.sql`
              UPDATE "edges" AS e
              SET
                "sourceNodeId" = v."sourceNodeId",
                "sourceHandle" = v."sourceHandle",
                "targetNodeId" = v."targetNodeId",
                "targetHandle" = v."targetHandle",
                "sortOrder" = v."sortOrder",
                "updatedAt" = NOW()::timestamp(3)
              FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) AS v(
                "id" text,
                "sourceNodeId" text,
                "sourceHandle" text,
                "targetNodeId" text,
                "targetHandle" text,
                "sortOrder" integer
              )
              WHERE e."id" = v."id" AND e."canvasId" = ${canvas.id}::uuid
            `);
            }
          } else {
            for (let i = 0; i < updatedEdges.length; i += 16) {
              await Promise.all(
                updatedEdges.slice(i, i + 16).map((edge) =>
                  transaction.canvasEdge.update({
                    where: { id: edge.id },
                    data: {
                      sourceNodeId: edge.sourceNodeId,
                      sourceHandle: edge.sourceHandle,
                      targetNodeId: edge.targetNodeId,
                      targetHandle: edge.targetHandle,
                      sortOrder: edge.sortOrder,
                    },
                  }),
                ),
              );
            }
          }
        }

        if (modelDefaults) await writeProjectModelDefaults(transaction, id, modelDefaults);

        // 画布及导入默认模型提交后同步项目排序时间，失败时一起回滚。
        await transaction.project.update({
          where: { id },
          data: { updatedAt: new Date() },
        });
      },
      { maxWait: 5_000, timeout: 15_000 },
    );

    if (requestedNodeChanges && nodeChanges) Object.assign(requestedNodeChanges, nodeChanges);
    return nextDocument;
  }

  updateCanvasPositions(id: string, patch: CanvasPositionsPatch, scope?: ProjectScope) {
    return this.writeCanvasPositions(id, patch, scope);
  }

  updateCanvasLayout(id: string, patch: CanvasLayoutPatch, scope?: ProjectScope) {
    return this.writeCanvasPositions(id, patch, scope, patch.groupPositions);
  }

  private async writeCanvasPositions(
    id: string,
    patch: CanvasPositionsPatch,
    scope: ProjectScope = {},
    groupPositions?: CanvasLayoutPatch['groupPositions'],
  ): Promise<number> {
    if (groupPositions) assertValidCanvasPositions(groupPositions);
    if (!groupPositions || patch.positions.length) assertValidCanvasPositions(patch.positions);
    const projectWhere = { id, ...(scope.ownerId ? { ownerId: scope.ownerId } : {}) };
    const canvasWhere = {
      projectId: id,
      ...(scope.ownerId ? { project: { ownerId: scope.ownerId } } : {}),
    };

    return this.prisma.$transaction(
      async (transaction) => {
        const [canvas] = await transaction.canvas
          .updateManyAndReturn({
            where: { ...canvasWhere, revision: patch.revision },
            data: { revision: { increment: 1 } },
            select: { id: true, revision: true, ...(groupPositions && { groups: true }) },
          })
          .catch((error: unknown) => {
            // Prisma 拒绝无法匹配项目的 UUID 参数，而不会返回零行。
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2023') {
              throw new ProjectStoreError('not_found', 'project not found');
            }
            throw error;
          });
        if (!canvas) {
          const current = await transaction.canvas.findFirst({
            where: canvasWhere,
            select: { revision: true },
          });
          if (!current) throw new ProjectStoreError('not_found', 'project not found');
          throw new ProjectStoreError(
            'revision_conflict',
            'canvas revision is stale',
            current.revision,
          );
        }

        if (groupPositions) {
          const groups = moveCanvasGroups(canvas.groups, groupPositions);
          await transaction.canvas.update({
            where: { id: canvas.id },
            data: { groups },
            select: { id: true },
          });
        }

        const batchSize = 500;
        for (let index = 0; index < patch.positions.length; index += batchSize) {
          const batch = patch.positions
            .slice(index, index + batchSize)
            .map(({ id, x, y }) => ({ id, x, y }));
          const updated = await transaction.$executeRaw(Prisma.sql`
            UPDATE "nodes" AS n
            SET "positionX" = v.x, "positionY" = v.y, "updatedAt" = NOW()::timestamp(3)
            FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) AS v(
              id text, x double precision, y double precision
            )
            WHERE n."id" = v.id AND n."canvasId" = ${canvas.id}::uuid
          `);
          if (updated !== batch.length) {
            throw new ProjectStoreError(
              'invalid_positions',
              'canvas positions reference a missing node',
            );
          }
        }

        const updatedProject = await transaction.project.updateMany({
          where: projectWhere,
          data: { updatedAt: new Date() },
        });
        if (updatedProject.count !== 1) {
          throw new ProjectStoreError('not_found', 'project not found');
        }
        return canvas.revision;
      },
      { maxWait: 5_000, timeout: 15_000 },
    );
  }

  async getModelDefaults(
    id: string,
    scope: ProjectScope = {},
  ): Promise<ProjectModelDefaults | undefined> {
    const project = scope.ownerId
      ? await this.prisma.project.findFirst({
          where: { id, ownerId: scope.ownerId },
          select: { id: true },
        })
      : await this.prisma.project.findUnique({ where: { id }, select: { id: true } });
    if (!project) return undefined;
    const rows = await this.prisma.projectModelDefault.findMany({
      where: { projectId: id },
      orderBy: { mediaType: 'asc' },
      select: { mediaType: true, modelAlias: true, credentialId: true },
    });
    return mapProjectModelDefaults(rows);
  }

  async updateModelDefaults(
    id: string,
    defaults: UpdateProjectModelDefaultsInput,
    scope: ProjectScope = {},
  ): Promise<ProjectModelDefaults> {
    return this.prisma.$transaction(async (transaction) => {
      const project = scope.ownerId
        ? await transaction.project.findFirst({
            where: { id, ownerId: scope.ownerId },
            select: { id: true },
          })
        : await transaction.project.findUnique({ where: { id }, select: { id: true } });
      if (!project) throw new ProjectStoreError('not_found', 'project not found');

      await writeProjectModelDefaults(transaction, id, defaults);

      await transaction.project.update({
        where: { id },
        data: { updatedAt: new Date() },
      });
      const rows = await transaction.projectModelDefault.findMany({
        where: { projectId: id },
        orderBy: { mediaType: 'asc' },
        select: { mediaType: true, modelAlias: true, credentialId: true },
      });
      return mapProjectModelDefaults(rows);
    });
  }

  async close(): Promise<void> {
    await this.prisma.$disconnect();
  }
}

/**
 * 在调用方已核验项目归属的事务内更新默认模型；省略媒体类型保持原值，空值删除覆盖。
 * 数据库或凭据外键错误向外传播，保证与画布导入一起回滚。
 */
async function writeProjectModelDefaults(
  transaction: Prisma.TransactionClient,
  id: string,
  defaults: UpdateProjectModelDefaultsInput,
): Promise<void> {
  for (const mediaType of ['text', 'image', 'audio', 'video'] as const) {
    if (!(mediaType in defaults)) continue;
    const value = defaults[mediaType];
    const prismaMediaType = mediaTypeToPrisma[mediaType];
    if (
      value === null ||
      value === undefined ||
      (typeof value === 'string' && value.trim() === '') ||
      (typeof value !== 'string' && value.modelAlias.trim() === '')
    ) {
      await transaction.projectModelDefault.deleteMany({
        where: { projectId: id, mediaType: prismaMediaType },
      });
      continue;
    }
    const selection = normalizeSelection(value);
    await transaction.projectModelDefault.upsert({
      where: { projectId_mediaType: { projectId: id, mediaType: prismaMediaType } },
      create: {
        projectId: id,
        mediaType: prismaMediaType,
        modelAlias: selection.modelAlias,
        credentialId: selection.credentialId ?? null,
      },
      update: {
        modelAlias: selection.modelAlias,
        credentialId: selection.credentialId ?? null,
      },
    });
  }
}

/** 已有分组时拒绝不支持 groups 的保存请求；显式空数组仍可解除分组。 */
function assertCanvasGroupsPreserved(
  storedGroups: CanvasGroup[] | undefined,
  document: CanvasDocument,
): void {
  if (storedGroups?.length && document.groups === undefined) {
    throw new ProjectStoreError(
      'incompatible_canvas',
      'canvas groups must be included when saving a grouped canvas',
      document.revision,
    );
  }
}

/** 保留实际项目归属供跨存储授权使用，不以调用者身份伪造 owner。 */
function mapProject(project: {
  id: string;
  ownerId?: string | null;
  name: string;
  createdAt: Date;
  updatedAt: Date;
  archivedAt?: Date | null;
}): Project {
  return {
    id: project.id,
    ...(project.ownerId ? { ownerId: project.ownerId } : {}),
    name: project.name,
    createdAt: project.createdAt.toISOString(),
    updatedAt: project.updatedAt.toISOString(),
    ...(project.archivedAt ? { archivedAt: project.archivedAt.toISOString() } : {}),
  };
}

function mapCanvas(canvas: {
  revision: number;
  groups?: unknown;
  nodes: Array<{
    id: string;
    type: string;
    mode: string;
    label: string;
    positionX: number;
    positionY: number;
    assetId: string | null;
    contentUrl: string | null;
    data: unknown;
  }>;
  edges: Array<{
    id: string;
    sourceNodeId: string;
    sourceHandle: string;
    targetNodeId: string;
    targetHandle: string;
    sortOrder: number;
  }>;
}): CanvasDocument {
  return {
    revision: canvas.revision,
    nodes: canvas.nodes.map((node) => {
      const storedDimensions = readStoredDimensions(node.data);
      const data = mapNodeData(node);
      return {
        id: node.id,
        type: data.mediaType,
        position: { x: node.positionX, y: node.positionY },
        ...(storedDimensions.width !== undefined ? { width: storedDimensions.width } : {}),
        ...(storedDimensions.height !== undefined ? { height: storedDimensions.height } : {}),
        data,
      } satisfies CanvasNode;
    }),
    edges: canvas.edges.map((edge) => ({
      id: edge.id,
      sourceNodeId: edge.sourceNodeId,
      sourceHandle: edge.sourceHandle,
      targetNodeId: edge.targetNodeId,
      targetHandle: edge.targetHandle,
      order: edge.sortOrder,
    })),
    ...(readStoredGroups(canvas.groups) ?? {}),
  };
}

/**
 * 读取持久化的组布局。
 *
 * 旧画布该列为 NULL，读取时返回 undefined，让文档保持“没有 groups 字段”的
 * 旧形态；列内容损坏时同样不抛出，避免单个坏字段让整个画布无法打开。
 *
 * @param value 数据库中的 `groups` 列。
 * @returns 合法的组列表，或 undefined 表示按空组处理。
 */
function readStoredGroups(value: unknown): { groups: CanvasGroup[] } | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed = canvasGroupSchema.array().safeParse(value);
  return parsed.success ? { groups: parsed.data } : undefined;
}

/** 读取领域合同内的节点字段，避免持久化回读丢失视频模式、派生动作等执行语义。 */
const nodeDataFields = Object.keys(nodeDataSchema.shape) as Array<keyof CanvasNode['data']>;

function mapNodeData(node: {
  type: string;
  mode: string;
  label: string;
  assetId: string | null;
  contentUrl: string | null;
  data: unknown;
}): CanvasNode['data'] {
  const rawData = isRecord(node.data) ? node.data : {};
  const assetId = rawData.assetId ?? node.assetId;
  const contentUrl = rawData.contentUrl ?? node.contentUrl;
  const fastParsed = nodeDataSchema.safeParse({
    ...rawData,
    label: rawData.label ?? node.label,
    mediaType: rawData.mediaType ?? fromPrismaMediaType(node.type),
    mode: rawData.mode ?? fromPrismaNodeMode(node.mode),
    ...(assetId ? { assetId } : {}),
    ...(contentUrl ? { contentUrl } : {}),
  });
  if (fastParsed.success) return fastParsed.data;

  const parsedData: Record<string, unknown> = {};
  for (const field of nodeDataFields) {
    const parsed = nodeDataSchema.shape[field].safeParse(rawData[field]);
    if (parsed.success) parsedData[field] = parsed.data;
  }

  return nodeDataSchema.parse({
    ...parsedData,
    label: parsedData.label ?? node.label,
    mediaType: parsedData.mediaType ?? fromPrismaMediaType(node.type),
    mode: parsedData.mode ?? fromPrismaNodeMode(node.mode),
    ...((parsedData.assetId ?? node.assetId)
      ? { assetId: parsedData.assetId ?? node.assetId! }
      : {}),
    ...((parsedData.contentUrl ?? node.contentUrl)
      ? { contentUrl: parsedData.contentUrl ?? node.contentUrl! }
      : {}),
  });
}

function readExistingAssetBinding(row: {
  type: string;
  mode: string;
  assetId: string | null;
  contentUrl: string | null;
  data: unknown;
}): Pick<CanvasNode['data'], 'assetId' | 'contentUrl' | 'mediaType' | 'mode'> {
  const rawData = isRecord(row.data) ? row.data : {};
  const assetId =
    typeof rawData.assetId === 'string' ? rawData.assetId : (row.assetId ?? undefined);
  const contentUrl =
    typeof rawData.contentUrl === 'string' ? rawData.contentUrl : (row.contentUrl ?? undefined);
  const rawMediaType = rawData.mediaType;
  const mediaType: MediaType =
    rawMediaType === 'text' ||
    rawMediaType === 'image' ||
    rawMediaType === 'audio' ||
    rawMediaType === 'video'
      ? rawMediaType
      : fromPrismaMediaType(row.type);
  const rawMode = rawData.mode;
  const mode: NodeMode =
    rawMode === 'source' || rawMode === 'generate' ? rawMode : fromPrismaNodeMode(row.mode);
  return {
    ...(assetId !== undefined ? { assetId } : {}),
    ...(contentUrl !== undefined ? { contentUrl } : {}),
    mediaType,
    mode,
  };
}

export function deepJsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }
  const leftIsArray = Array.isArray(left);
  if (leftIsArray !== Array.isArray(right)) return false;
  if (leftIsArray) {
    const leftArr = left as unknown[];
    const rightArr = right as unknown[];
    if (leftArr.length !== rightArr.length) return false;
    for (let i = 0; i < leftArr.length; i += 1) {
      if (!deepJsonEqual(leftArr[i], rightArr[i])) return false;
    }
    return true;
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  let leftDefinedCount = 0;
  for (const key of Object.keys(leftObj)) {
    const value = leftObj[key];
    if (value === undefined) continue;
    leftDefinedCount += 1;
    if (!(key in rightObj) || rightObj[key] === undefined) return false;
    if (!deepJsonEqual(value, rightObj[key])) return false;
  }
  let rightDefinedCount = 0;
  for (const key of Object.keys(rightObj)) {
    if (rightObj[key] !== undefined) rightDefinedCount += 1;
  }
  return leftDefinedCount === rightDefinedCount;
}

function readStoredDimensions(value: unknown): { width?: number; height?: number } {
  if (!value || typeof value !== 'object') return {};
  const candidate = value as { __canvasWidth?: unknown; __canvasHeight?: unknown };
  const width =
    typeof candidate.__canvasWidth === 'number' &&
    Number.isFinite(candidate.__canvasWidth) &&
    candidate.__canvasWidth > 0 &&
    candidate.__canvasWidth <= 10_000
      ? candidate.__canvasWidth
      : undefined;
  const height =
    typeof candidate.__canvasHeight === 'number' &&
    Number.isFinite(candidate.__canvasHeight) &&
    candidate.__canvasHeight > 0 &&
    candidate.__canvasHeight <= 10_000
      ? candidate.__canvasHeight
      : undefined;
  return { width, height };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function fromPrismaMediaType(value: string): MediaType {
  return value.toLowerCase() as MediaType;
}

function fromPrismaNodeMode(value: string): NodeMode {
  const mode = value.toLowerCase();
  return (mode === 'transform' ? 'generate' : mode) as NodeMode;
}

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
