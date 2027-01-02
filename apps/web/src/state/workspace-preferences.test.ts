import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { clearAuthSession, persistAuthSession } from '../auth-client';
import {
  AUTO_FOCUS_NEW_NODES_KEY,
  AUTO_REVERSE_PROMPT_KEY,
  CANVAS_BACKGROUND_KEY,
  CANVAS_EDGE_EFFECT_KEY,
  CANVAS_EDGE_PATH_STYLE_KEY,
  CANVAS_EDGE_STYLE_KEY,
  CANVAS_EXPOSURE_KEY,
  CANVAS_PRICE_UNIT_KEY,
  CANVAS_THEME_KEY,
  DEFAULT_GENERATION_COUNT_KEY,
  IMAGE_EDIT_SOURCE_CARD_KEY,
  NODE_CORNERS_KEY,
  RESOURCE_PANEL_COLLAPSED_KEY,
  RESOURCE_PANEL_DOCKED_KEY,
  RESOURCE_PANEL_DRAWER_VERSION_KEY,
  canvasEdgeStyleMigration,
  useWorkspacePreferences,
  workspacePreferenceDefaults,
} from './workspace-preferences';

describe('连线偏好默认值', () => {
  it('默认标准曲线加流光', () => {
    expect(workspacePreferenceDefaults.canvasEdgePathStyle).toBe('bezier');
    expect(workspacePreferenceDefaults.canvasEdgeEffect).toBe('meteor');
  });
});

describe('workspace preferences store', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useWorkspacePreferences.setState(workspacePreferenceDefaults);
    window.localStorage.clear();
  });

  afterEach(() => {
    clearAuthSession();
    useWorkspacePreferences.setState(workspacePreferenceDefaults);
    window.localStorage.clear();
  });

  it('保留旧版背景并按账户恢复各自的选择', async () => {
    localStorage.setItem(CANVAS_BACKGROUND_KEY, 'lines');
    const signIn = (id: string) =>
      persistAuthSession({ user: { id, role: 'user', createdAt: '2026-12-01T00:00:00Z' } });
    signIn('background-user-a');
    const store = useWorkspacePreferences;
    expect(store.getState().canvasBackground).toBe('lines');
    store.getState().setCanvasBackground('image');
    expect(localStorage.getItem(CANVAS_BACKGROUND_KEY)).toBe('lines');
    await store.persist.rehydrate();
    expect(store.getState().canvasBackground).toBe('image');

    signIn('background-user-b');
    expect(store.getState().canvasBackground).toBe('lines');
    store.getState().setCanvasBackground('cross');
    signIn('background-user-a');
    expect(store.getState().canvasBackground).toBe('image');
    clearAuthSession();
    expect(store.getState().canvasBackground).toBe('cross');
  });

  it('资源栏默认紧凑，首次加载没有持久偏好也不会固定展开', async () => {
    expect(workspacePreferenceDefaults.isResourcePanelCollapsed).toBe(true);
    expect(workspacePreferenceDefaults.isResourcePanelDocked).toBe(true);
    await useWorkspacePreferences.persist.rehydrate();
    expect(useWorkspacePreferences.getState().isResourcePanelCollapsed).toBe(true);
    expect(useWorkspacePreferences.getState().isResourcePanelDocked).toBe(true);
  });

  it('节点形状默认圆角，可通过独立键恢复和清除', async () => {
    const store = useWorkspacePreferences;
    expect(store.getState().nodeCorners).toBe('rounded');
    localStorage.setItem(NODE_CORNERS_KEY, 'square');
    await store.persist.rehydrate();
    expect(store.getState().nodeCorners).toBe('square');

    store.getState().setNodeCorners('rounded');
    expect(localStorage.getItem(NODE_CORNERS_KEY)).toBe('rounded');
    store.getState().setNodeCorners('square');
    expect(localStorage.getItem(NODE_CORNERS_KEY)).toBe('square');
    await store.persist.clearStorage();
    expect(localStorage.getItem(NODE_CORNERS_KEY)).toBeNull();
  });

  it.each([null, 'circle'])('节点形状缺失或无效（%s）时回落到圆角', async (value) => {
    const store = useWorkspacePreferences;
    store.getState().setCanvasBackground('cross');
    store.getState().setNodeCorners('square');
    if (value === null) localStorage.removeItem(NODE_CORNERS_KEY);
    else localStorage.setItem(NODE_CORNERS_KEY, value);

    await store.persist.rehydrate();
    expect(store.getState()).toMatchObject({ canvasBackground: 'cross', nodeCorners: 'rounded' });
  });

  it('曝光和画布价格单位独立持久化，缺少或非法配置使用原色和元', async () => {
    const store = useWorkspacePreferences;
    expect(store.getState()).toMatchObject({ canvasExposure: 0, canvasPriceUnit: 'yuan' });
    store.getState().setCanvasExposure(-7);
    store.getState().setCanvasPriceUnit('credits');
    store.getState().setCanvasBackground('cross');
    expect(localStorage.getItem(CANVAS_EXPOSURE_KEY)).toBe('-7');
    expect(localStorage.getItem(CANVAS_PRICE_UNIT_KEY)).toBe('credits');
    await store.persist.rehydrate();
    expect(store.getState()).toMatchObject({
      canvasBackground: 'cross',
      canvasExposure: -7,
      canvasPriceUnit: 'credits',
    });
    localStorage.setItem(CANVAS_EXPOSURE_KEY, '999');
    localStorage.setItem(CANVAS_PRICE_UNIT_KEY, 'other');
    await store.persist.rehydrate();
    expect(store.getState()).toMatchObject({ canvasExposure: 0, canvasPriceUnit: 'yuan' });
    await store.persist.clearStorage();
    expect(localStorage.getItem(CANVAS_EXPOSURE_KEY)).toBeNull();
    expect(localStorage.getItem(CANVAS_PRICE_UNIT_KEY)).toBeNull();
  });

  it('默认使用深色，可通过既有主题键保存并恢复灰色', async () => {
    const store = useWorkspacePreferences;
    expect(store.getState().canvasTheme).toBe('dark');
    store.getState().setCanvasTheme('gray');
    const savedTheme = localStorage.getItem(CANVAS_THEME_KEY);
    expect(savedTheme).toBe('gray');

    store.getState().setCanvasTheme('dark');
    localStorage.setItem(CANVAS_THEME_KEY, savedTheme!);
    await store.persist.rehydrate();
    expect(store.getState().canvasTheme).toBe('gray');
  });

  it.each(['false', 'true', 'invalid'])(
    '旧版折叠值 %s 升级为紧凑抽屉，保留其他偏好',
    async (legacy) => {
      window.localStorage.setItem(RESOURCE_PANEL_COLLAPSED_KEY, legacy);
      window.localStorage.setItem(CANVAS_THEME_KEY, 'dark');
      window.localStorage.setItem(CANVAS_EDGE_EFFECT_KEY, 'none');
      window.localStorage.setItem(DEFAULT_GENERATION_COUNT_KEY, '3');
      await useWorkspacePreferences.persist.rehydrate();
      expect(useWorkspacePreferences.getState()).toMatchObject({
        isResourcePanelCollapsed: true,
        canvasTheme: 'dark',
        canvasEdgeEffect: 'none',
        defaultGenerationCount: 3,
      });
    },
  );

  it('新版显式固定会保存版本标记，刷新保留固定；再次收起也可恢复', async () => {
    useWorkspacePreferences.getState().setResourcePanelCollapsed(false);
    expect(window.localStorage.getItem(RESOURCE_PANEL_COLLAPSED_KEY)).toBe('false');
    expect(window.localStorage.getItem(RESOURCE_PANEL_DOCKED_KEY)).toBe('false');
    expect(window.localStorage.getItem(RESOURCE_PANEL_DRAWER_VERSION_KEY)).toBe('2');
    await useWorkspacePreferences.persist.rehydrate();
    expect(useWorkspacePreferences.getState().isResourcePanelCollapsed).toBe(false);
    expect(useWorkspacePreferences.getState().isResourcePanelDocked).toBe(false);
    useWorkspacePreferences.getState().setResourcePanelCollapsed((collapsed) => !collapsed);
    expect(window.localStorage.getItem(RESOURCE_PANEL_COLLAPSED_KEY)).toBe('true');
    expect(window.localStorage.getItem(RESOURCE_PANEL_DOCKED_KEY)).toBe('true');
    await useWorkspacePreferences.persist.rehydrate();
    expect(useWorkspacePreferences.getState().isResourcePanelCollapsed).toBe(true);
    expect(useWorkspacePreferences.getState().isResourcePanelDocked).toBe(true);
  });

  it('setResourcePanelDocked 与折叠状态保持同步，并自动修复旧的中间抽屉状态', async () => {
    useWorkspacePreferences.getState().setResourcePanelDocked(false);
    expect(useWorkspacePreferences.getState()).toMatchObject({
      isResourcePanelDocked: false,
      isResourcePanelCollapsed: false,
    });
    useWorkspacePreferences.getState().setResourcePanelDocked(true);
    expect(useWorkspacePreferences.getState()).toMatchObject({
      isResourcePanelDocked: true,
      isResourcePanelCollapsed: true,
    });

    window.localStorage.setItem(RESOURCE_PANEL_DRAWER_VERSION_KEY, '2');
    window.localStorage.setItem(RESOURCE_PANEL_DOCKED_KEY, 'false');
    window.localStorage.setItem(RESOURCE_PANEL_COLLAPSED_KEY, 'true');
    await useWorkspacePreferences.persist.rehydrate();
    expect(useWorkspacePreferences.getState()).toMatchObject({
      isResourcePanelDocked: true,
      isResourcePanelCollapsed: true,
    });
  });

  it('迁移后修改无关偏好不会把旧默认展开重新固定', async () => {
    window.localStorage.setItem(RESOURCE_PANEL_COLLAPSED_KEY, 'false');
    await useWorkspacePreferences.persist.rehydrate();
    useWorkspacePreferences.getState().setCanvasTheme('sepia');
    expect(window.localStorage.getItem(RESOURCE_PANEL_DRAWER_VERSION_KEY)).toBe('2');
    await useWorkspacePreferences.persist.rehydrate();
    expect(useWorkspacePreferences.getState().isResourcePanelCollapsed).toBe(true);
    expect(useWorkspacePreferences.getState().canvasTheme).toBe('sepia');
  });

  it.each([
    ['1', 'invalid'],
    ['2', 'invalid'],
    ['unknown', 'false'],
  ])('异常抽屉版本/值 %s/%s 安全回退到紧凑模式', async (version, collapsed) => {
    window.localStorage.setItem(RESOURCE_PANEL_DRAWER_VERSION_KEY, version);
    window.localStorage.setItem(RESOURCE_PANEL_COLLAPSED_KEY, collapsed);
    await useWorkspacePreferences.persist.rehydrate();
    expect(useWorkspacePreferences.getState().isResourcePanelCollapsed).toBe(true);
  });

  it('清除偏好也删除抽屉版本标记，不影响下一次紧凑默认', async () => {
    useWorkspacePreferences.getState().setResourcePanelCollapsed(false);
    await useWorkspacePreferences.persist.clearStorage();
    expect(window.localStorage.getItem(RESOURCE_PANEL_COLLAPSED_KEY)).toBeNull();
    expect(window.localStorage.getItem(RESOURCE_PANEL_DRAWER_VERSION_KEY)).toBeNull();
  });

  it.each([3, 21, 100, Number.MAX_SAFE_INTEGER])(
    '默认生成一份，显式数量 %s 可以持久化恢复',
    async (count) => {
      expect(useWorkspacePreferences.getState().defaultGenerationCount).toBe(1);
      useWorkspacePreferences.getState().setDefaultGenerationCount(count);
      expect(window.localStorage.getItem(DEFAULT_GENERATION_COUNT_KEY)).toBe(String(count));
      await useWorkspacePreferences.persist.rehydrate();
      expect(useWorkspacePreferences.getState().defaultGenerationCount).toBe(count);
    },
  );

  it('新增节点自动聚焦默认开启，显式关闭后持久化恢复', async () => {
    expect(useWorkspacePreferences.getState().autoFocusNewNodes).toBe(true);
    useWorkspacePreferences.getState().setAutoFocusNewNodes(false);
    expect(window.localStorage.getItem(AUTO_FOCUS_NEW_NODES_KEY)).toBe('false');
    await useWorkspacePreferences.persist.rehydrate();
    expect(useWorkspacePreferences.getState().autoFocusNewNodes).toBe(false);
    useWorkspacePreferences.getState().setAutoFocusNewNodes(true);
    await useWorkspacePreferences.persist.rehydrate();
    expect(useWorkspacePreferences.getState().autoFocusNewNodes).toBe(true);
  });

  it('清除偏好也删除新增节点自动聚焦键', async () => {
    useWorkspacePreferences.getState().setAutoFocusNewNodes(false);
    await useWorkspacePreferences.persist.clearStorage();
    expect(window.localStorage.getItem(AUTO_FOCUS_NEW_NODES_KEY)).toBeNull();
  });

  it.each(['0', '-1', '1.5', '9007199254740990.1', String(Number.MAX_SAFE_INTEGER + 1), 'NaN', ''])(
    '非法数量偏好 %s 恢复为一份',
    async (value) => {
      window.localStorage.setItem(DEFAULT_GENERATION_COUNT_KEY, value);
      await useWorkspacePreferences.persist.rehydrate();
      expect(useWorkspacePreferences.getState().defaultGenerationCount).toBe(1);
    },
  );

  it('拒绝写入非法默认数量，保留之前的偏好', () => {
    useWorkspacePreferences.getState().setDefaultGenerationCount(3);
    expect(() => useWorkspacePreferences.getState().setDefaultGenerationCount(0)).toThrow(
      RangeError,
    );
    expect(useWorkspacePreferences.getState().defaultGenerationCount).toBe(3);
    expect(window.localStorage.getItem(DEFAULT_GENERATION_COUNT_KEY)).toBe('3');
  });

  it('旧自动反推偏好不能恢复或触发调用', async () => {
    expect(useWorkspacePreferences.getState()).not.toHaveProperty('autoReversePrompt');
    window.localStorage.setItem(AUTO_REVERSE_PROMPT_KEY, 'yes');
    await useWorkspacePreferences.persist.rehydrate();
    expect(useWorkspacePreferences.getState()).not.toHaveProperty('autoReversePrompt');
    expect(window.localStorage.getItem(AUTO_REVERSE_PROMPT_KEY)).toBeNull();
    await useWorkspacePreferences.persist.rehydrate();
    expect(useWorkspacePreferences.getState()).not.toHaveProperty('setAutoReversePrompt');
    expect(window.localStorage.getItem(AUTO_REVERSE_PROMPT_KEY)).toBeNull();
  });

  it('persists theme, background, edge path, edge effect and resource panel state under stable keys', () => {
    const state = useWorkspacePreferences.getState();
    state.setCanvasTheme('dark');
    state.setCanvasBackground('blank');
    state.setCanvasEdgePathStyle('smoothstep');
    state.setCanvasEdgeEffect('marching');
    state.setResourcePanelCollapsed(true);
    state.setShowImageEditSourceCard(false);

    expect(window.localStorage.getItem(CANVAS_THEME_KEY)).toBe('dark');
    expect(window.localStorage.getItem(CANVAS_BACKGROUND_KEY)).toBe('blank');
    expect(window.localStorage.getItem(CANVAS_EDGE_PATH_STYLE_KEY)).toBe('smoothstep');
    expect(window.localStorage.getItem(CANVAS_EDGE_EFFECT_KEY)).toBe('marching');
    expect(window.localStorage.getItem(RESOURCE_PANEL_COLLAPSED_KEY)).toBe('true');
    expect(window.localStorage.getItem(IMAGE_EDIT_SOURCE_CARD_KEY)).toBe('false');
    // 迁移完成后旧键不再写入。
    expect(window.localStorage.getItem(CANVAS_EDGE_STYLE_KEY)).toBeNull();
  });

  it.each(['meteor', 'marching', 'breathe', 'none'] as const)(
    '保存并重新读取特效 %s，保留独立路径偏好',
    async (effect) => {
      useWorkspacePreferences.getState().setCanvasEdgePathStyle('straight');
      useWorkspacePreferences.getState().setCanvasEdgeEffect(effect);
      expect(window.localStorage.getItem(CANVAS_EDGE_EFFECT_KEY)).toBe(effect);
      await useWorkspacePreferences.persist.rehydrate();
      expect(useWorkspacePreferences.getState()).toMatchObject({
        canvasEdgeEffect: effect,
        canvasEdgePathStyle: 'straight',
      });
    },
  );

  it('切路径形态不会重置特效，切特效也不会重置路径形态', () => {
    const state = useWorkspacePreferences.getState();
    state.setCanvasEdgeEffect('breathe');
    state.setCanvasEdgePathStyle('straight');

    expect(useWorkspacePreferences.getState()).toMatchObject({
      canvasEdgePathStyle: 'straight',
      canvasEdgeEffect: 'breathe',
    });

    state.setCanvasEdgePathStyle('smoothstep');
    expect(useWorkspacePreferences.getState().canvasEdgeEffect).toBe('breathe');
    state.setCanvasEdgeEffect('none');
    expect(useWorkspacePreferences.getState().canvasEdgePathStyle).toBe('smoothstep');
  });

  it('rehydrates persisted values and rejects unsupported appearance values', async () => {
    window.localStorage.setItem(CANVAS_THEME_KEY, 'unsupported');
    window.localStorage.setItem(CANVAS_BACKGROUND_KEY, 'lines');
    window.localStorage.setItem(RESOURCE_PANEL_COLLAPSED_KEY, 'true');
    window.localStorage.setItem(CANVAS_EDGE_PATH_STYLE_KEY, 'unsupported');
    window.localStorage.setItem(CANVAS_EDGE_EFFECT_KEY, 'unsupported');

    await useWorkspacePreferences.persist.rehydrate();

    expect(useWorkspacePreferences.getState()).toMatchObject({
      canvasTheme: 'dark',
      canvasBackground: 'lines',
      canvasEdgePathStyle: 'bezier',
      canvasEdgeEffect: 'meteor',
      isResourcePanelCollapsed: true,
      showImageEditSourceCard: true,
    });
  });

  it('无效旧偏好回退到默认值', async () => {
    window.localStorage.setItem(CANVAS_EDGE_STYLE_KEY, 'unsupported');

    await useWorkspacePreferences.persist.rehydrate();

    expect(useWorkspacePreferences.getState()).toMatchObject({
      canvasEdgePathStyle: 'bezier',
      canvasEdgeEffect: 'meteor',
    });
  });

  it.each([
    ['flow', 'bezier', 'meteor'],
    ['pulse', 'bezier', 'breathe'],
    ['minimal', 'bezier', 'none'],
  ] as const)('旧偏好 %s 迁移为 %s + %s', async (legacy, pathStyle, effect) => {
    window.localStorage.setItem(CANVAS_EDGE_STYLE_KEY, legacy);

    await useWorkspacePreferences.persist.rehydrate();

    expect(useWorkspacePreferences.getState()).toMatchObject({
      canvasEdgePathStyle: pathStyle,
      canvasEdgeEffect: effect,
    });
    expect(canvasEdgeStyleMigration[legacy]).toEqual({
      canvasEdgePathStyle: pathStyle,
      canvasEdgeEffect: effect,
    });
  });

  it('新键优先于旧键，只在缺失时读取旧偏好', async () => {
    window.localStorage.setItem(CANVAS_EDGE_STYLE_KEY, 'pulse');
    window.localStorage.setItem(CANVAS_EDGE_PATH_STYLE_KEY, 'straight');

    await useWorkspacePreferences.persist.rehydrate();

    // 路径来自新键，特效仍回落到旧键迁移结果。
    expect(useWorkspacePreferences.getState()).toMatchObject({
      canvasEdgePathStyle: 'straight',
      canvasEdgeEffect: 'breathe',
    });
  });

  it('写入后会清理旧偏好键', async () => {
    window.localStorage.setItem(CANVAS_EDGE_STYLE_KEY, 'minimal');
    await useWorkspacePreferences.persist.rehydrate();
    expect(window.localStorage.getItem(CANVAS_EDGE_STYLE_KEY)).toBe('minimal');

    useWorkspacePreferences.getState().setCanvasEdgeEffect('breathe');

    expect(window.localStorage.getItem(CANVAS_EDGE_STYLE_KEY)).toBeNull();
    expect(window.localStorage.getItem(CANVAS_EDGE_EFFECT_KEY)).toBe('breathe');
  });
});
