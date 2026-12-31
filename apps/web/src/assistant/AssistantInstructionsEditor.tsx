import { useLayoutEffect, useRef, useState } from 'react';
import { FileText, Upload, X } from 'lucide-react';
import {
  ASSISTANT_INSTRUCTIONS_LIMIT,
  assistantInstructionsSchema,
  type AssistantInstructionSettings,
} from '@multimodal-canvas/domain';
import { InstructionConflictError } from './assistant-instructions-client';
import { keepDialogFocus } from './assistant-dialog';

type Props = {
  saved: AssistantInstructionSettings;
  onSave: (instructions: AssistantInstructionSettings) => Promise<void>;
  onClose: () => void;
};

export function AssistantInstructionsEditor({ saved, onSave, onClose }: Props) {
  const [enabled, setEnabled] = useState(saved.enabled || saved.revision === 0);
  const [value, setValue] = useState(saved.content);
  const [baseRevision, setBaseRevision] = useState(saved.revision);
  const changed = saved.revision !== baseRevision;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sequence = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    textarea.current?.focus({ preventScroll: true });
    return () => {
      sequence.current++;
    };
  }, []);
  async function readFile(file: File) {
    const id = ++sequence.current;
    setError('');
    try {
      if (!/\.(md|txt)$/i.test(file.name) || file.size > ASSISTANT_INSTRUCTIONS_LIMIT * 4)
        throw new Error('请选择 12000 字以内的 Markdown 或 TXT 文件。');
      const content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      if (id !== sequence.current) return;
      const parsed = assistantInstructionsSchema.safeParse(content);
      if (!parsed.success) throw new Error('文件为空、超过 12000 字或包含疑似凭据，未导入。');
      setValue(content);
      setEnabled(true);
      textarea.current?.focus();
    } catch (cause) {
      if (id === sequence.current)
        setError(
          cause instanceof TypeError
            ? '请导入 UTF-8 文本。'
            : cause instanceof Error
              ? cause.message
              : '读取文件失败。',
        );
    }
  }
  async function save() {
    const parsed = assistantInstructionsSchema.safeParse(value);
    if ((value.trim() || enabled) && !parsed.success) {
      setError('请填写 1 至 12000 字的前置指令，不要包含密钥或二进制内容。');
      return;
    }
    const id = ++sequence.current;
    const instructions = {
      enabled,
      content: parsed.success ? parsed.data : '',
      revision: saved.revision,
    };
    setError('');
    setBusy(true);
    try {
      await onSave(instructions);
      if (id !== sequence.current) return;
      onClose();
    } catch (cause) {
      if (id === sequence.current && !(cause instanceof InstructionConflictError))
        setError('未能确认服务器已保存，草稿已保留。请检查网络后重试。');
    } finally {
      if (id === sequence.current) setBusy(false);
    }
  }
  return (
    <section
      className="assistant-files assistant-instructions"
      role="dialog"
      aria-modal="true"
      onKeyDown={keepDialogFocus}
      aria-label="AGENTS.md"
      aria-busy={busy}
    >
      <div className="assistant-files-row is-header">
        <FileText size={16} />
        <strong>AGENTS.md</strong>
        <button type="button" disabled={busy} aria-label="关闭前置指令" onClick={onClose}>
          <X size={16} />
        </button>
      </div>
      <div className="assistant-files-row">
        <strong>个人前置指令</strong>
        <label>
          <input
            type="checkbox"
            role="switch"
            checked={enabled}
            disabled={busy}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          启用前置指令
        </label>
      </div>
      <small>
        保存在当前账号，换设备登录后自动同步。启用后每轮会发送给所选模型。导入只复制文字，不会改动磁盘文件。
      </small>
      {changed && (
        <div className="canvas-assistant-banner" role="alert">
          另一台设备已更新指令。你的草稿仍在下方，可对照后选择保留哪一版。
          <details>
            <summary>查看服务器版本（{saved.enabled ? '已启用' : '未启用'}）</summary>
            <pre>{saved.content || '已清空'}</pre>
          </details>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              sequence.current++;
              setValue(saved.content);
              setEnabled(saved.enabled);
              setBaseRevision(saved.revision);
              setError('');
            }}
          >
            载入服务器版本
          </button>
        </div>
      )}
      <textarea
        ref={textarea}
        aria-label="前置指令"
        value={value}
        disabled={busy}
        spellCheck={false}
        placeholder={'例如，先给结论，再列出执行结果和未完成项。\n引用画布节点时，带上节点名称。'}
        onChange={(event) => {
          sequence.current++;
          setValue(event.target.value);
          setError('');
        }}
      />
      {error && (
        <div role="alert" className="canvas-assistant-banner is-error">
          {error}
        </div>
      )}
      <div className="assistant-files-row is-footer">
        <input
          ref={input}
          type="file"
          hidden
          aria-label="选择指令文件"
          accept=".md,.txt"
          disabled={busy}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void readFile(file);
          }}
        />
        <button type="button" disabled={busy} onClick={() => input.current?.click()}>
          <Upload size={14} />
          导入文件
        </button>
        <small>
          {value.length} / {ASSISTANT_INSTRUCTIONS_LIMIT}
        </small>
        <button type="button" className="is-primary" disabled={busy} onClick={() => void save()}>
          {busy ? '保存中…' : changed ? '用草稿覆盖服务器版本' : '保存'}
        </button>
      </div>
    </section>
  );
}
