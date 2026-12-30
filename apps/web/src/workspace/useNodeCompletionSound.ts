import { useCallback, useEffect, useRef } from 'react';

type CompletionSoundSession = {
  context: AudioContext | null;
  notifiedRunIds: Set<string>;
};

function playCompletionTone(context: AudioContext) {
  let tone: OscillatorNode | undefined;
  let volume: GainNode | undefined;
  const disconnect = () => {
    tone?.disconnect();
    volume?.disconnect();
  };
  try {
    tone = context.createOscillator();
    volume = context.createGain();
    const start = context.currentTime;
    const end = start + 0.18;
    tone.type = 'sine';
    tone.frequency.setValueAtTime(660, start);
    volume.gain.setValueAtTime(0.0001, start);
    volume.gain.exponentialRampToValueAtTime(0.07, start + 0.012);
    volume.gain.exponentialRampToValueAtTime(0.0001, end);
    tone.connect(volume);
    volume.connect(context.destination);
    tone.onended = disconnect;
    tone.start(start);
    tone.stop(end);
  } catch {
    disconnect();
  }
}

/** 仅为当前画布收到的新成功运行发出一次完成提示。 */
export function useNodeCompletionSound(): (runId: string) => void {
  const session = useRef<CompletionSoundSession | null>(null);

  useEffect(() => {
    const AudioContextClass =
      window.AudioContext ??
      (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextClass) return;

    const active: CompletionSoundSession = { context: null, notifiedRunIds: new Set() };
    session.current = active;
    const ensureContext = () => {
      try {
        return (active.context ??= new AudioContextClass());
      } catch {
        return null;
      }
    };
    let idleHandle: number | undefined;
    const prewarm = () => {
      idleHandle = undefined;
      ensureContext();
    };
    if (typeof window.requestIdleCallback === 'function')
      idleHandle = window.requestIdleCallback(prewarm);
    const unlock = () => {
      if (idleHandle !== undefined && typeof window.cancelIdleCallback === 'function')
        window.cancelIdleCallback(idleHandle);
      idleHandle = undefined;
      const context = ensureContext();
      if (context && context.state !== 'running') void context.resume().catch(() => undefined);
    };
    window.addEventListener('pointerup', unlock, true);
    window.addEventListener('keydown', unlock, true);
    return () => {
      window.removeEventListener('pointerup', unlock, true);
      window.removeEventListener('keydown', unlock, true);
      if (idleHandle !== undefined && typeof window.cancelIdleCallback === 'function')
        window.cancelIdleCallback(idleHandle);
      session.current = null;
      try {
        if (active.context && active.context.state !== 'closed')
          void active.context.close().catch(() => undefined);
      } catch {
        // 浏览器可能已回收音频上下文。
      }
    };
  }, []);

  return useCallback((runId: string) => {
    const active = session.current;
    if (!active || active.notifiedRunIds.has(runId)) return;
    active.notifiedRunIds.add(runId);
    // 未解锁或受限的阶段不积压提示音。
    if (active.context?.state === 'running') playCompletionTone(active.context);
  }, []);
}
