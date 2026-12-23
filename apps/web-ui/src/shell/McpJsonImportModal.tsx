import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../icons/Icon.js';
import {
  applyMcpImport,
  describeMcpError,
  parseMcpImport,
  type McpImportApplyResultView,
  type McpImportPreviewView,
} from './mcp-api.js';
import { isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';

export interface McpJsonImportModalProps {
  /** Called once the paste has been applied so the list can re-read the workspace servers. */
  onApplied(): void;
  onClose(): void;
}

type ImportStep = 'input' | 'preview' | 'done';

let importScopeSeq = 0;
const CONFLICT_OPTIONS: Array<{
  value: 'skip' | 'overwrite' | 'rename';
  label: string;
  hint: string;
}> = [
  { value: 'skip', label: '跳过同名', hint: '保留已有服务器，不导入同名项' },
  { value: 'overwrite', label: '覆盖同名', hint: '用粘贴配置替换已有同名服务器' },
  { value: 'rename', label: '重命名', hint: '以「名称-2」导入，保留已有服务器' },
];

const ACTION_LABEL: Record<'created' | 'overwritten' | 'renamed', string> = {
  created: '新增',
  overwritten: '覆盖',
  renamed: '重命名',
};

/**
 * The centred 「粘贴 JSON 导入」 modal (Issue #89 WP3).
 *
 * Step 1 pastes a Claude Desktop / Cursor `{"mcpServers": {...}}` payload and calls
 * `POST /mcp/import/parse`; step 2 shows a checkbox preview plus the conflict strategy
 * (skip / overwrite / rename) and calls `POST /mcp/import/apply`; step 3 reports what was
 * imported and skipped. Sensitive literals never appear in the preview — the backend moves
 * them to the vault on apply.
 */
export function McpJsonImportModal(props: McpJsonImportModalProps) {
  const [step, setStep] = useState<ImportStep>('input');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<McpImportPreviewView | null>(null);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [conflictResolution, setConflictResolution] = useState<'skip' | 'overwrite' | 'rename'>('skip');
  const [result, setResult] = useState<McpImportApplyResultView | null>(null);

  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  const scopeRef = useRef(`mcp-import-${(importScopeSeq += 1)}`);
  const closeRef = useRef(props.onClose);
  closeRef.current = props.onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    const scope = scopeRef.current;
    const release = pushEscapeScope(scope);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(scope)) return;
      event.preventDefault();
      if (busyRef.current !== true) closeRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, []);

  const selectedNames = useMemo(
    () =>
      preview === null
        ? []
        : preview.servers.filter((server) => selected[server.name] === true).map((server) => server.name),
    [preview, selected],
  );

  const handleParse = async () => {
    if (text.trim() === '') {
      setError('请先粘贴 MCP 服务器配置 JSON。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const parsed = await parseMcpImport(text);
      setPreview(parsed);
      const nextSelected: Record<string, boolean> = {};
      for (const server of parsed.servers) nextSelected[server.name] = true;
      setSelected(nextSelected);
      setStep('preview');
    } catch (cause) {
      setError(describeMcpError(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleApply = async () => {
    if (preview === null) return;
    if (selectedNames.length === 0) {
      setError('请至少勾选一个要导入的 MCP 服务器。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const applied = await applyMcpImport({
        json: text,
        selectedNames,
        ...(preview.conflicts > 0 ? { conflictResolution } : {}),
      });
      setResult(applied);
      setStep('done');
      props.onApplied();
    } catch (cause) {
      setError(describeMcpError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-text-primary/30 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="mcp-import-title"
        className="flex max-h-[82vh] w-full max-w-[560px] flex-col overflow-hidden rounded-xl border border-border bg-surface modal-shadow"
      >
        <header className="flex items-center justify-between border-b border-border px-space-lg py-space-md">
          <div className="flex items-center gap-2">
            <h2 id="mcp-import-title" className="font-headline-sm text-headline-sm text-text-primary">
              粘贴 JSON 导入 MCP 服务器
            </h2>
            <span className="inline-flex items-center rounded-lg bg-accent-soft/60 px-2 py-0.5 font-label-sm text-label-sm text-accent-ink">
              mcpServers
            </span>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={props.onClose}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
          >
            <Icon name="close" size={18} />
          </button>
        </header>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-space-lg py-space-md">
          {step === 'input' ? (
            <>
              <p className="font-body-sm text-body-sm text-text-secondary">
                粘贴 Claude Desktop / Cursor 格式的{' '}
                <code className="rounded bg-surface-sunken px-1 font-mono-sm text-mono-sm text-text-primary">
                  {'{"mcpServers": {...}}'}
                </code>{' '}
                JSON。填写在 env 或 headers 中的敏感值会在导入时自动加密转存到凭据库，不会以明文保存。
              </p>
              <textarea
                aria-label="粘贴 MCP 服务器 JSON"
                className="min-h-[220px] w-full resize-y rounded-lg border border-border bg-surface px-2.5 py-2 font-mono-sm text-mono-sm text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
                placeholder={'{\n  "mcpServers": {\n    "github": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-github"]\n    }\n  }\n}'}
                value={text}
                onChange={(event) => setText(event.target.value)}
              />
            </>
          ) : null}

          {step === 'preview' && preview !== null ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-body-sm text-body-sm text-text-secondary">
                  共解析出 {preview.total} 个 MCP 服务器
                </span>
                {preview.conflicts > 0 ? (
                  <span className="inline-flex items-center gap-1 rounded-lg bg-warning-soft/60 px-2 py-0.5 font-label-sm text-label-sm text-warning-ink">
                    {preview.conflicts} 个与已有服务器同名
                  </span>
                ) : null}
              </div>

              <div className="flex flex-col divide-y divide-border rounded-lg border border-border">
                {preview.servers.map((server) => {
                  const checked = selected[server.name] === true;
                  return (
                    <label
                      key={server.name}
                      className="flex items-start gap-2.5 px-3 py-2 hover:bg-surface-sunken/40"
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        aria-label={`导入 ${server.name}`}
                        checked={checked}
                        onChange={(event) =>
                          setSelected((current) => ({
                            ...current,
                            [server.name]: event.target.checked,
                          }))
                        }
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="break-words font-title-md text-title-md text-text-primary">
                            {server.name}
                          </span>
                          <span className="inline-flex items-center rounded-lg border border-border bg-surface-sunken px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary">
                            {server.transport === 'stdio' ? '本地命令' : '远程'}
                          </span>
                          {server.conflict ? (
                            <span className="inline-flex items-center rounded-lg bg-warning-soft/60 px-1.5 py-0.5 font-label-sm text-label-sm text-warning-ink">
                              同名冲突
                            </span>
                          ) : null}
                        </div>
                        {server.description === undefined ? null : (
                          <p className="mt-0.5 break-words font-body-sm text-body-sm text-text-secondary">
                            {server.description}
                          </p>
                        )}
                        <p className="mt-0.5 break-all font-mono-sm text-mono-sm text-text-muted">
                          {server.transport === 'stdio'
                            ? [server.command ?? '', ...(server.args ?? [])].join(' ')
                            : (server.url ?? '')}
                        </p>
                        {server.envKeys.length > 0 ? (
                          <p className="mt-0.5 break-words font-body-sm text-body-sm text-text-secondary">
                            环境变量：{server.envKeys.join('、')}
                          </p>
                        ) : null}
                        {server.headerNames.length > 0 ? (
                          <p className="mt-0.5 break-words font-body-sm text-body-sm text-text-secondary">
                            请求头：{server.headerNames.join('、')}
                          </p>
                        ) : null}
                        {server.hasSensitiveValues ? (
                          <p className="mt-0.5 font-body-sm text-body-sm text-text-muted">
                            含敏感值，导入时自动加密转存到凭据库。
                          </p>
                        ) : null}
                      </div>
                    </label>
                  );
                })}
              </div>

              {preview.conflicts > 0 ? (
                <fieldset className="flex flex-col gap-1.5">
                  <legend className="mb-1 font-label-md text-label-md text-text-primary">
                    同名冲突处理方式
                  </legend>
                  {CONFLICT_OPTIONS.map((option) => (
                    <label
                      key={option.value}
                      className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-2.5 py-2 ${
                        conflictResolution === option.value
                          ? 'border-accent bg-accent-soft/30'
                          : 'border-border bg-surface hover:bg-surface-sunken/40'
                      }`}
                    >
                      <input
                        type="radio"
                        name="mcp-import-conflict"
                        className="mt-0.5"
                        value={option.value}
                        checked={conflictResolution === option.value}
                        onChange={() => setConflictResolution(option.value)}
                      />
                      <div className="flex flex-col">
                        <span className="font-body-md text-body-md text-text-primary">
                          {option.label}
                        </span>
                        <span className="font-body-sm text-body-sm text-text-secondary">
                          {option.hint}
                        </span>
                      </div>
                    </label>
                  ))}
                </fieldset>
              ) : null}
            </>
          ) : null}

          {step === 'done' && result !== null ? (
            <>
              <div className="flex items-center gap-2 rounded-lg bg-success-soft/50 px-3 py-2 text-success-ink">
                <Icon name="check_circle" size={16} />
                <span className="font-label-md text-label-md">
                  导入完成：已处理 {result.imported.length} 个
                  {result.skipped.length > 0 ? `，跳过 ${result.skipped.length} 个` : ''}
                </span>
              </div>
              {result.imported.length > 0 ? (
                <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
                  {result.imported.map((entry) => (
                    <li
                      key={entry.serverId}
                      className="flex items-center justify-between gap-2 px-3 py-2"
                    >
                      <span className="min-w-0 break-words font-body-md text-body-md text-text-primary">
                        {entry.name}
                        {entry.name !== entry.originalName ? (
                          <span className="ml-1 font-body-sm text-body-sm text-text-muted">
                            （原 {entry.originalName}）
                          </span>
                        ) : null}
                      </span>
                      <span className="shrink-0 rounded-lg bg-surface-sunken px-2 py-0.5 font-label-sm text-label-sm text-text-secondary">
                        {ACTION_LABEL[entry.action]}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {result.skipped.length > 0 ? (
                <ul className="flex flex-col gap-1 rounded-lg border border-border bg-surface-sunken px-3 py-2">
                  {result.skipped.map((entry) => (
                    <li key={entry.name} className="break-words font-body-sm text-body-sm text-text-secondary">
                      已跳过「{entry.name}」：{entry.reason}
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          ) : null}

          {error === null ? null : (
            <p role="alert" aria-live="assertive" className="font-body-sm text-body-sm text-danger-ink">
              {error}
            </p>
          )}
        </div>

        <footer className="flex items-center justify-between gap-2 border-t border-border bg-surface-sunken/40 px-space-lg py-space-md">
          <span className="font-body-sm text-body-sm text-text-secondary">
            {step === 'preview'
              ? `已选择 ${selectedNames.length} / ${preview?.total ?? 0} 个`
              : step === 'done'
                ? '可继续在工作台列表中查看'
                : '支持直接粘贴 JSON 文本'}
          </span>
          <div className="flex items-center gap-2">
            {step === 'input' ? (
              <>
                <button
                  type="button"
                  onClick={props.onClose}
                  className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleParse()}
                  className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-40"
                >
                  {busy ? '解析中…' : '解析预览'}
                </button>
              </>
            ) : null}
            {step === 'preview' ? (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setStep('input');
                    setError(null);
                  }}
                  className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40"
                >
                  返回修改
                </button>
                <button
                  type="button"
                  disabled={busy || selectedNames.length === 0}
                  onClick={() => void handleApply()}
                  className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-40"
                >
                  {busy ? '导入中…' : `导入 ${selectedNames.length} 个服务器`}
                </button>
              </>
            ) : null}
            {step === 'done' ? (
              <button
                type="button"
                onClick={props.onClose}
                className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover"
              >
                完成
              </button>
            ) : null}
          </div>
        </footer>
      </div>
    </div>
  );
}
