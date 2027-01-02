import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  Loader2,
  Maximize2,
  Minimize2,
  Minus,
  PanelRight,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { isImeKeyboardEvent } from '../ime';
import { useAssistantWindowMotion, type AssistantMotion } from './assistant-window-motion';
import './assistant-window.css';

export type AssistantDesktopMode = 'ball' | 'card' | 'window' | 'maximized' | 'sidebar';
export type AssistantMobileMode = 'ball' | 'half' | 'full';
export type AssistantFloatingMode = 'card' | 'window' | 'maximized';

export type AssistantPoint = { x: number; y: number };
export type AssistantRect = { x: number; y: number; width: number; height: number };
export type AssistantViewport = { width: number; height: number };

export const ASSISTANT_BALL_SIZE = 48;
export const ASSISTANT_CARD_DEFAULT = { width: 760, height: 760 } as const;
export const ASSISTANT_WINDOW_DEFAULT = { width: 900, height: 760 } as const;
export const ASSISTANT_SIDEBAR_MIN = 320;
export const ASSISTANT_SIDEBAR_MAX = 960;
export const ASSISTANT_SIDEBAR_DEFAULT = 680;
export const ASSISTANT_ZOOM_SAFE_AREA = { width: 220, height: 96 } as const;
// 窄屏缩放百分比移到右侧控件上方，底距 109px，按钮高 28px。
const MOBILE_ZOOM_SAFE_AREA = { width: 80, height: 137 } as const;
const VIEWPORT_MARGIN = 16;
const BALL_CARD_GAP = 44;
const BALL_FLOW_SPREAD = 84;
const PANEL_FLOW_CORNER_INSET = 22;
const LOWER_RIGHT_FLOW_SPREAD = 52;
const LOWER_RIGHT_FLOW_X_INSET = 14;
const LOWER_RIGHT_FLOW_Y_INSET = 22;
const DRAG_CLICK_THRESHOLD_PX = 5;
const STORAGE_KEY = 'canvas-assistant-window-prefs-v1';
const SIDEBAR_WIDTH_VERSION = 2;
const MIN_LEGACY_SIDEBAR_WIDTH = 440;

type ResizableMode = 'card' | 'window';
type PanelSize = Pick<AssistantRect, 'width' | 'height'>;
type FloatingLayout = { rect: AssistantRect };
const resizeEdges = ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'] as const;
type ResizeEdge = (typeof resizeEdges)[number];
const resizeEdgeLabels: Partial<Record<ResizeEdge, string>> = {
  n: '上边',
  e: '右边',
  s: '下边',
  w: '左边',
};
type FloatingGestureTarget = {
  kind: ResizableMode;
  rect: AssistantRect;
  ball: AssistantPoint;
  edge?: ResizeEdge;
  fromBall?: boolean;
};
type GestureTarget =
  | { kind: 'ball'; position: AssistantPoint }
  | { kind: 'sidebar'; width: number }
  | FloatingGestureTarget;
type PointerGesture = {
  target: GestureTarget;
  pointerId: number;
  start: AssistantPoint;
  offset: AssistantPoint;
  moved: boolean;
};

type StoredPrefs = {
  ballXRatio?: number;
  ballYRatio?: number;
  ballEdge?: 'left' | 'right';
  cardSize?: PanelSize;
  windowRect?: AssistantRect;
  sidebarWidth?: number;
  sidebarWidthVersion?: number;
};

function readStoredPrefs(): StoredPrefs {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as StoredPrefs;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeStoredPrefs(prefs: StoredPrefs): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // 忽略浏览器禁用存储或配额异常
  }
}

function sidebarWidthFromPrefs({ sidebarWidth, sidebarWidthVersion }: StoredPrefs): number {
  if (typeof sidebarWidth !== 'number' || !Number.isFinite(sidebarWidth)) {
    return ASSISTANT_SIDEBAR_DEFAULT;
  }
  if (sidebarWidthVersion !== SIDEBAR_WIDTH_VERSION && sidebarWidth < MIN_LEGACY_SIDEBAR_WIDTH) {
    return ASSISTANT_SIDEBAR_DEFAULT;
  }
  return sidebarWidth;
}

function currentViewport(): AssistantViewport {
  if (typeof window === 'undefined') return { width: 1440, height: 900 };
  return {
    width: window.innerWidth || 1440,
    height: window.innerHeight || 900,
  };
}

/** 约束悬浮球位置在视口内，并避让画布缩放控件。 */
export function clampBallPosition(
  pos: AssistantPoint,
  viewport: AssistantViewport,
): AssistantPoint {
  const maxX = Math.max(VIEWPORT_MARGIN, viewport.width - ASSISTANT_BALL_SIZE - VIEWPORT_MARGIN);
  const maxY = Math.max(VIEWPORT_MARGIN, viewport.height - ASSISTANT_BALL_SIZE - VIEWPORT_MARGIN);
  const x = Math.min(maxX, Math.max(VIEWPORT_MARGIN, Math.round(pos.x)));
  let y = Math.min(maxY, Math.max(VIEWPORT_MARGIN, Math.round(pos.y)));

  const mobileRight =
    viewport.width <= 500 && x + ASSISTANT_BALL_SIZE > viewport.width - MOBILE_ZOOM_SAFE_AREA.width;
  const clearance = mobileRight ? MOBILE_ZOOM_SAFE_AREA.height : ASSISTANT_ZOOM_SAFE_AREA.height;
  if (
    (mobileRight || x < ASSISTANT_ZOOM_SAFE_AREA.width) &&
    y + ASSISTANT_BALL_SIZE > viewport.height - clearance
  ) {
    y = Math.max(VIEWPORT_MARGIN, viewport.height - clearance - ASSISTANT_BALL_SIZE - 8);
  }
  return { x, y };
}

/** 松手后吸附左右边缘并保持安全避让。 */
export function snapBallToEdge(
  pos: AssistantPoint,
  viewport: AssistantViewport,
): { position: AssistantPoint; edge: 'left' | 'right' } {
  const clamped = clampBallPosition(pos, viewport);
  const centerX = clamped.x + ASSISTANT_BALL_SIZE / 2;
  const edge: 'left' | 'right' = centerX < viewport.width / 2 ? 'left' : 'right';
  const targetX =
    edge === 'left'
      ? VIEWPORT_MARGIN
      : Math.max(VIEWPORT_MARGIN, viewport.width - ASSISTANT_BALL_SIZE - VIEWPORT_MARGIN);
  return {
    edge,
    position: clampBallPosition({ x: targetX, y: clamped.y }, viewport),
  };
}

function ballPositionFromPrefs(prefs: StoredPrefs, viewport: AssistantViewport): AssistantPoint {
  const maxX = Math.max(1, viewport.width - ASSISTANT_BALL_SIZE);
  const maxY = Math.max(1, viewport.height - ASSISTANT_BALL_SIZE);
  const hasFreeX = typeof prefs.ballXRatio === 'number' && Number.isFinite(prefs.ballXRatio);
  const hasFreeY = typeof prefs.ballYRatio === 'number' && Number.isFinite(prefs.ballYRatio);
  if (hasFreeX && hasFreeY) {
    return clampBallPosition(
      {
        x: Math.min(1, Math.max(0, prefs.ballXRatio!)) * maxX,
        y: Math.min(1, Math.max(0, prefs.ballYRatio!)) * maxY,
      },
      viewport,
    );
  }
  const edge = prefs.ballEdge ?? 'right';
  const ratio = hasFreeY ? Math.min(1, Math.max(0, prefs.ballYRatio!)) : 0.82;
  const rawX =
    edge === 'left' ? VIEWPORT_MARGIN : viewport.width - ASSISTANT_BALL_SIZE - VIEWPORT_MARGIN;
  return clampBallPosition({ x: rawX, y: ratio * maxY }, viewport);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? Math.round(value) : min));
}

function panelSizeLimits(mode: ResizableMode, viewport: AssistantViewport) {
  // 至少留出一侧供浮球停靠，让窗口拖到任意位置都可保持分离。
  const maxWidth = Math.max(
    1,
    viewport.width - (2 * VIEWPORT_MARGIN + ASSISTANT_BALL_SIZE + BALL_CARD_GAP),
  );
  const maxHeight = Math.max(1, viewport.height - VIEWPORT_MARGIN * 2);
  return {
    maxWidth,
    maxHeight,
    minWidth: Math.min(maxWidth, mode === 'card' ? 280 : 360),
    minHeight: Math.min(maxHeight, mode === 'card' ? 320 : 360),
  };
}

function constrainFloatingRect(
  rect: AssistantRect,
  viewport: AssistantViewport,
  mode: ResizableMode,
): AssistantRect {
  const { minWidth, minHeight, maxWidth, maxHeight } = panelSizeLimits(mode, viewport);
  const width = clamp(rect.width, minWidth, maxWidth);
  const height = clamp(rect.height, minHeight, maxHeight);
  const x = clamp(
    rect.x,
    VIEWPORT_MARGIN,
    Math.max(
      VIEWPORT_MARGIN,
      viewport.width - width - VIEWPORT_MARGIN - BALL_CARD_GAP - ASSISTANT_BALL_SIZE,
    ),
  );
  let y = clamp(
    rect.y,
    VIEWPORT_MARGIN,
    Math.max(VIEWPORT_MARGIN, viewport.height - height - VIEWPORT_MARGIN),
  );
  const overlapsZoom =
    x < ASSISTANT_ZOOM_SAFE_AREA.width &&
    y + height > viewport.height - ASSISTANT_ZOOM_SAFE_AREA.height;
  if (
    overlapsZoom &&
    viewport.height - ASSISTANT_ZOOM_SAFE_AREA.height - height - 8 >= VIEWPORT_MARGIN
  ) {
    y = viewport.height - ASSISTANT_ZOOM_SAFE_AREA.height - height - 8;
  }
  return { x, y, width, height };
}

/** 约束小卡位置在视口内并避让左下缩放控件。 */
export function clampCardRect(rect: AssistantRect, viewport: AssistantViewport): AssistantRect {
  return constrainFloatingRect(rect, viewport, 'card');
}

/** 计算小卡展开区域，让悬浮球固定在卡片右下角外侧。 */
export function computeCardRect(
  ballPos: AssistantPoint,
  viewport: AssistantViewport,
  size: PanelSize = ASSISTANT_CARD_DEFAULT,
): AssistantRect {
  const { width, height } = clampCardRect({ x: 0, y: 0, ...size }, viewport);
  return clampCardRect(
    {
      x: ballPos.x - BALL_CARD_GAP - width,
      y: ballPos.y + ASSISTANT_BALL_SIZE - height,
      width,
      height,
    },
    viewport,
  );
}

/** 约束大窗位置与尺寸，确保随视口变化后仍保留画布可见操作区。 */
export function computeWindowRect(rect: AssistantRect, viewport: AssistantViewport): AssistantRect {
  return constrainFloatingRect(rect, viewport, 'window');
}

/** 缩放活动边时固定对边，直到碰到最小尺寸或视口边界。 */
export function resizeAssistantRect(
  rect: AssistantRect,
  edge: ResizeEdge,
  offset: AssistantPoint,
  viewport: AssistantViewport,
  mode: ResizableMode,
): AssistantRect {
  const limits = panelSizeLimits(mode, viewport);
  const west = edge.includes('w');
  const north = edge.includes('n');
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  const width = clamp(
    rect.width + (west ? -offset.x : edge.includes('e') ? offset.x : 0),
    limits.minWidth,
    Math.min(
      limits.maxWidth,
      west
        ? right - VIEWPORT_MARGIN
        : viewport.width - rect.x - VIEWPORT_MARGIN - BALL_CARD_GAP - ASSISTANT_BALL_SIZE,
    ),
  );
  const height = clamp(
    rect.height + (north ? -offset.y : edge.includes('s') ? offset.y : 0),
    limits.minHeight,
    Math.min(
      limits.maxHeight,
      north ? bottom - VIEWPORT_MARGIN : viewport.height - rect.y - VIEWPORT_MARGIN,
    ),
  );
  return constrainFloatingRect(
    { x: west ? right - width : rect.x, y: north ? bottom - height : rect.y, width, height },
    viewport,
    mode,
  );
}

/** 选择离原锚点最近且不会覆盖浮窗的停靠点。 */
export function computeAttachedBallPosition(
  rect: AssistantRect,
  viewport: AssistantViewport,
  _preferred?: AssistantPoint,
): AssistantPoint {
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  return clampBallPosition(
    {
      x: right + BALL_CARD_GAP,
      y: bottom - ASSISTANT_BALL_SIZE,
    },
    viewport,
  );
}

/** Attach to a straight edge, with room for the full fan before the panel corners. */
export function computeAssistantBallFlow(ball: AssistantPoint, panel: AssistantRect) {
  const radius = ASSISTANT_BALL_SIZE / 2;
  const center = { x: ball.x + radius, y: ball.y + radius };
  const right = panel.x + panel.width;
  const bottom = panel.y + panel.height;
  const candidates: Array<{ end: AssistantPoint; spread: number }> = [];
  if (center.x < panel.x || center.x > right) {
    const lowerRightDock = center.x > right && center.y >= bottom - ASSISTANT_BALL_SIZE;
    const spread = Math.min(
      lowerRightDock ? LOWER_RIGHT_FLOW_SPREAD : BALL_FLOW_SPREAD,
      panel.height - 2 * PANEL_FLOW_CORNER_INSET,
    );
    const halfSpread = spread / 2;
    const inset = PANEL_FLOW_CORNER_INSET + halfSpread;
    if (spread > 8) {
      candidates.push({
        end: {
          x: lowerRightDock
            ? Math.max(panel.x, right - LOWER_RIGHT_FLOW_X_INSET)
            : center.x < panel.x
              ? panel.x
              : right,
          y: lowerRightDock
            ? clamp(
                center.y - LOWER_RIGHT_FLOW_Y_INSET,
                panel.y + PANEL_FLOW_CORNER_INSET,
                bottom - PANEL_FLOW_CORNER_INSET,
              )
            : center.y < panel.y + halfSpread
              ? panel.y + inset
              : center.y > bottom - halfSpread
                ? center.y
                : clamp(center.y, panel.y + inset, bottom - inset),
        },
        spread,
      });
    }
  }
  if (center.y < panel.y || center.y > bottom) {
    const spread = Math.min(BALL_FLOW_SPREAD, panel.width - 2 * PANEL_FLOW_CORNER_INSET);
    const inset = PANEL_FLOW_CORNER_INSET + spread / 2;
    if (spread > 8) {
      candidates.push({
        end: {
          x: clamp(center.x, panel.x + inset, right - inset),
          y: center.y < panel.y ? panel.y : bottom,
        },
        spread,
      });
    }
  }
  const distanceTo = (point: AssistantPoint) => Math.hypot(point.x - center.x, point.y - center.y);
  const nearest = candidates.sort((a, b) => distanceTo(a.end) - distanceTo(b.end))[0];
  if (!nearest) return null;

  const { end, spread } = nearest;
  const distance = distanceTo(end);
  if (distance <= radius) return null;
  const dx = end.x - center.x;
  const dy = end.y - center.y;
  const startDistance = radius - 2;
  // 水流可以斜着靠近圆角，但宽端要平贴卡片边缘。
  const horizontal = center.x < panel.x || center.x > right;
  const edge: 'left' | 'right' | 'top' | 'bottom' = horizontal
    ? dx > 0
      ? 'left'
      : 'right'
    : dy > 0
      ? 'top'
      : 'bottom';
  const acrossX = horizontal ? 0 : -Math.sign(dy);
  const acrossY = horizontal ? Math.sign(dx) : 0;
  return {
    start: {
      x: center.x + (dx / distance) * startDistance,
      y: center.y + (dy / distance) * startDistance,
    },
    end,
    edge,
    transform: `matrix(${dx / distance}, ${dy / distance}, ${acrossX}, ${acrossY}, 0, 0)`,
    angle: Math.atan2(dy, dx),
    length: distance - startDistance + 2,
    spread,
  };
}

/** 约束固定侧栏宽度。 */
export function clampSidebarWidth(width: number, viewportWidth: number): number {
  const maxAllowed = Math.min(
    ASSISTANT_SIDEBAR_MAX,
    Math.max(ASSISTANT_SIDEBAR_MIN, viewportWidth - 280),
  );
  return Math.round(Math.min(maxAllowed, Math.max(ASSISTANT_SIDEBAR_MIN, width)));
}

/** 计算 Esc 逐级返回动作。 */
export function resolveAssistantEscapeStep(input: {
  isMobile: boolean;
  desktopMode: AssistantDesktopMode;
  mobileMode: AssistantMobileMode;
  previousFloatingMode: AssistantFloatingMode;
  hasOpenPicker: boolean;
}):
  | { kind: 'none' }
  | { kind: 'close_picker' }
  | { kind: 'desktop'; mode: AssistantDesktopMode }
  | { kind: 'mobile'; mode: AssistantMobileMode } {
  if (input.hasOpenPicker) return { kind: 'close_picker' };
  if (input.isMobile) {
    if (input.mobileMode === 'full') return { kind: 'mobile', mode: 'half' };
    if (input.mobileMode === 'half') return { kind: 'mobile', mode: 'ball' };
    return { kind: 'none' };
  }
  switch (input.desktopMode) {
    case 'sidebar':
      return { kind: 'desktop', mode: input.previousFloatingMode };
    case 'maximized':
      return { kind: 'desktop', mode: 'window' };
    case 'window':
      return { kind: 'desktop', mode: 'card' };
    case 'card':
      return { kind: 'desktop', mode: 'ball' };
    case 'ball':
      return { kind: 'none' };
  }
}

/** 计算标题栏双击时的桌面态切换。 */
export function resolveTitleBarDoubleClick(
  desktopMode: AssistantDesktopMode,
): AssistantDesktopMode | null {
  if (desktopMode === 'card') return 'window';
  if (desktopMode === 'window') return 'maximized';
  if (desktopMode === 'maximized') return 'window';
  return null;
}

export type AssistantWindowShellProps = {
  isMobile?: boolean;
  /** Render as an in-flow workspace instead of a floating canvas assistant. */
  standalone?: boolean;
  title?: string;
  isStreaming?: boolean;
  hasUnreadCompletion?: boolean;
  dropActive?: boolean;
  hasOpenPicker?: boolean;
  ballRef?: RefObject<HTMLButtonElement | null>;
  onClosePicker?: () => void;
  onFocusInput?: () => void;
  onSidebarWidthChange?: (width: number) => void;
  onModeChange?: (mode: AssistantDesktopMode | AssistantMobileMode) => void;
  headerExtra?: ReactNode;
  children?: ReactNode;
};

/** 非模态画布助手窗口壳：桌面五态、手机三态、吸边悬浮球、缩放避让与键盘逐级返回。 */
export function AssistantWindowShell({
  isMobile = false,
  standalone = false,
  title = '画布助手',
  isStreaming = false,
  hasUnreadCompletion = false,
  dropActive = false,
  hasOpenPicker = false,
  ballRef,
  onClosePicker,
  onFocusInput,
  onSidebarWidthChange,
  onModeChange,
  headerExtra,
  children,
}: AssistantWindowShellProps) {
  const [{ viewport: initialViewport, prefs: initialPrefs }] = useState(() => ({
    viewport: currentViewport(),
    prefs: readStoredPrefs(),
  }));

  // 每次进入画布默认关闭侧栏并显示 48x48 悬浮球
  const [desktopMode, setDesktopMode] = useState<AssistantDesktopMode>('ball');
  const [mobileMode, setMobileMode] = useState<AssistantMobileMode>('ball');
  const [previousFloatingMode, setPreviousFloatingMode] = useState<AssistantFloatingMode>('card');
  const [viewport, setViewport] = useState<AssistantViewport>(initialViewport);
  const [ballPos, setBallPos] = useState<AssistantPoint>(() =>
    ballPositionFromPrefs(initialPrefs, initialViewport),
  );
  const [cardLayout, setCardLayout] = useState<FloatingLayout | null>(null);
  const [motion, setMotion] = useState<AssistantMotion | null>(null);
  const localBallRef = useRef<HTMLButtonElement>(null);
  const toggleRef = ballRef ?? localBallRef;
  const [ballPulse, setBallPulse] = useState<'open' | 'close' | null>(null);
  const [windowLayout, setWindowLayout] = useState<FloatingLayout>(() => ({
    rect: initialPrefs.windowRect ?? {
      x: Math.round((initialViewport.width - ASSISTANT_WINDOW_DEFAULT.width) / 2),
      y: Math.round((initialViewport.height - ASSISTANT_WINDOW_DEFAULT.height) / 2),
      width: ASSISTANT_WINDOW_DEFAULT.width,
      height: ASSISTANT_WINDOW_DEFAULT.height,
    },
  }));
  const [preferredSidebarWidth, setSidebarWidth] = useState(() =>
    sidebarWidthFromPrefs(initialPrefs),
  );

  const dragStateRef = useRef<PointerGesture | null>(null);
  const prefsRef = useRef<StoredPrefs>(initialPrefs);
  const lastBallDragMovedRef = useRef(false);
  const pulseTimerRef = useRef<number | null>(null);
  const sidebarWidth = clampSidebarWidth(preferredSidebarWidth, viewport.width);
  const activeCardRect = cardLayout
    ? clampCardRect(cardLayout.rect, viewport)
    : computeCardRect(ballPos, viewport, prefsRef.current.cardSize);
  const windowRect = computeWindowRect(windowLayout.rect, viewport);
  const mode = isMobile ? mobileMode : desktopMode;
  const isCollapsed = mode === 'ball';
  // 收起立即生效；只在退场时保留原布局供动画使用。
  const retracting =
    isCollapsed &&
    motion?.phase === 'close' &&
    isMobile === (motion.mode === 'half' || motion.mode === 'full');
  const stateAttr = standalone ? 'maximized' : retracting ? motion.mode : mode;
  const floatingMode = stateAttr === 'card' || stateAttr === 'window' ? stateAttr : null;
  const floatingRect = floatingMode === 'card' ? activeCardRect : windowRect;
  const displayedBall = floatingMode
    ? computeAttachedBallPosition(floatingRect, viewport)
    : ballPos;
  const triggerBallPulse = useCallback((kind: 'open' | 'close') => {
    setBallPulse(kind);
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    pulseTimerRef.current = window.setTimeout(
      () => {
        pulseTimerRef.current = null;
        setBallPulse(null);
      },
      kind === 'open' ? 420 : 360,
    );
  }, []);
  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    };
  }, []);
  const centerX = displayedBall.x + ASSISTANT_BALL_SIZE / 2;
  const centerY = displayedBall.y + ASSISTANT_BALL_SIZE / 2;
  const flow = floatingMode ? computeAssistantBallFlow(displayedBall, floatingRect) : null;
  const { panelRef, flowRef } = useAssistantWindowMotion(
    motion,
    setMotion,
    { x: centerX, y: centerY },
    flow,
  );
  const wasCollapsed = useRef(true);
  useLayoutEffect(() => {
    if (isCollapsed && !wasCollapsed.current) toggleRef.current?.focus({ preventScroll: true });
    wasCollapsed.current = isCollapsed;
  }, [isCollapsed, toggleRef]);

  const changeMode = useCallback(
    (requested: AssistantDesktopMode | AssistantMobileMode) => {
      dragStateRef.current = null;
      const next = retracting && requested !== 'ball' ? motion.mode : requested;
      if (next === mode) return;
      if (isCollapsed || next === 'ball') {
        const phase = isCollapsed ? 'open' : 'close';
        const surface = next === 'ball' ? mode : next;
        if (
          next === 'ball' &&
          floatingMode &&
          (displayedBall.x !== ballPos.x || displayedBall.y !== ballPos.y)
        ) {
          // 视口边缘可能触发重新停靠，退场时保持正在显示的卡片和球的位置。
          if (floatingMode === 'card') setCardLayout({ rect: floatingRect });
          setBallPos(displayedBall);
        }
        if (
          surface !== 'ball' &&
          !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        ) {
          setMotion({ phase, mode: surface });
          triggerBallPulse(phase);
        } else setMotion(null);
      } else setMotion(null);
      if (next === 'half' || next === 'full' || (next === 'ball' && isMobile)) setMobileMode(next);
      else setDesktopMode(next);
      onModeChange?.(next);
    },
    [
      mode,
      isMobile,
      isCollapsed,
      retracting,
      motion,
      floatingMode,
      displayedBall,
      ballPos,
      floatingRect,
      onModeChange,
      triggerBallPulse,
    ],
  );

  useEffect(() => {
    onSidebarWidthChange?.(!isMobile && desktopMode === 'sidebar' ? sidebarWidth : 0);
  }, [desktopMode, isMobile, onSidebarWidthChange, sidebarWidth]);

  useEffect(() => {
    const handleResize = () => {
      const next = currentViewport();
      dragStateRef.current = null;
      setMotion(null);
      setViewport(next);
      setBallPos((prev) => clampBallPosition(prev, next));
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeKeyboardEvent(event)) return;

      if (event.altKey && !event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        if (isMobile) {
          if (mobileMode === 'ball') changeMode('half');
        } else if (desktopMode === 'ball') {
          changeMode('card');
        }
        queueMicrotask(() => onFocusInput?.());
        return;
      }

      if (event.key === 'Escape') {
        const step = resolveAssistantEscapeStep({
          isMobile,
          desktopMode,
          mobileMode,
          previousFloatingMode,
          hasOpenPicker,
        });
        if (step.kind === 'none') return;
        event.preventDefault();
        event.stopPropagation();
        if (step.kind === 'close_picker') onClosePicker?.();
        else changeMode(step.mode);
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [
    desktopMode,
    hasOpenPicker,
    isMobile,
    mobileMode,
    onClosePicker,
    onFocusInput,
    previousFloatingMode,
    changeMode,
  ]);

  const beginGesture = (event: ReactPointerEvent<HTMLElement>, target: GestureTarget) => {
    if (event.button !== 0 || dragStateRef.current) return;
    dragStateRef.current = {
      target,
      pointerId: event.pointerId,
      start: { x: event.clientX, y: event.clientY },
      offset: { x: 0, y: 0 },
      moved: false,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handleBallPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (floatingMode && !isCollapsed) {
      beginGesture(event, {
        kind: floatingMode,
        rect: floatingRect,
        ball: displayedBall,
        fromBall: true,
      });
    } else {
      beginGesture(event, { kind: 'ball', position: displayedBall });
    }
  };

  const handleHeaderDragStart = (event: ReactPointerEvent<HTMLElement>) => {
    if (!floatingMode || (event.target as Element).closest('button, input, select, textarea, a'))
      return;
    beginGesture(event, { kind: floatingMode, rect: floatingRect, ball: displayedBall });
  };

  const handlePanelResizeStart = (event: ReactPointerEvent<HTMLDivElement>, edge: ResizeEdge) => {
    if (!floatingMode) return;
    event.stopPropagation();
    beginGesture(event, { kind: floatingMode, rect: floatingRect, ball: displayedBall, edge });
  };

  const handleSidebarResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    beginGesture(event, { kind: 'sidebar', width: sidebarWidth });
  };

  const rememberGeometry = useCallback(
    (patch: StoredPrefs, ball?: AssistantPoint) => {
      if (ball) {
        setBallPos(ball);
        const { ballEdge: _legacyEdge, ...prefs } = prefsRef.current;
        prefsRef.current = {
          ...prefs,
          ballXRatio: ball.x / Math.max(1, viewport.width - ASSISTANT_BALL_SIZE),
          ballYRatio: ball.y / Math.max(1, viewport.height - ASSISTANT_BALL_SIZE),
        };
      }
      prefsRef.current = { ...prefsRef.current, ...patch };
      writeStoredPrefs(prefsRef.current);
    },
    [viewport],
  );

  const applyFloatingGesture = useCallback(
    (target: FloatingGestureTarget, offset: AssistantPoint, done: boolean) => {
      const original = target.rect;
      const rect = target.edge
        ? resizeAssistantRect(original, target.edge, offset, viewport, target.kind)
        : constrainFloatingRect(
            { ...original, x: original.x + offset.x, y: original.y + offset.y },
            viewport,
            target.kind,
          );
      if (target.kind === 'card') setCardLayout({ rect });
      else setWindowLayout({ rect });
      if (done) {
        const prefs =
          target.kind === 'card'
            ? { cardSize: { width: rect.width, height: rect.height } }
            : { windowRect: rect };
        rememberGeometry(prefs, computeAttachedBallPosition(rect, viewport));
      }
    },
    [rememberGeometry, viewport],
  );

  const handlePanelResizeKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    edge: ResizeEdge,
  ) => {
    if (!floatingMode || isImeKeyboardEvent(event.nativeEvent)) return;
    const horizontal = edge === 'w' || edge === 'e';
    const backward = horizontal ? 'ArrowLeft' : 'ArrowUp';
    const forward = horizontal ? 'ArrowRight' : 'ArrowDown';
    if (event.key !== backward && event.key !== forward) return;
    const step = event.shiftKey ? 32 : 8;
    const delta = event.key === backward ? -step : step;
    event.preventDefault();
    event.stopPropagation();
    setMotion(null);
    applyFloatingGesture(
      { kind: floatingMode, rect: floatingRect, ball: displayedBall, edge },
      horizontal ? { x: delta, y: 0 } : { x: 0, y: delta },
      true,
    );
  };

  useEffect(() => {
    let frame: number | null = null;
    const applyGesture = ({ target, offset }: PointerGesture, done: boolean) => {
      if (target.kind === 'ball') {
        const nextBall = clampBallPosition(
          { x: target.position.x + offset.x, y: target.position.y + offset.y },
          viewport,
        );
        setBallPos(nextBall);
        if (done) {
          setCardLayout(null);
          rememberGeometry({}, nextBall);
        }
        return;
      }
      if (target.kind === 'sidebar') {
        const width = clampSidebarWidth(target.width - offset.x, viewport.width);
        setSidebarWidth(width);
        if (done)
          rememberGeometry({ sidebarWidth: width, sidebarWidthVersion: SIDEBAR_WIDTH_VERSION });
        return;
      }
      applyFloatingGesture(target, offset, done);
    };
    const trackPointer = (gesture: PointerGesture, event: PointerEvent) => {
      gesture.offset = { x: event.clientX - gesture.start.x, y: event.clientY - gesture.start.y };
      if (Math.hypot(gesture.offset.x, gesture.offset.y) > DRAG_CLICK_THRESHOLD_PX) {
        gesture.moved = true;
      }
    };
    const onMove = (event: PointerEvent) => {
      const gesture = dragStateRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      trackPointer(gesture, event);
      if (!gesture.moved || frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        if (dragStateRef.current === gesture) {
          setMotion(null);
          applyGesture(gesture, false);
        }
      });
    };
    const onUp = (event: PointerEvent) => {
      const gesture = dragStateRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      dragStateRef.current = null;
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = null;
      if (event.type !== 'pointercancel') trackPointer(gesture, event);
      const { target } = gesture;
      if (target.kind === 'ball' || (target.kind !== 'sidebar' && target.fromBall)) {
        lastBallDragMovedRef.current = gesture.moved;
      }
      if (gesture.moved) {
        setMotion(null);
        applyGesture(gesture, true);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [applyFloatingGesture, rememberGeometry, viewport]);

  const handleBallClick = () => {
    if (lastBallDragMovedRef.current) {
      lastBallDragMovedRef.current = false;
      return;
    }
    if (isCollapsed) {
      changeMode(isMobile ? 'half' : 'card');
      queueMicrotask(() => onFocusInput?.());
    } else changeMode('ball');
  };

  const toggleSidebar = () => {
    if (desktopMode === 'sidebar') {
      changeMode(previousFloatingMode);
    } else {
      if (desktopMode !== 'ball') setPreviousFloatingMode(desktopMode);
      changeMode('sidebar');
    }
  };

  const handleTitleBarDoubleClick = (event: ReactMouseEvent<HTMLElement>) => {
    if (isMobile || (event.target as Element).closest('button, input, select, textarea, a')) return;
    const next = resolveTitleBarDoubleClick(desktopMode);
    if (next) changeMode(next);
  };

  const showBall = !standalone && (isCollapsed || Boolean(floatingMode));

  const activeStyle: CSSProperties | undefined = floatingMode
    ? ({
        left: floatingRect.x,
        top: floatingRect.y,
        width: floatingRect.width,
        height: floatingRect.height,
        '--assistant-origin-x': centerX - floatingRect.x + 'px',
        '--assistant-origin-y': centerY - floatingRect.y + 'px',
      } as CSSProperties)
    : stateAttr === 'sidebar'
      ? { width: sidebarWidth }
      : undefined;

  const ballClassName = [
    'canvas-assistant-ball',
    isStreaming ? 'is-streaming' : '',
    dropActive ? 'is-drop-active' : '',
    !isCollapsed ? 'is-open' : '',
    ballPulse === 'open' ? 'is-pulsing-open' : '',
    ballPulse === 'close' ? 'is-pulsing-close' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <>
      {flow ? (
        <span
          ref={flowRef}
          className="canvas-assistant-ball-flow"
          data-motion={motion?.phase}
          data-active={isStreaming || dropActive || Boolean(dragStateRef.current?.moved)}
          aria-hidden="true"
          style={{
            left: flow.start.x,
            top: flow.start.y - flow.spread / 2,
            width: flow.length,
            height: flow.spread,
            transform: flow.transform,
          }}
        >
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" focusable="false">
            <path pathLength="100" d="M0 46 C36 44 62 7 100 4" />
            <path pathLength="100" d="M0 48 C42 48 69 17 100 19" />
            <path pathLength="100" d="M0 49 C50 48 74 31 100 33" />
            <path pathLength="100" d="M0 50 Q48 49 100 51" />
            <path pathLength="100" d="M0 51 C43 52 65 68 100 67" />
            <path pathLength="100" d="M0 52 C34 52 60 81 100 82" />
            <path pathLength="100" d="M0 54 C36 56 62 93 100 96" />
          </svg>
        </span>
      ) : null}
      {showBall ? (
        <button
          ref={toggleRef}
          type="button"
          className={ballClassName}
          style={{
            left: `${displayedBall.x}px`,
            top: `${displayedBall.y}px`,
            width: `${ASSISTANT_BALL_SIZE}px`,
            height: `${ASSISTANT_BALL_SIZE}px`,
          }}
          aria-label={
            isCollapsed
              ? isStreaming
                ? '打开画布助手（回复进行中）'
                : '打开画布助手'
              : '收起画布助手'
          }
          aria-expanded={!isCollapsed}
          {...(isCollapsed
            ? { 'data-assistant-state': 'ball' }
            : { 'data-assistant-ball': 'open' })}
          data-assistant-drop-zone="true"
          onPointerDown={handleBallPointerDown}
          onClick={handleBallClick}
        >
          {isStreaming ? (
            <Loader2 className="canvas-assistant-ball-spinner" size={20} aria-hidden="true" />
          ) : (
            <span className="canvas-assistant-ball-icon" aria-hidden="true">
              <Sparkles className="canvas-assistant-ball-glyph is-sparkles" size={20} />
              <X className="canvas-assistant-ball-glyph is-close" size={19} />
            </span>
          )}
          {hasUnreadCompletion ? (
            <span className="canvas-assistant-unread-dot" aria-label="有已完成回复" />
          ) : null}
        </button>
      ) : null}

      {stateAttr !== 'ball' ? (
        <section
          ref={panelRef}
          className={`canvas-assistant-panel is-${stateAttr}${standalone ? ' is-standalone' : ''}${isMobile ? ' is-mobile' : ''}${dropActive ? ' is-drop-active' : ''}${retracting ? ' is-retracting' : motion?.phase === 'open' ? ' is-emerging' : ''}`}
          style={activeStyle}
          aria-label={title}
          data-assistant-state={stateAttr}
          data-assistant-drop-zone={retracting ? undefined : 'true'}
          aria-hidden={retracting || undefined}
          inert={retracting}
        >
          {motion && <span className="canvas-assistant-water-wash" aria-hidden="true" />}
          {!isMobile && stateAttr === 'sidebar' ? (
            <div
              className="canvas-assistant-sidebar-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label="调整助手侧栏宽度"
              onPointerDown={handleSidebarResizeStart}
            />
          ) : null}

          <header
            className="canvas-assistant-header"
            onPointerDown={handleHeaderDragStart}
            onDoubleClick={handleTitleBarDoubleClick}
          >
            <div className="canvas-assistant-title">
              <Sparkles size={15} aria-hidden="true" />
              <span>{title}</span>
              {isStreaming ? (
                <Loader2 className="canvas-assistant-ball-spinner" size={14} aria-label="回复中" />
              ) : null}
            </div>
            <div className="canvas-assistant-header-actions">
              {headerExtra}
              {isMobile ? (
                <>
                  <button
                    type="button"
                    className="canvas-assistant-icon-btn"
                    aria-label={stateAttr === 'full' ? '切换半屏' : '展开全屏'}
                    onClick={() => changeMode(stateAttr === 'full' ? 'half' : 'full')}
                  >
                    {stateAttr === 'full' ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
                  </button>
                  <button
                    type="button"
                    className="canvas-assistant-icon-btn"
                    aria-label="返回画布"
                    onClick={() => changeMode('ball')}
                  >
                    <X size={15} />
                  </button>
                </>
              ) : (
                <>
                  {stateAttr === 'card' ? (
                    <button
                      type="button"
                      className="canvas-assistant-icon-btn"
                      aria-label="放大为大窗"
                      onClick={() => changeMode('window')}
                    >
                      <Maximize2 size={14} />
                    </button>
                  ) : null}
                  {stateAttr === 'window' ? (
                    <>
                      <button
                        type="button"
                        className="canvas-assistant-icon-btn"
                        aria-label="退回小卡"
                        onClick={() => changeMode('card')}
                      >
                        <Minus size={14} />
                      </button>
                      <button
                        type="button"
                        className="canvas-assistant-icon-btn"
                        aria-label="最大化助手窗口"
                        onClick={() => changeMode('maximized')}
                      >
                        <Maximize2 size={14} />
                      </button>
                    </>
                  ) : null}
                  {stateAttr === 'maximized' ? (
                    <button
                      type="button"
                      className="canvas-assistant-icon-btn"
                      aria-label="还原大窗"
                      onClick={() => changeMode('window')}
                    >
                      <Square size={13} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={`canvas-assistant-icon-btn${stateAttr === 'sidebar' ? ' is-active' : ''}`}
                    aria-label={stateAttr === 'sidebar' ? '取消固定侧栏' : '固定为侧栏'}
                    aria-pressed={stateAttr === 'sidebar'}
                    onClick={toggleSidebar}
                  >
                    <PanelRight size={14} />
                  </button>
                  <button
                    type="button"
                    className="canvas-assistant-icon-btn"
                    aria-label="收起为悬浮球"
                    onClick={() => changeMode('ball')}
                  >
                    <X size={15} />
                  </button>
                </>
              )}
            </div>
          </header>

          <div className="canvas-assistant-body">{children}</div>

          {floatingMode
            ? resizeEdges.map((edge) => {
                const label = resizeEdgeLabels[edge];
                const vertical = edge === 'w' || edge === 'e';
                const limits = panelSizeLimits(floatingMode, viewport);
                const accessibility = label
                  ? {
                      role: 'separator',
                      tabIndex: 0,
                      'aria-label': `调整助手窗口${label}`,
                      'aria-orientation': vertical
                        ? ('vertical' as const)
                        : ('horizontal' as const),
                      'aria-valuenow': vertical ? floatingRect.width : floatingRect.height,
                      'aria-valuemin': vertical ? limits.minWidth : limits.minHeight,
                      'aria-valuemax': vertical ? limits.maxWidth : limits.maxHeight,
                    }
                  : { 'aria-hidden': true };
                return (
                  <div
                    key={edge}
                    className="canvas-assistant-resize-handle"
                    data-assistant-resize-edge={edge}
                    {...accessibility}
                    onPointerDown={(event) => handlePanelResizeStart(event, edge)}
                    onKeyDown={(event) => handlePanelResizeKeyDown(event, edge)}
                  />
                );
              })
            : null}
        </section>
      ) : null}
    </>
  );
}
