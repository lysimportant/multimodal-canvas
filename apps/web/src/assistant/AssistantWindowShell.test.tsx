import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  ASSISTANT_BALL_SIZE,
  ASSISTANT_ZOOM_SAFE_AREA,
  AssistantWindowShell,
  clampBallPosition,
  computeCardRect,
  computeWindowRect,
  resolveAssistantEscapeStep,
  resolveTitleBarDoubleClick,
  snapBallToEdge,
} from './AssistantWindowShell';

afterEach(() => {
  cleanup();
});

beforeEach(() => {
  window.localStorage.clear();
});

describe('AssistantWindowShell geometry helpers', () => {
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

    const constrained = computeWindowRect(
      { x: 500, y: 400, width: 1200, height: 900 },
      { width: 800, height: 600 },
    );
    expect(constrained.width).toBeLessThanOrEqual(800);
    expect(constrained.height).toBeLessThanOrEqual(600);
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

  it('transitions desktop five modes, sidebar pin/unpin, title double-click, and Alt+A / Escape', async () => {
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
    expect(onSidebarWidthChange).toHaveBeenLastCalledWith(400);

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
