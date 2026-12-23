import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CredentialRef,
  McpCredentialSlot,
  McpCredentialSlotKey,
  McpServerConfig,
} from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import {
  McpDeleteBlockedDialog,
  McpDisableConfirmDialog,
  McpDisableWarningDialog,
} from './McpGuardDialogs.js';
import { McpJsonImportModal } from './McpJsonImportModal.js';
import {
  McpServerDrawer,
  type McpDrawerTestState,
  type McpServerDraft,
} from './McpServerDrawer.js';
import {
  McpHttpError,
  createMcpServer,
  deleteMcpServer,
  describeMcpError,
  describeMcpTestFailure,
  listMcpServers,
  listMcpTools,
  resolveCredentialInput,
  setMcpServerEnabled,
  setMcpToolEnabled,
  startMcpOAuth,
  testMcpServer,
  updateMcpServer,
  type McpServerReferenceView,
  type McpServerView,
  type McpServerWriteBody,
  type McpTestResponse,
  type McpToolView,
} from './mcp-api.js';
import { McpGlyph, type McpGlyphName } from './mcp-icons.js';
import { Toggle } from './model-center/primitives.js';

type DrawerState = { mode: 'create' } | { mode: 'edit'; serverId: string };

interface TestResultView {
  busy?: boolean;
  ok?: boolean;
  message?: string;
}

interface ToolPanelState {
  serverId: string | null;
  tools: McpToolView[];
  loading: boolean;
  error: string | null;
  busyName: string | null;
}

type StatusTone = 'success' | 'warning' | 'danger' | 'neutral';

interface StatusView {
  label: string;
  tone: StatusTone;
}

const STATUS_TONE_CLASS: Record<StatusTone, string> = {
  success: 'bg-success-soft/50 text-success-ink',
  warning: 'bg-warning-soft/60 text-warning-ink',
  danger: 'bg-danger-soft/50 text-danger-ink',
  neutral: 'bg-surface-sunken text-text-secondary',
};

const SECONDARY_BUTTON =
  'inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface-raised px-space-md font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none';
const PRIMARY_BUTTON =
  'inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent-solid px-space-md font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none';
const SMALL_SECONDARY_BUTTON =
  'inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40';
const SMALL_PRIMARY_BUTTON =
  'inline-flex h-7 items-center gap-1 rounded-lg bg-accent-solid px-2.5 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40';

function statusViewOf(server: McpServerView): StatusView {
  if (!server.enabled || server.status === 'disabled') {
    return { label: '已停用', tone: 'neutral' };
  }
  const authStatus = server.authorization?.status;
  if (authStatus === 'expired') return { label: '授权已过期', tone: 'danger' };
  if (server.status === 'needs-auth' || authStatus === 'needs-auth') {
    return { label: '待授权', tone: 'warning' };
  }
  if (
    server.status === 'error' ||
    server.status === 'connection-error' ||
    server.status === 'failed'
  ) {
    return { label: '连接异常', tone: 'danger' };
  }
  return {
    label: authStatus === 'authorized' ? '已就绪 · OAuth 已授权' : '已就绪',
    tone: 'success',
  };
}

function needsOAuthAction(server: McpServerView): boolean {
  if (!server.enabled) return false;
  return (
    server.status === 'needs-auth' ||
    server.authorization?.status === 'expired' ||
    server.authorization?.status === 'needs-auth'
  );
}

function transportLabelOf(server: McpServerView): string {
  return server.transport === 'stdio' || server.config.transport === 'stdio'
    ? '本地命令'
    : '远程';
}

function cardGlyphOf(server: McpServerView): McpGlyphName | 'description' {
  if (server.transport === 'stdio' || server.config.transport === 'stdio') return 'terminal';
  const lower = server.name.toLowerCase();
  if (lower.includes('notion')) return 'description';
  if (
    lower.includes('飞书') ||
    lower.includes('feishu') ||
    lower.includes('lark') ||
    lower.includes('文档') ||
    lower.includes('doc')
  ) {
    return 'folder_shared';
  }
  return 'cloud_done';
}

function commandLineOf(server: McpServerView): string | null {
  if (server.config.transport !== 'stdio') return null;
  return [server.config.command, ...(server.config.args ?? [])].join(' ');
}

function isRemoteServerConfig(
  config: McpServerConfig | undefined,
): config is Extract<McpServerConfig, { transport: 'streamable_http' | 'sse' }> {
  return config !== undefined && config.transport !== 'stdio';
}

function isStdioServerConfig(
  config: McpServerConfig | undefined,
): config is Extract<McpServerConfig, { transport: 'stdio' }> {
  return config !== undefined && config.transport === 'stdio';
}

function testMessageOf(result: McpTestResponse, prefix: string): string {
  if (result.ok) {
    return `${prefix}成功 · ${String(result.durationMs)}ms · 发现 ${String(result.tools.length)} 个工具`;
  }
  return `连接失败 · ${String(result.durationMs)}ms · ${describeMcpTestFailure(result.reason, result.status)}`;
}

export interface McpServersTabProps {
  /** Issue #89: a server the pre-run check asked to locate (scrolled + highlighted). */
  focusServerId?: string;
}

/**
 * 设置中心 · MCP 服务器 (Issue #89 WP3).
 *
 * The S1 list + the S2 drawer, the centred JSON import modal and the delete/disable guard
 * layers. Every mutation reloads the list so card statuses/tool counts track the server, and
 * nothing here ever echoes a credential: literals go straight to the vault (`mcp.<uuid>`)
 * before a pointer-only server row is written.
 */
export function McpServersTab(props: McpServersTabProps = {}) {
  const mountedRef = useRef(true);
  const focusedCardRef = useRef<HTMLElement | null>(null);
  const [servers, setServers] = useState<McpServerView[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [drawer, setDrawer] = useState<DrawerState | null>(null);
  const [drawerBusy, setDrawerBusy] = useState(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [drawerTestState, setDrawerTestState] = useState<McpDrawerTestState>({ busy: false });
  const [oauthState, setOauthState] = useState<{ busy: boolean; error: string | null }>({
    busy: false,
    error: null,
  });
  const [toolPanel, setToolPanel] = useState<ToolPanelState>({
    serverId: null,
    tools: [],
    loading: false,
    error: null,
    busyName: null,
  });

  const [importOpen, setImportOpen] = useState(false);
  const [testResults, setTestResults] = useState<Record<string, TestResultView>>({});
  const [toggleBusyId, setToggleBusyId] = useState<string | null>(null);

  const [confirmDelete, setConfirmDelete] = useState<{ id: string; name: string } | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [blockedDelete, setBlockedDelete] = useState<{
    name: string;
    message: string;
    workflows: McpServerReferenceView[];
  } | null>(null);

  const [disableTarget, setDisableTarget] = useState<{ id: string; name: string } | null>(null);
  const [disableBusy, setDisableBusy] = useState(false);
  const [disableError, setDisableError] = useState<string | null>(null);
  const [disableWarning, setDisableWarning] = useState<{
    name: string;
    message: string;
    workflows: McpServerReferenceView[];
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const result = await listMcpServers();
      if (!mountedRef.current) return;
      setServers(result.servers);
      setLoadError(null);
    } catch (error) {
      if (!mountedRef.current) return;
      setLoadError(describeMcpError(error));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (props.focusServerId === undefined) return;
    const element = focusedCardRef.current;
    if (element === null) return;
    if (typeof element.scrollIntoView === 'function') {
      element.scrollIntoView({ block: 'nearest' });
    }
  }, [props.focusServerId, servers]);

  // The OAuth popup posts `{ type: 'mcp-oauth-result', ok }` back on completion; refresh so
  // both the card status and the open drawer's authorization strip update at once.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; ok?: unknown } | null;
      if (data === null || typeof data !== 'object' || data.type !== 'mcp-oauth-result') return;
      setOauthState({
        busy: false,
        error: data.ok === true ? null : 'OAuth 授权未完成，请重试。',
      });
      setActionError(data.ok === true ? null : 'OAuth 授权未完成，请重试。');
      void refresh();
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [refresh]);

  const editingServer =
    drawer?.mode === 'edit'
      ? (servers ?? []).find((server) => server.id === drawer.serverId)
      : undefined;

  const loadTools = useCallback(async (serverId: string) => {
    setToolPanel((current) => ({
      serverId,
      tools: current.serverId === serverId ? current.tools : [],
      loading: true,
      error: null,
      busyName: null,
    }));
    try {
      const { tools } = await listMcpTools(serverId);
      if (!mountedRef.current) return;
      setToolPanel((current) =>
        current.serverId === serverId
          ? { ...current, tools, loading: false, error: null }
          : current,
      );
    } catch (error) {
      if (!mountedRef.current) return;
      setToolPanel((current) =>
        current.serverId === serverId
          ? { ...current, loading: false, error: describeMcpError(error) }
          : current,
      );
    }
  }, []);

  const openCreate = () => {
    setDrawerBusy(false);
    setDrawerError(null);
    setDrawerTestState({ busy: false });
    setOauthState({ busy: false, error: null });
    setDrawer({ mode: 'create' });
  };

  const openEdit = (server: McpServerView) => {
    setDrawerBusy(false);
    setDrawerError(null);
    setDrawerTestState({ busy: false });
    setOauthState({ busy: false, error: null });
    setToolPanel({ serverId: server.id, tools: [], loading: true, error: null, busyName: null });
    setDrawer({ mode: 'edit', serverId: server.id });
    void loadTools(server.id);
  };

  const openImport = () => {
    setImportOpen(true);
    setActionError(null);
  };

  const startOAuth = async (serverId: string) => {
    setOauthState({ busy: true, error: null });
    setActionError(null);
    try {
      const started = await startMcpOAuth(serverId);
      const popup = window.open(started.authorizationUrl, 'mcp-oauth', 'width=520,height=720');
      if (popup === null) {
        const message = '浏览器阻止了授权弹窗，请允许弹窗后重试。';
        if (!mountedRef.current) return;
        setOauthState({ busy: false, error: message });
        setActionError(message);
        return;
      }
      if (!mountedRef.current) return;
      setOauthState({ busy: false, error: null });
    } catch (error) {
      const message = describeMcpError(error);
      if (!mountedRef.current) return;
      setOauthState({ busy: false, error: message });
      setActionError(message);
    }
  };

  const testFromCard = async (server: McpServerView) => {
    setTestResults((current) => ({ ...current, [server.id]: { busy: true } }));
    try {
      const result = await testMcpServer(server.id);
      if (!mountedRef.current) return;
      setTestResults((current) => ({
        ...current,
        [server.id]: {
          busy: false,
          ok: result.ok,
          message: testMessageOf(result, '测通'),
        },
      }));
      await refresh();
      if (drawer?.mode === 'edit' && drawer.serverId === server.id) {
        setToolPanel((current) =>
          current.serverId === server.id
            ? { ...current, tools: result.tools, loading: false, error: null }
            : current,
        );
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setTestResults((current) => ({
        ...current,
        [server.id]: { busy: false, ok: false, message: describeMcpError(error) },
      }));
    }
  };

  const testEditingServer = async (serverId: string) => {
    setDrawerTestState({ busy: true });
    try {
      const result = await testMcpServer(serverId);
      if (!mountedRef.current) return;
      setDrawerTestState({
        busy: false,
        ok: result.ok,
        message: testMessageOf(result, '连接'),
      });
      setToolPanel((current) =>
        current.serverId === serverId
          ? { ...current, tools: result.tools, loading: false, error: null }
          : current,
      );
      await refresh();
    } catch (error) {
      if (!mountedRef.current) return;
      setDrawerTestState({ busy: false, ok: false, message: describeMcpError(error) });
    }
  };

  const toggleTool = async (serverId: string, toolName: string, enabled: boolean) => {
    setToolPanel((current) =>
      current.serverId === serverId ? { ...current, busyName: toolName, error: null } : current,
    );
    try {
      const { tool } = await setMcpToolEnabled(serverId, toolName, enabled);
      if (!mountedRef.current) return;
      setToolPanel((current) =>
        current.serverId === serverId
          ? {
              ...current,
              busyName: null,
              tools: current.tools.map((entry) => (entry.name === tool.name ? tool : entry)),
            }
          : current,
      );
      await refresh();
    } catch (error) {
      if (!mountedRef.current) return;
      const message = describeMcpError(error);
      setToolPanel((current) =>
        current.serverId === serverId ? { ...current, busyName: null, error: message } : current,
      );
      setActionError(message);
    }
  };

  const buildWriteBody = async (
    draft: McpServerDraft,
    server: McpServerView | undefined,
  ): Promise<McpServerWriteBody> => {
    let config: McpServerConfig;
    let credentialRefs: McpCredentialSlot[];

    if (draft.transport === 'remote') {
      const existingRemote =
        server !== undefined && isRemoteServerConfig(server.config) ? server.config : undefined;
      let headersRefs: Record<string, CredentialRef> | undefined;
      const headerSlots: McpCredentialSlot[] = [];
      if (draft.authMode === 'headers') {
        const built: Record<string, CredentialRef> = {};
        for (const row of draft.headers) {
          const resolved = await resolveCredentialInput({
            rawValue: row.rawValue,
            ...(row.existingRef === undefined ? {} : { existingRef: row.existingRef }),
          });
          built[row.name] = resolved.ref;
          const slot = `header:${row.name}` as McpCredentialSlotKey;
          headerSlots.push(
            resolved.ref.kind === 'vault'
              ? { slot, kind: 'vault', vaultId: resolved.ref.vaultId }
              : { slot, kind: 'env' },
          );
        }
        headersRefs = built;
      }
      const preservedOauthSlots =
        draft.authMode === 'oauth' && server !== undefined
          ? server.credentialRefs.filter((slot) => slot.slot.startsWith('oauth:'))
          : [];
      const oauthConnectionId = draft.oauthConnectionId;
      config = {
        transport: 'streamable_http',
        url: draft.url,
        ...(headersRefs !== undefined && Object.keys(headersRefs).length > 0
          ? { headersRefs }
          : {}),
        ...(oauthConnectionId === undefined ? {} : { oauthConnectionId }),
        ...(existingRemote?.timeoutSec === undefined
          ? {}
          : { timeoutSec: existingRemote.timeoutSec }),
        enabled: draft.enabled,
      };
      credentialRefs = [
        ...(draft.authMode === 'headers' ? headerSlots : []),
        ...preservedOauthSlots,
      ];
    } else {
      const existingStdio =
        server !== undefined && isStdioServerConfig(server.config) ? server.config : undefined;
      const envSlots: McpCredentialSlot[] = [];
      for (const row of draft.env) {
        const resolved = await resolveCredentialInput({
          rawValue: row.rawValue,
          ...(row.existingRef === undefined ? {} : { existingRef: row.existingRef }),
        });
        const slot = `env:${row.name}` as McpCredentialSlotKey;
        envSlots.push(
          resolved.ref.kind === 'vault'
            ? { slot, kind: 'vault', vaultId: resolved.ref.vaultId }
            : {
                slot,
                kind: 'env',
                // `slot` is the injected target name; an optional `envKey` records a
                // differently named workspace source (GITHUB_TOKEN ← GITHUB_PAT).
                ...(resolved.ref.key === row.name ? {} : { envKey: resolved.ref.key }),
              },
        );
      }
      config = {
        transport: 'stdio',
        command: draft.command,
        ...(draft.args.length === 0 ? {} : { args: draft.args }),
        ...(existingStdio?.cwd === undefined ? {} : { cwd: existingStdio.cwd }),
        ...(existingStdio?.timeoutSec === undefined
          ? {}
          : { timeoutSec: existingStdio.timeoutSec }),
        enabled: draft.enabled,
      };
      credentialRefs = envSlots;
    }

    return {
      name: draft.name,
      description: draft.description === '' ? null : draft.description,
      config,
      credentialRefs,
      enabled: draft.enabled,
      ...(draft.mode === 'edit' && draft.expectedVersion !== undefined
        ? { expectedVersion: draft.expectedVersion }
        : {}),
    };
  };

  const submitDraft = async (draft: McpServerDraft) => {
    setDrawerBusy(true);
    setDrawerError(null);
    try {
      const server =
        draft.mode === 'edit' && draft.serverId !== undefined
          ? (servers ?? []).find((entry) => entry.id === draft.serverId)
          : undefined;
      const body = await buildWriteBody(draft, server);
      if (draft.mode === 'create') {
        await createMcpServer(body);
      } else if (draft.serverId !== undefined) {
        await updateMcpServer(draft.serverId, body);
      }
      await refresh();
      if (!mountedRef.current) return;
      setDrawer(null);
    } catch (error) {
      if (!mountedRef.current) return;
      setDrawerError(describeMcpError(error));
    } finally {
      if (mountedRef.current) setDrawerBusy(false);
    }
  };

  const enableServer = async (server: McpServerView) => {
    setToggleBusyId(server.id);
    setActionError(null);
    try {
      await setMcpServerEnabled(server.id, true, server.version);
      await refresh();
    } catch (error) {
      if (mountedRef.current) setActionError(describeMcpError(error));
    } finally {
      if (mountedRef.current) setToggleBusyId(null);
    }
  };

  const requestToggle = (server: McpServerView, nextEnabled: boolean) => {
    if (nextEnabled) {
      void enableServer(server);
      return;
    }
    setDisableError(null);
    setDisableTarget({ id: server.id, name: server.name });
  };

  const confirmDisable = async () => {
    if (disableTarget === null) return;
    const target = disableTarget;
    const server = (servers ?? []).find((entry) => entry.id === target.id);
    setDisableBusy(true);
    setDisableError(null);
    try {
      const result = await setMcpServerEnabled(target.id, false, server?.version);
      await refresh();
      if (!mountedRef.current) return;
      setDisableTarget(null);
      if (result.affectedWorkflows !== undefined && result.affectedWorkflows.length > 0) {
        setDisableWarning({
          name: target.name,
          message: result.warning ?? '',
          workflows: result.affectedWorkflows,
        });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setDisableError(describeMcpError(error));
    } finally {
      if (mountedRef.current) setDisableBusy(false);
    }
  };

  const requestDelete = (server: { id: string; name: string }) => {
    setDeleteError(null);
    setConfirmDelete({ id: server.id, name: server.name });
  };

  const runDelete = async () => {
    if (confirmDelete === null) return;
    const target = confirmDelete;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await deleteMcpServer(target.id);
      await refresh();
      if (!mountedRef.current) return;
      setConfirmDelete(null);
      setDrawer(null);
    } catch (error) {
      if (!mountedRef.current) return;
      if (
        (error instanceof McpHttpError &&
          (error.code === 'mcp_server_referenced' || error.affectedWorkflows.length > 0)) ||
        (error instanceof McpHttpError && error.status === 409 && error.code === 'mcp_server_referenced')
      ) {
        setConfirmDelete(null);
        setBlockedDelete({
          name: target.name,
          message: describeMcpError(error),
          workflows:
            error instanceof McpHttpError ? error.affectedWorkflows : [],
        });
        return;
      }
      setDeleteError(describeMcpError(error));
    } finally {
      if (mountedRef.current) setDeleteBusy(false);
    }
  };

  const list = servers ?? [];
  const loading = servers === null && loadError === null;

  return (
    <section aria-labelledby="mcp-servers-title" className="flex flex-col gap-6">
      <div className="flex items-start justify-between gap-space-lg">
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id="mcp-servers-title" className="font-headline-md text-headline-md text-text-primary">
            MCP 服务器
          </h2>
          <p className="font-body-md text-body-md text-text-secondary">
            接入远程或本机 MCP 工具服务，让工作流与 Agent 安全调用外部能力
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-space-sm">
          <button type="button" onClick={openImport} className={SECONDARY_BUTTON}>
            <Icon name="data_object" size={16} className="text-text-secondary" />
            <span>粘贴 JSON 导入</span>
          </button>
          <button type="button" onClick={openCreate} className={PRIMARY_BUTTON}>
            <Icon name="add" size={16} />
            <span>新建 MCP 服务器</span>
          </button>
        </div>
      </div>

      {actionError === null ? null : (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-lg border border-danger/20 bg-danger-soft/50 px-3 py-2 text-danger-ink"
        >
          <span className="font-body-sm text-body-sm">{actionError}</span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => setActionError(null)}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg hover:bg-danger-soft"
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      )}

      {loading ? (
        <p role="status" aria-live="polite" className="font-body-sm text-body-sm text-text-secondary">
          正在加载 MCP 服务器…
        </p>
      ) : loadError !== null && servers === null ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-raised px-3 py-2"
        >
          <span className="font-body-sm text-body-sm text-danger-ink">{loadError}</span>
          <button type="button" onClick={() => void refresh()} className={SMALL_SECONDARY_BUTTON}>
            重试
          </button>
        </div>
      ) : list.length === 0 ? (
        <section
          aria-label="还没有接入 MCP 服务器"
          className="flex flex-col items-center justify-center gap-space-md rounded-xl border border-dashed border-border bg-surface-sunken/50 p-space-xl text-center"
        >
          <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-surface text-text-secondary">
            <McpGlyph name="extension" size={22} />
          </div>
          <div className="flex max-w-lg flex-col gap-1">
            <h3 className="font-title-md text-title-md text-text-primary">
              还没有接入 MCP 服务器
            </h3>
            <p className="font-body-sm text-body-sm text-text-secondary">
              连接 Notion、GitHub、飞书等 MCP 服务后，工作流步骤可直接调用外部数据与工具
            </p>
          </div>
          <div className="mt-1 flex items-center gap-space-sm">
            <button type="button" onClick={openImport} className={SECONDARY_BUTTON}>
              <Icon name="data_object" size={16} className="text-text-secondary" />
              <span>粘贴 JSON 导入</span>
            </button>
            <button type="button" onClick={openCreate} className={PRIMARY_BUTTON}>
              <Icon name="add" size={16} />
              <span>新建 MCP 服务器</span>
            </button>
          </div>
        </section>
      ) : (
        <section aria-label="已配置 MCP 服务器列表" className="flex flex-col gap-space-md">
          {list.map((server) => {
            const status = statusViewOf(server);
            const commandLine = commandLineOf(server);
            const testResult = testResults[server.id];
            const glyph = cardGlyphOf(server);
            const authNeeded = needsOAuthAction(server);
            return (
              <article
                key={server.id}
                data-mcp-server-id={server.id}
                {...(props.focusServerId === server.id ? { 'data-mcp-focused': 'true' } : {})}
                ref={
                  props.focusServerId === server.id
                    ? (element) => {
                        focusedCardRef.current = element;
                      }
                    : undefined
                }
                className={`flex items-center justify-between gap-space-lg rounded-xl border bg-surface p-space-lg transition-colors hover:border-text-muted ${
                  props.focusServerId === server.id
                    ? 'border-accent ring-2 ring-accent/30'
                    : 'border-border'
                }`}
              >
                <div className="flex min-w-0 items-start gap-space-md">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-sunken text-text-primary">
                    {glyph === 'description' ? (
                      <Icon name="description" size={20} />
                    ) : (
                      <McpGlyph name={glyph} size={20} />
                    )}
                  </div>
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <div className="flex flex-wrap items-center gap-space-sm">
                      <h3 className="break-words font-title-md text-title-md text-text-primary">
                        {server.name}
                      </h3>
                      <span className="inline-flex h-5 items-center rounded-lg border border-border bg-surface-sunken px-1.5 font-label-sm text-label-sm text-text-secondary">
                        {transportLabelOf(server)}
                      </span>
                      <span
                        className={`inline-flex h-5 items-center gap-1.5 rounded-lg px-2 font-label-sm text-label-sm ${STATUS_TONE_CLASS[status.tone]}`}
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-current" />
                        <span>{status.label}</span>
                      </span>
                    </div>
                    {server.description === undefined || server.description === '' ? null : (
                      <p
                        title={server.description}
                        className="max-w-[520px] truncate font-body-sm text-body-sm text-text-secondary"
                      >
                        {server.description}
                      </p>
                    )}
                    <div className="flex flex-wrap items-center gap-space-md font-body-sm text-body-sm text-text-secondary">
                      {commandLine === null ? null : (
                        <code
                          title={commandLine}
                          className="max-w-[380px] truncate rounded-lg border border-border bg-surface-sunken px-1.5 py-0.5 font-mono-md text-mono-md text-text-primary"
                        >
                          {commandLine}
                        </code>
                      )}
                      <span>
                        已启用 {server.toolCount.enabled} / 共 {server.toolCount.total} 个工具
                      </span>
                    </div>
                    {testResult?.message === undefined ? null : (
                      <span
                        role="status"
                        aria-live="polite"
                        title={testResult.message}
                        className={`inline-flex max-w-[420px] items-center gap-1.5 truncate font-body-sm text-body-sm ${
                          testResult.ok === false ? 'text-danger-ink' : 'text-success-ink'
                        }`}
                      >
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />
                        <span className="truncate">{testResult.message}</span>
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-space-sm">
                  {authNeeded ? (
                    <button
                      type="button"
                      onClick={() => void startOAuth(server.id)}
                      className={SMALL_PRIMARY_BUTTON}
                    >
                      <McpGlyph name="key" size={15} />
                      <span>重新授权</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={testResult?.busy === true}
                      onClick={() => void testFromCard(server)}
                      className={SMALL_SECONDARY_BUTTON}
                    >
                      <Icon name="refresh" size={15} className="text-text-secondary" />
                      <span>{testResult?.busy === true ? '测试中…' : '测通刷新'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => openEdit(server)}
                    className={SMALL_SECONDARY_BUTTON}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    aria-label={`删除 ${server.name}`}
                    title="删除"
                    onClick={() => requestDelete(server)}
                    className="flex h-7 w-7 items-center justify-center rounded-lg border border-border bg-surface-raised text-text-secondary transition-colors hover:bg-danger-soft/40 hover:text-danger-ink focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none"
                  >
                    <Icon name="delete" size={15} />
                  </button>
                  <Toggle
                    checked={server.enabled}
                    onChange={(next) => requestToggle(server, next)}
                    label={`启用 ${server.name}`}
                    disabled={toggleBusyId === server.id}
                  />
                </div>
              </article>
            );
          })}
        </section>
      )}

      {drawer === null ? null : (
        <McpServerDrawer
          key={drawer.mode === 'edit' ? drawer.serverId : 'create'}
          mode={drawer.mode}
          {...(editingServer === undefined ? {} : { server: editingServer })}
          busy={drawerBusy}
          error={drawerError}
          onSubmit={(draft) => void submitDraft(draft)}
          onClose={() => {
            if (!drawerBusy) setDrawer(null);
          }}
          {...(editingServer === undefined
            ? {}
            : { onDelete: () => requestDelete(editingServer) })}
          onOpenImport={() => {
            if (drawerBusy) return;
            setDrawer(null);
            openImport();
          }}
          {...(editingServer === undefined
            ? {}
            : { onTest: () => void testEditingServer(editingServer.id) })}
          testState={drawerTestState}
          tools={
            editingServer !== undefined && toolPanel.serverId === editingServer.id
              ? toolPanel.tools
              : []
          }
          toolsLoading={toolPanel.serverId === editingServer?.id && toolPanel.loading}
          toolsError={
            toolPanel.serverId === editingServer?.id ? toolPanel.error : null
          }
          toolBusyName={toolPanel.serverId === editingServer?.id ? toolPanel.busyName : null}
          onToggleTool={
            editingServer === undefined
              ? undefined
              : (toolName, enabled) => void toggleTool(editingServer.id, toolName, enabled)
          }
          oauthBusy={oauthState.busy}
          oauthError={oauthState.error}
          onOAuthStart={
            editingServer === undefined
              ? undefined
              : () => void startOAuth(editingServer.id)
          }
        />
      )}

      {importOpen ? (
        <McpJsonImportModal
          onApplied={() => void refresh()}
          onClose={() => setImportOpen(false)}
        />
      ) : null}

      {confirmDelete === null ? null : (
        <ConfirmDialog
          title={`确认删除 MCP 服务器 ${confirmDelete.name}？`}
          message="删除后该服务器的配置与工具权限将无法恢复；仍被工作流引用时会被服务端拦截。"
          confirmLabel="删除"
          cancelLabel="取消"
          tone="danger"
          busy={deleteBusy}
          error={deleteError}
          onConfirm={() => void runDelete()}
          onCancel={() => {
            if (!deleteBusy) setConfirmDelete(null);
          }}
        />
      )}

      {disableTarget === null ? null : (
        <McpDisableConfirmDialog
          name={disableTarget.name}
          busy={disableBusy}
          error={disableError}
          onConfirm={() => void confirmDisable()}
          onCancel={() => {
            if (!disableBusy) setDisableTarget(null);
          }}
        />
      )}

      {blockedDelete === null ? null : (
        <McpDeleteBlockedDialog
          name={blockedDelete.name}
          message={blockedDelete.message}
          workflows={blockedDelete.workflows}
          onClose={() => setBlockedDelete(null)}
        />
      )}

      {disableWarning === null ? null : (
        <McpDisableWarningDialog
          name={disableWarning.name}
          message={disableWarning.message}
          workflows={disableWarning.workflows}
          onClose={() => setDisableWarning(null)}
        />
      )}
    </section>
  );
}
