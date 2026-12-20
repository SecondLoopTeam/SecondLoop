import { useEffect, useRef, useState } from 'react';
import type {
  AdvancedParams,
  BrowserProfileSummary,
  ProviderProtocol,
  ProviderRole,
  ProviderSettingsView,
  SettingsResponse,
} from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';
import type { ThemePreference } from '../theme.js';
import { BrowserProfilesTab } from './BrowserProfilesTab.js';
import { SETTINGS_ESCAPE_SCOPE, isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';

/**
 * The credentials panel.
 *
 * It runs in two shells: as the standalone dialog (kept as the reference implementation the
 * source-lock tests mount), and — with `embedded` — as the 模型与外观 section of the full-screen
 * settings centre. The inner model/appearance content is the same in both, so the two can
 * never drift.
 *
 * The key field is a password input that never receives a value from the server. What it
 * shows is whether a key exists ("已加密保存（留空保留原密钥）"), so saving a changed model
 * name cannot silently wipe a key the operator did not retype.
 */

export interface SettingsDialogProps {
  settings: SettingsResponse;
  theme: ThemePreference;
  onThemeChange(preference: ThemePreference): void;
  onSave(role: ProviderRole, draft: SettingsDraft): void;
  /**
   * Commit every slot at once, which is what the footer button does.
   *
   * The per-slot buttons stay because a single test-then-save round trip is the common
   * case; the footer exists so an operator filling all three does not have to hunt for
   * three buttons, and the design draws it that way.
   */
  onSaveAll(drafts: Record<ProviderRole, SettingsDraft>): void;
  onTest(role: ProviderRole, draft: SettingsDraft): void;
  /** Which role is currently being probed, and the last outcome per role. */
  testState: Partial<
    Record<
      ProviderRole,
      { busy: boolean; ok?: boolean; message?: string; supportsVision?: 'true' | 'false' | 'unknown' }
    >
  >;
  onClose(): void;
  /** True on first launch, when there is no agent credential at all. */
  firstRun: boolean;
  busy: boolean;
  error: string | null;
  /** Browser site sessions shown by the 「网站会话」 tab. */
  browserProfiles: BrowserProfileSummary[];
  onReloadBrowserProfiles(): void | Promise<void>;
  /**
   * Which tab to show when the dialog opens.
   *
   * The node drawer's 「+ 新建网站会话」 sends the operator here to add a site session, so
   * landing on 「模型与生图凭据」 made them hunt for the right tab.
   */
  initialTab?: 'models' | 'accounts';
  /**
   * A site session to locate when the 「网站会话」 tab opens.
   *
   * The pre-run check's 「去登录」 points at one specific session, so the matching card is
   * highlighted and scrolled into view instead of leaving the operator to hunt for it.
   */
  focusProfileKey?: string;
  /**
   * Render only the model / appearance content, without the dialog chrome.
   *
   * The settings centre's 模型与外观 section uses this so the exact same form — and the same
   * save/test behaviour — backs both the standalone dialog and the full-screen shell.
   */
  embedded?: boolean;
}

/** The advanced block's persisted fields plus a UI-only token budget. */
export interface SettingsDraft {
  protocol: ProviderProtocol;
  baseUrl: string;
  defaultModel: string;
  apiKey: string;
  inheritAgent: boolean;
  advancedParams: AdvancedParams & { maxTokens?: number };
}

const PROTOCOL_OPTIONS: Array<{ value: ProviderProtocol; label: string }> = [
  { value: 'openai', label: 'OpenAI 兼容' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'gemini', label: 'Gemini' },
];

const ROLE_COPY: Record<
  ProviderRole,
  {
    title: string;
    icon: 'chat' | 'bolt' | 'image';
    optional: boolean;
    hint?: string;
    /** The design names the image channel's three fields after what they hold. */
    modelLabel: string;
    urlLabel: string;
    keyLabel: string;
  }
> = {
  agent: {
    title: 'Agent 模型（必填 · 复杂步骤与对话修改工作流）',
    icon: 'chat',
    optional: false,
    modelLabel: '默认模型',
    urlLabel: 'Base URL',
    keyLabel: 'API Key',
  },
  fast_text: {
    title: '快速文本模型',
    icon: 'bolt',
    optional: true,
    hint: '未配置时自动使用 Agent 模型',
    modelLabel: '默认模型',
    urlLabel: 'Base URL',
    keyLabel: 'API Key',
  },
  image: {
    title: '生图渠道',
    icon: 'image',
    optional: true,
    hint: '未配置时暂不启用生图',
    modelLabel: '默认生图模型',
    urlLabel: 'Image Endpoint',
    keyLabel: 'Image API Key',
  },
};

function draftFrom(view: ProviderSettingsView): SettingsDraft {
  return {
    protocol: view.protocol,
    baseUrl: view.baseUrl,
    defaultModel: view.defaultModel,
    apiKey: '',
    inheritAgent: view.inheritAgent,
    advancedParams: view.advancedParams,
  };
}

const FIELD_CLASS =
  'h-7 rounded-lg border border-border bg-surface-raised px-space-sm font-body-sm text-body-sm text-text-primary focus:border-accent focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none focus:outline-none';

/**
 * The three-state vision badge (Issue #25 Cap1).
 *
 * It never blocks saving or running — it only tells the operator which mode the agent model
 * will run in. `unknown` is deliberately neutral (not a warning): a probe that could not
 * classify must not read as "your model is broken".
 */
const VISION_BADGE: Record<
  'true' | 'false' | 'unknown',
  { label: string; chip: string; dot: string }
> = {
  true: {
    label: '已开启视觉增强',
    chip: 'bg-success/15 text-success',
    dot: 'bg-success',
  },
  false: {
    label: '纯文本模式',
    chip: 'bg-surface-sunken text-text-secondary',
    dot: 'bg-text-muted',
  },
  unknown: {
    label: '识图能力待确认',
    chip: 'bg-surface-sunken text-text-secondary',
    dot: 'bg-text-muted',
  },
};

/** The gentle explanation under a "纯文本模式" badge. */
const VISION_TEXT_ONLY_NOTE =
  '常规网页操作可正常使用；遇到纯图标或复杂视觉页面时，换用多模态模型准确率更高，或可在实时画面中一键接管。';

/** The gentle explanation under a "待确认" badge. */
const VISION_UNKNOWN_NOTE = '尚未确认，不影响保存与运行；运行时遇到图片会按需再试。';

const APPEARANCE_OPTIONS: Array<{ value: ThemePreference; label: string }> = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
];

export function SettingsDialog(props: SettingsDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  // Escape closes the settings surface only while it owns the key. A Live View modal opened
  // from the 网站会话 tab pushes its own scope on top, so one Escape closes just that modal and
  // runs its release instead of tearing down the whole dialog underneath it. The standalone
  // dialog owns this scope; the embedded form leaves it to the settings centre, which wraps
  // it and keeps the same mount-only pattern.
  //
  // The effect must run exactly once, on mount. Its dependency list is deliberately empty and
  // the callback lives in a ref: the parent re-renders every five seconds (the runs poll) with a
  // fresh inline `onClose`, and a `[onClose]` dependency made this effect pop-then-push
  // `settings-dialog` back to the TOP of the scope stack — so five seconds after the Live View
  // opened, one Escape closed the whole settings dialog.
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;
  useEffect(() => {
    if (props.embedded === true) return;
    const release = pushEscapeScope(SETTINGS_ESCAPE_SCOPE);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(SETTINGS_ESCAPE_SCOPE)) return;
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, []);

  const [drafts, setDrafts] = useState<Record<ProviderRole, SettingsDraft>>(() => ({
    agent: draftFrom(props.settings.agent),
    fast_text: draftFrom(props.settings.fastText),
    image: draftFrom(props.settings.image),
  }));
  const [advancedOpen, setAdvancedOpen] = useState<Record<ProviderRole, boolean>>({
    agent: false,
    fast_text: false,
    image: false,
  });
  const [tab, setTab] = useState<'models' | 'accounts'>(props.initialTab ?? 'models');
  // The testState entry that was already on screen when the draft was last edited. While
  // that same entry is still the latest one, its verdict belongs to the old configuration
  // and must not be shown for the edited draft (capability reverts to pending).
  const [staleTest, setStaleTest] = useState<Partial<Record<ProviderRole, unknown>>>({});

  // The dialog can already be open when a caller asks for a specific tab (the operator clicks
  // 「+ 新建网站会话」 on a step card), so the request has to be honoured after mount too.
  useEffect(() => {
    if (props.initialTab !== undefined) setTab(props.initialTab);
  }, [props.initialTab]);

  const MODEL_FIELDS: ReadonlyArray<keyof SettingsDraft> = [
    'defaultModel',
    'baseUrl',
    'protocol',
    'apiKey',
  ];

  const patch = (role: ProviderRole, next: Partial<SettingsDraft>) => {
    setDrafts((current) => ({ ...current, [role]: { ...current[role], ...next } }));
    if (MODEL_FIELDS.some((field) => field in next)) {
      setStaleTest((current) => ({ ...current, [role]: props.testState[role] }));
    }
  };

  const copyFromAgent = (role: ProviderRole) => {
    const agent = drafts.agent;
    patch(role, {
      protocol: agent.protocol,
      baseUrl: agent.baseUrl,
      apiKey: agent.apiKey,
      advancedParams: agent.advancedParams,
      inheritAgent: false,
    });
  };

  const views: Record<ProviderRole, ProviderSettingsView> = {
    agent: props.settings.agent,
    fast_text: props.settings.fastText,
    image: props.settings.image,
  };

  const modelsContent = (
    <>
      {(['agent', 'fast_text', 'image'] as const).map((role) => {
        const copy = ROLE_COPY[role];
        const draft = drafts[role];
        const view = views[role];
        const test = props.testState[role];
        const inherited = role !== 'agent' && draft.inheritAgent;
        // Only the agent role is probed; the optional roles always show `unknown`. The
        // freshest signal (a just-run test) wins over the saved verdict, unless the draft
        // was edited after that signal and no newer test has arrived since. A dirty draft
        // describes a different model than the saved view, so it starts back at pending.
        const draftDirty =
          draft.protocol !== view.protocol ||
          draft.baseUrl !== view.baseUrl ||
          draft.defaultModel !== view.defaultModel ||
          draft.apiKey !== '';
        const testIsStale = draftDirty && staleTest[role] === test;
        const vision =
          role === 'agent'
            ? draftDirty
              ? testIsStale
                ? 'unknown'
                : (test?.supportsVision ?? 'unknown')
              : (test?.supportsVision ?? view.supportsVision ?? 'unknown')
            : undefined;

        return (
          <section
            key={role}
            className="flex flex-col gap-space-xs rounded-xl border border-border bg-surface-raised p-space-md"
          >
            <div className="flex flex-wrap items-center justify-between gap-space-sm">
              <div className="flex flex-wrap items-center gap-1.5">
                <Icon name={copy.icon} size={16} className="text-accent" />
                <h2 className="font-title-md text-title-md text-text-primary">{copy.title}</h2>
                {copy.optional ? (
                  <span className="rounded border border-border bg-surface-sunken px-1.5 font-label-sm text-label-sm text-text-secondary">
                    可选
                  </span>
                ) : null}
                {copy.hint === undefined ? null : (
                  <span className="font-body-sm text-body-sm text-text-secondary">{copy.hint}</span>
                )}
              </div>
              {/* The 11px 生效来源 badge is AA-pinned on accent-ink (theme-contrast.test.ts).
                  text-accent measured 3.99:1 on the dark accent-soft ground; accent-ink is
                  5.18:1 light / 8.15:1 dark. */}
              <span className="inline-flex h-5 items-center gap-1.5 rounded-lg border border-accent-soft bg-accent-soft/50 px-2 font-mono-sm text-mono-sm text-accent-ink">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    view.source === 'ui' ? 'bg-accent' : 'bg-text-muted'
                  }`}
                />
                生效来源：{view.source === 'ui' ? '界面填写' : '环境变量'}
              </span>
            </div>

            {vision === undefined ? null : (
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className={`inline-flex h-5 items-center gap-1.5 rounded-lg px-2 font-mono-sm text-mono-sm ${VISION_BADGE[vision].chip}`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${VISION_BADGE[vision].dot}`} />
                  {VISION_BADGE[vision].label}
                </span>
                {vision === 'false' ? (
                  <span className="font-body-sm text-body-sm text-text-secondary">
                    {VISION_TEXT_ONLY_NOTE}
                  </span>
                ) : vision === 'unknown' ? (
                  <span className="font-body-sm text-body-sm text-text-secondary">
                    {VISION_UNKNOWN_NOTE}
                  </span>
                ) : null}
              </div>
            )}

            {role !== 'agent' ? (
              <div className="flex flex-wrap items-center gap-space-sm">
                <label className="inline-flex cursor-pointer items-center gap-1 font-body-sm text-body-sm text-text-secondary select-none">
                  <input
                    type="checkbox"
                    checked={draft.inheritAgent}
                    onChange={(event) => patch(role, { inheritAgent: event.target.checked })}
                  />
                  <span>沿用 Agent 参数（仅指定模型）</span>
                </label>
                <button
                  type="button"
                  onClick={() => copyFromAgent(role)}
                  className="h-6 rounded-lg border border-border bg-surface-sunken px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface"
                >
                  从 Agent 复制参数
                </button>
              </div>
            ) : null}

            <div className="grid grid-cols-2 gap-x-space-md gap-y-space-xs">
              <div className="flex flex-col gap-0.5">
                <label className="font-label-sm text-label-sm text-text-primary">接口协议</label>
                <select
                  className={FIELD_CLASS}
                  value={draft.protocol}
                  onChange={(event) =>
                    patch(role, { protocol: event.target.value as ProviderProtocol })
                  }
                >
                  {PROTOCOL_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex flex-col gap-0.5">
                <label className="font-label-sm text-label-sm text-text-primary">{copy.modelLabel}</label>
                <input
                  type="text"
                  className={`${FIELD_CLASS} font-mono-sm`}
                  value={draft.defaultModel}
                  placeholder={copy.optional ? '选填，如 gpt-4.1-mini' : '如 gpt-4.1'}
                  onChange={(event) => patch(role, { defaultModel: event.target.value })}
                />
              </div>
              <div className="flex flex-col gap-0.5">
                <label className="font-label-sm text-label-sm text-text-primary">{copy.urlLabel}</label>
                <input
                  type="text"
                  className={`${FIELD_CLASS} font-mono-sm`}
                  value={inherited ? '' : draft.baseUrl}
                  disabled={inherited}
                  placeholder={inherited ? '沿用 Agent 的 Base URL' : 'https://api.openai.com/v1'}
                  onChange={(event) => patch(role, { baseUrl: event.target.value })}
                />
              </div>
              <div className="flex flex-col gap-0.5">
                <div className="flex items-center justify-between gap-1">
                  <label className="font-label-sm text-label-sm text-text-primary">{copy.keyLabel}</label>
                  {view.hasApiKey ? (
                    <span className="rounded bg-success/15 px-1.5 font-label-sm text-[10px] text-success">
                      已加密保存（留空保留原密钥）
                    </span>
                  ) : null}
                </div>
                <input
                  type="password"
                  className={`${FIELD_CLASS} font-mono-sm`}
                  value={draft.apiKey}
                  disabled={inherited}
                  placeholder={
                    inherited
                      ? '沿用 Agent 的 Key'
                      : view.hasApiKey
                        ? '••••••••••••••••'
                        : '粘贴你的 API Key'
                  }
                  onChange={(event) => patch(role, { apiKey: event.target.value })}
                />
              </div>
            </div>

            <button
              type="button"
              onClick={() => setAdvancedOpen((current) => ({ ...current, [role]: !current[role] }))}
              className="flex w-full items-center justify-between rounded-lg border border-border/60 bg-surface-sunken/50 px-space-sm py-1 text-left font-body-sm text-body-sm text-text-secondary transition-colors hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none"
            >
              <span>
                高级参数（温度：
                {draft.advancedParams.temperature === undefined ? '留空不传' : draft.advancedParams.temperature}
                {' · '}最大令牌数：
                {draft.advancedParams.maxTokens === undefined ? '留空不传' : draft.advancedParams.maxTokens}
                {' · '}推理强度：{draft.advancedParams.reasoningEffort ?? '模型默认'}）
              </span>
              <span className="text-text-muted">{advancedOpen[role] ? '▾' : '▸'}</span>
            </button>

            {advancedOpen[role] ? (
              <div className="grid grid-cols-3 gap-x-space-md gap-y-space-xs">
                <div className="flex flex-col gap-0.5">
                  <label className="font-label-sm text-label-sm text-text-primary">温度</label>
                  <input
                    type="number"
                    step="0.1"
                    className={`${FIELD_CLASS} font-mono-sm`}
                    placeholder="留空不传"
                    value={draft.advancedParams.temperature ?? ''}
                    onChange={(event) =>
                      patch(role, {
                        advancedParams: {
                          ...draft.advancedParams,
                          temperature:
                            event.target.value === '' ? undefined : Number(event.target.value),
                        },
                      })
                    }
                  />
                </div>
                <div className="flex flex-col gap-0.5">
                  <label className="font-label-sm text-label-sm text-text-primary">最大令牌数</label>
                  <input
                    type="number"
                    className={`${FIELD_CLASS} font-mono-sm`}
                    placeholder="留空不传"
                    value={draft.advancedParams.maxTokens ?? ''}
                    onChange={(event) =>
                      patch(role, {
                        advancedParams: {
                          ...draft.advancedParams,
                          maxTokens:
                            event.target.value === '' ? undefined : Number(event.target.value),
                        },
                      })
                    }
                  />
                </div>
                <div className="flex flex-col gap-0.5">
                  <label className="font-label-sm text-label-sm text-text-primary">推理强度</label>
                  <select
                    className={FIELD_CLASS}
                    value={draft.advancedParams.reasoningEffort ?? ''}
                    onChange={(event) =>
                      patch(role, {
                        advancedParams: {
                          ...draft.advancedParams,
                          reasoningEffort:
                            event.target.value === '' ? undefined : event.target.value,
                        },
                      })
                    }
                  >
                    <option value="">模型默认</option>
                    <option value="low">低</option>
                    <option value="medium">中</option>
                    <option value="high">高</option>
                  </select>
                </div>
              </div>
            ) : null}

            <div className="flex items-center justify-between gap-space-md border-t border-border/60 pt-1">
              <button
                type="button"
                onClick={() => props.onTest(role, draft)}
                disabled={test?.busy === true}
                className="inline-flex h-6 items-center gap-1 rounded-lg border border-border bg-surface-raised px-space-sm font-label-sm text-label-sm text-text-primary transition-colors hover:bg-surface-sunken focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:opacity-40"
              >
                <Icon name="network_check" size={14} className="text-accent" />
                <span>{test?.busy === true ? '测试中…' : '测试连通'}</span>
              </button>
              <div className="flex items-center gap-1.5">
                {test?.message === undefined ? null : (
                  <span
                    className={`inline-flex h-5 items-center gap-1.5 rounded-lg px-2 font-mono-sm text-mono-sm ${
                      test.ok === true
                        ? 'bg-success/15 text-success'
                        : 'bg-danger-soft/50 text-danger'
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        test.ok === true ? 'bg-success' : 'bg-danger'
                      }`}
                    />
                    {test.message}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => props.onSave(role, draft)}
                  disabled={props.busy}
                  className="h-6 rounded-lg bg-accent-solid px-2.5 font-label-sm text-label-sm text-white hover:bg-accent-solid-hover disabled:opacity-40"
                >
                  保存此项
                </button>
              </div>
            </div>
          </section>
        );
      })}

      {/* The appearance group. Kept as a section of the same shape as the credential cards
          rather than introducing a new one. */}
      <section className="flex flex-col gap-space-xs rounded-xl border border-border bg-surface-raised p-space-md">
        <div className="flex items-center gap-1.5">
          <Icon name="light_mode" size={16} className="text-accent" />
          <h2 className="font-title-md text-title-md text-text-primary">外观</h2>
        </div>
        <div className="grid grid-cols-3 rounded-lg border border-border bg-surface-sunken p-0.5">
          {APPEARANCE_OPTIONS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              onClick={() => props.onThemeChange(value)}
              className={
                props.theme === value
                  ? 'h-7 rounded-md bg-surface font-label-md text-label-md text-accent shadow-sm focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none'
                  : 'h-7 rounded-md font-label-md text-label-md text-text-secondary hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none'
              }
            >
              {label}
            </button>
          ))}
        </div>
      </section>

      {props.error === null ? null : (
        <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger">
          {props.error}
        </p>
      )}
    </>
  );

  // Embedded mode: the settings centre supplies the shell, so drop the dialog chrome and
  // append a save-all row (the standalone footer owns that button when not embedded).
  if (props.embedded === true) {
    return (
      <div className="flex flex-col gap-space-md">
        {modelsContent}
        <div className="flex flex-wrap items-center justify-between gap-space-md border-t border-border pt-space-sm">
          <span className="font-body-sm text-body-sm text-text-secondary">
            {props.firstRun ? '还没有可用的 Agent 模型凭据' : '保存后立即生效，无需重启'}
          </span>
          <button
            type="button"
            onClick={() => props.onSaveAll(drafts)}
            disabled={props.busy}
            className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-40"
          >
            {props.firstRun ? '保存并开始使用' : '全部保存'}
          </button>
        </div>
      </div>
    );
  }

  // The title and subtitle follow the active tab: the accounts tab must not sit under a
  // 「模型与生图凭据设置」 heading that describes a different job.
  const headerCopy =
    tab === 'accounts'
      ? {
          title: '网站会话',
          subtitle: '自动记住已登录的网站，工作流按网站自动复用登录态；登录态仅加密保存在服务端。',
        }
      : {
          title: '模型与生图凭据设置',
          subtitle:
            '首次使用只需配置 Agent 模型即可开始；快速文本模型与生图渠道均为可选，默认留空不影响下一步。',
        };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-text-primary/20 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        className="flex w-full max-w-[680px] flex-col overflow-hidden rounded-xl border border-border bg-surface modal-shadow"
      >
        <header className="flex items-start justify-between gap-space-md border-b border-border px-space-xl py-space-lg">
          <div className="flex flex-col gap-1">
            <h1 id="settings-title" className="font-headline-md text-headline-md text-text-primary">
              {headerCopy.title}
            </h1>
            <p className="font-body-sm text-body-sm text-text-secondary">{headerCopy.subtitle}</p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={props.onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
          >
            <Icon name="close" size={18} />
          </button>
        </header>

        <div className="flex max-h-[calc(100vh-180px)] flex-col gap-space-sm overflow-y-auto px-space-xl py-space-lg">
          <div className="mb-space-sm grid grid-cols-2 rounded-lg border border-border bg-surface-sunken p-0.5">
            {(
              [
                ['models', '模型与生图凭据'],
                ['accounts', '网站会话'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => setTab(value)}
                className={
                  tab === value
                    ? 'h-7 rounded-md bg-surface font-label-md text-label-md text-accent shadow-sm'
                    : 'h-7 rounded-md font-label-md text-label-md text-text-secondary hover:text-text-primary'
                }
              >
                {label}
              </button>
            ))}
          </div>

          {tab === 'accounts' ? (
            <BrowserProfilesTab
              profiles={props.browserProfiles}
              onReload={props.onReloadBrowserProfiles}
              {...(props.focusProfileKey === undefined
                ? {}
                : { focusProfileKey: props.focusProfileKey })}
            />
          ) : (
            modelsContent
          )}
        </div>

        <footer className="flex items-center justify-between border-t border-border bg-surface-sunken/40 px-space-xl py-space-md">
          <span className="font-body-sm text-body-sm text-text-secondary">
            {tab === 'accounts'
              ? '网站会话登录态加密保存在服务端，前端不接触登录凭据'
              : props.firstRun
                ? '还没有可用的 Agent 模型凭据'
                : '保存后立即生效，无需重启'}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={props.onClose}
              className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
            >
              {tab === 'accounts' ? '关闭' : '取消'}
            </button>
            {tab === 'models' ? (
              <button
                type="button"
                onClick={() => props.onSaveAll(drafts)}
                disabled={props.busy}
                className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-40"
              >
                {props.firstRun ? '保存并开始使用' : '保存'}
              </button>
            ) : null}
          </div>
        </footer>
      </div>
    </div>
  );
}
