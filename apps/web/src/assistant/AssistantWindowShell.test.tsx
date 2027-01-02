import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  ASSISTANT_BALL_SIZE,
  ASSISTANT_ZOOM_SAFE_AREA,
  AssistantWindowShell,
  clampBallPosition,
  clampSidebarWidth,
  computeAssistantBallFlow,
  computeAttachedBallPosition,
  computeCardRect,
  computeWindowRect,
  resizeAssistantRect,
  resolveAssistantEscapeStep,
  resolveTitleBarDoubleClick,
  snapBallToEdge,
} from './AssistantWindowShell';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  window.localStorage.clear();
});

function dispatchPointer(target: EventTarget, type: string, clientX: number, clientY: number) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY });
  Object.defineProperty(event, 'pointerId', { value: 8 });
  target.dispatchEvent(event);
}

function elementRect(element: HTMLElement) {
  return {
    x: Number.parseFloat(element.style.left),
    y: Number.parseFloat(element.style.top),
    width: Number.parseFloat(element.style.width),
    height: Number.parseFloat(element.style.height),
  };
}

describe('AssistantWindowShell geometry helpers', () => {
  it('constrains the fixed sidebar while keeping at least 280px for the desktop canvas', () => {
    expect(clampSidebarWidth(1200, 1440)).toBe(960);
    expect(clampSidebarWidth(680, 900)).toBe(620);
    expect(clampSidebarWidth(200, 1440)).toBe(320);
  });

  it('keeps the ball above the right-hand zoom badge on narrow phones', () => {
    const viewport = { width: 320, height: 640 };
    const point = clampBallPosition({ x: 256, y: 485 }, viewport);
    expect(point.x).toBe(256);
    expect(point.y + ASSISTANT_BALL_SIZE).toBeLessThanOrEqual(640 - 109 - 28 - 8);
    expect(clampBallPosition({ x: 256, y: 260 }, viewport)).toEqual({ x: 256, y: 260 });
  });

  it('snaps ball to nearest edge and keeps clear of bottom-left zoom safe area', () => {
    const viewport = { width: 1280, height: 800 };
    const clamped = clampBallPosition({ x: 40, y: 760 }, viewport);
    expect(clamped.y + ASSISTANT_BALL_SIZE).toBeLessThanOrEqual(
      viewport.height - ASSISTANT_ZOOM_SAFE_AREA.height,
    );

    const rightSnap = snapBallToEdge({ x: 900, y: 400 }, viewport);
    expect(rightSnap.edge).toBe('right');
    expect(rightSnap.position.x).toBeGreaterThan(viewport.width / 2);

    const card = computeCardRect(rightSnap.position, viewport);
    expect(card.x + card.width).toBeLessThanOrEqual(viewport.width);
    expect(card.y).toBeGreaterThanOrEqual(0);

    const narrowViewport = { width: 800, height: 600 };
    const narrowCard = computeCardRect(rightSnap.position, narrowViewport);
    const attachedBall = computeAttachedBallPosition(narrowCard, narrowViewport);
    expect(narrowCard.width).toBe(676);
    expect(attachedBall.x + ASSISTANT_BALL_SIZE).toBe(narrowViewport.width - 16);

    const constrained = computeWindowRect(
      { x: 500, y: 400, width: 1200, height: 900 },
      { width: 800, height: 600 },
    );
    expect(constrained.width).toBeLessThanOrEqual(800);
    expect(constrained.height).toBeLessThanOrEqual(600);
  });

  it('resizes from all eight sides and corners with the opposite edges anchored', () => {
    const viewport = { width: 1280, height: 1000 };
    const origin = { x: 320, y: 200, width: 420, height: 420 };
    const expectations = [
      ['n', 320, 250, 420, 370],
      ['ne', 320, 250, 460, 370],
      ['e', 320, 200, 460, 420],
      ['se', 320, 200, 460, 470],
      ['s', 320, 200, 420, 470],
      ['sw', 360, 200, 380, 470],
      ['w', 360, 200, 380, 420],
      ['nw', 360, 250, 380, 370],
    ] as const;
    for (const [edge, x, y, width, height] of expectations) {
      expect(resizeAssistantRect(origin, edge, { x: 40, y: 50 }, viewport, 'window')).toEqual({
        x,
        y,
        width,
        height,
      });
    }

    const minimum = resizeAssistantRect(origin, 'nw', { x: 500, y: 800 }, viewport, 'card');
    expect(minimum).toEqual({ x: 460, y: 300, width: 280, height: 320 });
    const maximum = resizeAssistantRect(origin, 'se', { x: 5000, y: 5000 }, viewport, 'window');
    expect(maximum.x + maximum.width + 44 + ASSISTANT_BALL_SIZE).toBe(viewport.width - 16);
    expect(maximum.y + maximum.height).toBe(viewport.height - 16);
  });

  it('keeps the attached ball at the lower-right corner after arbitrary moves and narrow resizing', () => {
    const viewport = { width: 1280, height: 900 };
    const rects = [
      { x: 16, y: 16, width: 600, height: 760 },
      { x: 220, y: 64, width: 500, height: 500 },
      { x: 400, y: 120, width: 700, height: 600 },
    ];
    for (const rect of rects) {
      const ball = computeAttachedBallPosition(rect, viewport);
      expect(ball).toEqual({
        x: rect.x + rect.width + 44,
        y: rect.y + rect.height - ASSISTANT_BALL_SIZE,
      });
      expect(ball.x + ASSISTANT_BALL_SIZE).toBeLessThanOrEqual(viewport.width - 16);
      expect(ball.y + ASSISTANT_BALL_SIZE).toBeLessThanOrEqual(viewport.height - 16);
    }

    const lowerRightRect = rects[0];
    const lowerRightBall = computeAttachedBallPosition(lowerRightRect, viewport);
    const lowerRightFlow = computeAssistantBallFlow(lowerRightBall, lowerRightRect);
    expect(lowerRightFlow?.end).toEqual({
      x: lowerRightRect.x + lowerRightRect.width - 14,
      y: lowerRightRect.y + lowerRightRect.height - ASSISTANT_BALL_SIZE / 2 - 22,
    });
    expect(lowerRightFlow?.spread).toBe(52);

    const narrow = { width: 720, height: 560 };
    const narrowRect = computeWindowRect({ x: 0, y: 0, width: 2000, height: 2000 }, narrow);
    const narrowBall = computeAttachedBallPosition(narrowRect, narrow);
    expect(narrowBall).toEqual({
      x: narrowRect.x + narrowRect.width + 44,
      y: narrowRect.y + narrowRect.height - ASSISTANT_BALL_SIZE,
    });
    expect(narrowBall.x + ASSISTANT_BALL_SIZE).toBe(narrow.width - 16);
    expect(narrowBall.y + ASSISTANT_BALL_SIZE).toBeLessThanOrEqual(narrow.height - 16);
  });

  it('aims the wider end of the waterfall at each straight panel edge', () => {
    const rect = { x: 300, y: 200, width: 500, height: 500 };
    const sides = [
      { ball: { x: 222, y: 426 }, end: { x: 300, y: 450 }, angle: 0 },
      { ball: { x: 830, y: 426 }, end: { x: 800, y: 450 }, angle: Math.PI },
      { ball: { x: 526, y: 122 }, end: { x: 550, y: 200 }, angle: Math.PI / 2 },
      { ball: { x: 526, y: 730 }, end: { x: 550, y: 700 }, angle: -Math.PI / 2 },
    ];
    for (const { ball, end, angle } of sides) {
      const flow = computeAssistantBallFlow(ball, rect);
      expect(flow).toMatchObject({ end, angle, length: 34, spread: 84 });
      expect(Math.hypot(flow!.start.x - ball.x - 24, flow!.start.y - ball.y - 24)).toBeCloseTo(22);
    }

    const nearCorner = computeAssistantBallFlow({ x: 830, y: 176 }, rect);
    expect(nearCorner?.end).toEqual({ x: 800, y: 264 });
    expect(nearCorner!.end.y - nearCorner!.spread / 2).toBeGreaterThan(rect.y + 20);
    expect(computeAssistantBallFlow({ x: 500, y: 400 }, rect)).toBeNull();
  });

  it('resolves Escape hierarchy and title bar double-click transitions', () => {
    expect(
      resolveAssistantEscapeStep({
        isMobile: false,
        desktopMode: 'maximized',
        mobileMode: 'ball',
        previousFloatingMode: 'card',
        hasOpenPicker: true,
      }),
    ).toEqual({ kind: 'close_picker' });

    expect(
      resolveAssistantEscapeStep({
        isMobile: false,
        desktopMode: 'sidebar',
        mobileMode: 'ball',
        previousFloatingMode: 'window',
        hasOpenPicker: false,
      }),
    ).toEqual({ kind: 'desktop', mode: 'window' });

    expect(resolveTitleBarDoubleClick('card')).toBe('window');
    expect(resolveTitleBarDoubleClick('window')).toBe('maximized');
    expect(resolveTitleBarDoubleClick('maximized')).toBe('window');
  });
});

describe('AssistantWindowShell component', () => {
  it('always mounts collapsed as a 48x48 ball even when sidebar prefs exist', () => {
    window.localStorage.setItem(
      'canvas-assistant-window-prefs-v1',
      JSON.stringify({ sidebarWidth: 460, mode: 'sidebar' }),
    );
    const onSidebarWidthChange = vi.fn();
    render(
      <AssistantWindowShell
        onSidebarWidthChange={onSidebarWidthChange}
        isStreaming
        hasUnreadCompletion
      >
        <div>内容</div>
      </AssistantWindowShell>,
    );

    const ball = screen.getByRole('button', { name: /打开画布助手/ });
    expect(ball).toHaveAttribute('data-assistant-state', 'ball');
    expect(ball.style.width).toBe(`${ASSISTANT_BALL_SIZE}px`);
    expect(ball.style.height).toBe(`${ASSISTANT_BALL_SIZE}px`);
    expect(screen.getByLabelText('有已完成回复')).toBeInTheDocument();
    expect(onSidebarWidthChange).toHaveBeenLastCalledWith(0);
    expect(document.querySelector('.canvas-assistant-backdrop')).toBeNull();
  });

  it('reopens an inert retracting card through the ball without losing its panel or water flow', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    vi.useFakeTimers();
    try {
      const onModeChange = vi.fn();
      const { container } = render(
        <AssistantWindowShell onModeChange={onModeChange}>
          <button type="button">卡片操作</button>
        </AssistantWindowShell>,
      );
      const ball = screen.getByRole('button', { name: '打开画布助手' });
      const water = () => container.querySelector('.canvas-assistant-ball-flow');
      fireEvent.click(ball);
      const panel = screen.getByRole('region', { name: '画布助手' });
      expect(panel).toHaveClass('is-emerging');
      expect(water()).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: '收起画布助手' }));
      const reopen = screen.getByRole('button', { name: '打开画布助手' });
      expect(reopen).toHaveAttribute('aria-expanded', 'false');
      expect(panel).toHaveClass('is-retracting');
      expect(panel).toHaveAttribute('inert');
      expect(panel).toHaveAttribute('aria-hidden', 'true');
      expect(water()).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '卡片操作' })).not.toBeInTheDocument();
      expect(onModeChange.mock.calls).toEqual([['card'], ['ball']]);

      fireEvent.click(reopen);
      expect(screen.getByRole('region', { name: '画布助手' })).toBe(panel);
      expect(panel).toHaveClass('is-emerging');
      expect(panel).not.toHaveClass('is-retracting');
      expect(panel).not.toHaveAttribute('inert');
      expect(panel).not.toHaveAttribute('aria-hidden', 'true');
      expect(water()).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '卡片操作' })).toBeInTheDocument();
      act(() => vi.runOnlyPendingTimers());
      expect(panel).toBeInTheDocument();
      expect(onModeChange.mock.calls).toEqual([['card'], ['ball'], ['card']]);

      fireEvent.click(screen.getByRole('button', { name: '收起画布助手' }));
      expect(panel).toHaveClass('is-retracting');
      act(() => vi.runOnlyPendingTimers());
      expect(panel).not.toBeInTheDocument();
      expect(water()).toBeNull();
      expect(onModeChange.mock.calls).toEqual([['card'], ['ball'], ['card'], ['ball']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes immediately and leaves no panel or water flow with reduced motion enabled', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query === '(prefers-reduced-motion: reduce)',
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    const onModeChange = vi.fn();
    const { container } = render(
      <AssistantWindowShell onModeChange={onModeChange}>
        <button type="button">卡片操作</button>
      </AssistantWindowShell>,
    );
    fireEvent.click(screen.getByRole('button', { name: '打开画布助手' }));
    const panel = screen.getByRole('region', { name: '画布助手' });
    fireEvent.click(screen.getByRole('button', { name: '收起画布助手' }));

    expect(screen.getByRole('button', { name: '打开画布助手' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(panel).not.toBeInTheDocument();
    expect(container.querySelector('.is-retracting')).toBeNull();
    expect(container.querySelector('.canvas-assistant-ball-flow')).toBeNull();
    expect(container.querySelector('.canvas-assistant-water-wash')).toBeNull();
    expect(onModeChange.mock.calls).toEqual([['card'], ['ball']]);
  });

  it('keeps layout dimensions stable and limits motion keyframes to opacity', () => {
    const animations: Array<{ element: Element; frames: Keyframe[] }> = [];
    const animate = vi.fn(function (this: Element, frames: Keyframe[]) {
      animations.push({ element: this, frames });
      return {
        currentTime: 0,
        playbackRate: 1,
        play: vi.fn(),
        cancel: vi.fn(),
        effect: { getComputedTiming: () => ({ duration: 400 }) },
        onfinish: null,
      } as unknown as Animation;
    });
    const previousAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate');
    const previousOffsetWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'offsetWidth',
    );
    const previousOffsetHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'offsetHeight',
    );
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get: () => 760,
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get: () => 760,
    });
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      writable: true,
      value: animate,
    });
    try {
      vi.stubGlobal(
        'matchMedia',
        vi.fn(() => ({
          matches: false,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        })),
      );
      vi.useFakeTimers();
      render(
        <AssistantWindowShell>
          <div>内容</div>
        </AssistantWindowShell>,
      );
      fireEvent.click(screen.getByRole('button', { name: '打开画布助手' }));
      const panel = screen.getByRole('region', { name: '画布助手' });
      const layout = { width: panel.style.width, height: panel.style.height };
      expect(
        screen
          .getByRole('region', { name: '画布助手' })
          .querySelector('.canvas-assistant-water-wash'),
      ).toBeInTheDocument();
      const panelFrames = animations.find(({ element }) => element === panel)?.frames ?? [];
      expect(
        panelFrames.every((frame) => frame.transform === undefined && frame.clipPath === undefined),
      ).toBe(true);
      const waterFrames =
        animations.find(({ element }) => element.classList.contains('canvas-assistant-ball-flow'))
          ?.frames ?? [];
      expect(
        waterFrames.every((frame) => frame.transform === undefined && frame.clipPath === undefined),
      ).toBe(true);
      expect(
        waterFrames.every((frame) =>
          Object.keys(frame).every((key) =>
            ['opacity', 'offset', 'easing', 'composite'].includes(key),
          ),
        ),
      ).toBe(true);

      fireEvent.click(screen.getByRole('button', { name: '收起画布助手' }));
      expect(panel.style.width).toBe(layout.width);
      expect(panel.style.height).toBe(layout.height);
      act(() => vi.runOnlyPendingTimers());
      expect(panel).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
      if (previousAnimate) Object.defineProperty(HTMLElement.prototype, 'animate', previousAnimate);
      else Reflect.deleteProperty(HTMLElement.prototype, 'animate');
      if (previousOffsetWidth)
        Object.defineProperty(HTMLElement.prototype, 'offsetWidth', previousOffsetWidth);
      else Reflect.deleteProperty(HTMLElement.prototype, 'offsetWidth');
      if (previousOffsetHeight)
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', previousOffsetHeight);
      else Reflect.deleteProperty(HTMLElement.prototype, 'offsetHeight');
    }
  });

  it('updates ball and panel in one drag frame and remembers card and window sizes separately', () => {
    vi.stubGlobal('innerWidth', 1440);
    vi.stubGlobal('innerHeight', 1000);
    let pendingFrame: FrameRequestCallback | undefined;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((frame) => {
      pendingFrame = frame;
      return 1;
    });
    const onSidebarWidthChange = vi.fn();
    const { unmount } = render(
      <AssistantWindowShell onSidebarWidthChange={onSidebarWidthChange} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '打开画布助手' }));
    onSidebarWidthChange.mockClear();
    const panel = screen.getByRole('region', { name: '画布助手' });
    const ball = screen.getByRole('button', { name: '收起画布助手' });
    const flow = document.querySelector<HTMLElement>('.canvas-assistant-ball-flow')!;
    expect(panel).toHaveAttribute('data-assistant-drop-zone', 'true');
    expect(ball).toHaveAttribute('data-assistant-drop-zone', 'true');
    expect(flow).toHaveAttribute('aria-hidden', 'true');
    expect(flow).not.toHaveAttribute('data-assistant-drop-zone');
    expect(flow).toHaveAttribute('data-active', 'false');
    const cardStart = elementRect(panel);
    const ballStart = elementRect(ball);
    const flowStart = elementRect(flow);
    expect(cardStart).toMatchObject({ width: 760, height: 760 });
    expect(ballStart.x - cardStart.x - cardStart.width).toBe(44);
    expect(flowStart.width).toBeGreaterThanOrEqual(48);
    expect(flowStart.height).toBe(52);
    expect(flow.querySelectorAll('svg path')).toHaveLength(7);
    expect(panel.querySelectorAll('[data-assistant-resize-edge]')).toHaveLength(8);
    const header = screen.getByText('画布助手').closest('header')!;
    act(() => {
      dispatchPointer(header, 'pointerdown', 800, 240);
      dispatchPointer(window, 'pointermove', 680, 180);
      pendingFrame?.(0);
    });
    const moved = elementRect(panel);
    expect(moved).toMatchObject({
      x: cardStart.x - 120,
      y: Math.max(16, cardStart.y - 60),
    });
    expect(elementRect(ball)).toMatchObject({
      x: moved.x + moved.width + 44,
      y: moved.y + moved.height - ASSISTANT_BALL_SIZE,
    });
    const movedFlow = elementRect(flow);
    expect(movedFlow.x).toBe(flowStart.x - 120);
    expect(
      Math.abs(
        movedFlow.y + movedFlow.height / 2 - (elementRect(ball).y + ASSISTANT_BALL_SIZE / 2),
      ),
    ).toBeLessThan(flowStart.height);
    expect(flow).toHaveAttribute('data-active', 'true');
    act(() => dispatchPointer(window, 'pointerup', 680, 180));

    const corner = panel.querySelector('[data-assistant-resize-edge="se"]')!;
    act(() => {
      dispatchPointer(corner, 'pointerdown', moved.x + moved.width, moved.y + moved.height);
      dispatchPointer(
        window,
        'pointermove',
        moved.x + moved.width + 64,
        moved.y + moved.height + 32,
      );
      pendingFrame?.(1);
    });
    expect(elementRect(panel)).toMatchObject({ width: 824, height: 792 });
    expect(elementRect(ball)).toMatchObject({
      x: moved.x + 824 + 44,
      y: moved.y + 792 - ASSISTANT_BALL_SIZE,
    });
    act(() =>
      dispatchPointer(window, 'pointerup', moved.x + moved.width + 64, moved.y + moved.height + 32),
    );
    expect(onSidebarWidthChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '放大为大窗' }));
    const east = within(panel).getByRole('separator', { name: '调整助手窗口右边' });
    fireEvent.keyDown(east, { key: 'ArrowRight', shiftKey: true });
    expect(elementRect(panel)).toMatchObject({ width: 932, height: 760 });

    unmount();
    render(<AssistantWindowShell />);
    fireEvent.click(screen.getByRole('button', { name: '打开画布助手' }));
    const restored = screen.getByRole('region', { name: '画布助手' });
    expect(elementRect(restored)).toMatchObject({ width: 824, height: 792 });
    fireEvent.click(screen.getByRole('button', { name: '放大为大窗' }));
    expect(elementRect(restored)).toMatchObject({ width: 932, height: 760 });
  });

  it('transitions desktop five modes, sidebar pin/unpin, title double-click, and Alt+A / Escape', async () => {
    vi.stubGlobal('innerWidth', 1440);
    const onFocusInput = vi.fn();
    const onSidebarWidthChange = vi.fn();
    render(
      <AssistantWindowShell onFocusInput={onFocusInput} onSidebarWidthChange={onSidebarWidthChange}>
        <div>助手正文</div>
      </AssistantWindowShell>,
    );

    // Alt+A opens card and focuses input
    fireEvent.keyDown(window, { key: 'a', altKey: true });
    expect(screen.getByLabelText('画布助手')).toHaveAttribute('data-assistant-state', 'card');
    await waitFor(() => expect(onFocusInput).toHaveBeenCalledTimes(1));

    // Double-click title bar: card -> window -> maximized -> window
    const header = screen.getByText('画布助手').closest('header')!;
    fireEvent.doubleClick(header);
    expect(screen.getByLabelText('画布助手')).toHaveAttribute('data-assistant-state', 'window');
    fireEvent.doubleClick(header);
    expect(screen.getByLabelText('画布助手')).toHaveAttribute('data-assistant-state', 'maximized');

    // Pin sidebar, then Escape restores previous floating mode (maximized)
    fireEvent.click(screen.getByRole('button', { name: '固定为侧栏' }));
    expect(screen.getByLabelText('画布助手')).toHaveAttribute('data-assistant-state', 'sidebar');
    expect(screen.getByLabelText('画布助手')).toHaveStyle({ width: '680px' });
    expect(onSidebarWidthChange).toHaveBeenLastCalledWith(680);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByLabelText('画布助手')).toHaveAttribute('data-assistant-state', 'maximized');
    expect(onSidebarWidthChange).toHaveBeenLastCalledWith(0);

    // Escape cascades: maximized -> window -> card -> ball
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByLabelText('画布助手')).toHaveAttribute('data-assistant-state', 'window');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByLabelText('画布助手')).toHaveAttribute('data-assistant-state', 'card');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('button', { name: /打开画布助手/ })).toBeInTheDocument();
  });

  it.each([
    [400, 680],
    [416, 680],
    [620, 620],
  ])('restores a legacy sidebar width of %ipx as %ipx', (storedWidth, expectedWidth) => {
    vi.stubGlobal('innerWidth', 1440);
    window.localStorage.setItem(
      'canvas-assistant-window-prefs-v1',
      JSON.stringify({ sidebarWidth: storedWidth }),
    );
    const onSidebarWidthChange = vi.fn();
    render(<AssistantWindowShell onSidebarWidthChange={onSidebarWidthChange} />);

    fireEvent.click(screen.getByRole('button', { name: '打开画布助手' }));
    fireEvent.click(screen.getByRole('button', { name: '固定为侧栏' }));

    expect(screen.getByRole('region', { name: '画布助手' })).toHaveStyle({
      width: `${expectedWidth}px`,
    });
    expect(onSidebarWidthChange).toHaveBeenLastCalledWith(expectedWidth);
  });

  it('adjusts the canvas to viewport changes and restores a manually narrowed sidebar on reload', () => {
    vi.stubGlobal('innerWidth', 1440);
    const onSidebarWidthChange = vi.fn();
    const { unmount } = render(
      <AssistantWindowShell onSidebarWidthChange={onSidebarWidthChange} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '打开画布助手' }));
    fireEvent.click(screen.getByRole('button', { name: '固定为侧栏' }));
    const panel = screen.getByRole('region', { name: '画布助手' });

    vi.stubGlobal('innerWidth', 900);
    fireEvent(window, new Event('resize'));
    expect(panel).toHaveStyle({ width: '620px' });
    expect(onSidebarWidthChange).toHaveBeenLastCalledWith(620);

    vi.stubGlobal('innerWidth', 1440);
    fireEvent(window, new Event('resize'));
    expect(panel).toHaveStyle({ width: '680px' });
    expect(onSidebarWidthChange).toHaveBeenLastCalledWith(680);

    const resizer = screen.getByRole('separator', { name: '调整助手侧栏宽度' });
    act(() => {
      dispatchPointer(resizer, 'pointerdown', 760, 200);
      dispatchPointer(window, 'pointerup', 1024, 200);
    });
    expect(panel).toHaveStyle({ width: '416px' });
    expect(onSidebarWidthChange).toHaveBeenLastCalledWith(416);

    unmount();
    render(<AssistantWindowShell onSidebarWidthChange={onSidebarWidthChange} />);
    fireEvent.click(screen.getByRole('button', { name: '打开画布助手' }));
    fireEvent.click(screen.getByRole('button', { name: '固定为侧栏' }));
    expect(screen.getByRole('region', { name: '画布助手' })).toHaveStyle({ width: '416px' });
    expect(onSidebarWidthChange).toHaveBeenLastCalledWith(416);
  });

  it('closes picker before collapsing and ignores Alt+A / Escape during IME composition', () => {
    const onClosePicker = vi.fn();
    render(
      <AssistantWindowShell hasOpenPicker onClosePicker={onClosePicker}>
        <div>正文</div>
      </AssistantWindowShell>,
    );

    // IME composing ignores Alt+A
    fireEvent.keyDown(window, { key: 'a', altKey: true, isComposing: true });
    expect(screen.getByRole('button', { name: /打开画布助手/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /打开画布助手/ }));
    expect(screen.getByLabelText('画布助手')).toHaveAttribute('data-assistant-state', 'card');

    // IME composing ignores Escape
    fireEvent.keyDown(window, { key: 'Escape', keyCode: 229 });
    expect(onClosePicker).not.toHaveBeenCalled();

    // Non-IME Escape closes picker first
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClosePicker).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('画布助手')).toHaveAttribute('data-assistant-state', 'card');
  });

  it('leaves the ball where dropped without edge-snapping and persists exact ratios', () => {
    const { unmount } = render(
      <AssistantWindowShell>
        <div>内容</div>
      </AssistantWindowShell>,
    );

    const ball = screen.getByRole('button', { name: /打开画布助手/ });
    const startX = Number.parseFloat(ball.style.left);
    const startY = Number.parseFloat(ball.style.top);
    const targetClientX = 480;
    const targetClientY = 300;
    const dx = targetClientX - startX;
    const dy = targetClientY - startY;

    const dispatchPointer = (
      target: EventTarget,
      type: string,
      clientX: number,
      clientY: number,
    ) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
      });
      Object.defineProperty(event, 'pointerId', { value: 1 });
      target.dispatchEvent(event);
    };

    act(() => {
      dispatchPointer(ball, 'pointerdown', startX, startY);
      dispatchPointer(window, 'pointermove', startX + dx, startY + dy);
      dispatchPointer(window, 'pointerup', startX + dx, startY + dy);
    });

    const droppedLeft = Number.parseFloat(ball.style.left);
    const droppedTop = Number.parseFloat(ball.style.top);
    expect(droppedLeft).toBe(480);
    expect(droppedTop).toBe(300);

    const saved = JSON.parse(
      window.localStorage.getItem('canvas-assistant-window-prefs-v1') ?? '{}',
    ) as Record<string, unknown>;
    expect(saved.ballEdge).toBeUndefined();
    expect(typeof saved.ballXRatio).toBe('number');
    expect(typeof saved.ballYRatio).toBe('number');

    // Dragging must not open the panel on release
    fireEvent.click(ball);
    expect(screen.getByRole('button', { name: /打开画布助手/ })).toBeInTheDocument();

    unmount();
    render(
      <AssistantWindowShell>
        <div>内容</div>
      </AssistantWindowShell>,
    );
    const restoredBall = screen.getByRole('button', { name: /打开画布助手/ });
    expect(Number.parseFloat(restoredBall.style.left)).toBe(480);
    expect(Number.parseFloat(restoredBall.style.top)).toBe(300);
  });

  it('keeps the ball visible when card opens, animates from ball origin, allows dragging card when not maximized, and toggles closed', () => {
    render(
      <AssistantWindowShell>
        <div>内容</div>
      </AssistantWindowShell>,
    );

    const openBall = screen.getByRole('button', { name: /打开画布助手/ });
    fireEvent.click(openBall);

    const panel = screen.getByLabelText('画布助手');
    expect(panel).toHaveAttribute('data-assistant-state', 'card');
    expect(panel).toHaveClass('is-emerging');
    expect(panel.style.getPropertyValue('--assistant-origin-x')).toMatch(/^-?\d+px$/);
    expect(panel.style.getPropertyValue('--assistant-origin-y')).toMatch(/^-?\d+px$/);

    const toggleBall = screen.getByRole('button', { name: '收起画布助手' });
    expect(toggleBall).toBeInTheDocument();
    expect(toggleBall).toHaveAttribute('aria-expanded', 'true');
    expect(toggleBall).toHaveAttribute('data-assistant-ball', 'open');

    // Drag card header while in card mode
    const header = screen.getByText('画布助手').closest('header')!;
    const originLeft = Number.parseFloat(panel.style.left);
    const originTop = Number.parseFloat(panel.style.top);
    const dispatchPointer = (
      target: EventTarget,
      type: string,
      clientX: number,
      clientY: number,
    ) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
      });
      Object.defineProperty(event, 'pointerId', { value: 7 });
      target.dispatchEvent(event);
    };

    act(() => {
      dispatchPointer(header, 'pointerdown', originLeft + 40, originTop + 20);
      dispatchPointer(window, 'pointermove', originLeft - 80, originTop - 40);
      dispatchPointer(window, 'pointerup', originLeft - 80, originTop - 40);
    });
    expect(Number.parseFloat(panel.style.left)).toBe(Math.max(16, originLeft - 120));
    expect(Number.parseFloat(panel.style.top)).toBe(Math.max(16, originTop - 60));
    expect(panel).not.toHaveClass('is-emerging');

    // Dragging is disabled once maximized
    fireEvent.doubleClick(header);
    fireEvent.doubleClick(header);
    expect(panel).toHaveAttribute('data-assistant-state', 'maximized');
    expect(screen.queryByRole('button', { name: '收起画布助手' })).not.toBeInTheDocument();
    act(() => {
      dispatchPointer(header, 'pointerdown', 100, 30);
      dispatchPointer(window, 'pointermove', 260, 120);
      dispatchPointer(window, 'pointerup', 260, 120);
    });
    expect(panel).toHaveAttribute('data-assistant-state', 'maximized');

    // Escape back to card and click visible ball to collapse
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(panel).toHaveAttribute('data-assistant-state', 'card');
    fireEvent.click(screen.getByRole('button', { name: '收起画布助手' }));
    expect(screen.getByRole('button', { name: /打开画布助手/ })).toHaveAttribute(
      'data-assistant-state',
      'ball',
    );
  });

  it('supports mobile ball -> half -> full -> half -> ball cycle', () => {
    render(
      <AssistantWindowShell isMobile>
        <div>手机正文</div>
      </AssistantWindowShell>,
    );

    fireEvent.click(screen.getByRole('button', { name: /打开画布助手/ }));
    expect(screen.getByLabelText('画布助手')).toHaveAttribute('data-assistant-state', 'half');

    fireEvent.click(screen.getByRole('button', { name: '展开全屏' }));
    expect(screen.getByLabelText('画布助手')).toHaveAttribute('data-assistant-state', 'full');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByLabelText('画布助手')).toHaveAttribute('data-assistant-state', 'half');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('button', { name: /打开画布助手/ })).toBeInTheDocument();
  });
});
