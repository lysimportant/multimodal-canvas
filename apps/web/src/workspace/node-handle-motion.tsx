import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

/** 固定热区圆心到静止加号圆心的画布像素。 */
export const restingNodeHandleInset = 22;
const DURATION_MS = 160;
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

function createNodeHandleMotionStore() {
  const insets = new Map<string, number>();
  const listeners = new Map<string, Set<() => void>>();
  const animations = new Map<string, { target: number; frame: number }>();

  function getInset(id: string) {
    return insets.get(id) ?? restingNodeHandleInset;
  }

  function setInset(id: string, inset: number) {
    if (getInset(id) === inset) return;
    if (inset === restingNodeHandleInset) insets.delete(id);
    else insets.set(id, inset);
    listeners.get(id)?.forEach((listener) => listener());
  }

  function cancel(id: string) {
    const active = animations.get(id);
    if (active) cancelAnimationFrame(active.frame);
    animations.delete(id);
  }

  return {
    getInset,
    subscribe(id: string, listener: () => void) {
      const nodeListeners = listeners.get(id) ?? new Set<() => void>();
      nodeListeners.add(listener);
      listeners.set(id, nodeListeners);
      return () => {
        nodeListeners.delete(listener);
        if (nodeListeners.size === 0) listeners.delete(id);
      };
    },
    setExpanded(id: string, expanded: boolean) {
      const target = expanded ? 0 : restingNodeHandleInset;
      const reducedMotion = window.matchMedia?.(REDUCED_MOTION);
      if (animations.get(id)?.target === target && !reducedMotion?.matches) return;

      cancel(id);
      const from = getInset(id);
      if (from === target) return;
      if (reducedMotion?.matches) {
        setInset(id, target);
        return;
      }

      const startedAt = performance.now();
      function animate(now: number) {
        const progress = Math.max(0, (now - startedAt) / DURATION_MS);
        if (progress >= 1 || reducedMotion?.matches) {
          animations.delete(id);
          setInset(id, target);
          return;
        }
        animations.set(id, { target, frame: requestAnimationFrame(animate) });
        const eased = 1 - (1 - progress) ** 3;
        setInset(id, from + (target - from) * eased);
      }

      animations.set(id, { target, frame: requestAnimationFrame(animate) });
    },
    reset(id: string) {
      cancel(id);
      setInset(id, restingNodeHandleInset);
    },
    dispose() {
      for (const { frame } of animations.values()) cancelAnimationFrame(frame);
      animations.clear();
      insets.clear();
    },
  };
}

const NodeHandleMotionContext = createContext<ReturnType<
  typeof createNodeHandleMotionStore
> | null>(null);
const noopUnsubscribe = () => {};

export function NodeHandleMotionProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createNodeHandleMotionStore);
  useLayoutEffect(() => store.dispose, [store]);
  return (
    <NodeHandleMotionContext.Provider value={store}>{children}</NodeHandleMotionContext.Provider>
  );
}

/** 从固定热区圆心向节点内收的画布像素，由加号和线头共用。 */
export function useNodeHandleInset(id: string | undefined): number {
  const store = useContext(NodeHandleMotionContext);
  const subscribe = useCallback(
    (listener: () => void) =>
      store && id !== undefined ? store.subscribe(id, listener) : noopUnsubscribe,
    [store, id],
  );
  const getSnapshot = () => (store && id !== undefined ? store.getInset(id) : 0);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useNodeHandleMotion(id: string): (expanded: boolean) => void {
  const store = useContext(NodeHandleMotionContext);
  useLayoutEffect(() => () => store?.reset(id), [store, id]);
  return useCallback((expanded) => store?.setExpanded(id, expanded), [store, id]);
}
