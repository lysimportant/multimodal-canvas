import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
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
import './assistant-window.css';

export type AssistantDesktopMode = 'ball' | 'card' | 'window' | 'maximized' | 'sidebar';
export type AssistantMobileMode = 'ball' | 'half' | 'full';
export type AssistantFloatingMode = 'card' | 'window' | 'maximized';

export type AssistantPoint = { x: number; y: number };
export type AssistantRect = { x: number; y: number; width: number; height: number };
export type AssistantViewport = { width: number; height: number };

export const ASSISTANT_BALL_SIZE = 48;
export const ASSISTANT_CARD_DEFAULT = { width: 420, height: 560 } as const;
export const ASSISTANT_WINDOW_DEFAULT = { width: 900, height: 700 } as const;
export const ASSISTANT_SIDEBAR_MIN = 320;
export const ASSISTANT_SIDEBAR_MAX = 640;
export const ASSISTANT_SIDEBAR_DEFAULT = 400;
export const ASSISTANT_ZOOM_SAFE_AREA = { width: 220, height: 96 } as const;
const VIEWPORT_MARGIN = 16;
const DRAG_CLICK_THRESHOLD_PX = 5;
const STORAGE_KEY = 'canvas-assistant-window-prefs-v1';

type StoredPrefs = {
  ballXRatio?: number;
  ballYRatio?: number;
  ballEdge?: 'left' | 'right';
  windowRect?: AssistantRect;
  sidebarWidth?: number;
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

function currentViewport(): AssistantViewport {
  if (typeof window === 'undefined') return { width: 1440, height: 900 };
  return {
    width: Math.max(320, window.innerWidth || 1440),
    height: Math.max(480, window.innerHeight || 900),
  };
}

/** 约束悬浮球位置在视口内并避让左下角画布缩放控件。 */
export function clampBallPosition(
  pos: AssistantPoint,
  viewport: AssistantViewport,
): AssistantPoint {
  const maxX = Math.max(VIEWPORT_MARGIN, viewport.width - ASSISTANT_BALL_SIZE - VIEWPORT_MARGIN);
  const maxY = Math.max(VIEWPORT_MARGIN, viewport.height - ASSISTANT_BALL_SIZE - VIEWPORT_MARGIN);
  let x = Math.min(maxX, Math.max(VIEWPORT_MARGIN, Math.round(pos.x)));
  let y = Math.min(maxY, Math.max(VIEWPORT_MARGIN, Math.round(pos.y)));

  const inZoomX = x < ASSISTANT_ZOOM_SAFE_AREA.width;
  const inZoomY = y + ASSISTANT_BALL_SIZE > viewport.height - ASSISTANT_ZOOM_SAFE_AREA.height;
  if (inZoomX && inZoomY) {
    y = Math.max(
      VIEWPORT_MARGIN,
      viewport.height - ASSISTANT_ZOOM_SAFE_AREA.height - ASSISTANT_BALL_SIZE - 8,
    );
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

const BALL_CARD_GAP = 12;

/** 约束小卡位置在视口内并避让左下缩放控件。 */
export function clampCardRect(rect: AssistantRect, viewport: AssistantViewport): AssistantRect {
  const width = Math.min(
    Math.max(280, Math.round(rect.width)),
    Math.max(280, viewport.width - VIEWPORT_MARGIN * 2),
  );
  const height = Math.min(
    Math.max(320, Math.round(rect.height)),
    Math.max(320, viewport.height - VIEWPORT_MARGIN * 2),
  );
  const x = Math.min(
    Math.max(VIEWPORT_MARGIN, Math.round(rect.x)),
    Math.max(VIEWPORT_MARGIN, viewport.width - width - VIEWPORT_MARGIN),
  );
  let y = Math.min(
    Math.max(VIEWPORT_MARGIN, Math.round(rect.y)),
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

/** 计算小卡展开区域：优先停在悬浮球上方并留出间距，避免遮挡悬浮球。 */
export function computeCardRect(
  ballPos: AssistantPoint,
  viewport: AssistantViewport,
): AssistantRect {
  const width = Math.min(
    ASSISTANT_CARD_DEFAULT.width,
    Math.max(280, viewport.width - VIEWPORT_MARGIN * 2),
  );
  const height = Math.min(
    ASSISTANT_CARD_DEFAULT.height,
    Math.max(320, viewport.height - VIEWPORT_MARGIN * 2),
  );
  const ballCenterX = ballPos.x + ASSISTANT_BALL_SIZE / 2;
  const preferLeftAlign = ballCenterX < viewport.width / 2;
  const spaceAbove = ballPos.y - BALL_CARD_GAP - VIEWPORT_MARGIN;
  const spaceBelow =
    viewport.height - VIEWPORT_MARGIN - (ballPos.y + ASSISTANT_BALL_SIZE + BALL_CARD_GAP);

  let x: number;
  let y: number;
  if (spaceAbove >= height) {
    x = preferLeftAlign ? ballPos.x : ballPos.x + ASSISTANT_BALL_SIZE - width;
    y = ballPos.y - height - BALL_CARD_GAP;
  } else if (spaceBelow >= height) {
    x = preferLeftAlign ? ballPos.x : ballPos.x + ASSISTANT_BALL_SIZE - width;
    y = ballPos.y + ASSISTANT_BALL_SIZE + BALL_CARD_GAP;
  } else {
    const spaceLeft = ballPos.x - BALL_CARD_GAP - VIEWPORT_MARGIN;
    const spaceRight =
      viewport.width - VIEWPORT_MARGIN - (ballPos.x + ASSISTANT_BALL_SIZE + BALL_CARD_GAP);
    x =
      spaceRight >= spaceLeft
        ? ballPos.x + ASSISTANT_BALL_SIZE + BALL_CARD_GAP
        : ballPos.x - width - BALL_CARD_GAP;
    y = ballPos.y + ASSISTANT_BALL_SIZE / 2 - height / 2;
  }

  return clampCardRect({ x, y, width, height }, viewport);
}

/** 约束大窗位置与尺寸，确保随视口变化后仍保留画布可见操作区。 */
export function computeWindowRect(rect: AssistantRect, viewport: AssistantViewport): AssistantRect {
  const maxWidth = Math.max(360, viewport.width - VIEWPORT_MARGIN * 2);
  const maxHeight = Math.max(360, viewport.height - VIEWPORT_MARGIN * 2);
  const width = Math.min(maxWidth, Math.max(360, Math.round(rect.width)));
  const height = Math.min(maxHeight, Math.max(360, Math.round(rect.height)));
  const x = Math.min(
    Math.max(VIEWPORT_MARGIN, Math.round(rect.x)),
    Math.max(VIEWPORT_MARGIN, viewport.width - width - VIEWPORT_MARGIN),
  );
  let y = Math.min(
    Math.max(VIEWPORT_MARGIN, Math.round(rect.y)),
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
  const initialViewport = currentViewport();
  const initialPrefs = readStoredPrefs();

  // 每次进入画布默认关闭侧栏并显示 48x48 悬浮球
  const [desktopMode, setDesktopMode] = useState<AssistantDesktopMode>('ball');
  const [mobileMode, setMobileMode] = useState<AssistantMobileMode>('ball');
  const [previousFloatingMode, setPreviousFloatingMode] = useState<AssistantFloatingMode>('card');
  const [viewport, setViewport] = useState<AssistantViewport>(initialViewport);
  const [ballPos, setBallPos] = useState<AssistantPoint>(() =>
    ballPositionFromPrefs(initialPrefs, initialViewport),
  );
  const [cardPosOverride, setCardPosOverride] = useState<AssistantPoint | null>(null);
  const [isEmerging, setIsEmerging] = useState(false);
  const [ballPulse, setBallPulse] = useState<'open' | 'close' | null>(null);
  const [windowRect, setWindowRect] = useState<AssistantRect>(() =>
    computeWindowRect(
      initialPrefs.windowRect ?? {
        x: Math.round((initialViewport.width - ASSISTANT_WINDOW_DEFAULT.width) / 2),
        y: Math.round((initialViewport.height - ASSISTANT_WINDOW_DEFAULT.height) / 2),
        width: ASSISTANT_WINDOW_DEFAULT.width,
        height: ASSISTANT_WINDOW_DEFAULT.height,
      },
      initialViewport,
    ),
  );
  const [sidebarWidth, setSidebarWidth] = useState<number>(() =>
    clampSidebarWidth(
      initialPrefs.sidebarWidth ?? ASSISTANT_SIDEBAR_DEFAULT,
      initialViewport.width,
    ),
  );

  const dragStateRef = useRef<{
    kind: 'ball' | 'card' | 'window' | 'resize' | 'sidebar';
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    originW: number;
    originH: number;
    moved: boolean;
  } | null>(null);

  const prefsRef = useRef<StoredPrefs>(initialPrefs);
  const lastBallDragMovedRef = useRef(false);
  const pulseTimerRef = useRef<number | null>(null);
  const triggerBallPulse = useCallback((kind: 'open' | 'close') => {
    setBallPulse(kind);
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    pulseTimerRef.current = window.setTimeout(
      () => {
        pulseTimerRef.current = null;
        setBallPulse(null);
      },
      kind === 'open' ? 420 : 280,
    );
  }, []);
  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    };
  }, []);
  const setDesktopModeAndNotify = useCallback(
    (next: AssistantDesktopMode) => {
      setDesktopMode((prev) => {
        if (prev === 'ball' && next === 'card') {
          setIsEmerging(true);
          triggerBallPulse('open');
        } else if (next !== 'card') {
          setIsEmerging(false);
        }
        return next;
      });
      onModeChange?.(next);
    },
    [onModeChange, triggerBallPulse],
  );
  const setMobileModeAndNotify = useCallback(
    (next: AssistantMobileMode) => {
      setMobileMode((prev) => {
        if (prev === 'ball' && next === 'half') triggerBallPulse('open');
        return next;
      });
      onModeChange?.(next);
    },
    [onModeChange, triggerBallPulse],
  );

  useEffect(() => {
    onSidebarWidthChange?.(!isMobile && desktopMode === 'sidebar' ? sidebarWidth : 0);
  }, [desktopMode, isMobile, onSidebarWidthChange, sidebarWidth]);

  useEffect(() => {
    const handleResize = () => {
      const next = currentViewport();
      setViewport(next);
      setBallPos((prev) => {
        const clamped = clampBallPosition(prev, next);
        setCardPosOverride((prevCard) => {
          if (!prevCard) return null;
          const base = computeCardRect(clamped, next);
          const bounded = clampCardRect(
            { x: prevCard.x, y: prevCard.y, width: base.width, height: base.height },
            next,
          );
          return { x: bounded.x, y: bounded.y };
        });
        return clamped;
      });
      setWindowRect((prev) => computeWindowRect(prev, next));
      setSidebarWidth((prev) => clampSidebarWidth(prev, next.width));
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
          if (mobileMode === 'ball') setMobileModeAndNotify('half');
        } else if (desktopMode === 'ball') {
          setDesktopModeAndNotify('card');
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
        else if (step.kind === 'mobile') setMobileModeAndNotify(step.mode);
        else setDesktopModeAndNotify(step.mode);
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
    setDesktopModeAndNotify,
    setMobileModeAndNotify,
  ]);

  const handleBallPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    dragStateRef.current = {
      kind: 'ball',
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: ballPos.x,
      originY: ballPos.y,
      originW: ASSISTANT_BALL_SIZE,
      originH: ASSISTANT_BALL_SIZE,
      moved: false,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const baseCardRect = computeCardRect(ballPos, viewport);
  const activeCardRect = cardPosOverride
    ? clampCardRect(
        {
          x: cardPosOverride.x,
          y: cardPosOverride.y,
          width: baseCardRect.width,
          height: baseCardRect.height,
        },
        viewport,
      )
    : baseCardRect;

  const handleHeaderDragStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (isMobile || (desktopMode !== 'card' && desktopMode !== 'window')) return;
    if ((event.target as Element).closest('button')) return;
    if (desktopMode === 'card') {
      setIsEmerging(false);
      dragStateRef.current = {
        kind: 'card',
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: activeCardRect.x,
        originY: activeCardRect.y,
        originW: activeCardRect.width,
        originH: activeCardRect.height,
        moved: false,
      };
    } else {
      dragStateRef.current = {
        kind: 'window',
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: windowRect.x,
        originY: windowRect.y,
        originW: windowRect.width,
        originH: windowRect.height,
        moved: false,
      };
    }
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handleWindowResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    dragStateRef.current = {
      kind: 'resize',
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: windowRect.x,
      originY: windowRect.y,
      originW: windowRect.width,
      originH: windowRect.height,
      moved: false,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handleSidebarResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    dragStateRef.current = {
      kind: 'sidebar',
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: 0,
      originY: 0,
      originW: sidebarWidth,
      originH: 0,
      moved: false,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const drag = dragStateRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (Math.hypot(dx, dy) > DRAG_CLICK_THRESHOLD_PX) drag.moved = true;

      if (drag.kind === 'ball') {
        setBallPos(clampBallPosition({ x: drag.originX + dx, y: drag.originY + dy }, viewport));
      } else if (drag.kind === 'card') {
        const clamped = clampCardRect(
          {
            x: drag.originX + dx,
            y: drag.originY + dy,
            width: drag.originW,
            height: drag.originH,
          },
          viewport,
        );
        setCardPosOverride({ x: clamped.x, y: clamped.y });
      } else if (drag.kind === 'window') {
        setWindowRect(
          computeWindowRect(
            {
              x: drag.originX + dx,
              y: drag.originY + dy,
              width: drag.originW,
              height: drag.originH,
            },
            viewport,
          ),
        );
      } else if (drag.kind === 'resize') {
        setWindowRect(
          computeWindowRect(
            {
              x: drag.originX,
              y: drag.originY,
              width: drag.originW + dx,
              height: drag.originH + dy,
            },
            viewport,
          ),
        );
      } else if (drag.kind === 'sidebar') {
        setSidebarWidth(clampSidebarWidth(drag.originW - dx, viewport.width));
      }
    };

    const onUp = (event: PointerEvent) => {
      const drag = dragStateRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      dragStateRef.current = null;
      if (drag.kind === 'ball') {
        lastBallDragMovedRef.current = drag.moved;
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        const nextPos = clampBallPosition({ x: drag.originX + dx, y: drag.originY + dy }, viewport);
        setBallPos(nextPos);
        if (drag.moved) setCardPosOverride(null);
        const { ballEdge: _legacyEdge, ...restPrefs } = prefsRef.current;
        const nextPrefs: StoredPrefs = {
          ...restPrefs,
          ballXRatio: nextPos.x / Math.max(1, viewport.width - ASSISTANT_BALL_SIZE),
          ballYRatio: nextPos.y / Math.max(1, viewport.height - ASSISTANT_BALL_SIZE),
        };
        prefsRef.current = nextPrefs;
        writeStoredPrefs(nextPrefs);
      } else if (drag.kind === 'card') {
        // 小卡位置已通过 cardPosOverride 实时更新
      } else if (drag.kind === 'window' || drag.kind === 'resize') {
        const nextPrefs: StoredPrefs = { ...prefsRef.current, windowRect };
        prefsRef.current = nextPrefs;
        writeStoredPrefs(nextPrefs);
      } else if (drag.kind === 'sidebar') {
        const nextPrefs: StoredPrefs = { ...prefsRef.current, sidebarWidth };
        prefsRef.current = nextPrefs;
        writeStoredPrefs(nextPrefs);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [sidebarWidth, viewport, windowRect]);

  const isCollapsed = isMobile ? mobileMode === 'ball' : desktopMode === 'ball';

  const handleBallClick = () => {
    if (lastBallDragMovedRef.current) {
      lastBallDragMovedRef.current = false;
      return;
    }
    if (isCollapsed) {
      if (isMobile) {
        setMobileModeAndNotify('half');
      } else {
        setDesktopModeAndNotify('card');
      }
      queueMicrotask(() => onFocusInput?.());
      return;
    }
    triggerBallPulse('close');
    if (isMobile) {
      setMobileModeAndNotify('ball');
    } else {
      setDesktopModeAndNotify('ball');
    }
  };

  const toggleSidebar = () => {
    if (desktopMode === 'sidebar') {
      setDesktopModeAndNotify(previousFloatingMode);
    } else {
      if (desktopMode !== 'ball') setPreviousFloatingMode(desktopMode);
      setDesktopModeAndNotify('sidebar');
    }
  };

  const handleTitleBarDoubleClick = () => {
    if (isMobile) return;
    const next = resolveTitleBarDoubleClick(desktopMode);
    if (next) setDesktopModeAndNotify(next);
  };

  const showBall =
    isCollapsed ||
    (!isMobile && (desktopMode === 'card' || desktopMode === 'window')) ||
    (isMobile && mobileMode === 'half');

  const originX = Math.round(ballPos.x + ASSISTANT_BALL_SIZE / 2 - activeCardRect.x);
  const originY = Math.round(ballPos.y + ASSISTANT_BALL_SIZE / 2 - activeCardRect.y);
  const activeStyle: CSSProperties | undefined = isMobile
    ? undefined
    : desktopMode === 'card'
      ? ({
          left: `${activeCardRect.x}px`,
          top: `${activeCardRect.y}px`,
          width: `${activeCardRect.width}px`,
          height: `${activeCardRect.height}px`,
          '--assistant-origin-x': `${originX}px`,
          '--assistant-origin-y': `${originY}px`,
        } as CSSProperties)
      : desktopMode === 'window'
        ? {
            left: `${windowRect.x}px`,
            top: `${windowRect.y}px`,
            width: `${windowRect.width}px`,
            height: `${windowRect.height}px`,
          }
        : desktopMode === 'sidebar'
          ? { width: `${sidebarWidth}px` }
          : undefined;

  const stateAttr = isMobile ? mobileMode : desktopMode;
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
      {showBall ? (
        <button
          ref={ballRef}
          type="button"
          className={ballClassName}
          style={{
            left: `${ballPos.x}px`,
            top: `${ballPos.y}px`,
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

      {!isCollapsed ? (
        <section
          className={`canvas-assistant-panel is-${stateAttr}${isMobile ? ' is-mobile' : ''}${dropActive ? ' is-drop-active' : ''}${!isMobile && desktopMode === 'card' && isEmerging ? ' is-emerging' : ''}`}
          style={activeStyle}
          aria-label={title}
          data-assistant-state={stateAttr}
          data-assistant-drop-zone="true"
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget && isEmerging) {
              setIsEmerging(false);
            }
          }}
        >
          {!isMobile && desktopMode === 'sidebar' ? (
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
                    aria-label={mobileMode === 'full' ? '切换半屏' : '展开全屏'}
                    onClick={() => setMobileModeAndNotify(mobileMode === 'full' ? 'half' : 'full')}
                  >
                    {mobileMode === 'full' ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
                  </button>
                  <button
                    type="button"
                    className="canvas-assistant-icon-btn"
                    aria-label="返回画布"
                    onClick={() => setMobileModeAndNotify('ball')}
                  >
                    <X size={15} />
                  </button>
                </>
              ) : (
                <>
                  {desktopMode === 'card' ? (
                    <button
                      type="button"
                      className="canvas-assistant-icon-btn"
                      aria-label="放大为大窗"
                      onClick={() => setDesktopModeAndNotify('window')}
                    >
                      <Maximize2 size={14} />
                    </button>
                  ) : null}
                  {desktopMode === 'window' ? (
                    <>
                      <button
                        type="button"
                        className="canvas-assistant-icon-btn"
                        aria-label="退回小卡"
                        onClick={() => setDesktopModeAndNotify('card')}
                      >
                        <Minus size={14} />
                      </button>
                      <button
                        type="button"
                        className="canvas-assistant-icon-btn"
                        aria-label="最大化助手窗口"
                        onClick={() => setDesktopModeAndNotify('maximized')}
                      >
                        <Maximize2 size={14} />
                      </button>
                    </>
                  ) : null}
                  {desktopMode === 'maximized' ? (
                    <button
                      type="button"
                      className="canvas-assistant-icon-btn"
                      aria-label="还原大窗"
                      onClick={() => setDesktopModeAndNotify('window')}
                    >
                      <Square size={13} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={`canvas-assistant-icon-btn${desktopMode === 'sidebar' ? ' is-active' : ''}`}
                    aria-label={desktopMode === 'sidebar' ? '取消固定侧栏' : '固定为侧栏'}
                    aria-pressed={desktopMode === 'sidebar'}
                    onClick={toggleSidebar}
                  >
                    <PanelRight size={14} />
                  </button>
                  <button
                    type="button"
                    className="canvas-assistant-icon-btn"
                    aria-label="收起为悬浮球"
                    onClick={() => setDesktopModeAndNotify('ball')}
                  >
                    <X size={15} />
                  </button>
                </>
              )}
            </div>
          </header>

          <div className="canvas-assistant-body">{children}</div>

          {!isMobile && desktopMode === 'window' ? (
            <div
              className="canvas-assistant-resize-handle"
              aria-label="缩放助手窗口"
              onPointerDown={handleWindowResizeStart}
            />
          ) : null}
        </section>
      ) : null}
    </>
  );
}
