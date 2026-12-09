import {
  createContext,
  createElement,
  useContext,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

import type { RunRecord } from '@multimodal-canvas/domain';

/**
 * 画布节点 → 最近一次运行记录。由 App 注入、画布统一提供，供节点“节点信息”
 * 展示运行诊断（归档阶段、尝试记录、最近错误、参考素材）等只读信息。
 */
export type NodeRunRecords = Readonly<Record<string, RunRecord>>;

/** 共享的空记录；保持引用稳定，未注入运行记录时不会触发额外渲染。 */
export const emptyNodeRunRecords: NodeRunRecords = Object.freeze({});

export const NodeRunContext = createContext<NodeRunRecords | null>(null);

type NodeRunStore = {
  getRecord: (nodeId: string) => RunRecord | undefined;
  subscribe: (nodeId: string, listener: () => void) => () => void;
  sync: (records: NodeRunRecords) => void;
};

function createNodeRunStore(initial: NodeRunRecords): NodeRunStore {
  let current = initial;
  const listenersByNode = new Map<string, Set<() => void>>();
  return {
    getRecord: (nodeId) => current[nodeId],
    subscribe: (nodeId, listener) => {
      let listeners = listenersByNode.get(nodeId);
      if (!listeners) {
        listeners = new Set();
        listenersByNode.set(nodeId, listeners);
      }
      listeners.add(listener);
      return () => {
        const set = listenersByNode.get(nodeId);
        if (!set) return;
        set.delete(listener);
        if (set.size === 0) listenersByNode.delete(nodeId);
      };
    },
    sync: (next) => {
      if (current === next) return;
      const previous = current;
      current = next;
      // 仅唤醒运行记录引用真正发生变化的节点，避免单节点进度刷新触发整张画布重渲染。
      for (const [nodeId, listeners] of listenersByNode) {
        if (previous[nodeId] === next[nodeId]) continue;
        for (const listener of listeners) listener();
      }
    },
  };
}

const NodeRunStoreContext = createContext<NodeRunStore | null>(null);

/** 按节点 ID 隔离运行记录更新的 Provider；同时保留 `NodeRunContext` 兼容独立单测。 */
export function NodeRunStoreProvider({
  records,
  children,
}: {
  records: NodeRunRecords;
  children: ReactNode;
}) {
  const storeRef = useRef<NodeRunStore | null>(null);
  if (!storeRef.current) storeRef.current = createNodeRunStore(records);
  const store = storeRef.current;
  useLayoutEffect(() => {
    store.sync(records);
  }, [store, records]);
  return createElement(NodeRunStoreContext.Provider, { value: store }, children);
}

const noopSubscribe = () => () => {};

/** 读取单个节点的最近运行记录：优先走按节点 ID 隔离的外部存储，缺省兼容 `NodeRunContext`。 */
export function useNodeRunRecord(nodeId: string): RunRecord | undefined {
  const store = useContext(NodeRunStoreContext);
  const fallbackRecords = useContext(NodeRunContext);
  const stored = useSyncExternalStore(
    (listener) => (store ? store.subscribe(nodeId, listener) : noopSubscribe()),
    () => store?.getRecord(nodeId),
    () => store?.getRecord(nodeId),
  );
  return store ? stored : fallbackRecords?.[nodeId];
}
