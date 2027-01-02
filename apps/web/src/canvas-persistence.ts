import type { CanvasDocument, CanvasGroup } from '@multimodal-canvas/domain';
import {
  getPersistableNodeDimension,
  getPersistableNodeMimeType,
  normalizeCanvasGroups,
  toCanvasDocument,
  type AssetFlowNode,
  type FlowEdge,
} from './canvas-utils';

/** 不可变画布引用；调用方必须替换被编辑的数组、节点及嵌套数据，不得原地修改。 */
export type CanvasSnapshot = {
  nodes: AssetFlowNode[];
  edges: FlowEdge[];
  groups: CanvasGroup[];
};

/**
 * 与 toCanvasDocument 一致的运行时字段，不参与文档判等或保存。
 * `stale` 只表示本次会话里上游内容改动使既有结果待更新，属于派生提示；
 * 一旦写进画布文档就会随同步永久留存，因此同样只存在于运行时。
 */
const CANVAS_RUNTIME_DATA_KEYS: ReadonlySet<string> = new Set([
  'runStatus',
  'runId',
  'runProgress',
  'runError',
  'upstreamTaskId',
  'nodeTiming',
  'resultTiming',
  'resultAsset',
  'stale',
]);

/** 只比较节点持久化数据的第一层；嵌套编辑由不可变引用体现，不遍历提示词或资源正文。 */
function sameNodeData(a: AssetFlowNode['data'], b: AssetFlowNode['data']): boolean {
  if (a === b) return true;
  const keys = Object.keys(a).filter(isComparableNodeDataKey);
  const otherKeys = Object.keys(b).filter(isComparableNodeDataKey);
  return (
    keys.length === otherKeys.length &&
    keys.every((key) => Object.is(a[key as keyof typeof a], b[key as keyof typeof b]))
  );
}

/** MIME 按节点的持久化值比较，区分显式值和历史展示回退。 */
function isComparableNodeDataKey(key: string): boolean {
  return key !== 'mimeType' && !CANVAS_RUNTIME_DATA_KEYS.has(key);
}

/** 按顺序比较共享集合；引用相同立即返回，不复制数组。 */
function sameItems<T>(a: T[], b: T[], equal: (a: T, b: T) => boolean): boolean {
  return a === b || (a.length === b.length && a.every((item, index) => equal(item, b[index])));
}

/**
 * 比较文档内容，忽略选中、拖拽、DOM 测量及运行状态；最坏线性扫描节点/边/组。
 * @returns 内容相同为 true。嵌套数据引用不同会保守判脏，绝不通过 JSON 编码判等。
 */
export function sameCanvasContent(a: CanvasSnapshot, b: CanvasSnapshot): boolean {
  return (
    sameItems(
      a.nodes,
      b.nodes,
      (left, right) =>
        left === right ||
        (left.id === right.id &&
          left.type === right.type &&
          left.position.x === right.position.x &&
          left.position.y === right.position.y &&
          getPersistableNodeDimension(left, 'width') ===
            getPersistableNodeDimension(right, 'width') &&
          getPersistableNodeDimension(left, 'height') ===
            getPersistableNodeDimension(right, 'height') &&
          getPersistableNodeMimeType(left) === getPersistableNodeMimeType(right) &&
          sameNodeData(left.data, right.data)),
    ) &&
    sameItems(
      a.edges,
      b.edges,
      (left, right) =>
        left === right ||
        (left.id === right.id &&
          left.source === right.source &&
          left.target === right.target &&
          left.sourceHandle === right.sourceHandle &&
          left.targetHandle === right.targetHandle),
    ) &&
    sameItems(
      a.groups,
      b.groups,
      (left, right) =>
        left === right ||
        (left.id === right.id &&
          left.name === right.name &&
          left.position.x === right.position.x &&
          left.position.y === right.position.y &&
          left.width === right.width &&
          left.height === right.height &&
          sameItems(left.nodeIds, right.nodeIds, Object.is)),
    )
  );
}

type Content = Omit<CanvasDocument, 'revision'>;
type EncodedContent = { content: Content; json: string };
type NodeBlock = { source: AssetFlowNode[]; nodes: CanvasDocument['nodes']; json: string };
const BLOCK_SIZE = 64;

/**
 * 大文档只保留最近一版块索引。位置/内容编辑只重新规范化有变化的块；
 * 边顺序跨端口编号，必须整批处理，组成员也必须按完整节点集合校验。
 * 块只是内存中的编码缓存，不改变草稿格式或 PATCH 的原子性。
 */
class CanvasEncoder {
  private blocks: NodeBlock[] = [];
  private edges?: { source: FlowEdge[]; edges: CanvasDocument['edges']; json: string };

  encode({ nodes, edges, groups }: CanvasSnapshot): EncodedContent {
    if (nodes.length <= 1000) {
      this.blocks = [];
      this.edges = undefined;
      const { revision: _revision, ...content } = toCanvasDocument(nodes, edges, 0, groups);
      return { content, json: JSON.stringify(content).slice(1) };
    }
    const blocks: NodeBlock[] = [];
    const normalized: CanvasDocument['nodes'] = [];
    for (let i = 0; i < nodes.length; i += BLOCK_SIZE) {
      let block = this.blocks[blocks.length];
      if (
        !block ||
        block.source.length !== Math.min(BLOCK_SIZE, nodes.length - i) ||
        !block.source.every((node, j) => node === nodes[i + j])
      ) {
        const source = nodes.slice(i, i + BLOCK_SIZE);
        const part = toCanvasDocument(source, [], 0).nodes;
        block = { source, nodes: part, json: JSON.stringify(part).slice(1, -1) };
      }
      blocks.push(block);
      normalized.push(...block.nodes);
    }
    let links = this.edges;
    if (links?.source !== edges) {
      const part = toCanvasDocument([], edges, 0).edges;
      links = { source: edges, edges: part, json: JSON.stringify(part) };
    }
    const normalizedGroups = normalizeCanvasGroups(
      groups,
      nodes.map((node) => node.id),
    );
    const json = `"nodes":[${blocks.map((block) => block.json).join(',')}],"edges":${links.json},"groups":${JSON.stringify(normalizedGroups)}}`;
    this.blocks = blocks;
    this.edges = links;
    return { content: { nodes: normalized, edges: links.edges, groups: normalizedGroups }, json };
  }
}

/** 一个文档内容对应一次惰性编码；修订号变化不重新编码整图。 */
export class CanvasPersistenceSnapshot {
  private encoded?: EncodedContent;

  /** 捕获不可变引用，不做深克隆；source 不包含服务端修订号。 */
  constructor(
    readonly source: CanvasSnapshot,
    private readonly encoder = new CanvasEncoder(),
  ) {}

  /** 待确认写入与请求正文来自同一份不可变文档，避免把整份 JSON 再解析一遍。 */
  document(revision: number): CanvasDocument {
    this.encoded ??= this.encoder.encode(this.source);
    return { revision, ...this.encoded.content };
  }

  /** 判断请求期间是否有新的文档编辑，不把仅运行状态或选中变化判为未保存。 */
  matches(current: CanvasSnapshot): boolean {
    return sameCanvasContent(this.source, current);
  }

  /**
   * 复用内容编码，输出既有 CanvasDocument JSON，无格式迁移。
   * @param revision 本次草稿/请求的服务端修订号。
   * @returns 可直接写入本地草稿或作为 PATCH body 的 JSON。
   * @throws 沿用文档规范化及 JSON.stringify 的错误，不缓存失败结果。
   */
  serialize(revision: number): string {
    this.encoded ??= this.encoder.encode(this.source);
    return `{"revision":${JSON.stringify(revision)},${this.encoded.json}`;
  }
}

/** 每个画布实例仅持有最近一个编码快照；旧请求与待落盘草稿各自保留其不可变快照。 */
export class CanvasPersistence {
  private readonly encoder = new CanvasEncoder();
  /** 最近一次实际持久化入口使用的快照，而非每个拖动帧。 */
  private snapshot?: CanvasPersistenceSnapshot;

  /** 获取可供草稿、保存及冲突重试共享的快照；内容变化时替换缓存，不修改旧快照。 */
  capture(current: CanvasSnapshot): CanvasPersistenceSnapshot {
    if (!this.snapshot?.matches(current)) {
      this.snapshot = new CanvasPersistenceSnapshot(current, this.encoder);
    }
    return this.snapshot;
  }
}
