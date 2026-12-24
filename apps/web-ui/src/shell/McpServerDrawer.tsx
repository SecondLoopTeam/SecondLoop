import { useState } from 'react';
import type { CredentialRef, McpServerConfig } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import { SideFormDrawer } from './SideFormDrawer.js';
import { FIELD_CLASS, Toggle } from './model-center/primitives.js';
import {
  MCP_ENV_KEY_PATTERN,
  MCP_HEADER_NAME_PATTERN,
  parseEnvPlaceholder,
  type McpServerView,
  type McpToolView,
} from './mcp-api.js';
import { McpGlyph } from './mcp-icons.js';

export interface McpHeaderDraft {
  name: string;
  /** Raw input: empty keeps `existingRef`; `{{env:KEY}}` is env; anything else is vaulted. */
  rawValue: string;
  existingRef?: CredentialRef;
}

export interface McpEnvDraft {
  name: string;
  rawValue: string;
  existingRef?: CredentialRef;
}

export interface McpServerDraft {
  mode: 'create' | 'edit';
  serverId?: string;
  expectedVersion?: number;
  name: string;
  description: string;
  transport: 'remote' | 'stdio';
  url: string;
  authMode: 'none' | 'headers' | 'oauth';
  headers: McpHeaderDraft[];
  oauthConnectionId?: string;
  command: string;
  args: string[];
  env: McpEnvDraft[];
  enabled: boolean;
}

export interface McpDrawerTestState {
  busy: boolean;
  ok?: boolean;
  message?: string;
}

export interface McpServerDrawerProps {
  mode: 'create' | 'edit';
  server?: McpServerView;
  busy: boolean;
  error: string | null;
  onSubmit(draft: McpServerDraft): void;
  onClose(): void;
  /** Editing only: opens the centred delete confirmation / 409 guard (never deletes here). */
  onDelete?(): void;
  /** Top-of-drawer 「粘贴 JSON 导入」 entry; opens the centred import modal. */
  onOpenImport?(): void;
  /** Editing only: POST /mcp/servers/:id/test for the saved server. */
  onTest?(): void;
  testState?: McpDrawerTestState;
  tools?: McpToolView[];
  toolsLoading?: boolean;
  toolsError?: string | null;
  toolBusyName?: string | null;
  onToggleTool?(toolName: string, enabled: boolean): void;
  oauthBusy?: boolean;
  oauthError?: string | null;
  onOAuthStart?(): void;
}

function isRemoteConfig(
  config: McpServerConfig | undefined,
): config is Extract<McpServerConfig, { transport: 'streamable_http' | 'sse' }> {
  return config !== undefined && config.transport !== 'stdio';
}

function isStdioConfig(
  config: McpServerConfig | undefined,
): config is Extract<McpServerConfig, { transport: 'stdio' }> {
  return config !== undefined && config.transport === 'stdio';
}

function initialHeaders(server: McpServerView | undefined): McpHeaderDraft[] {
  if (server === undefined || !isRemoteConfig(server.config)) return [];
  const refs = server.config.headersRefs ?? {};
  const rows: McpHeaderDraft[] = Object.entries(refs).map(([name, ref]) => ({
    name,
    rawValue: '',
    existingRef: ref,
  }));
  const seen = new Set(rows.map((row) => row.name.toLowerCase()));
  for (const slot of server.credentialRefs) {
    if (!slot.slot.startsWith('header:')) continue;
    const name = slot.slot.slice('header:'.length);
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    rows.push({
      name,
      rawValue: '',
      existingRef:
        slot.kind === 'vault' && slot.vaultId !== undefined
          ? { kind: 'vault', vaultId: slot.vaultId }
          : { kind: 'env', key: name },
    });
  }
  return rows;
}

function initialEnv(server: McpServerView | undefined): McpEnvDraft[] {
  if (server === undefined) return [];
  return server.credentialRefs
    .filter((slot) => slot.slot.startsWith('env:'))
    .map((slot) => {
      const name = slot.slot.slice('env:'.length);
      return {
        name,
        rawValue: '',
        existingRef:
          slot.kind === 'vault' && slot.vaultId !== undefined
            ? { kind: 'vault', vaultId: slot.vaultId }
            : { kind: 'env', key: slot.envKey ?? name },
      };
    });
}

function initialAuthMode(server: McpServerView | undefined): 'none' | 'headers' | 'oauth' {
  if (server === undefined || !isRemoteConfig(server.config)) return 'none';
  if (server.authorization !== null || server.config.oauthConnectionId !== undefined) {
    return 'oauth';
  }
  const refs = server.config.headersRefs ?? {};
  if (Object.keys(refs).length > 0) return 'headers';
  if (server.credentialRefs.some((slot) => slot.slot.startsWith('header:'))) return 'headers';
  return 'none';
}

function valuePlaceholder(ref: CredentialRef | undefined, envName?: string): string {
  if (ref?.kind === 'env') return `当前：{{env:${ref.key}}}（留空保持不变）`;
  if (ref?.kind === 'vault') return '已加密保存，留空保持不变';
  return envName === undefined || envName === ''
    ? '输入值，或 {{env:KEY}}'
    : `输入值，或 {{env:${envName}}}`;
}

function formatExpires(expiresAt: string | undefined): string {
  if (expiresAt === undefined) return '';
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime())) return '';
  return ` · 有效期至 ${date.toLocaleString('zh-CN', { hour12: false })}`;
}

/** Validate the draft locally before any async vault write / network save. */
function validateDraft(draft: McpServerDraft): string | null {
  if (draft.name.trim() === '') return '请填写服务器名称';
  if (draft.transport === 'remote') {
    if (draft.url.trim() === '') return '请填写服务器地址（URL）';
    if (!/^https?:\/\//iu.test(draft.url.trim())) {
      return '服务器地址需以 http:// 或 https:// 开头';
    }
    if (draft.authMode === 'headers') {
      if (draft.headers.length === 0) return '请至少添加一行请求头，或改选「无认证」';
      const seen = new Set<string>();
      for (const row of draft.headers) {
        if (!MCP_HEADER_NAME_PATTERN.test(row.name)) {
          return `请求头名称无效：「${row.name}」`;
        }
        if (seen.has(row.name.toLowerCase())) return `请求头「${row.name}」重复`;
        seen.add(row.name.toLowerCase());
        if (row.rawValue.trim() === '' && row.existingRef === undefined) {
          return `请填写请求头「${row.name}」的值或 {{env:KEY}} 引用`;
        }
      }
    }
  } else {
    if (draft.command.trim() === '') return '请填写启动命令 command';
    const seen = new Set<string>();
    for (const row of draft.env) {
      if (!MCP_ENV_KEY_PATTERN.test(row.name)) {
        return `环境变量名无效：「${row.name}」`;
      }
      if (seen.has(row.name)) return `环境变量「${row.name}」重复`;
      seen.add(row.name);
      if (row.rawValue.trim() === '' && row.existingRef === undefined) {
        return `请填写环境变量「${row.name}」的值或 {{env:KEY}} 引用`;
      }
      const envKey = parseEnvPlaceholder(row.rawValue);
      if (envKey === null && /\{\{env:/u.test(row.rawValue.trim())) {
        return `环境变量「${row.name}」的引用格式应为 {{env:KEY}}`;
      }
    }
  }
  return null;
}

/**
 * The create/edit MCP server drawer (Issue #89 WP3), riding on `SideFormDrawer`.
 *
 * The remote URL and local stdio fields swap in place on the segmented control (no second
 * drawer). Literal secrets typed we trust to the parent submit handler, which writes them to
 * the vault before persisting pointer-only config. The test button only ever calls a saved
 * server's `POST /test`; the tool rows PATCH the per-tool enable switch.
 */
export function McpServerDrawer(props: McpServerDrawerProps) {
  const editing = props.mode === 'edit' && props.server !== undefined;
  const server = editing ? props.server : undefined;

  const [transport, setTransport] = useState<'remote' | 'stdio'>(
    server !== undefined && isStdioConfig(server.config) ? 'stdio' : 'remote',
  );
  const [name, setName] = useState(server?.name ?? '');
  const [description, setDescription] = useState(server?.description ?? '');
  const [url, setUrl] = useState(
    server !== undefined && isRemoteConfig(server.config) ? server.config.url : '',
  );
  const [authMode, setAuthMode] = useState<'none' | 'headers' | 'oauth'>(
    initialAuthMode(server),
  );
  const [headers, setHeaders] = useState<McpHeaderDraft[]>(() => initialHeaders(server));
  const [command, setCommand] = useState(
    server !== undefined && isStdioConfig(server.config) ? server.config.command : '',
  );
  const [args, setArgs] = useState<string[]>(
    server !== undefined && isStdioConfig(server.config) ? [...(server.config.args ?? [])] : [],
  );
  const [env, setEnv] = useState<McpEnvDraft[]>(() => initialEnv(server));
  const [toolFilter, setToolFilter] = useState('');
  const [attempted, setAttempted] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const nameError = attempted && name.trim() === '' ? '请填写服务器名称' : null;
  const urlError =
    attempted && transport === 'remote' && url.trim() === ''
      ? '请填写服务器地址（URL）'
      : null;
  const commandError =
    attempted && transport === 'stdio' && command.trim() === '' ? '请填写启动命令' : null;

  const buildDraft = (): McpServerDraft => ({
    mode: editing ? 'edit' : 'create',
    ...(server === undefined ? {} : { serverId: server.id, expectedVersion: server.version }),
    name: name.trim(),
    description: description.trim(),
    transport,
    url: url.trim(),
    authMode: transport === 'remote' ? authMode : 'none',
    headers:
      transport === 'remote' && authMode === 'headers'
        ? headers
            .filter((row) => row.name.trim() !== '' || row.rawValue.trim() !== '')
            .map((row) => ({ ...row, name: row.name.trim() }))
        : [],
    ...(server !== undefined &&
    transport === 'remote' &&
    authMode === 'oauth' &&
    isRemoteConfig(server.config) &&
    server.config.oauthConnectionId !== undefined
      ? { oauthConnectionId: server.config.oauthConnectionId }
      : {}),
    command: command.trim(),
    args: args.map((arg) => arg.trim()).filter((arg) => arg !== ''),
    env: env
      .filter((row) => row.name.trim() !== '' || row.rawValue.trim() !== '')
      .map((row) => ({ ...row, name: row.name.trim() })),
    enabled: server?.enabled ?? true,
  });

  const submit = () => {
    setAttempted(true);
    const draft = buildDraft();
    const validation = validateDraft(draft);
    if (validation !== null) {
      setLocalError(validation);
      return;
    }
    setLocalError(null);
    props.onSubmit(draft);
  };

  const selectAuthMode = (next: 'none' | 'headers' | 'oauth') => {
    setAuthMode(next);
    if (next === 'headers' && headers.length === 0) {
      setHeaders([{ name: 'Authorization', rawValue: '' }]);
    }
  };

  const authorization = server?.authorization ?? null;
  const oauthStatusText =
    authorization === null
      ? '尚未授权'
      : authorization.status === 'authorized'
        ? `已授权${formatExpires(authorization.expiresAt)}`
        : authorization.status === 'expired'
          ? `授权已过期${formatExpires(authorization.expiresAt)}`
          : '待授权';
  const oauthTone =
    authorization?.status === 'authorized'
      ? 'border-success/20 bg-success-soft/50 text-success-ink'
      : authorization === null
        ? 'border-border bg-surface-sunken text-text-secondary'
        : 'border-danger/20 bg-danger-soft/50 text-danger-ink';

  const toolQuery = toolFilter.trim().toLowerCase();
  const allTools = props.tools ?? [];
  const visibleTools =
    toolQuery === ''
      ? allTools
      : allTools.filter(
          (tool) =>
            tool.name.toLowerCase().includes(toolQuery) ||
            (tool.description ?? '').toLowerCase().includes(toolQuery),
        );

  const showsRemote = transport === 'remote';
  const showsStdio = transport === 'stdio';
  const testMessage = props.testState?.message;
  const canTest = props.onTest !== undefined;

  return (
    <SideFormDrawer
      title={editing ? '编辑 MCP 服务器' : '新建 MCP 服务器'}
      titleId="mcp-server-drawer-title"
      badgeLabel="MCP 服务器"
      onClose={props.onClose}
      primaryLabel="保存"
      onPrimary={submit}
      primaryBusy={props.busy}
      footerLeft={
        editing && props.onDelete !== undefined ? (
          <button
            type="button"
            onClick={props.onDelete}
            className="h-8 rounded-lg px-space-sm font-label-md text-label-md text-danger-ink transition-colors hover:bg-danger-soft/40"
          >
            删除服务器
          </button>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-5">
      {/* 接入方式：远程 / stdio 原地切换 + 顶部粘贴 JSON 导入入口 */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="font-label-md text-label-md text-text-primary">接入方式</span>
          <button
            type="button"
            onClick={() => props.onOpenImport?.()}
            className="inline-flex items-center gap-1 font-label-sm text-label-sm text-accent transition-colors hover:text-accent-ink"
          >
            <McpGlyph name="content_paste" size={14} />
            <span>粘贴 JSON 导入</span>
          </button>
        </div>
        <div
          role="group"
          aria-label="接入方式"
          className="grid grid-cols-2 gap-0.5 rounded-lg border border-border bg-surface-sunken p-0.5"
        >
          <button
            type="button"
            aria-pressed={showsRemote}
            onClick={() => setTransport('remote')}
            className={`rounded-lg px-2.5 py-1.5 font-label-md text-label-md transition-colors ${
              showsRemote
                ? 'bg-surface-raised text-text-primary shadow-sm'
                : 'text-text-secondary hover:text-text-primary'
            }`}
          >
            远程服务器（URL）
          </button>
          <button
            type="button"
            aria-pressed={showsStdio}
            onClick={() => setTransport('stdio')}
            className={`rounded-lg px-2.5 py-1.5 font-label-md text-label-md transition-colors ${
              showsStdio
                ? 'bg-surface-raised text-text-primary shadow-sm'
                : 'text-text-secondary hover:text-text-primary'
            }`}
          >
            本地命令（stdio）
          </button>
        </div>
      </div>

      {/* 名称与用途说明（两种接入方式共用） */}
      <div className="flex flex-col gap-3.5">
        <div className="flex flex-col gap-1">
          <label htmlFor="mcp-name" className="font-label-md text-label-md text-text-primary">
            名称
          </label>
          <input
            id="mcp-name"
            type="text"
            className={FIELD_CLASS}
            value={name}
            placeholder="如 Notion 官方 MCP"
            onChange={(event) => setName(event.target.value)}
          />
          {nameError === null ? null : (
            <p className="font-body-sm text-body-sm text-danger-ink">{nameError}</p>
          )}
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="mcp-desc" className="font-label-md text-label-md text-text-primary">
            用途说明（供 AI 选型参考）
          </label>
          <textarea
            id="mcp-desc"
            rows={3}
            className={`${FIELD_CLASS} min-h-[72px] resize-y py-1.5 leading-relaxed`}
            value={description}
            placeholder="一句话说明这个服务器能做什么"
            onChange={(event) => setDescription(event.target.value)}
          />
        </div>

        {showsRemote ? (
          <>
            <div className="flex flex-col gap-1">
              <label htmlFor="mcp-url" className="font-label-md text-label-md text-text-primary">
                服务器地址（URL）
              </label>
              <input
                id="mcp-url"
                type="text"
                className={`${FIELD_CLASS} font-mono-md`}
                value={url}
                placeholder="https://mcp.example.com/mcp"
                onChange={(event) => setUrl(event.target.value)}
              />
              {urlError === null ? (
                <p className="font-body-sm text-body-sm text-text-muted">
                  自动兼容 Streamable HTTP 与旧版 SSE
                </p>
              ) : (
                <p className="font-body-sm text-body-sm text-danger-ink">{urlError}</p>
              )}
            </div>

            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 font-label-md text-label-md text-text-primary">
                认证方式
              </legend>
              <label
                className={`flex cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 ${
                  authMode === 'none'
                    ? 'border-accent bg-accent-soft/30'
                    : 'border-border bg-surface hover:bg-surface-sunken/40'
                }`}
              >
                <input
                  type="radio"
                  name="mcp-auth-mode"
                  value="none"
                  checked={authMode === 'none'}
                  onChange={() => selectAuthMode('none')}
                />
                <span className="font-body-md text-body-md text-text-primary">无认证</span>
              </label>
              <label
                className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-2.5 py-2 ${
                  authMode === 'headers'
                    ? 'border-accent bg-accent-soft/30'
                    : 'border-border bg-surface hover:bg-surface-sunken/40'
                }`}
              >
                <input
                  type="radio"
                  name="mcp-auth-mode"
                  value="headers"
                  className="mt-0.5"
                  checked={authMode === 'headers'}
                  onChange={() => selectAuthMode('headers')}
                />
                <span className="flex flex-col">
                  <span className="font-body-md text-body-md text-text-primary">
                    API Key 与自定义请求头
                  </span>
                  <span className="font-body-sm text-body-sm text-text-secondary">
                    支持{' '}
                    <code className="rounded bg-surface-sunken px-1 font-mono-sm text-mono-sm text-text-primary">
                      {'{{env:KEY}}'}
                    </code>{' '}
                    引用环境变量
                  </span>
                </span>
              </label>
              <label
                className={`flex cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 ${
                  authMode === 'oauth'
                    ? 'border-accent bg-accent-soft/30'
                    : 'border-border bg-surface hover:bg-surface-sunken/40'
                }`}
              >
                <input
                  type="radio"
                  name="mcp-auth-mode"
                  value="oauth"
                  checked={authMode === 'oauth'}
                  onChange={() => selectAuthMode('oauth')}
                />
                <span className="font-body-md text-body-md text-text-primary">
                  OAuth 网页授权
                </span>
              </label>

              {authMode === 'headers' ? (
                <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface-sunken/40 p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-label-md text-label-md text-text-primary">
                      请求头与 API Key
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setHeaders((current) => [...current, { name: '', rawValue: '' }])
                      }
                      className="inline-flex items-center gap-1 font-label-sm text-label-sm text-accent hover:text-accent-ink"
                    >
                      <Icon name="add" size={14} />
                      <span>添加请求头</span>
                    </button>
                  </div>
                  <p className="font-body-sm text-body-sm text-text-secondary">
                    填写{' '}
                    <code className="rounded bg-surface-sunken px-1 font-mono-sm text-mono-sm text-text-primary">
                      {'{{env:KEY}}'}
                    </code>{' '}
                    直接引用环境变量；直接填写密钥值会在保存时加密转存到凭据库，不会回显。
                  </p>
                  {headers.length === 0 ? (
                    <p className="font-body-sm text-body-sm text-text-muted">
                      尚未添加请求头。
                    </p>
                  ) : (
                    <div className="flex flex-col gap-1.5">
                      {headers.map((row, index) => (
                        <div
                          key={`header-${String(index)}`}
                          className="grid grid-cols-[minmax(0,140px)_minmax(0,1fr)_auto] items-start gap-1.5"
                        >
                          <input
                            type="text"
                            aria-label={`请求头名称 ${String(index + 1)}`}
                            className={`${FIELD_CLASS} min-w-0 font-mono-sm`}
                            value={row.name}
                            placeholder="Authorization"
                            onChange={(event) =>
                              setHeaders((current) =>
                                current.map((entry, entryIndex) =>
                                  entryIndex === index
                                    ? { ...entry, name: event.target.value }
                                    : entry,
                                ),
                              )
                            }
                          />
                          <input
                            type="text"
                            aria-label={`请求头 ${row.name === '' ? String(index + 1) : row.name} 值`}
                            className={`${FIELD_CLASS} min-w-0 font-mono-sm`}
                            value={row.rawValue}
                            placeholder={valuePlaceholder(row.existingRef)}
                            onChange={(event) =>
                              setHeaders((current) =>
                                current.map((entry, entryIndex) =>
                                  entryIndex === index
                                    ? { ...entry, rawValue: event.target.value }
                                    : entry,
                                ),
                              )
                            }
                          />
                          <button
                            type="button"
                            aria-label={`移除请求头 ${String(index + 1)}`}
                            onClick={() =>
                              setHeaders((current) =>
                                current.filter((_, entryIndex) => entryIndex !== index),
                              )
                            }
                            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
                          >
                            <Icon name="remove" size={16} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : null}

              {authMode === 'oauth' ? (
                <div className="flex flex-col gap-1.5">
                  <div
                    className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 ${oauthTone}`}
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />
                      <span className="break-words font-label-md text-label-md">
                        {oauthStatusText}
                      </span>
                    </div>
                    {server === undefined ? null : (
                      <button
                        type="button"
                        disabled={props.oauthBusy === true || props.onOAuthStart === undefined}
                        onClick={() => props.onOAuthStart?.()}
                        className="h-6 shrink-0 rounded-lg border border-border bg-surface-raised px-2 font-label-sm text-label-sm text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-40"
                      >
                        {props.oauthBusy === true
                          ? '授权中…'
                          : authorization === null
                            ? '发起授权'
                            : '重新授权'}
                      </button>
                    )}
                  </div>
                  {server === undefined ? (
                    <p className="font-body-sm text-body-sm text-text-muted">
                      保存服务器后可发起 OAuth 网页授权。
                    </p>
                  ) : null}
                  {props.oauthError === undefined || props.oauthError === null ? null : (
                    <p className="font-body-sm text-body-sm text-danger-ink">{props.oauthError}</p>
                  )}
                </div>
              ) : null}
            </fieldset>
          </>
        ) : null}

        {showsStdio ? (
          <>
            <div className="flex flex-col gap-1">
              <label
                htmlFor="mcp-command"
                className="font-label-md text-label-md text-text-primary"
              >
                启动命令
              </label>
              <input
                id="mcp-command"
                type="text"
                className={`${FIELD_CLASS} font-mono-md`}
                value={command}
                placeholder="npx"
                onChange={(event) => setCommand(event.target.value)}
              />
              {commandError === null ? null : (
                <p className="font-body-sm text-body-sm text-danger-ink">{commandError}</p>
              )}
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <span className="font-label-md text-label-md text-text-primary">参数列表</span>
                <button
                  type="button"
                  onClick={() => setArgs((current) => [...current, ''])}
                  className="inline-flex items-center gap-1 font-label-sm text-label-sm text-accent hover:text-accent-ink"
                >
                  <Icon name="add" size={14} />
                  <span>添加参数</span>
                </button>
              </div>
              {args.length === 0 ? (
                <p className="rounded-lg border border-border bg-surface-sunken/40 px-2.5 py-2 font-body-sm text-body-sm text-text-muted">
                  暂无参数，可按需添加命令参数（如 -y 与包名）。
                </p>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {args.map((arg, index) => (
                    <div key={`arg-${String(index)}`} className="flex items-center gap-1.5">
                      <input
                        type="text"
                        aria-label={`参数 ${String(index + 1)}`}
                        className={`${FIELD_CLASS} min-w-0 flex-1 font-mono-sm`}
                        value={arg}
                        placeholder="-y"
                        onChange={(event) =>
                          setArgs((current) =>
                            current.map((entry, entryIndex) =>
                              entryIndex === index ? event.target.value : entry,
                            ),
                          )
                        }
                      />
                      <button
                        type="button"
                        aria-label={`移除参数 ${String(index + 1)}`}
                        onClick={() =>
                          setArgs((current) =>
                            current.filter((_, entryIndex) => entryIndex !== index),
                          )
                        }
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
                      >
                        <Icon name="remove" size={16} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface-sunken/40 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-label-md text-label-md text-text-primary">
                  环境变量绑定
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setEnv((current) => [...current, { name: '', rawValue: '' }])
                  }
                  className="inline-flex items-center gap-1 font-label-sm text-label-sm text-accent hover:text-accent-ink"
                >
                  <Icon name="add" size={14} />
                  <span>添加变量</span>
                </button>
              </div>
              <p className="font-body-sm text-body-sm text-text-secondary">
                左侧填子进程要收到的目标变量名，右侧可填同名或异名的{' '}
                <code className="rounded bg-surface-sunken px-1 font-mono-sm text-mono-sm text-text-primary">
                  {'{{env:KEY}}'}
                </code>{' '}
                引用设置中心敏感变量（如 GITHUB_TOKEN = {'{{env:GITHUB_PAT}}'}），也可直接填写敏感值，
                保存时加密转存到凭据库。
              </p>
              {env.length === 0 ? (
                <p className="font-body-sm text-body-sm text-text-muted">暂无环境变量。</p>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {env.map((row, index) => {
                    const sourceKey =
                      row.rawValue.trim() === ''
                        ? row.existingRef?.kind === 'env'
                          ? row.existingRef.key
                          : null
                        : parseEnvPlaceholder(row.rawValue);
                    const targetName = row.name.trim();
                    const aliasHint =
                      sourceKey !== null && targetName !== '' && sourceKey !== targetName
                        ? `注入目标 ${targetName} ← 源变量 ${sourceKey}`
                        : null;
                    return (
                    <div
                      key={`env-${String(index)}`}
                      className="grid grid-cols-[minmax(0,140px)_minmax(0,1fr)_auto] items-start gap-1.5"
                    >
                      <input
                        type="text"
                        aria-label={`环境变量名称 ${String(index + 1)}`}
                        className={`${FIELD_CLASS} min-w-0 font-mono-sm`}
                        value={row.name}
                        placeholder="GITHUB_TOKEN"
                        onChange={(event) =>
                          setEnv((current) =>
                            current.map((entry, entryIndex) =>
                              entryIndex === index
                                ? { ...entry, name: event.target.value }
                                : entry,
                            ),
                          )
                        }
                      />
                      <div className="flex min-w-0 flex-col gap-1">
                        <input
                          type="text"
                          aria-label={`环境变量 ${row.name === '' ? String(index + 1) : row.name} 值`}
                          className={`${FIELD_CLASS} min-w-0 font-mono-sm`}
                          value={row.rawValue}
                          placeholder={valuePlaceholder(row.existingRef)}
                          onChange={(event) =>
                            setEnv((current) =>
                              current.map((entry, entryIndex) =>
                                entryIndex === index
                                  ? { ...entry, rawValue: event.target.value }
                                  : entry,
                              ),
                            )
                          }
                        />
                        {aliasHint === null ? null : (
                          <span
                            data-mcp-env-alias-hint="true"
                            className="break-words font-label-sm text-label-sm text-text-secondary"
                          >
                            {aliasHint}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        aria-label={`移除环境变量 ${String(index + 1)}`}
                        onClick={() =>
                          setEnv((current) =>
                            current.filter((_, entryIndex) => entryIndex !== index),
                          )
                        }
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
                      >
                        <Icon name="remove" size={16} />
                      </button>
                    </div>
                    );
                  })}
                </div>
              )}
              <p className="font-body-sm text-body-sm text-text-muted">
                支持引用设置中心敏感变量，可异名绑定（如目标 GITHUB_TOKEN 填 {'{{env:GITHUB_PAT}}'}）
              </p>
            </div>

            <div className="flex items-center gap-2 rounded-lg border border-border bg-surface-sunken px-3 py-2.5 text-text-secondary">
              <McpGlyph name="info" size={16} className="shrink-0" />
              <span className="font-body-sm text-body-sm">
                本地命令将在本机后台运行，请仅接入您信任的 MCP 服务
              </span>
            </div>
          </>
        ) : null}
      </div>

      {/* 连接测试与工具权限 */}
      <div className="flex flex-col gap-3 border-t border-border pt-3">
        <h3 className="font-title-md text-title-md text-text-primary">连接测试与工具权限</h3>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!canTest || props.testState?.busy === true}
            onClick={() => props.onTest?.()}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Icon name="sync" size={16} />
            <span>{props.testState?.busy === true ? '测试中…' : '测试连接并拉取工具'}</span>
          </button>
          {testMessage === undefined ? null : (
            <div
              role="status"
              aria-live="polite"
              title={testMessage}
              className={`flex h-8 min-w-0 flex-1 items-center gap-1.5 overflow-hidden rounded-lg border px-2.5 ${
                props.testState?.ok === false
                  ? 'border-danger/20 bg-danger-soft/50 text-danger-ink'
                  : 'border-success/20 bg-success-soft/50 text-success-ink'
              }`}
            >
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />
              <span className="truncate font-label-sm text-label-sm">{testMessage}</span>
            </div>
          )}
        </div>
        {!canTest ? (
          <p className="font-body-sm text-body-sm text-text-muted">
            保存服务器后即可测试连接并拉取工具。
          </p>
        ) : null}

        <div className="relative">
          <McpGlyph
            name="search"
            size={16}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted"
          />
          <input
            id="mcp-tool-filter"
            type="text"
            aria-label="按工具名或说明过滤"
            className={`${FIELD_CLASS} pl-8 pr-2.5 font-body-sm`}
            placeholder="按工具名或说明过滤…"
            value={toolFilter}
            onChange={(event) => setToolFilter(event.target.value)}
          />
        </div>

        {props.toolsError !== undefined && props.toolsError !== null ? (
          <p role="alert" className="font-body-sm text-body-sm text-danger-ink">
            {props.toolsError}
          </p>
        ) : null}

        {props.toolsLoading === true ? (
          <p role="status" aria-live="polite" className="font-body-sm text-body-sm text-text-secondary">
            正在加载工具列表…
          </p>
        ) : allTools.length === 0 ? (
          props.toolsError !== undefined && props.toolsError !== null ? null : (
          <p className="rounded-lg border border-border bg-surface-sunken/40 px-3 py-2.5 font-body-sm text-body-sm text-text-secondary">
            暂无工具缓存，点击上方「测试连接并拉取工具」即可拉取并配置权限。
          </p>
          )
        ) : visibleTools.length === 0 ? (
          <p className="rounded-lg border border-border bg-surface-sunken/40 px-3 py-2.5 font-body-sm text-body-sm text-text-secondary">
            没有匹配「{toolFilter.trim()}」的工具。
          </p>
        ) : (
          <div className="flex flex-col divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface">
            {visibleTools.map((tool) => {
              const readOnly =
                tool.readOnlyHint === true && tool.dangerousHint !== true;
              return (
                <div
                  key={tool.name}
                  className="flex items-center justify-between gap-2 px-3 py-2.5 hover:bg-surface-sunken/40"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-mono-md text-mono-md text-text-primary">
                        {tool.name}
                      </span>
                      <span
                        className={`inline-flex shrink-0 items-center rounded-lg px-1.5 py-0.5 font-label-sm text-label-sm ${
                          readOnly
                            ? 'bg-surface-sunken text-text-secondary'
                            : 'bg-warning-soft/60 text-warning-ink'
                        }`}
                      >
                        {readOnly ? '只读' : '可能修改数据'}
                      </span>
                    </div>
                    {tool.description === undefined || tool.description === '' ? null : (
                      <p className="mt-0.5 truncate font-body-sm text-body-sm text-text-secondary">
                        {tool.description}
                      </p>
                    )}
                  </div>
                  <Toggle
                    checked={tool.enabled}
                    onChange={(next) => props.onToggleTool?.(tool.name, next)}
                    label={`允许 AI 使用 ${tool.name}`}
                    disabled={
                      props.onToggleTool === undefined ||
                      props.toolBusyName === tool.name
                    }
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>

      {localError === null && props.error === null ? null : (
        <p role="alert" aria-live="assertive" className="font-body-sm text-body-sm text-danger-ink">
          {localError ?? props.error}
        </p>
      )}
      </div>
    </SideFormDrawer>
  );
}
