import { useLayoutEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import type {
  AssistantDesktopMode,
  AssistantMobileMode,
  AssistantPoint,
  computeAssistantBallFlow,
} from './AssistantWindowShell';

export type AssistantMotion = {
  phase: 'open' | 'close';
  mode: Exclude<AssistantDesktopMode | AssistantMobileMode, 'ball'>;
};

type Flow = ReturnType<typeof computeAssistantBallFlow>;
const duration = 400;
const timing = { duration, fill: 'both' } as const;
const cardOpacity = [
  { opacity: 0.04, offset: 0 },
  { opacity: 0.08, offset: 0.28, easing: 'ease-out' },
  { opacity: 1, offset: 0.58, easing: 'ease-out' },
  { opacity: 1, offset: 1 },
];

function createMotion(panel: HTMLElement, water: HTMLElement | null, flow: Flow) {
  if (!panel.animate) return [];
  const animations: Animation[] = [];
  if (water && flow) {
    animations.push(
      water.animate(
        [
          { opacity: 0, offset: 0 },
          { opacity: 0.48, offset: 0.32, easing: 'ease-out' },
          { opacity: 0.72, offset: 0.7, easing: 'ease-in-out' },
          { opacity: 0.72, offset: 1 },
        ],
        timing,
      ),
    );
  }
  animations.unshift(panel.animate(cardOpacity, timing));
  const wash = panel.querySelector('.canvas-assistant-water-wash');
  if (wash)
    animations.push(
      wash.animate(
        [
          { opacity: 0.76, offset: 0 },
          { opacity: 0.68, offset: flow ? 0.3 : 0.12, easing: 'ease-out' },
          { opacity: 0, offset: 0.82 },
          { opacity: 0, offset: 1 },
        ],
        timing,
      ),
    );
  return animations;
}

export function useAssistantWindowMotion(
  motion: AssistantMotion | null,
  setMotion: Dispatch<SetStateAction<AssistantMotion | null>>,
  center: AssistantPoint,
  flow: Flow,
) {
  const panelRef = useRef<HTMLElement>(null);
  const flowRef = useRef<HTMLSpanElement>(null);
  const running = useRef<Animation[]>([]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!motion || !panel) {
      running.current.forEach((animation) => animation.cancel());
      running.current = [];
      return;
    }
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const finish = () => setMotion((current) => (current === motion ? null : current));
    if (reduced?.matches) {
      running.current.forEach((animation) => animation.cancel());
      running.current = [];
      finish();
      return;
    }
    // 快速反向直接利用当前帧，卡片、遮色及水流始终保持同一进度。
    const closing = motion.phase === 'close';
    const time = running.current[0]?.currentTime ?? (closing ? duration : 0);
    if (!running.current.length) {
      running.current = createMotion(panel, flowRef.current, flow);
    }
    for (const animation of running.current) {
      animation.currentTime = Math.max(0.01, Math.min(duration - 0.01, Number(time)));
      animation.playbackRate = closing ? -1.25 : 1;
      animation.play();
    }
    const main = running.current[0];
    if (main) main.onfinish = finish;
    const timeout = window.setTimeout(finish, duration + 96);
    reduced?.addEventListener?.('change', finish);
    return () => {
      if (main) main.onfinish = null;
      window.clearTimeout(timeout);
      reduced?.removeEventListener?.('change', finish);
    };
  }, [motion, setMotion, center.x, center.y, flow?.end.x, flow?.end.y]);

  useLayoutEffect(
    () => () => {
      running.current.forEach((animation) => animation.cancel());
      running.current = [];
    },
    [],
  );
  return { panelRef, flowRef };
}
