import { useEffect, useRef } from 'react';
import type { BrowserProfileSummary, ProviderRole, SettingsResponse } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import type { ThemePreference } from '../theme.js';
import { AntiBotSettings } from './AntiBotSettings.js';
import { BrowserProfilesTab } from './BrowserProfilesTab.js';
import { EnvVariablesTab } from './EnvVariablesTab.js';
import { SettingsDialog, type SettingsDraft } from './SettingsDialog.js';
import { StorageSettings } from './StorageSettings.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';
import { SETTINGS_ESCAPE_SCOPE, isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';

export type SettingsSection = 'env' | 'accounts' | 'proxy' | 'models' | 'storage';

export interface SettingsCenterProps {
  section: SettingsSection;
  onSectionChange(section: SettingsSection): void;
  onClose(): void;
  settings: SettingsResponse | null;
  theme: ThemePreference;
  onThemeChange(preference: ThemePreference): void;
  onSave(role: ProviderRole, draft: SettingsDraft): void;
  onSaveAll(drafts: Record<ProviderRole, SettingsDraft>): void;
  onTest(role: ProviderRole, draft: SettingsDraft): void;
  testState: Partial<
    Record<
      ProviderRole,
      { busy: boolean; ok?: boolean; message?: string; supportsVision?: 'true' | 'false' | 'unknown' }
    >
  >;
  firstRun: boolean;
  busy: boolean;
  error: string | null;
  browserProfiles: BrowserProfileSummary[];
  onReloadBrowserProfiles(): void | Promise<void>;
  focusProfileKey?: string;
}

/**
 * A globe glyph for the 网站账号 section.
 *
 * The icon set is shared with the canvas and has no `language`/`public` symbol, so the one
 * glyph the settings nav needs is inlined here rather than widening that set.
 */
function GlobeIcon({ size = 18, className }: { size?: number; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox="0 -960 960 960"
      fill="currentColor"
      className={className}
      style={{ flexShrink: 0, display: 'inline-block', verticalAlign: 'middle' }}
    >
      <path d="M480-80q-82 0-155-31.5t-127.5-86Q143-252 111.5-325T80-480q0-83 31.5-155.5t86-127Q252-817 325-848.5T480-880q83 0 155.5 31.5t127 86q54.5 54.5 86 127T880-480q0 82-31.5 155t-86 127.5q-54.5 54.5-127 86T480-80Zm0-82q26-36 45-75t31-83H404q12 44 31 83t45 75Zm-104-16q-18-33-31.5-68.5T322-320H204q29 50 72.5 87t99.5 55Zm208 0q56-18 99.5-55t72.5-87H638q-9 38-22.5 73.5T584-178ZM170-400h136q-3-20-4.5-39.5T300-480q0-21 1.5-40.5T306-560H170q-5 20-7.5 39.5T160-480q0 21 2.5 40.5T170-400Zm216 0h188q3-20 4.5-39.5T580-480q0-21-1.5-40.5T574-560H406q-3 20-4.5 39.5T400-480q0 21 1.5 40.5T406-400Zm252 0h136q5-20 7.5-39.5T804-480q0-21-2.5-40.5T794-560H658q3 20 4.5 39.5T664-480q0 21-1.5 40.5T658-400ZM204-640h118q9-38 22.5-73.5T376-782q-56 18-99.5 55T204-640Zm252 0h48q-12-44-31-83t-45-75q-26 36-45 75t-31 83Zm182 0h118q-29-50-72.5-87T584-782q18 33 31.5 68.5T638-640Z" />
    </svg>
  );
}

const SECTIONS: Array<{ id: SettingsSection; label: string }> = [
  { id: 'env', label: '环境变量' },
  { id: 'accounts', label: '网站账号' },
  { id: 'proxy', label: '网络代理与反爬' },
  { id: 'models', label: '模型与外观' },
  { id: 'storage', label: '存储与清理' },
];

/**
 * The `lan` glyph the 网络代理与反爬 section needs.
 *
 * Copied verbatim from Material Symbols Outlined `lan.svg`, the glyph the Stitch design uses for
 * this nav item; the shared icon set has no network mark.
 */
function LanIcon({ size = 18, className }: { size?: number; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox="0 -960 960 960"
      fill="currentColor"
      className={className}
      style={{ flexShrink: 0, display: 'inline-block', verticalAlign: 'middle' }}
    >
      <path d="M120-80v-270h120v-160h210v-100H330v-270h300v270H510v100h210v160h120v270H540v-270h120v-100H300v100h120v270H120Zm270-590h180v-150H390v150ZM180-140h180v-150H180v150Zm420 0h180v-150H600v150ZM480-670ZM360-290Zm240 0Z" />
    </svg>
  );
}

/** The `hard_drive` glyph the storage section needs; the shared icon set has no storage mark. */
function HardDriveIcon({ size = 18, className }: { size?: number; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox="0 -960 960 960"
      fill="currentColor"
      className={className}
      style={{ flexShrink: 0, display: 'inline-block', verticalAlign: 'middle' }}
    >
      <path d="M200-160q-33 0-56.5-23.5T120-240v-480q0-33 23.5-56.5T200-800h560q33 0 56.5 23.5T840-720v480q0 33-23.5 56.5T760-160H200Zm0-80h560v-480H200v480Zm80-80h400v-80H280v80Zm0-160h400v-80H280v80Zm0-160h400v-80H280v80Z" />
    </svg>
  );
}

function sectionIcon(id: SettingsSection) {
  if (id === 'env') return <Icon name="data_object" size={18} />;
  if (id === 'accounts') return <GlobeIcon size={18} />;
  if (id === 'proxy') return <LanIcon size={18} />;
  if (id === 'storage') return <HardDriveIcon size={18} />;
  return <Icon name="tune" size={18} />;
}

/**
 * The full-screen settings centre.
 *
 * A 48px header with the return-to-workbench affordance, a fixed 220px section rail and the
 * active section's content. It is rendered as an overlay while the workbench stays mounted
 * beneath it, so returning never tears down the canvas or its state.
 *
 * Escape belongs to the surface only while it owns the top of the modal stack: a child
 * drawer / modal / Live View pushes its own scope above this one, so a single Escape closes
 * that child first and leaves the settings centre open.
 */
export function SettingsCenter(props: SettingsCenterProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(rootRef);

  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;
  useEffect(() => {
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

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-surface text-text-primary">
      <div ref={rootRef} className="flex h-full w-full flex-col">
        {/* 顶部轻量页头 */}
        <header className="flex h-12 shrink-0 items-center justify-between border-b border-border bg-surface-raised px-space-lg">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={props.onClose}
              className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none"
            >
              <Icon name="chevron_left" size={16} />
              <span>返回工作台</span>
            </button>
            <div className="h-4 w-px bg-border" />
            <h1 className="font-headline-sm text-headline-sm text-text-primary">设置中心</h1>
          </div>
          <div className="flex items-center gap-1.5 font-body-sm text-body-sm text-text-secondary">
            <span>按</span>
            <kbd className="inline-flex h-5 items-center justify-center rounded-lg border border-border bg-surface-sunken px-1.5 font-mono-sm text-mono-sm text-text-primary">
              Esc
            </kbd>
            <span>返回工作台，画布状态自动保留</span>
          </div>
        </header>

        {/* 主体：左侧固定分组导航 + 右侧主内容区 */}
        <div className="flex min-h-0 flex-1">
          <aside className="flex w-[220px] shrink-0 flex-col gap-1 border-r border-border bg-surface-raised p-3">
            <div className="px-2.5 py-1.5 font-label-sm text-label-sm text-text-secondary">
              工作台配置
            </div>
            <nav aria-label="设置分组导航" className="flex flex-col gap-1">
              {SECTIONS.map((entry) => {
                const active = entry.id === props.section;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => props.onSectionChange(entry.id)}
                    className={
                      active
                        ? 'relative flex h-8 items-center gap-2.5 rounded-lg bg-surface-sunken px-2.5 font-label-md text-label-md font-semibold text-accent focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none'
                        : 'flex h-8 items-center gap-2.5 rounded-lg px-2.5 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none'
                    }
                  >
                    {active ? (
                      <span className="absolute bottom-1.5 left-0 top-1.5 w-0.5 rounded-r bg-accent" />
                    ) : null}
                    {sectionIcon(entry.id)}
                    <span>{entry.label}</span>
                  </button>
                );
              })}
            </nav>
          </aside>

          <main className="min-w-0 flex-1 overflow-y-auto bg-surface p-6">
            <div className="mx-auto flex w-full max-w-[880px] flex-col gap-6">
              {props.section === 'env' ? <EnvVariablesTab /> : null}
              {props.section === 'accounts' ? (
                <BrowserProfilesTab
                  profiles={props.browserProfiles}
                  onReload={props.onReloadBrowserProfiles}
                  {...(props.focusProfileKey === undefined
                    ? {}
                    : { focusProfileKey: props.focusProfileKey })}
                />
              ) : null}
              {props.section === 'proxy' ? <AntiBotSettings /> : null}
              {props.section === 'models' ? (
                props.settings === null ? (
                  <p className="font-body-sm text-body-sm text-text-secondary">正在加载模型凭据…</p>
                ) : (
                  <SettingsDialog
                    embedded
                    settings={props.settings}
                    theme={props.theme}
                    onThemeChange={props.onThemeChange}
                    onSave={props.onSave}
                    onSaveAll={props.onSaveAll}
                    onTest={props.onTest}
                    testState={props.testState}
                    onClose={props.onClose}
                    firstRun={props.firstRun}
                    busy={props.busy}
                    error={props.error}
                    browserProfiles={props.browserProfiles}
                    onReloadBrowserProfiles={props.onReloadBrowserProfiles}
                  />
                )
              ) : null}
              {props.section === 'storage' ? <StorageSettings /> : null}
            </div>
          </main>
        </div>
      </div>
    </div>
  );
}
