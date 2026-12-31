import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { PromptSkill } from '@multimodal-canvas/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAuthSession, persistAuthSession } from '../auth-client';
import { createSkill, fetchSkillLibrary } from '../skill-library';
import { AssistantSkills, type AssistantSkillsProps } from './AssistantSkills';

vi.mock('../skill-library', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../skill-library')>()),
  fetchSkillLibrary: vi.fn(),
  createSkill: vi.fn(),
}));

const personal: PromptSkill = {
  id: 'personal',
  name: '个人分镜',
  category: '分镜',
  description: '补充画面调度',
  instruction: '先核对分镜设定。',
  version: '1',
  builtin: false,
  enabled: true,
};
const builtin: PromptSkill = { ...personal, id: 'builtin', name: '内置脚本', builtin: true };
const disabled: PromptSkill = { ...personal, id: 'disabled', name: '停用草稿', enabled: false };

function login(accountId: string) {
  persistAuthSession({
    user: { id: accountId, role: 'user', createdAt: '2026-01-01T00:00:00Z' },
  });
}

function props(overrides: Partial<AssistantSkillsProps> = {}): AssistantSkillsProps {
  return {
    accountId: 'account-a',
    selectedIds: [],
    maxSelected: 8,
    onApply: vi.fn(),
    onClose: vi.fn(),
    onLibraryChange: vi.fn(),
    ...overrides,
  };
}

function fixtureFile(text: string | Uint8Array, name = 'SKILL.md') {
  const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text;
  const file = new File([bytes.slice().buffer], name, { type: 'text/plain' });
  Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes.slice().buffer });
  return file;
}

function selectFile(file: File) {
  fireEvent.change(screen.getByLabelText('Skill 文件'), { target: { files: [file] } });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  login('account-a');
  vi.mocked(fetchSkillLibrary).mockReset();
  vi.mocked(createSkill).mockReset();
  vi.mocked(fetchSkillLibrary).mockResolvedValue([personal, builtin, disabled]);
});

afterEach(() => {
  cleanup();
  clearAuthSession();
});

describe('AssistantSkills', () => {
  it('loads the account library, filters and applies only enabled, present selections', async () => {
    const overrides = props({ selectedIds: ['disabled', 'missing', 'builtin'] });
    render(<AssistantSkills {...overrides} />);
    expect(screen.getByRole('dialog', { name: 'Skill 库' })).toBeInTheDocument();
    const search = screen.getByRole('searchbox', { name: '搜索 Skill' });
    expect(search).toHaveFocus();
    const builtinInput = await screen.findByRole('checkbox', { name: '内置脚本' });
    expect(builtinInput).toBeChecked();
    expect(screen.getByRole('checkbox', { name: '停用草稿' })).toBeDisabled();
    expect(screen.getByText('已停用或不存在的 Skill 不会应用。')).toBeInTheDocument();
    expect(overrides.onLibraryChange).toHaveBeenCalledWith([personal, builtin, disabled]);

    fireEvent.click(screen.getByRole('button', { name: '个人' }));
    expect(screen.queryByRole('checkbox', { name: '内置脚本' })).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: '画面调度' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '个人分镜' }));
    fireEvent.change(search, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '内置' }));
    expect(screen.queryByRole('checkbox', { name: '个人分镜' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '应用选择' }));
    expect(overrides.onApply).toHaveBeenLastCalledWith(['builtin', 'personal']);
    fireEvent.click(screen.getByRole('button', { name: '清空选择' }));
    fireEvent.click(screen.getByRole('button', { name: '应用选择' }));
    expect(overrides.onApply).toHaveBeenLastCalledWith([]);
  });

  it('extracts common Skill metadata, preserves the full source and automatically selects the saved Skill', async () => {
    const overrides = props();
    const source =
      '\uFEFF---\r\nname: "镜头质检"\r\ndescription: >-\r\n  检查节奏\r\n  与光线\r\n---\r\n\r\n# 执行规则\r\n逐镜头确认。\r\n';
    const saved = { ...personal, id: 'saved', name: '镜头质检修订', instruction: source };
    vi.mocked(createSkill).mockResolvedValue(saved);
    render(<AssistantSkills {...overrides} />);
    await screen.findByRole('checkbox', { name: '个人分镜' });
    expect(screen.getByRole('button', { name: '上传 Skill' })).toBeEnabled();
    selectFile(fixtureFile(source));
    const name = await screen.findByRole('textbox', { name: '名称' });
    expect(name).toHaveValue('镜头质检');
    expect(screen.getByRole('button', { name: '应用选择' })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: '说明' })).toHaveValue('检查节奏 与光线');
    fireEvent.change(name, { target: { value: saved.name } });
    fireEvent.click(screen.getByRole('button', { name: '保存 Skill' }));

    expect(await screen.findByRole('checkbox', { name: saved.name })).toBeChecked();
    expect(createSkill).toHaveBeenCalledOnce();
    expect(createSkill).toHaveBeenCalledWith({
      name: saved.name,
      category: '自定义',
      description: '检查节奏 与光线',
      instruction: source,
      enabled: true,
    });
    expect(overrides.onLibraryChange).toHaveBeenLastCalledWith([
      personal,
      builtin,
      disabled,
      saved,
    ]);
    fireEvent.click(screen.getByRole('button', { name: '应用选择' }));
    expect(overrides.onApply).toHaveBeenLastCalledWith(['saved']);
  });

  it('rejects malformed UTF-8, NUL, credentials and oversized text without saving a truncated draft', async () => {
    render(<AssistantSkills {...props()} />);
    await screen.findByRole('checkbox', { name: '个人分镜' });
    for (const [file, reason] of [
      [fixtureFile(new Uint8Array([0xff, 0xfe])), /有效的 UTF-8/],
      [fixtureFile('规则\0说明'), /NUL/],
      [fixtureFile('password = synthetic-private-text'), /疑似凭据/],
      [fixtureFile('A'.repeat(12_001), 'notes.txt'), /不能超过 12000/],
      [fixtureFile('text', 'image.png'), /Markdown 或 TXT/],
    ] as const) {
      selectFile(file);
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(reason));
      expect(screen.queryByRole('heading', { name: '上传预览' })).not.toBeInTheDocument();
    }
    expect(createSkill).not.toHaveBeenCalled();
  });

  it('enforces reference count and aggregate instruction limits without trimming selections', async () => {
    const selections = Array.from({ length: 4 }, (_, index) => ({
      ...personal,
      id: 'long-' + index,
      name: '长文 ' + index,
      instruction: '文'.repeat(12_000),
    }));
    vi.mocked(fetchSkillLibrary).mockResolvedValue([...selections, builtin]);
    const overrides = props({ maxSelected: 5, selectedIds: selections.map((entry) => entry.id) });
    const { rerender } = render(<AssistantSkills {...overrides} />);
    expect(await screen.findByRole('checkbox', { name: '内置脚本' })).toBeDisabled();
    expect(screen.getByText('已选 4 / 5 · 正文 48000 / 48000')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '应用选择' }));
    expect(overrides.onApply).toHaveBeenCalledWith(overrides.selectedIds);
    selectFile(fixtureFile('另一条规则。', 'other.txt'));
    await screen.findByRole('heading', { name: '上传预览' });
    fireEvent.click(screen.getByRole('button', { name: '保存 Skill' }));
    expect(screen.getByRole('alert')).toHaveTextContent('合计不能超过 48000');
    expect(createSkill).not.toHaveBeenCalled();
    rerender(<AssistantSkills {...overrides} maxSelected={3} />);
    expect(screen.getByRole('button', { name: '应用选择' })).toBeDisabled();
    expect(screen.getByText('最多选择 3 项 Skill，请先取消部分选择。')).toBeInTheDocument();
  });

  it('keeps drafts on save failure and supports retrying an empty or failed library load', async () => {
    vi.mocked(fetchSkillLibrary).mockRejectedValueOnce(new Error('fixture failure'));
    vi.mocked(fetchSkillLibrary).mockResolvedValueOnce([]);
    vi.mocked(createSkill).mockRejectedValueOnce(new Error('fixture write failure'));
    render(<AssistantSkills {...props()} />);
    fireEvent.click(await screen.findByRole('button', { name: '重新加载' }));
    expect(await screen.findByText('Skill 库为空，可上传 Skill。')).toBeInTheDocument();
    selectFile(fixtureFile('# 格式要求\n\n先核对角色。', 'notes.txt'));
    expect(await screen.findByRole('textbox', { name: '名称' })).toHaveValue('格式要求');
    fireEvent.click(screen.getByRole('button', { name: '保存 Skill' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('草稿已保留');
    expect(screen.getByRole('textbox', { name: '正文' })).toHaveValue('# 格式要求\n\n先核对角色。');
  });

  it('aborts old library fetches and discards results arriving after an account change', async () => {
    const old = deferred<PromptSkill[]>();
    const other = { ...personal, id: 'other', name: '新账户 Skill' };
    vi.mocked(fetchSkillLibrary).mockImplementationOnce(() => old.promise);
    vi.mocked(fetchSkillLibrary).mockResolvedValueOnce([other]);
    const first = props();
    const second = props({ accountId: 'account-b' });
    const { rerender } = render(<AssistantSkills {...first} />);
    await waitFor(() => expect(fetchSkillLibrary).toHaveBeenCalledTimes(1));
    const oldSignal = vi.mocked(fetchSkillLibrary).mock.calls[0][0];

    act(() => login('account-b'));
    rerender(<AssistantSkills {...second} />);
    expect(await screen.findByRole('checkbox', { name: other.name })).toBeInTheDocument();
    await act(async () => old.resolve([personal]));
    expect(oldSignal?.aborted).toBe(true);
    expect(first.onLibraryChange).not.toHaveBeenCalled();
    expect(second.onLibraryChange).toHaveBeenCalledExactlyOnceWith([other]);
  });

  it('discards late file reads and old-account saves without updating the new account library', async () => {
    const pendingSave = deferred<PromptSkill>();
    const pendingRead = deferred<ArrayBuffer>();
    const lateFile = new File([], 'late.md');
    Object.defineProperty(lateFile, 'arrayBuffer', { value: () => pendingRead.promise });
    vi.mocked(createSkill).mockReturnValueOnce(pendingSave.promise);
    const first = props();
    const second = props({ accountId: 'account-b' });
    const other = { ...builtin, id: 'other', name: '新账户的独立 Skill' };
    vi.mocked(fetchSkillLibrary).mockResolvedValueOnce([personal]);
    vi.mocked(fetchSkillLibrary).mockResolvedValueOnce([other]);

    const { rerender } = render(<AssistantSkills {...first} />);
    await screen.findByRole('checkbox', { name: '个人分镜' });
    selectFile(lateFile);
    selectFile(fixtureFile('# 新规则\n正文'));
    expect(await screen.findByRole('textbox', { name: '名称' })).toHaveValue('新规则');
    fireEvent.click(screen.getByRole('button', { name: '保存 Skill' }));
    expect(createSkill).toHaveBeenCalledOnce();

    act(() => login('account-b'));
    rerender(<AssistantSkills {...second} />);
    expect(await screen.findByRole('checkbox', { name: other.name })).toBeInTheDocument();
    await act(async () => {
      pendingRead.resolve(new TextEncoder().encode('# 旧账户的文件').buffer);
      pendingSave.resolve({ ...personal, id: 'old-saved', name: '旧账户的保存结果' });
    });
    expect(screen.queryByRole('heading', { name: '上传预览' })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: '旧账户的保存结果' })).not.toBeInTheDocument();
    expect(first.onLibraryChange).toHaveBeenCalledExactlyOnceWith([personal]);
    expect(second.onLibraryChange).toHaveBeenCalledExactlyOnceWith([other]);
  });
});
