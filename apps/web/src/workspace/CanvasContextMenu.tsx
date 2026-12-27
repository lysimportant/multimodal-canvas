import {
  Copy,
  CopyPlus,
  Eraser,
  ExternalLink,
  Group,
  LoaderCircle,
  LocateFixed,
  Maximize2,
  Play,
  Power,
  Redo2,
  Search,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  Upload,
  WandSparkles,
  type LucideIcon,
} from 'lucide-react';
import { App as AntApp, Dropdown, Tooltip, type MenuProps } from 'antd';
import { useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';

import {
  isImageEditSourceNode,
  isVideoUpscaleModel,
  mediaTypes,
  type MediaType,
} from '@multimodal-canvas/domain';
import type { AssetFlowNode } from '../canvas-utils';
import {
  getConnectionDropNodePosition,
  type ConnectedGenerateNodeRequest,
  type ConnectionDropCreateGroup,
  type ConnectionDropCreateOption,
} from '../connection-utils';
import { API_BASE_URL, mediaIcons, mediaLabels } from './contracts';
import { nodeHasPrompt, nodePromptText, type NodeRunTarget } from './fork-generate-node';
import {
  fetchNodeEchoText,
  nodeEchoAssetVersion,
  nodeEchoContentUrl,
  resultAssetContentUrl,
} from './node-echo-text';
import { resolveUploadUrl } from '../upload-utils';
import { type NodeRunControlStore, useNodeRunControl } from './node-run-control';
import type { ClearActionCounts } from './ClearCanvasMenu';

import './canvas-context-menu.css';

type ContextMessage = ReturnType<typeof AntApp.useApp>['message'];

/** 右键菜单的来源上下文；坐标与返回焦点共同冻结到本次打开时。 */
export type CanvasContextMenuTarget =
  | {
      kind: 'canvas';
      clientPosition: { x: number; y: number };
      flowPosition: { x: number; y: number };
      returnFocusTo: HTMLElement | null;
      selectedText?: string;
      linkUrl?: string;
    }
  | {
      kind: 'selection';
      clientPosition: { x: number; y: number };
      flowPosition: { x: number; y: number };
      /** 当前可见选中节点数，不包含收起批次的隐藏成员。 */
      count: number;
      returnFocusTo: HTMLElement | null;
      selectedText?: string;
      linkUrl?: string;
    }
  | {
      kind: 'node';
      clientPosition: { x: number; y: number };
      node: AssetFlowNode;
      returnFocusTo: HTMLElement | null;
      selectedText?: string;
      linkUrl?: string;
    }
  | {
      kind: 'connection-drop';
      clientPosition: { x: number; y: number };
      flowPosition: { x: number; y: number };
      sourceNode: AssetFlowNode;
      handleType: 'source' | 'target';
      handleId: string | null;
      selectedSourceIds?: readonly string[];
      groups: ConnectionDropCreateGroup[];
      returnFocusTo: HTMLElement | null;
    };

/** 区分操作、键盘取消和外部点击，供画布决定是否恢复焦点。 */
export type CanvasContextMenuCloseReason = 'action' | 'escape' | 'outside';

/** 画布命令入口；所有写操作继续复用调用方的历史记录、确认与保存。 */
type CanvasContextMenuProps = {
  target: CanvasContextMenuTarget;
  busy: boolean;
  canDeleteNode: boolean;
  onRunNode: (node: AssetFlowNode, target?: NodeRunTarget) => void;
  onStopNode?: (nodeId: string) => void | Promise<void>;
  runControlStore?: NodeRunControlStore;
  onCenterNode: (node: AssetFlowNode) => void;
  onNodeEnabledChange: (nodeId: string, enabled: boolean) => void;
  onDuplicateNode?: (nodeId: string) => void;
  onDeleteNode: (nodeId: string) => void;
  /** 删除当前多选中的节点（由 App 统一弹出确认框）。 */
  onDeleteSelection?: () => void;
  onAddGenerateNode: (mediaType: MediaType, position: { x: number; y: number }) => void;
  /** 在空白画布的原始画布坐标创建短视频复刻节点。 */
  onCreateVideoRecreation?: (position: { x: number; y: number }) => void;
  /** 创建包含选区真实资源引用的节点，不触发生成。 */
  onAddSelectionGenerateNode?: (mediaType: MediaType, position: { x: number; y: number }) => void;
  /** 悬空连线松手后创建节点并立刻连上。 */
  onAddConnectedGenerateNode: (request: ConnectedGenerateNodeRequest) => void;
  onRequestUpload: () => void;
  /** 打开当前节点的提示词记录与资源分析。 */
  onOpenRequestPrompt?: (nodeId: string) => void;
  /** 复用当前图片作为编辑来源并生成到新节点。 */
  onEditImage?: (nodeId: string) => void;
  /** 按已有选区或视口中心创建组。 */
  onCreateGroup?: () => void;
  onUndoCanvas?: () => void;
  onRedoCanvas?: () => void;
  onClearCanvas?: () => void;
  onClearEmptyNodes?: () => void;
  onFitView?: () => void;
  onOpenSearch?: () => void;
  canUndo?: boolean;
  canRedo?: boolean;
  canClearCanvas?: boolean;
  clearCounts?: ClearActionCounts;
  onClose: (reason: CanvasContextMenuCloseReason) => void;
};

/** 使用 Ant Design 菜单处理定位与键盘导航，保留画布动作和关闭原因。 */
export function CanvasContextMenu(props: CanvasContextMenuProps) {
  const { target, onClose } = props;
  const { message } = AntApp.useApp();
  const runControl = useNodeRunControl(
    props.runControlStore,
    target.kind === 'node' ? target.node.id : undefined,
  );
  const tooltipId = useId();
  const [hoveredItem, setHoveredItem] = useState<string | null>(null);
  const [focusedItem, setFocusedItem] = useState<string | null>(null);
  const [isNarrowViewport, setIsNarrowViewport] = useState(() => window.innerWidth <= 600);
  /** 将库的实际锚点限制在当前视口，避免缩放后固定点落到屏幕外。 */
  const clampAnchor = (position: { x: number; y: number }) => ({
    x: Math.max(0, Math.min(position.x, window.innerWidth - 1)),
    y: Math.max(0, Math.min(position.y, window.innerHeight - 1)),
  });
  const [anchorPosition, setAnchorPosition] = useState(() => clampAnchor(target.clientPosition));
  useEffect(() => {
    const updateLayout = () => {
      setAnchorPosition(clampAnchor(target.clientPosition));
      setIsNarrowViewport(window.innerWidth <= 600);
    };
    updateLayout();
    window.addEventListener('resize', updateLayout);
    return () => window.removeEventListener('resize', updateLayout);
  }, [target.clientPosition.x, target.clientPosition.y]);
  useEffect(() => {
    const dismiss = () => onClose('outside');
    window.addEventListener('blur', dismiss);
    return () => window.removeEventListener('blur', dismiss);
  }, [onClose]);

  /** 动作成功交回调用方后关闭；业务异常仍向上传播，不伪装成成功。 */
  const runAction = (action: () => void) => {
    action();
    onClose('action');
  };
  /** 整行接收悬停与焦点；禁用项只读说明，不增加嵌套焦点或接管方向键。 */
  const withTooltips = (entries: MenuProps['items'] = []): NonNullable<MenuProps['items']> =>
    entries.map((item) => {
      if (!item || item.type === 'divider') return item;
      if (item.type === 'group' || 'children' in item) {
        return { ...item, children: withTooltips(item.children) };
      }
      const key = String(item.key);
      const open = hoveredItem === key || (hoveredItem === null && focusedItem === key);
      const descriptionId = `${tooltipId}-${key}`;
      return {
        ...item,
        title: undefined,
        'aria-describedby': open ? descriptionId : undefined,
        onPointerEnter: () => setHoveredItem(key),
        onPointerLeave: () => setHoveredItem(null),
        onFocus: () => {
          setHoveredItem(null);
          setFocusedItem(key);
        },
        onBlur: () => setFocusedItem(null),
        label: (
          <Tooltip
            id={descriptionId}
            title={item.title}
            open={open}
            trigger={[]}
            placement={target.kind === 'node' && isNarrowViewport ? 'top' : 'right'}
            destroyOnHidden
            getPopupContainer={() => document.body}
            styles={{ root: { pointerEvents: 'none' } }}
          >
            {item.label}
          </Tooltip>
        ),
      };
    });
  const items = withTooltips(
    target.kind === 'node'
      ? nodeMenuItems(
          props,
          target.node,
          runControl,
          runAction,
          message,
          target.selectedText,
          target.linkUrl,
        )
      : target.kind === 'connection-drop'
        ? connectionDropItems(target, (option) =>
            runAction(() =>
              props.onAddConnectedGenerateNode({
                mediaType: option.mediaType,
                position: getConnectionDropNodePosition(
                  target.flowPosition,
                  option.mediaType,
                  target.handleType,
                ),
                existingNodeId: target.sourceNode.id,
                handleType: target.handleType,
                handleId: target.handleId,
                ...(target.handleType === 'source' &&
                target.selectedSourceIds &&
                target.selectedSourceIds.length > 1 &&
                target.selectedSourceIds.includes(target.sourceNode.id)
                  ? { selectedSourceIds: target.selectedSourceIds }
                  : {}),
                role: option.role,
                label: option.label,
                videoMode: option.videoMode,
              }),
            ),
          )
        : canvasMenuItems(
            props,
            target.flowPosition,
            runAction,
            message,
            target.kind === 'selection' ? target.count : undefined,
            target.selectedText,
            target.linkUrl,
          ),
  );
  const ariaLabel =
    target.kind === 'node'
      ? `${target.node.data.label}节点操作`
      : target.kind === 'connection-drop'
        ? '选择要创建的节点'
        : target.kind === 'selection'
          ? '引用选中节点新建'
          : '画布操作';
  const heading =
    target.kind === 'node'
      ? target.node.data.label
      : target.kind === 'connection-drop'
        ? target.handleType === 'target'
          ? `为「${target.sourceNode.data.label}」创建输入`
          : `从「${target.sourceNode.data.label}」创建`
        : target.kind === 'selection'
          ? '引用选中的 ' + target.count + ' 个节点新建（保留选区）'
          : undefined;

  return createPortal(
    <Dropdown
      open
      autoFocus
      trigger={['click']}
      placement="bottomLeft"
      align={{
        offset: [0, 0],
        overflow: { adjustX: true, adjustY: true, shiftX: true, shiftY: true },
      }}
      destroyOnHidden
      onOpenChange={(next, info) => {
        if (!next && info.source === 'trigger') onClose('outside');
      }}
      rootClassName="canvas-context-dropdown"
      classNames={{ root: target.kind === 'connection-drop' ? 'is-connection-drop' : undefined }}
      menu={{
        'aria-label': ariaLabel,
        getPopupContainer: () => document.body,
        items: heading
          ? [
              {
                type: 'group',
                key: 'heading',
                label: (
                  <div className="canvas-context-menu-heading" title={heading}>
                    {heading}
                  </div>
                ),
                children: [],
              },
              ...items,
            ]
          : items,
        selectable: false,
        onContextMenu: (event) => event.preventDefault(),
        onPointerDown: (event) => event.stopPropagation(),
        onKeyDown: (event) => {
          // 关闭原因决定画布是否恢复原焦点，不接管菜单的方向键导航。
          if (event.key === 'Escape') {
            event.stopPropagation();
            onClose('escape');
          } else if (event.key === 'Tab') {
            onClose('outside');
          }
        },
      }}
    >
      <span
        aria-hidden="true"
        style={{
          position: 'fixed',
          left: anchorPosition.x,
          top: anchorPosition.y,
          width: 1,
          height: 1,
          pointerEvents: 'none',
        }}
      />
    </Dropdown>,
    document.body,
  );
}

/** 构造节点命令；编辑图片沿用原有资格判断，支持新标签页打开与复制选中文字。 */
function nodeMenuItems(
  props: CanvasContextMenuProps,
  node: AssetFlowNode,
  runControl: ReturnType<typeof useNodeRunControl>,
  run: (action: () => void) => void,
  message: ContextMessage,
  selectedText?: string,
  linkUrl?: string,
): MenuProps['items'] {
  const { onDuplicateNode } = props;
  const enabled = node.data.enabled !== false;
  const running = [
    'queued',
    'preparing',
    'running',
    'processing',
    'archiving',
    'cancel_requested',
  ].includes(node.data.runStatus ?? '');
  const unavailable = !enabled || props.busy || running;
  const stoppable = runControl.stoppable || (running && !props.runControlStore);
  const waitingForUpstream = running && !stoppable;
  const stopRequested = runControl.stopRequested || node.data.runStatus === 'cancel_requested';
  const promptText = nodePromptText(node.data).trim();
  const textEchoNode = visibleTextEchoNode(node);
  const canCopyText = Boolean(textEchoNode || promptText);
  const openUrl = resolveNodeOpenUrl(node, linkUrl);
  const trimmedSelection = selectedText?.trim() ?? '';
  return [
    {
      type: 'group',
      key: 'node',
      label: '节点操作',
      children: [
        menuItem(
          stoppable ? 'stop' : waitingForUpstream ? 'running' : 'run',
          stoppable ? Square : waitingForUpstream ? LoaderCircle : Play,
          stopRequested
            ? '停止中'
            : stoppable
              ? '停止生成'
              : waitingForUpstream
                ? '运行中'
                : '开始生成',
          stoppable
            ? '仅在请求尚未发送到上游时停止；已受理的视频会继续等待终态'
            : waitingForUpstream
              ? '上游任务已受理，等待成功回传或明确失败'
              : '使用当前配置生成，结果保留在此节点',
          () => run(() => (stoppable ? void props.onStopNode?.(node.id) : props.onRunNode(node))),
          stoppable ? !props.onStopNode || stopRequested : unavailable,
        ),
        ...(stoppable ||
        running ||
        (node.data.mediaType === 'video' && isVideoUpscaleModel(node.data.modelAlias))
          ? []
          : [
              menuItem(
                'run-new',
                CopyPlus,
                '生成到新节点',
                '保留当前节点，将结果生成到新节点',
                () => run(() => props.onRunNode(node, 'newNode')),
                unavailable,
              ),
            ]),
        ...(props.onEditImage && isImageEditSourceNode(node)
          ? [
              menuItem(
                'edit-image',
                WandSparkles,
                '修改图片',
                '引用当前图片创建编辑节点，不覆盖原图',
                () => run(() => props.onEditImage!(node.id)),
                props.busy || running || !nodeHasPrompt(node.data),
              ),
            ]
          : []),
        menuItem(
          'open-new-tab',
          ExternalLink,
          '在新标签页打开',
          openUrl !== window.location.href
            ? '在新的浏览器标签页中打开当前资源'
            : '在新的浏览器标签页中打开当前页面',
          () => run(() => openUrlInNewTab(openUrl)),
        ),
        ...(trimmedSelection
          ? [
              menuItem('copy-selection', Copy, '复制选中文字', '复制当前选中的文字内容', () => {
                run(() => void copyPlainText(message, trimmedSelection, '已复制选中文字'));
              }),
            ]
          : []),
      ],
    },
    { type: 'divider' },
    {
      type: 'group',
      key: 'layout',
      label: '节点布局',
      children: [
        ...(onDuplicateNode
          ? [
              menuItem('duplicate-node', CopyPlus, '复制节点', '在旁边创建副本，不触发生成', () =>
                run(() => onDuplicateNode(node.id)),
              ),
            ]
          : []),
        menuItem('center', LocateFixed, '定位并居中节点', '将视图定位到当前节点', () =>
          run(() => props.onCenterNode(node)),
        ),
        ...(props.onCreateGroup
          ? [
              menuItem('group', Group, '为选中节点创建分组', '将选中的节点放入新分组', () =>
                run(props.onCreateGroup!),
              ),
            ]
          : []),
        menuItem(
          'enabled',
          Power,
          enabled ? '停用节点' : '启用节点',
          '切换节点是否参与生成，保留已有内容',
          () => run(() => props.onNodeEnabledChange(node.id, !enabled)),
        ),
      ],
    },
    ...(canCopyText
      ? [
          menuItem('copy-text', Copy, '复制文本', '复制当前节点的用户可见文本', () => {
            run(() => void copyNodeText(message, textEchoNode, promptText));
          }),
        ]
      : []),
    { type: 'divider' },
    menuItem(
      'delete',
      Trash2,
      '删除节点',
      '弹出确认框删除节点，可一并清理关联素材',
      () => run(() => props.onDeleteNode(node.id)),
      !props.canDeleteNode,
      true,
    ),
  ];
}

/** 画布命令只展示已接入的回调；禁用条件沿用历史与候选数量。 */
function canvasMenuItems(
  props: CanvasContextMenuProps,
  position: { x: number; y: number },
  run: (action: () => void) => void,
  message: ContextMessage,
  selectedCount?: number,
  selectedText?: string,
  linkUrl?: string,
): MenuProps['items'] {
  const trimmedSelection = selectedText?.trim() ?? '';
  const openUrl = linkUrl ?? window.location.href;
  const selectionAndBrowserItems: NonNullable<MenuProps['items']> = [
    ...(trimmedSelection
      ? [
          menuItem('copy-selection', Copy, '复制选中文字', '复制当前选中的文字内容', () => {
            run(() => void copyPlainText(message, trimmedSelection, '已复制选中文字'));
          }),
        ]
      : []),
    menuItem(
      'open-new-tab',
      ExternalLink,
      '在新标签页打开',
      linkUrl ? '在新的浏览器标签页中打开链接' : '在新的浏览器标签页中打开当前画布',
      () => run(() => openUrlInNewTab(openUrl)),
    ),
  ];
  const creationGroup = {
    type: 'group' as const,
    key: 'create',
    label: (
      <span className="canvas-context-menu-label">
        <Sparkles size={12} aria-hidden="true" />
        {selectedCount === undefined ? '创建生成节点' : '引用选中节点新建'}
      </span>
    ),
    children: mediaTypes.map((mediaType) =>
      menuItem(
        `create-${mediaType}`,
        mediaIcons[mediaType],
        selectedCount === undefined
          ? `创建${mediaLabels[mediaType]}生成节点`
          : `引用选区新建${mediaLabels[mediaType]}节点`,
        selectedCount === undefined
          ? `在此处添加${mediaLabels[mediaType]}生成节点`
          : '引用可见选区中的已保存素材，不运行，保留来源选择',
        () =>
          run(() =>
            selectedCount === undefined
              ? props.onAddGenerateNode(mediaType, position)
              : props.onAddSelectionGenerateNode?.(mediaType, position),
          ),
        selectedCount !== undefined && (selectedCount === 0 || !props.onAddSelectionGenerateNode),
      ),
    ),
  };
  // 选区松手只需选择生成类型或删除选区，避免每次弹出上传、清空等无关命令。
  if (selectedCount !== undefined) {
    if (props.onDeleteSelection) {
      return [
        ...creationGroup.children,
        { type: 'divider' },
        menuItem(
          'delete-selection',
          Trash2,
          `删除选中的 ${selectedCount} 个节点`,
          '弹出确认框移除选中节点，并可一并清理关联素材',
          () => run(() => props.onDeleteSelection!()),
          !props.canDeleteNode || selectedCount === 0,
          true,
        ),
      ];
    }
    return creationGroup.children;
  }
  return [
    creationGroup,
    ...(selectedCount === undefined && props.onCreateVideoRecreation
      ? [
          menuItem(
            'create-video-recreation',
            Play,
            '新建短视频复刻节点',
            '在此处创建短视频复刻节点',
            () => run(() => props.onCreateVideoRecreation!(position)),
          ),
        ]
      : []),
    { type: 'divider' },
    menuItem('upload', Upload, '上传资源', '选择本地文件并加入项目资源', () =>
      run(props.onRequestUpload),
    ),
    ...(props.onCreateGroup
      ? [
          menuItem('group', Group, '新建分组', '创建分组，整理画布节点', () =>
            run(props.onCreateGroup!),
          ),
        ]
      : []),
    ...(props.onUndoCanvas || props.onRedoCanvas ? [{ type: 'divider' as const }] : []),
    ...(props.onUndoCanvas
      ? [
          menuItem(
            'undo',
            Undo2,
            '撤销',
            '撤销上一步画布操作',
            () => run(props.onUndoCanvas!),
            props.canUndo === false,
          ),
        ]
      : []),
    ...(props.onRedoCanvas
      ? [
          menuItem(
            'redo',
            Redo2,
            '重做',
            '恢复刚撤销的画布操作',
            () => run(props.onRedoCanvas!),
            props.canRedo === false,
          ),
        ]
      : []),
    ...(props.onFitView || props.onOpenSearch ? [{ type: 'divider' as const }] : []),
    ...(props.onFitView
      ? [
          menuItem('fit', Maximize2, '自动适配缩放', '调整视图以显示画布内容', () =>
            run(props.onFitView!),
          ),
        ]
      : []),
    ...(props.onOpenSearch
      ? [
          menuItem('search', Search, '搜索', '查找并定位画布中的节点', () =>
            run(props.onOpenSearch!),
          ),
        ]
      : []),
    { type: 'divider' },
    ...selectionAndBrowserItems,
    ...(props.onClearCanvas || props.onClearEmptyNodes ? [{ type: 'divider' as const }] : []),
    ...(props.onClearEmptyNodes
      ? [
          menuItem(
            'clear-empty',
            Eraser,
            '清理空节点',
            '移除空节点及其连线，保留已有内容',
            () => run(props.onClearEmptyNodes!),
            !props.clearCounts?.emptyNodes,
          ),
        ]
      : []),
    ...(props.onClearCanvas
      ? [
          menuItem(
            'clear',
            Trash2,
            '清空画布',
            '清空画布中的节点、连线与分组',
            () => run(props.onClearCanvas!),
            !props.canClearCanvas,
            true,
          ),
        ]
      : []),
  ];
}

/** 对齐节点预览的可见结果绑定规则，避免手动正文或旧运行结果被混淆。 */
function visibleTextEchoNode(node: AssetFlowNode): AssetFlowNode | undefined {
  if (node.data.mediaType !== 'text') return undefined;
  const { data } = node;
  const resultIsCurrent =
    (data.runStatus === undefined || data.runStatus === 'succeeded') && !data.manualOutput;
  const displayedResult = resultIsCurrent ? data.resultAsset : undefined;

  if (displayedResult?.assetId) {
    const version = nodeEchoAssetVersion(node);
    return version === undefined
      ? node
      : {
          ...node,
          data: {
            ...data,
            resultAsset: {
              ...displayedResult,
              contentUrl: resultAssetContentUrl(displayedResult.assetId, version),
            },
          },
        };
  }

  // AssetNode 只预览带身份和内容地址的来源/手动正文；旧 resultAsset 不得遮蔽它。
  if (!data.assetId || !data.contentUrl) return undefined;
  const sourceNode: AssetFlowNode = { ...node, data: { ...data, resultAsset: undefined } };
  const version = nodeEchoAssetVersion(sourceNode);
  return version === undefined
    ? sourceNode
    : {
        ...sourceNode,
        data: { ...sourceNode.data, contentUrl: resultAssetContentUrl(data.assetId, version) },
      };
}

/** 解析右键「在新标签页打开」目标地址：优先链接，其次节点资产内容地址，最后回退当前页。 */
function resolveNodeOpenUrl(node: AssetFlowNode, linkUrl?: string): string {
  if (linkUrl) return linkUrl;
  const rawContentUrl = nodeEchoContentUrl(node);
  if (rawContentUrl) {
    return resolveUploadUrl(rawContentUrl, API_BASE_URL);
  }
  return window.location.href;
}

/** 在新的浏览器标签页打开目标地址。 */
function openUrlInNewTab(url: string) {
  window.open(url, '_blank', 'noopener,noreferrer');
}

/** 复制纯文本到剪贴板并给出明确反馈。 */
async function copyPlainText(message: ContextMessage, text: string, successText: string) {
  try {
    if (!navigator.clipboard?.writeText) throw new Error('当前浏览器不允许访问剪贴板');
    await navigator.clipboard.writeText(text);
    message.success(successText);
  } catch (error) {
    message.error(error instanceof Error ? error.message : '复制文本失败');
  }
}

/** 复制节点的用户可见文本；正文读取失败不得退回提示词。 */
async function copyNodeText(
  message: ContextMessage,
  echoNode: AssetFlowNode | undefined,
  promptText: string,
) {
  try {
    let text = promptText;
    if (echoNode) text = await fetchNodeEchoText(echoNode);
    if (!navigator.clipboard?.writeText) throw new Error('当前浏览器不允许访问剪贴板');
    await navigator.clipboard.writeText(text);
    message.success('文本已复制');
  } catch (error) {
    message.error(error instanceof Error ? error.message : '复制文本失败');
  }
}

/** 悬空连线菜单保留媒体分组、角色、说明及视频模式，不推断外部 Provider 能力。 */
function connectionDropItems(
  target: Extract<CanvasContextMenuTarget, { kind: 'connection-drop' }>,
  onSelect: (option: ConnectionDropCreateOption) => void,
): MenuProps['items'] {
  return target.groups.map((group) => {
    const Icon = mediaIcons[group.mediaType];
    return {
      type: 'group',
      key: group.mediaType,
      label: (
        <span className="canvas-context-menu-label">
          <Icon size={12} aria-hidden="true" />
          {group.label}
        </span>
      ),
      children: group.options.map((option) =>
        menuItem(
          option.id,
          Icon,
          option.label,
          option.description,
          () => onSelect(option),
          false,
          false,
          option.description,
        ),
      ),
    };
  });
}

/** 生成带功能简述的 Menu 数据项；禁用时拒绝点击和键盘触发，导航仍交给库。 */
function menuItem(
  key: string,
  Icon: LucideIcon,
  label: string,
  hint: string,
  onClick: () => void,
  disabled = false,
  danger = false,
  description?: string,
): NonNullable<MenuProps['items']>[number] & { 'aria-label': string } {
  return {
    key,
    icon: <Icon size={15} strokeWidth={2} aria-hidden="true" />,
    label: (
      <span className="canvas-context-menu-item-copy">
        <span>{label}</span>
        {description && <small className="canvas-context-menu-item-desc">{description}</small>}
      </span>
    ),
    'aria-label': label,
    title: disabled ? `${hint}（当前不可用）` : hint,
    disabled,
    danger,
    onClick: ({ domEvent }) => {
      domEvent.stopPropagation();
      if (!disabled) onClick();
    },
  };
}
