import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';
import { DEFAULT_GENERATION_COUNT, isValidGenerationCount } from '@multimodal-canvas/domain';

import { parseCanvasBackground } from '../app-contract-utils';
import { readStoredAuthSession, subscribeAuthSession } from '../auth-client';
import type { CanvasBackground } from '../workspace/contracts';
import type { CanvasPriceUnit } from '../workspace/canvas-price-display';
import type {
  CanvasEdgeEffect,
  CanvasEdgeEffectMode,
  CanvasEdgePathStyle,
} from '../workspace/canvas-edge-appearance';

export const CANVAS_BACKGROUND_KEY = 'multimodal-canvas:background';
export const CANVAS_THEME_KEY = 'multimodal-canvas:theme';
export const CANVAS_EXPOSURE_KEY = 'multimodal-canvas:exposure';
export const CANVAS_PRICE_UNIT_KEY = 'multimodal-canvas:price-unit';
export const NODE_CORNERS_KEY = 'multimodal-canvas:node-corners';
export const CANVAS_EXPOSURE_LIMIT = 15;
/**
 * 旧的单一连线偏好键。只用于迁移读取：新版本不再写入，
 * 但升级后仍按 `canvasEdgeStyleMigration` 映射出 `canvasEdgePathStyle` 与 `canvasEdgeEffect`。
 */
export const CANVAS_EDGE_STYLE_KEY = 'multimodal-canvas:edge-style';
export const CANVAS_EDGE_PATH_STYLE_KEY = 'multimodal-canvas:edge-path-style';
export const CANVAS_EDGE_EFFECT_KEY = 'multimodal-canvas:edge-effect';
/** 连线特效触发模式：默认 `focus`（仅选中/聚焦节点时播放特效），降低大画布常态渲染开销。 */
export const CANVAS_EDGE_EFFECT_MODE_KEY = 'multimodal-canvas:edge-effect-mode';
/** 是否渲染画布连接线；隐藏仅跳过 SVG 渲染，不改变实际连线数据与运行关系。 */
export const CANVAS_SHOW_EDGES_KEY = 'multimodal-canvas:show-edges';
/** 用户显式固定/收起的资源栏状态；只有抽屉版本标记有效时才恢复旧布尔值。 */
export const RESOURCE_PANEL_COLLAPSED_KEY = 'multimodal-canvas:resource-panel-collapsed';
export const RESOURCE_PANEL_DOCKED_KEY = 'multimodal-canvas:resource-panel-docked';
/** 区分旧版抽屉布局和窄侧栏布局，未标记的浏览器统一启用窄侧栏。 */
export const RESOURCE_PANEL_DRAWER_VERSION_KEY = 'multimodal-canvas:resource-panel-drawer-version';
export const IMAGE_EDIT_SOURCE_CARD_KEY = 'multimodal-canvas:image-edit-source-card';
/** 仅用于删除已退役偏好，不恢复或写入自动生成状态。 */
export const AUTO_REVERSE_PROMPT_KEY = 'multimodal-canvas:auto-reverse-prompt';
/** 新建节点的默认生成数量，仅保存在当前浏览器，不追溯修改已有节点。 */
export const DEFAULT_GENERATION_COUNT_KEY = 'multimodal-canvas:default-generation-count';
/** 画布外同步新增节点后是否自动把视口聚焦到新节点，默认开启。 */
export const AUTO_FOCUS_NEW_NODES_KEY = 'multimodal-canvas:auto-focus-new-nodes';

/** 先校验十进制整数文本，避免浮点转换把大数的小数部分舍入。 */
export function parseGenerationCountPreference(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value)) return undefined;
  const count = Number(value);
  return isValidGenerationCount(count) ? count : undefined;
}

const PERSISTENCE_KEY = 'multimodal-canvas:workspace-preferences';

export type CanvasTheme = 'eye-care' | 'light' | 'dark' | 'gray' | 'sepia' | 'contrast';
export type NodeCorners = 'rounded' | 'square';

type PreferenceValues = {
  canvasBackground: CanvasBackground;
  canvasTheme: CanvasTheme;
  canvasExposure: number;
  canvasPriceUnit: CanvasPriceUnit;
  nodeCorners: NodeCorners;
  /** 连接线路径形态；与 `canvasEdgeEffect` 互相独立。 */
  canvasEdgePathStyle: CanvasEdgePathStyle;
  /** 连接线动态特效；切换特效不会改变路径几何。 */
  canvasEdgeEffect: CanvasEdgeEffect;
  /** 连线特效触发模式；默认仅在选中/聚焦节点时播放。 */
  canvasEdgeEffectMode: CanvasEdgeEffectMode;
  /** 是否显示画布连接线；隐藏后不渲染连线，不影响实际连接关系与运行。 */
  canvasShowEdges: boolean;
  /** true 为默认紧凑抽屉；false 为用户主动固定展开，不包含临时悬停状态。 */
  isResourcePanelCollapsed: boolean;
  /** 桌面贴边模式，独立于恢复普通布局时的展开偏好。 */
  isResourcePanelDocked: boolean;
  /** 图片修改节点是否显示只读来源图卡片，默认显示。 */
  showImageEditSourceCard: boolean;
  /** 新建生成节点的数量，必须为正安全整数；历史节点缺省仍按 1 份执行。 */
  defaultGenerationCount: number;
  /** 画布外同步新增节点后是否自动把视口聚焦到新节点，避免用户手动翻找。 */
  autoFocusNewNodes: boolean;
};

type ValueUpdater<T> = T | ((current: T) => T);

export type WorkspacePreferencesState = PreferenceValues & {
  setCanvasBackground: (background: CanvasBackground) => void;
  setCanvasTheme: (theme: CanvasTheme) => void;
  setCanvasExposure: (exposure: number) => void;
  setCanvasPriceUnit: (unit: CanvasPriceUnit) => void;
  setNodeCorners: (corners: NodeCorners) => void;
  setCanvasEdgePathStyle: (pathStyle: CanvasEdgePathStyle) => void;
  setCanvasEdgeEffect: (effect: CanvasEdgeEffect) => void;
  setCanvasEdgeEffectMode: (mode: CanvasEdgeEffectMode) => void;
  setCanvasShowEdges: (visible: ValueUpdater<boolean>) => void;
  setResourcePanelCollapsed: (collapsed: ValueUpdater<boolean>) => void;
  setResourcePanelDocked: (docked: boolean) => void;
  setShowImageEditSourceCard: (visible: ValueUpdater<boolean>) => void;
  /** 保存有效的默认数量；非法值抛出 RangeError，不修改当前偏好。 */
  setDefaultGenerationCount: (count: number) => void;
  setAutoFocusNewNodes: (enabled: ValueUpdater<boolean>) => void;
};

export const workspacePreferenceDefaults: PreferenceValues = {
  canvasBackground: 'dots',
  canvasTheme: 'dark',
  canvasExposure: 0,
  canvasPriceUnit: 'yuan',
  nodeCorners: 'rounded',
  canvasEdgePathStyle: 'bezier',
  canvasEdgeEffect: 'meteor',
  canvasEdgeEffectMode: 'focus',
  canvasShowEdges: true,
  isResourcePanelCollapsed: true,
  isResourcePanelDocked: true,
  showImageEditSourceCard: true,
  defaultGenerationCount: DEFAULT_GENERATION_COUNT,
  autoFocusNewNodes: true,
};

const canvasThemes: CanvasTheme[] = ['eye-care', 'light', 'dark', 'gray', 'sepia', 'contrast'];
const canvasEdgePathStyles: CanvasEdgePathStyle[] = ['bezier', 'smoothstep', 'straight'];
const canvasEdgeEffects: CanvasEdgeEffect[] = ['meteor', 'marching', 'breathe', 'none'];
const canvasEdgeEffectModes: CanvasEdgeEffectMode[] = ['focus', 'always', 'off'];

/**
 * 旧单一偏好的显式迁移映射。
 *
 * - `flow` -> 标准曲线 + 流光（升级后与旧默认完全一致）；
 * - `pulse` -> 标准曲线 + 呼吸脉冲；
 * - `minimal` -> 标准曲线 + 无特效（升级不会强制开启动画）。
 */
export const canvasEdgeStyleMigration: Record<
  string,
  { canvasEdgePathStyle: CanvasEdgePathStyle; canvasEdgeEffect: CanvasEdgeEffect }
> = {
  flow: { canvasEdgePathStyle: 'bezier', canvasEdgeEffect: 'meteor' },
  pulse: { canvasEdgePathStyle: 'bezier', canvasEdgeEffect: 'breathe' },
  minimal: { canvasEdgePathStyle: 'bezier', canvasEdgeEffect: 'none' },
};

function browserStorage(): Storage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function validExposure(value: number) {
  return Number.isInteger(value) && Math.abs(value) <= CANVAS_EXPOSURE_LIMIT ? value : 0;
}

function parseNodeCorners(value: string | null): NodeCorners {
  return value === 'square' ? 'square' : 'rounded';
}

function canvasBackgroundKey(userId?: string): string {
  return userId ? `${CANVAS_BACKGROUND_KEY}:${userId}` : CANVAS_BACKGROUND_KEY;
}

function readCanvasBackground(storage: Storage, userId = readStoredAuthSession()?.user.id) {
  const scoped = storage.getItem(canvasBackgroundKey(userId));
  if (userId && scoped !== null) return scoped;
  const legacy = userId ? storage.getItem(CANVAS_BACKGROUND_KEY) : scoped;
  return legacy === 'image' ? null : legacy;
}

function parsePreferences(storage: Storage): PreferenceValues | null {
  const rawBackground = readCanvasBackground(storage);
  const rawTheme = storage.getItem(CANVAS_THEME_KEY);
  const rawExposure = storage.getItem(CANVAS_EXPOSURE_KEY);
  const rawPriceUnit = storage.getItem(CANVAS_PRICE_UNIT_KEY);
  const rawNodeCorners = storage.getItem(NODE_CORNERS_KEY);
  const rawPathStyle = storage.getItem(CANVAS_EDGE_PATH_STYLE_KEY);
  const rawEffect = storage.getItem(CANVAS_EDGE_EFFECT_KEY);
  const rawEffectMode = storage.getItem(CANVAS_EDGE_EFFECT_MODE_KEY);
  const rawShowEdges = storage.getItem(CANVAS_SHOW_EDGES_KEY);
  const rawLegacyEdgeStyle = storage.getItem(CANVAS_EDGE_STYLE_KEY);
  const rawCollapsed = storage.getItem(RESOURCE_PANEL_COLLAPSED_KEY);
  const rawDocked = storage.getItem(RESOURCE_PANEL_DOCKED_KEY);
  const drawerVersion = storage.getItem(RESOURCE_PANEL_DRAWER_VERSION_KEY);
  const rawSourceCard = storage.getItem(IMAGE_EDIT_SOURCE_CARD_KEY);
  storage.removeItem(AUTO_REVERSE_PROMPT_KEY);
  const rawGenerationCount = storage.getItem(DEFAULT_GENERATION_COUNT_KEY);
  const rawAutoFocus = storage.getItem(AUTO_FOCUS_NEW_NODES_KEY);
  if (
    rawBackground === null &&
    rawTheme === null &&
    rawExposure === null &&
    rawPriceUnit === null &&
    rawNodeCorners === null &&
    rawPathStyle === null &&
    rawEffect === null &&
    rawEffectMode === null &&
    rawShowEdges === null &&
    rawLegacyEdgeStyle === null &&
    rawCollapsed === null &&
    rawDocked === null &&
    rawSourceCard === null &&
    rawGenerationCount === null &&
    rawAutoFocus === null
  )
    return null;

  // 新键优先；缺失的单个字段才回落到旧键迁移结果，最后才是默认值。
  const migrated =
    rawLegacyEdgeStyle === null ? undefined : canvasEdgeStyleMigration[rawLegacyEdgeStyle];

  return {
    canvasBackground: parseCanvasBackground(rawBackground),
    canvasTheme: canvasThemes.includes(rawTheme as CanvasTheme)
      ? (rawTheme as CanvasTheme)
      : workspacePreferenceDefaults.canvasTheme,
    canvasExposure: validExposure(Number(rawExposure)),
    canvasPriceUnit: rawPriceUnit === 'credits' ? 'credits' : 'yuan',
    nodeCorners: parseNodeCorners(rawNodeCorners),
    canvasEdgePathStyle: canvasEdgePathStyles.includes(rawPathStyle as CanvasEdgePathStyle)
      ? (rawPathStyle as CanvasEdgePathStyle)
      : (migrated?.canvasEdgePathStyle ?? workspacePreferenceDefaults.canvasEdgePathStyle),
    canvasEdgeEffect: canvasEdgeEffects.includes(rawEffect as CanvasEdgeEffect)
      ? (rawEffect as CanvasEdgeEffect)
      : (migrated?.canvasEdgeEffect ?? workspacePreferenceDefaults.canvasEdgeEffect),
    canvasEdgeEffectMode: canvasEdgeEffectModes.includes(rawEffectMode as CanvasEdgeEffectMode)
      ? (rawEffectMode as CanvasEdgeEffectMode)
      : workspacePreferenceDefaults.canvasEdgeEffectMode,
    canvasShowEdges: rawShowEdges !== 'false',
    isResourcePanelCollapsed: drawerVersion === '2' ? rawCollapsed !== 'false' : true,
    isResourcePanelDocked:
      drawerVersion === '2' ? rawDocked !== 'false' || rawCollapsed !== 'false' : true,
    showImageEditSourceCard: rawSourceCard !== 'false',
    defaultGenerationCount:
      parseGenerationCountPreference(rawGenerationCount) ??
      workspacePreferenceDefaults.defaultGenerationCount,
    autoFocusNewNodes: rawAutoFocus !== 'false',
  };
}

const preferenceStorage: StateStorage = {
  getItem: () => {
    const storage = browserStorage();
    if (!storage) return null;
    const state = parsePreferences(storage);
    return state ? JSON.stringify({ state, version: 0 }) : null;
  },
  setItem: (_name, value) => {
    const storage = browserStorage();
    if (!storage) return;
    try {
      const stored = JSON.parse(value) as { state?: Partial<PreferenceValues> };
      const state = { ...workspacePreferenceDefaults, ...stored.state };
      const userId = readStoredAuthSession()?.user.id;
      if (userId) storage.setItem(canvasBackgroundKey(userId), state.canvasBackground);
      // 旧版入口仍读取通用键；图片模式只写当前账户的键。
      if (state.canvasBackground !== 'image') {
        storage.setItem(CANVAS_BACKGROUND_KEY, state.canvasBackground);
      }
      storage.setItem(CANVAS_THEME_KEY, state.canvasTheme);
      storage.setItem(CANVAS_EXPOSURE_KEY, String(state.canvasExposure));
      storage.setItem(CANVAS_PRICE_UNIT_KEY, state.canvasPriceUnit);
      storage.setItem(NODE_CORNERS_KEY, state.nodeCorners);
      storage.setItem(CANVAS_EDGE_PATH_STYLE_KEY, state.canvasEdgePathStyle);
      storage.setItem(CANVAS_EDGE_EFFECT_KEY, state.canvasEdgeEffect);
      storage.setItem(CANVAS_EDGE_EFFECT_MODE_KEY, state.canvasEdgeEffectMode);
      storage.setItem(CANVAS_SHOW_EDGES_KEY, String(state.canvasShowEdges));
      storage.removeItem(CANVAS_EDGE_STYLE_KEY);
      storage.setItem(RESOURCE_PANEL_COLLAPSED_KEY, String(state.isResourcePanelCollapsed));
      storage.setItem(RESOURCE_PANEL_DOCKED_KEY, String(state.isResourcePanelDocked));
      storage.setItem(RESOURCE_PANEL_DRAWER_VERSION_KEY, '2');
      storage.setItem(IMAGE_EDIT_SOURCE_CARD_KEY, String(state.showImageEditSourceCard));
      storage.removeItem(AUTO_REVERSE_PROMPT_KEY);
      storage.setItem(DEFAULT_GENERATION_COUNT_KEY, String(state.defaultGenerationCount));
      storage.setItem(AUTO_FOCUS_NEW_NODES_KEY, String(state.autoFocusNewNodes));
    } catch {
      // Ignore malformed persistence writes; the in-memory preferences remain usable.
    }
  },
  removeItem: () => {
    const storage = browserStorage();
    storage?.removeItem(canvasBackgroundKey(readStoredAuthSession()?.user.id));
    storage?.removeItem(CANVAS_BACKGROUND_KEY);
    storage?.removeItem(CANVAS_THEME_KEY);
    storage?.removeItem(CANVAS_EXPOSURE_KEY);
    storage?.removeItem(CANVAS_PRICE_UNIT_KEY);
    storage?.removeItem(NODE_CORNERS_KEY);
    storage?.removeItem(CANVAS_EDGE_PATH_STYLE_KEY);
    storage?.removeItem(CANVAS_EDGE_EFFECT_KEY);
    storage?.removeItem(CANVAS_EDGE_EFFECT_MODE_KEY);
    storage?.removeItem(CANVAS_SHOW_EDGES_KEY);
    storage?.removeItem(CANVAS_EDGE_STYLE_KEY);
    storage?.removeItem(RESOURCE_PANEL_COLLAPSED_KEY);
    storage?.removeItem(RESOURCE_PANEL_DOCKED_KEY);
    storage?.removeItem(RESOURCE_PANEL_DRAWER_VERSION_KEY);
    storage?.removeItem(IMAGE_EDIT_SOURCE_CARD_KEY);
    storage?.removeItem(AUTO_REVERSE_PROMPT_KEY);
    storage?.removeItem(DEFAULT_GENERATION_COUNT_KEY);
    storage?.removeItem(AUTO_FOCUS_NEW_NODES_KEY);
  },
};

export const CUSTOM_API_GROUPS_KEY = 'multimodal-canvas:custom-api-groups';
/** 管理员控制普通用户是否可见"自定义 API"设置 tab 的 localStorage key。 */
export const ALLOW_CUSTOM_API_FOR_USERS_KEY = 'multimodal-canvas:allow-custom-api-for-users';

/** 读取管理员设置的用户可见性开关；默认不可见（false）。 */
export function getCustomApiVisibleForUsers(): boolean {
  try {
    return localStorage.getItem(ALLOW_CUSTOM_API_FOR_USERS_KEY) === 'true';
  } catch {
    return false;
  }
}

/** 管理员写入用户可见性开关。 */
export function setCustomApiVisibleForUsers(value: boolean): void {
  try {
    localStorage.setItem(ALLOW_CUSTOM_API_FOR_USERS_KEY, String(value));
  } catch {
    // ignore
  }
}

/**
 * 四个节点类型各自独立的自定义 API 配置，固定对应文字/图片/音频/视频节点。
 * 拉取到的模型只注入到对应媒体类型的节点选择器里。
 */
export type CustomApiGroup = {
  /** 对应的节点媒体类型，固定为四个值之一。 */
  mediaType: 'text' | 'image' | 'audio' | 'video';
  /** 完整的 API base URL，例如 https://api.example.com。 */
  baseUrl: string;
  /** 用于调用该 API 的密钥，明文存储在本机 localStorage。 */
  apiKey: string;
  /** false 时该配置的模型不加入节点选择器。 */
  enabled: boolean;
};

/** 四个节点类型固定各一组，按 mediaType 索引。 */
export type CustomApiGroupsConfig = {
  text: Omit<CustomApiGroup, 'mediaType'>;
  image: Omit<CustomApiGroup, 'mediaType'>;
  audio: Omit<CustomApiGroup, 'mediaType'>;
  video: Omit<CustomApiGroup, 'mediaType'>;
};

const emptyEntry = (): Omit<CustomApiGroup, 'mediaType'> => ({
  baseUrl: '',
  apiKey: '',
  enabled: false,
});

type CustomApiGroupsState = {
  config: CustomApiGroupsConfig;
  /** 更新某个媒体类型的配置字段。 */
  updateGroup: (
    mediaType: 'text' | 'image' | 'audio' | 'video',
    updates: Partial<Omit<CustomApiGroup, 'mediaType'>>,
  ) => void;
};

export const useCustomApiGroupsStore = create<CustomApiGroupsState>()(
  persist(
    (set) => ({
      config: {
        text: emptyEntry(),
        image: emptyEntry(),
        audio: emptyEntry(),
        video: emptyEntry(),
      },
      updateGroup: (mediaType, updates) =>
        set((state) => ({
          config: {
            ...state.config,
            [mediaType]: { ...state.config[mediaType], ...updates },
          },
        })),
    }),
    { name: CUSTOM_API_GROUPS_KEY },
  ),
);

export const useWorkspacePreferences = create<WorkspacePreferencesState>()(
  persist(
    (set) => ({
      ...workspacePreferenceDefaults,
      setCanvasBackground: (canvasBackground) => set({ canvasBackground }),
      setCanvasTheme: (canvasTheme) => set({ canvasTheme }),
      setCanvasExposure: (value) => set({ canvasExposure: validExposure(value) }),
      setCanvasPriceUnit: (canvasPriceUnit) => set({ canvasPriceUnit }),
      setNodeCorners: (value) => set({ nodeCorners: parseNodeCorners(value) }),
      setCanvasEdgePathStyle: (canvasEdgePathStyle) => set({ canvasEdgePathStyle }),
      setCanvasEdgeEffect: (canvasEdgeEffect) => set({ canvasEdgeEffect }),
      setCanvasEdgeEffectMode: (canvasEdgeEffectMode) => set({ canvasEdgeEffectMode }),
      setCanvasShowEdges: (visible) =>
        set((state) => ({
          canvasShowEdges: typeof visible === 'function' ? visible(state.canvasShowEdges) : visible,
        })),
      setResourcePanelCollapsed: (collapsed) =>
        set((state) => {
          const nextCollapsed =
            typeof collapsed === 'function' ? collapsed(state.isResourcePanelCollapsed) : collapsed;
          return {
            isResourcePanelDocked: nextCollapsed,
            isResourcePanelCollapsed: nextCollapsed,
          };
        }),
      setResourcePanelDocked: (isResourcePanelDocked) =>
        set({
          isResourcePanelDocked,
          isResourcePanelCollapsed: isResourcePanelDocked,
        }),
      setShowImageEditSourceCard: (visible) =>
        set((state) => ({
          showImageEditSourceCard:
            typeof visible === 'function' ? visible(state.showImageEditSourceCard) : visible,
        })),
      setDefaultGenerationCount: (defaultGenerationCount) => {
        if (!isValidGenerationCount(defaultGenerationCount)) {
          throw new RangeError('默认生成数量必须为正安全整数');
        }
        set({ defaultGenerationCount });
      },
      setAutoFocusNewNodes: (enabled) =>
        set((state) => ({
          autoFocusNewNodes:
            typeof enabled === 'function' ? enabled(state.autoFocusNewNodes) : enabled,
        })),
    }),
    {
      name: PERSISTENCE_KEY,
      storage: createJSONStorage(() => preferenceStorage),
      partialize: ({
        canvasBackground,
        canvasTheme,
        canvasExposure,
        canvasPriceUnit,
        nodeCorners,
        canvasEdgePathStyle,
        canvasEdgeEffect,
        canvasEdgeEffectMode,
        canvasShowEdges,
        isResourcePanelCollapsed,
        isResourcePanelDocked,
        showImageEditSourceCard,
        defaultGenerationCount,
        autoFocusNewNodes,
      }) => ({
        canvasBackground,
        canvasTheme,
        canvasExposure,
        canvasPriceUnit,
        nodeCorners,
        canvasEdgePathStyle,
        canvasEdgeEffect,
        canvasEdgeEffectMode,
        canvasShowEdges,
        isResourcePanelCollapsed,
        isResourcePanelDocked,
        showImageEditSourceCard,
        defaultGenerationCount,
        autoFocusNewNodes,
      }),
    },
  ),
);

if (typeof window !== 'undefined') {
  let backgroundUserId = readStoredAuthSession()?.user.id;
  subscribeAuthSession((session) => {
    const userId = session?.user.id;
    if (userId === backgroundUserId) return;
    backgroundUserId = userId;
    let canvasBackground = workspacePreferenceDefaults.canvasBackground;
    try {
      const storage = browserStorage();
      if (storage) canvasBackground = parseCanvasBackground(readCanvasBackground(storage, userId));
    } catch {
      // 无法读取本机偏好时恢复默认背景。
    }
    if (canvasBackground !== useWorkspacePreferences.getState().canvasBackground) {
      useWorkspacePreferences.setState({ canvasBackground });
    }
  });
}
