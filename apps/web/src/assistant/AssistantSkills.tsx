import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import { keepDialogFocus } from './assistant-dialog';
import { ASSISTANT_SKILL_TEXT_LIMIT, type PromptSkill } from '@multimodal-canvas/domain';
import { Search, Upload, X } from 'lucide-react';
import { getAuthSessionGeneration, readAuthSession, subscribeAuthSession } from '../auth-client';
import {
  createSkill,
  fetchSkillLibrary,
  SKILL_FIELD_LIMITS,
  type CreateSkillInput,
} from '../skill-library';
import './assistant-skills.css';

export type AssistantSkillsProps = {
  accountId: string;
  selectedIds: readonly string[];
  maxSelected: number;
  onApply: (ids: string[]) => void;
  onClose: () => void;
  onLibraryChange: (skills: PromptSkill[]) => void;
};

const MAX_FILE_BYTES = SKILL_FIELD_LIMITS.instruction * 3 + 3;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
const obviousCredential =
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|(?:api[_-]?key|access[_-]?token|password|secret)\b\s*["']?\s*[:=]\s*["']?[^\s"']{8,}|\b(?:sk-|ghp_|github_pat_|npm_|xox[baprs]-)[\w-]{20,}|\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}|\b(?:AKIA[A-Z0-9]{16}|AIza[\w-]{35}|eyJ[\w-]+(?:\.[\w-]+){2})\b/i;

type Filter = 'all' | 'personal' | 'builtin';
const filters: readonly { value: Filter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'personal', label: '个人' },
  { value: 'builtin', label: '内置' },
];

type LibraryState = { status: 'loading' | 'error' } | { status: 'ready'; skills: PromptSkill[] };

type Draft = Pick<CreateSkillInput, 'name' | 'category' | 'description' | 'instruction'>;

function metadataValue(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value.replace(/[ \t]+#.*$/, '').trim();
}

function importedMetadata(
  text: string,
): Partial<Record<'name' | 'description' | 'category', string>> {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const hasFrontMatter = lines[0]?.trimEnd() === '---';
  const closing = hasFrontMatter
    ? lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)[ \t]*$/.test(line))
    : -1;
  const head = closing > 0 ? lines.slice(1, closing) : hasFrontMatter ? [] : lines;
  const data: Partial<Record<'name' | 'description' | 'category', string>> = {};
  for (let i = 0; i < head.length; i++) {
    const match = /^([\w-]+):[ \t]*(.*)$/.exec(head[i]);
    if (!match) {
      if (!hasFrontMatter) break;
      continue;
    }
    const key = match[1].toLowerCase();
    const raw = match[2];
    let field: keyof typeof data | undefined;
    if (key === 'name' || key === 'title') field = 'name';
    if (key === 'description' || key === 'summary') field = 'description';
    if (key === 'category') field = 'category';
    if (!field || data[field] !== undefined) continue;

    if (/^[>|][+-]?$/.test(raw.trim())) {
      const block: string[] = [];
      while (i + 1 < head.length && /^(?:[ \t]+|$)/.test(head[i + 1])) {
        block.push(head[++i].trim());
      }
      data[field] = block.join(raw.startsWith('>') ? ' ' : '\n').trim();
    } else {
      data[field] = metadataValue(raw);
    }
  }
  return data;
}

function textError(text: string): string {
  if (text.includes('\0') || decoder.decode(encoder.encode(text)) !== text) {
    return 'Skill 必须为有效的 UTF-8 文本，不能包含 NUL。';
  }
  if (obviousCredential.test(text)) return 'Skill 包含疑似凭据，请移除后重试。';
  return '';
}

async function readDraft(file: File): Promise<Draft> {
  const extension = /\.(md|markdown|txt)$/i.exec(file.name);
  if (!extension) throw new Error('请选择 SKILL.md、Markdown 或 TXT 文件。');
  if (file.size > MAX_FILE_BYTES) throw new Error('Skill 正文不能超过 12000 字符，未截断原文。');
  let instruction: string;
  try {
    instruction = decoder.decode(await file.arrayBuffer());
  } catch {
    throw new Error('无法读取文件，请确认它是有效的 UTF-8 文本。');
  }
  if (instruction.length > SKILL_FIELD_LIMITS.instruction) {
    throw new Error('Skill 正文不能超过 12000 字符，未截断原文。');
  }
  const invalid = textError(instruction);
  if (invalid) throw new Error(invalid);
  if (!instruction.replace(/^\uFEFF/, '').trim()) throw new Error('Skill 文件没有正文。');

  const header = importedMetadata(instruction);
  const heading = /^[ \t]*#[ \t]+([^\r\n]+)$/m.exec(instruction.replace(/^\uFEFF/, ''))?.[1];
  return {
    name:
      header.name ||
      heading?.replace(/[ \t]+#+[ \t]*$/, '').trim() ||
      file.name.slice(0, extension.index),
    category: header.category || '自定义',
    description: header.description ?? '',
    instruction,
  };
}

function draftError(draft: Draft): string {
  if (!draft.name.trim()) return '请填写 Skill 名称。';
  if (!draft.category.trim()) return '请填写 Skill 分类。';
  if (!draft.instruction.replace(/^\uFEFF/, '').trim()) return '请填写 Skill 正文。';
  const fields = [
    ['name', '名称'],
    ['category', '分类'],
    ['description', '说明'],
    ['instruction', '正文'],
  ] as const;
  for (const [field, label] of fields) {
    const text = draft[field];
    if (text.length > SKILL_FIELD_LIMITS[field]) {
      return `Skill ${label}不能超过 ${SKILL_FIELD_LIMITS[field]} 字符。`;
    }
    const invalid = textError(text);
    if (invalid) return invalid;
  }
  return '';
}

function selectionError(count: number, total: number, limit: number): string {
  if (count > limit) return `最多选择 ${limit} 项 Skill，请先取消部分选择。`;
  if (total > ASSISTANT_SKILL_TEXT_LIMIT)
    return `已选 Skill 的正文合计不能超过 ${ASSISTANT_SKILL_TEXT_LIMIT} 字符。`;
  return '';
}

function isSelectable(skill: PromptSkill): boolean {
  return (
    skill.enabled !== false &&
    skill.instruction.length <= SKILL_FIELD_LIMITS.instruction &&
    skill.instruction.trim().length > 0
  );
}

export function AssistantSkills(props: AssistantSkillsProps) {
  return <AccountSkillLibrary key={props.accountId} {...props} />;
}

function AccountSkillLibrary({
  accountId,
  selectedIds,
  maxSelected,
  onApply,
  onClose,
  onLibraryChange,
}: AssistantSkillsProps) {
  const titleId = useId();
  const [openedGeneration] = useState(getAuthSessionGeneration);
  const generation = useSyncExternalStore(
    subscribeAuthSession,
    getAuthSessionGeneration,
    getAuthSessionGeneration,
  );
  const accountMatches =
    generation === openedGeneration && readAuthSession()?.user.id === accountId;
  const [library, setLibrary] = useState<LibraryState>({ status: 'loading' });
  const [reload, setReload] = useState(0);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [selected, setSelected] = useState(() => [...new Set(selectedIds)]);
  const [draft, setDraft] = useState<Draft>();
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const scopeRef = useRef<AbortController | null>(null);
  const importVersion = useRef(0);
  const savePending = useRef(false);
  const libraryChanged = useRef(onLibraryChange);
  const fileInput = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLElement>(null);
  const latestLimit = useRef(maxSelected);
  const hasDraft = draft !== undefined;

  useLayoutEffect(() => {
    const scope = new AbortController();
    scopeRef.current = scope;
    if (searchInput.current?.disabled) dialog.current?.focus();
    else searchInput.current?.focus();
    return () => {
      scope.abort();
      scopeRef.current = null;
    };
  }, []);
  useLayoutEffect(() => {
    libraryChanged.current = onLibraryChange;
    latestLimit.current = maxSelected;
  }, [onLibraryChange, maxSelected]);
  useLayoutEffect(() => {
    if (hasDraft) nameInput.current?.focus();
  }, [hasDraft]);

  const current = useCallback(
    (scope: AbortController | null) =>
      scope !== null &&
      !scope.signal.aborted &&
      openedGeneration === getAuthSessionGeneration() &&
      readAuthSession()?.user.id === accountId,
    [accountId, openedGeneration],
  );

  useEffect(() => {
    const scope = scopeRef.current;
    if (!accountMatches || !current(scope)) return;
    const request = new AbortController();
    void fetchSkillLibrary(request.signal).then(
      (skills) => {
        if (request.signal.aborted || !current(scope)) return;
        setLibrary({ status: 'ready', skills });
        libraryChanged.current(skills);
      },
      () => {
        if (!request.signal.aborted && current(scope)) setLibrary({ status: 'error' });
      },
    );
    return () => request.abort();
  }, [accountMatches, current, reload]);

  const skills = library.status === 'ready' && accountMatches ? library.skills : [];
  const eligible = new Map(skills.filter(isSelectable).map((skill) => [skill.id, skill]));
  const checkedIds = selected.filter((id) => eligible.has(id));
  const total = checkedIds.reduce(
    (sum, id) => sum + (eligible.get(id)?.instruction.length ?? 0),
    0,
  );
  const invalidSelection = selectionError(checkedIds.length, total, maxSelected);
  const selectionFull = checkedIds.length >= maxSelected || total >= ASSISTANT_SKILL_TEXT_LIMIT;
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visibleSkills = skills.filter(
    (skill) =>
      (filter === 'all' || Boolean(skill.builtin) === (filter === 'builtin')) &&
      [skill.name, skill.category, skill.description].some((value) =>
        value.toLocaleLowerCase().includes(normalizedQuery),
      ),
  );

  function toggle(skill: PromptSkill) {
    if (!current(scopeRef.current) || savePending.current || !isSelectable(skill)) return;
    setError('');
    if (checkedIds.includes(skill.id)) {
      setSelected((previous) => previous.filter((id) => id !== skill.id));
      return;
    }
    const invalid = selectionError(
      checkedIds.length + 1,
      total + skill.instruction.length,
      maxSelected,
    );
    if (invalid) setError(invalid);
    else setSelected((previous) => [...new Set([...previous, skill.id])]);
  }

  async function importFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    const scope = scopeRef.current;
    if (!file || !current(scope) || savePending.current) return;
    const version = ++importVersion.current;
    const accepts = () => current(scope) && version === importVersion.current;
    setReading(true);
    setError('');
    setNotice('');
    try {
      const imported = await readDraft(file);
      if (accepts()) setDraft(imported);
    } catch (cause) {
      if (accepts()) setError(cause instanceof Error ? cause.message : '无法读取 Skill 文件。');
    } finally {
      if (accepts()) setReading(false);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const scope = scopeRef.current;
    if (!draft || !current(scope) || reading || savePending.current || library.status !== 'ready')
      return;
    const invalid =
      draftError(draft) ||
      selectionError(checkedIds.length + 1, total + draft.instruction.length, maxSelected);
    if (invalid) {
      setError(invalid);
      return;
    }
    savePending.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const saved = await createSkill({ ...draft, enabled: true });
      if (!current(scope)) return;
      const updated = [...library.skills.filter((skill) => skill.id !== saved.id), saved];
      setLibrary({ status: 'ready', skills: updated });
      libraryChanged.current(updated);
      setDraft(undefined);
      const canSelect =
        isSelectable(saved) &&
        !selectionError(
          checkedIds.length + 1,
          total + saved.instruction.length,
          latestLimit.current,
        );
      if (canSelect) {
        setSelected((previous) => [...new Set([...previous, saved.id])]);
        setNotice('已保存并选中 Skill。');
        setFilter('all');
        setQuery('');
      } else {
        setNotice('Skill 已保存。当前选择额度或启用状态不允许自动选中。');
      }
      searchInput.current?.focus();
    } catch {
      if (current(scope)) setError('保存 Skill 失败，草稿已保留。');
    } finally {
      savePending.current = false;
      if (current(scope)) setSaving(false);
    }
  }

  const unavailable = library.status === 'ready' && selected.length !== checkedIds.length;

  return (
    <section
      className="assistant-skills"
      ref={dialog}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      onKeyDown={keepDialogFocus}
    >
      <header className="assistant-skills-header">
        <h2 id={titleId}>Skill 库</h2>
        <button type="button" aria-label="关闭 Skill 库" onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>

      <div className="assistant-skills-toolbar">
        <label className="assistant-skills-search">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索 Skill"
            placeholder="搜索 Skill"
            ref={searchInput}
            value={query}
            disabled={!accountMatches}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <button
          type="button"
          onClick={() => fileInput.current?.click()}
          disabled={!accountMatches || saving || library.status !== 'ready'}
        >
          <Upload size={15} aria-hidden="true" />
          上传 Skill
        </button>
        <input
          ref={fileInput}
          hidden
          type="file"
          aria-label="Skill 文件"
          accept=".md,.markdown,.txt,text/markdown,text/plain"
          onChange={(event) => void importFile(event)}
        />
      </div>

      <div className="assistant-skills-filters" role="group" aria-label="筛选 Skill">
        {filters.map(({ value, label }) => (
          <button
            key={value}
            type="button"
            aria-pressed={filter === value}
            onClick={() => setFilter(value)}
          >
            {label}
          </button>
        ))}
      </div>

      {error && accountMatches ? (
        <p className="assistant-skills-error" role="alert">
          {error}
        </p>
      ) : null}
      {notice && accountMatches ? (
        <p className="assistant-skills-notice" role="status">
          {notice}
        </p>
      ) : null}

      <div
        className="assistant-skills-content"
        aria-busy={accountMatches && (library.status === 'loading' || reading)}
      >
        {!accountMatches ? (
          <p role="status">登录账户已变化，请重新打开 Skill 库。</p>
        ) : library.status === 'loading' ? (
          <p role="status">正在加载 Skill…</p>
        ) : library.status === 'error' ? (
          <p role="status">
            Skill 库加载失败。
            <button
              type="button"
              onClick={() => {
                setLibrary({ status: 'loading' });
                setReload((value) => value + 1);
              }}
            >
              重新加载
            </button>
          </p>
        ) : (
          <>
            {reading ? <p role="status">正在读取 Skill 文件…</p> : null}
            {draft ? (
              <form className="assistant-skills-draft" onSubmit={(event) => void save(event)}>
                <h3>上传预览</h3>
                <div className="assistant-skills-fields">
                  <label>
                    名称
                    <input
                      ref={nameInput}
                      value={draft.name}
                      disabled={saving}
                      onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                    />
                  </label>
                  <label>
                    分类
                    <input
                      value={draft.category}
                      disabled={saving}
                      onChange={(event) => setDraft({ ...draft, category: event.target.value })}
                    />
                  </label>
                </div>
                <label>
                  说明
                  <textarea
                    rows={2}
                    value={draft.description}
                    disabled={saving}
                    onChange={(event) => setDraft({ ...draft, description: event.target.value })}
                  />
                </label>
                <label>
                  正文
                  <textarea
                    rows={6}
                    value={draft.instruction}
                    disabled={saving}
                    onChange={(event) => setDraft({ ...draft, instruction: event.target.value })}
                  />
                </label>
                <div className="assistant-skills-draft-actions">
                  <small>{draft.instruction.length} / 12000 字符</small>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      importVersion.current += 1;
                      setDraft(undefined);
                      setReading(false);
                      setError('');
                      searchInput.current?.focus();
                    }}
                  >
                    取消上传
                  </button>
                  <button className="is-primary" type="submit" disabled={saving || reading}>
                    {saving ? '正在保存…' : '保存 Skill'}
                  </button>
                </div>
              </form>
            ) : null}

            {visibleSkills.length ? (
              <ul className="assistant-skills-list">
                {visibleSkills.map((skill) => {
                  const usable = isSelectable(skill);
                  const checked = checkedIds.includes(skill.id);
                  return (
                    <li key={skill.id}>
                      <label className="assistant-skills-option">
                        <input
                          type="checkbox"
                          aria-label={skill.name}
                          checked={checked}
                          disabled={!usable || saving || (!checked && selectionFull)}
                          onChange={() => toggle(skill)}
                        />
                        <span className="assistant-skills-option-copy">
                          <strong>{skill.name}</strong>
                          {skill.description ? <span>{skill.description}</span> : null}
                        </span>
                        <small>
                          {skill.enabled === false
                            ? '已停用'
                            : !usable
                              ? '不可用'
                              : skill.builtin
                                ? '内置'
                                : '个人'}
                        </small>
                      </label>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p role="status">
                {skills.length ? '没有符合条件的 Skill。' : 'Skill 库为空，可上传 Skill。'}
              </p>
            )}
          </>
        )}
      </div>

      <footer className="assistant-skills-footer">
        <div>
          <small>
            已选 {checkedIds.length} / {maxSelected} · 正文 {total} / {ASSISTANT_SKILL_TEXT_LIMIT}
          </small>
          {unavailable ? <small>已停用或不存在的 Skill 不会应用。</small> : null}
          {invalidSelection ? <small role="alert">{invalidSelection}</small> : null}
        </div>
        <div className="assistant-skills-footer-actions">
          <button
            type="button"
            disabled={!accountMatches || saving || !selected.length}
            onClick={() => {
              setSelected([]);
              setError('');
            }}
          >
            清空选择
          </button>
          <button
            className="is-primary"
            type="button"
            disabled={
              !accountMatches ||
              library.status !== 'ready' ||
              reading ||
              hasDraft ||
              saving ||
              Boolean(invalidSelection)
            }
            onClick={() => {
              if (current(scopeRef.current) && !savePending.current && !invalidSelection)
                onApply(checkedIds);
            }}
          >
            应用选择
          </button>
        </div>
      </footer>
    </section>
  );
}
