import { useCallback, useEffect, useRef, useState } from 'react';
import {
  assistantInstructionSettingsSchema,
  type AssistantInstructionSettings,
} from '@multimodal-canvas/domain';
import type { AssistantStorage } from './assistant-storage';
import {
  InstructionConflictError,
  type AssistantInstructionsClient,
} from './assistant-instructions-client';

type Options = {
  accountId: string;
  storage: AssistantStorage;
  client: AssistantInstructionsClient;
  open: boolean;
  editing: boolean;
};

/** 切换账号后重新挂载。只有服务器从未保存时才读取旧浏览器记录。 */
export function useAccountInstructions({ accountId, storage, client, open, editing }: Options) {
  const [settings, setSettings] = useState<AssistantInstructionSettings>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const request = useRef<AbortController | null>(null);
  const saving = useRef(false);
  const load = useCallback(async () => {
    if (saving.current) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setPending(true);
    setError('');
    try {
      let current = await client.get(accountId, signal);
      if (current.revision === 0 && !signal.aborted) {
        const legacy = await storage.getInstructions(accountId);
        if (legacy && !signal.aborted) {
          const parsed = assistantInstructionSettingsSchema.safeParse({ ...legacy, revision: 0 });
          if (parsed.success && parsed.data.content) {
            try {
              current = await client.save(accountId, parsed.data, signal);
            } catch (cause) {
              if (!(cause instanceof InstructionConflictError) || signal.aborted) throw cause;
              current = await client.get(accountId, signal);
            }
          } else if (!parsed.success) {
            setError('旧版 AGENTS.md 未通过校验，未同步。可重新导入文件。');
          }
        }
      }
      if (!signal.aborted) setSettings(current);
    } catch {
      if (!signal.aborted) setError('AGENTS.md 同步失败，请重试。对话以服务器已保存的设置为准。');
    } finally {
      if (!signal.aborted) setPending(false);
    }
  }, [accountId, storage, client]);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (open) void load();
  }, [open, load]);
  useEffect(() => {
    if (!open || editing) return;
    function refresh() {
      if (!saving.current && !pending) void load();
    }
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [open, editing, pending, load]);

  async function save(value: AssistantInstructionSettings) {
    if (saving.current) throw new Error('正在保存');
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    saving.current = true;
    setPending(true);
    try {
      const saved = await client.save(accountId, value, controller.signal);
      if (!controller.signal.aborted) {
        setSettings(saved);
        setError('');
      }
    } catch (cause) {
      if (cause instanceof InstructionConflictError && !controller.signal.aborted) {
        const latest = await client.get(accountId, controller.signal);
        if (!controller.signal.aborted) setSettings(latest);
      }
      throw cause;
    } finally {
      saving.current = false;
      if (!controller.signal.aborted) setPending(false);
    }
  }
  return { settings, error, pending, load, save };
}
