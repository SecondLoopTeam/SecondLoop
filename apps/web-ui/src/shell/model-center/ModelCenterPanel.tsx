import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CreateModelRequest,
  ModelCapabilities,
  ModelDefaultsView,
  ModelKind,
  ModelView,
  ProviderView,
} from '@secondloop/core';
import type { ThemePreference } from '../../theme.js';
import { ConfirmDialog } from '../ConfirmDialog.js';
import {
  createModel,
  createProvider,
  deleteModel,
  deleteProvider,
  describeModelError,
  getModelDefaults,
  listModels,
  listProviders,
  probe,
  saveModelDefaults,
  updateModel,
  updateProvider,
} from './api.js';
import { ModelDrawer } from './ModelDrawer.js';
import { ModelLibrary } from './ModelLibrary.js';
import { ProbeImportModal, type ImportSelection, type ProbeModelOption } from './ProbeImportModal.js';
import { ProviderFormModal, type ProviderDraft } from './ProviderFormModal.js';
import { ProvidersSection, type ProviderTestState } from './ProvidersSection.js';
import { SystemDefaultsSection } from './SystemDefaultsSection.js';
import type { ModelTestState } from './ModelLibrary.js';

export interface ModelCenterPanelProps {
  theme: ThemePreference;
  onThemeChange(preference: ThemePreference): void;
}

type ProviderFormState = { mode: 'create' } | { mode: 'edit'; provider: ProviderView };
type DrawerState =
  | { mode: 'create'; kind: ModelKind }
  | { mode: 'edit'; kind: ModelKind; model: ModelView };
type ConfirmState =
  | { kind: 'provider'; id: string; name: string }
  | { kind: 'model'; id: string; name: string };
interface ProbeImportState {
  provider: ProviderView;
  models: ProbeModelOption[];
  error: string | null;
}

const APPEARANCE: Array<{ value: ThemePreference; label: string }> = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
];

/**
 * 设置中心 · 模型与外观 (Issue #62, Ticket 1-B).
 *
 * The panel owns the whole provider/model catalogue: it loads providers, models and the
 * workspace defaults from the fixed T1-C routes, drives every create/edit/delete/probe, and
 * keeps the list fresh after each save by re-reading only the affected collection. The
 * appearance segmented control lives in its header so theme switching stays where the design
 * puts it — the panel is otherwise a self-contained data surface.
 */
export function ModelCenterPanel(props: ModelCenterPanelProps) {
  const [providers, setProviders] = useState<ProviderView[]>([]);
  const [writable, setWritable] = useState(true);
  const [models, setModels] = useState<ModelView[]>([]);
  const [defaults, setDefaults] = useState<ModelDefaultsView>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [defaultsSaving, setDefaultsSaving] = useState(false);
  const [defaultsError, setDefaultsError] = useState<string | null>(null);

  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const [providerForm, setProviderForm] = useState<ProviderFormState | null>(null);
  const [providerBusy, setProviderBusy] = useState(false);
  const [providerError, setProviderError] = useState<string | null>(null);

  const [probeImport, setProbeImport] = useState<ProbeImportState | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const [drawer, setDrawer] = useState<DrawerState | null>(null);
  const [drawerBusy, setDrawerBusy] = useState(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);

  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const [providerTest, setProviderTest] = useState<Record<string, ProviderTestState>>({});
  const [modelTest, setModelTest] = useState<Record<string, ModelTestState>>({});

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current !== undefined) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => {
      if (mountedRef.current) setToast(null);
    }, 2600);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [providersRes, modelsRes, defaultsRes] = await Promise.all([
        listProviders(),
        listModels(),
        getModelDefaults(),
      ]);
      if (!mountedRef.current) return;
      setProviders(providersRes.providers);
      setWritable(providersRes.writable);
      setModels(modelsRes.models);
      setDefaults(defaultsRes.defaults);
      setLoadError(null);
    } catch (error) {
      if (!mountedRef.current) return;
      setLoadError(describeModelError(error));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const refreshProviders = useCallback(async () => {
    const res = await listProviders();
    if (!mountedRef.current) return;
    setProviders(res.providers);
    setWritable(res.writable);
  }, []);

  const refreshModels = useCallback(async () => {
    const res = await listModels();
    if (!mountedRef.current) return;
    setModels(res.models);
  }, []);

  const refreshDefaults = useCallback(async () => {
    const res = await getModelDefaults();
    if (!mountedRef.current) return;
    setDefaults(res.defaults);
  }, []);

  /* ----- providers ----- */

  const submitProvider = async (draft: ProviderDraft) => {
    if (providerForm === null) return;
    setProviderBusy(true);
    setProviderError(null);
    try {
      const key = draft.apiKey.trim() === '' ? {} : { apiKey: draft.apiKey };
      if (providerForm.mode === 'create') {
        await createProvider({
          name: draft.name,
          protocol: draft.protocol,
          baseUrl: draft.baseUrl,
          enabled: draft.enabled,
          ...key,
        });
        showToast('渠道已添加');
      } else {
        await updateProvider(providerForm.provider.id, {
          name: draft.name,
          protocol: draft.protocol,
          baseUrl: draft.baseUrl,
          enabled: draft.enabled,
          ...key,
        });
        showToast('渠道已更新');
      }
      await Promise.all([refreshProviders(), refreshModels()]);
      if (mountedRef.current) setProviderForm(null);
    } catch (error) {
      if (mountedRef.current) setProviderError(describeModelError(error));
    } finally {
      if (mountedRef.current) setProviderBusy(false);
    }
  };

  const toggleProvider = async (provider: ProviderView, enabled: boolean) => {
    try {
      await updateProvider(provider.id, { enabled });
      await refreshProviders();
    } catch (error) {
      showToast(describeModelError(error));
    }
  };

  const testProvider = async (provider: ProviderView) => {
    setProviderTest((current) => ({ ...current, [provider.id]: { busy: true } }));
    try {
      const result = await probe({ scope: 'provider', providerId: provider.id });
      if (mountedRef.current) {
        setProviderTest((current) => ({
          ...current,
          [provider.id]: { busy: false, ok: result.ok, message: result.message },
        }));
      }
    } catch (error) {
      if (mountedRef.current) {
        setProviderTest((current) => ({
          ...current,
          [provider.id]: { busy: false, ok: false, message: describeModelError(error) },
        }));
      }
    }
  };

  const openPull = async (provider: ProviderView) => {
    setImportError(null);
    try {
      const result = await probe({ scope: 'provider', providerId: provider.id });
      if (!mountedRef.current) return;
      setProbeImport({
        provider,
        models: result.models ?? [],
        error: result.ok ? null : result.message,
      });
    } catch (error) {
      if (mountedRef.current) {
        setProbeImport({ provider, models: [], error: describeModelError(error) });
      }
    }
  };

  const retryPull = async () => {
    if (probeImport === null) return;
    await openPull(probeImport.provider);
  };

  const importModels = async (selection: ImportSelection[]) => {
    if (probeImport === null) return;
    setImportBusy(true);
    setImportError(null);
    try {
      for (const item of selection) {
        const capabilities: ModelCapabilities =
          item.kind === 'image'
            ? {
                vision: 'unknown',
                toolCall: false,
                reasoning: { supported: false, tiers: [] },
                ...(item.inputTokenLimit === undefined ? {} : { contextWindow: item.inputTokenLimit }),
                ...(item.outputTokenLimit === undefined ? {} : { maxOutput: item.outputTokenLimit }),
                inputModalities: ['text'],
                outputModalities: ['image'],
              }
            : {
                vision: 'unknown',
                toolCall: true,
                reasoning: { supported: true, tiers: ['off', 'low', 'medium', 'high'] },
                ...(item.inputTokenLimit === undefined ? {} : { contextWindow: item.inputTokenLimit }),
                ...(item.outputTokenLimit === undefined ? {} : { maxOutput: item.outputTokenLimit }),
                inputModalities: ['text'],
                outputModalities: ['text'],
              };
        await createModel({
          providerId: probeImport.provider.id,
          modelKey: item.modelKey,
          displayName: item.displayName,
          kind: item.kind,
          protocolOverride: null,
          capabilities,
          visionState: 'unknown',
          enabled: true,
        });
      }
      await Promise.all([refreshModels(), refreshProviders()]);
      if (!mountedRef.current) return;
      setProbeImport(null);
      showToast(`已导入 ${selection.length} 个模型`);
    } catch (error) {
      if (mountedRef.current) setImportError(describeModelError(error));
    } finally {
      if (mountedRef.current) setImportBusy(false);
    }
  };

  /* ----- models ----- */

  const submitModel = async (body: CreateModelRequest) => {
    if (drawer === null) return;
    setDrawerBusy(true);
    setDrawerError(null);
    try {
      if (drawer.mode === 'create') {
        await createModel(body);
        showToast('模型已添加');
      } else {
        await updateModel(drawer.model.id, body);
        showToast('模型已更新');
      }
      await Promise.all([refreshModels(), refreshProviders()]);
      if (mountedRef.current) setDrawer(null);
    } catch (error) {
      if (mountedRef.current) setDrawerError(describeModelError(error));
    } finally {
      if (mountedRef.current) setDrawerBusy(false);
    }
  };

  const toggleModel = async (model: ModelView, enabled: boolean) => {
    try {
      await updateModel(model.id, { enabled });
      await refreshModels();
    } catch (error) {
      showToast(describeModelError(error));
    }
  };

  const testModel = async (model: ModelView) => {
    setModelTest((current) => ({ ...current, [model.id]: { busy: true } }));
    try {
      const result = await probe({ scope: 'model', providerId: model.providerId, modelId: model.id });
      if (mountedRef.current) {
        setModelTest((current) => ({
          ...current,
          [model.id]: { busy: false, ok: result.ok, message: result.message },
        }));
      }
    } catch (error) {
      if (mountedRef.current) {
        setModelTest((current) => ({
          ...current,
          [model.id]: { busy: false, ok: false, message: describeModelError(error) },
        }));
      }
    }
  };

  /* ----- defaults ----- */

  const saveDefaults = async (next: ModelDefaultsView) => {
    setDefaultsSaving(true);
    setDefaultsError(null);
    try {
      const result = await saveModelDefaults(next);
      if (!mountedRef.current) return;
      setDefaults(result.defaults);
      showToast('默认模型已保存');
    } catch (error) {
      if (mountedRef.current) setDefaultsError(describeModelError(error));
    } finally {
      if (mountedRef.current) setDefaultsSaving(false);
    }
  };

  /* ----- delete ----- */

  const runDelete = async () => {
    if (confirm === null) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      if (confirm.kind === 'provider') {
        await deleteProvider(confirm.id);
        showToast('渠道已删除');
      } else {
        await deleteModel(confirm.id);
        showToast('模型已删除');
      }
      await Promise.all([refreshProviders(), refreshModels(), refreshDefaults()]);
      if (!mountedRef.current) return;
      setConfirm(null);
      setDrawer(null);
    } catch (error) {
      if (mountedRef.current) setConfirmError(describeModelError(error));
    } finally {
      if (mountedRef.current) setConfirmBusy(false);
    }
  };

  if (loading) {
    return <p className="font-body-sm text-body-sm text-text-secondary">正在加载模型配置…</p>;
  }

  if (loadError !== null) {
    return (
      <div className="flex flex-col gap-2 rounded-xl border border-border bg-surface-raised p-4">
        <p role="alert" aria-live="assertive" className="font-body-sm text-body-sm text-danger">
          {loadError}
        </p>
        <button
          type="button"
          onClick={() => void load()}
          className="h-8 w-fit rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
        >
          重试
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-7">
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-headline-lg text-headline-lg text-text-primary">模型与外观</h2>
        <div
          role="group"
          aria-label="外观主题切换"
          className="inline-flex items-center rounded-lg border border-border bg-surface-sunken p-0.5"
        >
          {APPEARANCE.map((option) => {
            const active = props.theme === option.value;
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                onClick={() => props.onThemeChange(option.value)}
                className={
                  active
                    ? 'h-7 rounded-[3px] bg-surface px-3 font-label-md text-label-md font-semibold text-accent shadow-sm'
                    : 'h-7 rounded-[3px] px-3 font-label-md text-label-md text-text-secondary hover:text-text-primary'
                }
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>

      <SystemDefaultsSection
        models={models}
        defaults={defaults}
        saving={defaultsSaving}
        error={defaultsError}
        writable={writable}
        onSave={(next) => void saveDefaults(next)}
      />

      <ProvidersSection
        providers={providers}
        writable={writable}
        testState={providerTest}
        onAdd={() => {
          setProviderError(null);
          setProviderForm({ mode: 'create' });
        }}
        onEdit={(provider) => {
          setProviderError(null);
          setProviderForm({ mode: 'edit', provider });
        }}
        onToggle={(provider, enabled) => void toggleProvider(provider, enabled)}
        onDelete={(provider) => {
          setConfirmError(null);
          setConfirm({ kind: 'provider', id: provider.id, name: provider.name });
        }}
        onTest={(provider) => void testProvider(provider)}
        onPull={(provider) => void openPull(provider)}
      />

      <ModelLibrary
        models={models}
        providers={providers}
        writable={writable}
        testState={modelTest}
        onAdd={(kind) => {
          setDrawerError(null);
          setDrawer({ mode: 'create', kind });
        }}
        onEdit={(model) => {
          setDrawerError(null);
          setDrawer({ mode: 'edit', kind: model.kind, model });
        }}
        onToggle={(model, enabled) => void toggleModel(model, enabled)}
        onDelete={(model) => {
          setConfirmError(null);
          setConfirm({ kind: 'model', id: model.id, name: model.displayName });
        }}
        onTest={(model) => void testModel(model)}
        onPull={() => {
          const provider = providers.find((entry) => entry.enabled) ?? providers[0];
          if (provider === undefined) {
            showToast('请先添加供应商渠道');
            return;
          }
          void openPull(provider);
        }}
      />

      {providerForm !== null ? (
        <ProviderFormModal
          mode={providerForm.mode}
          {...(providerForm.mode === 'edit' ? { provider: providerForm.provider } : {})}
          busy={providerBusy}
          error={providerError}
          onSubmit={(draft) => void submitProvider(draft)}
          onClose={() => setProviderForm(null)}
        />
      ) : null}

      {probeImport !== null ? (
        <ProbeImportModal
          provider={probeImport.provider}
          models={probeImport.models}
          busy={importBusy}
          error={importError ?? probeImport.error}
          onImport={(selection) => void importModels(selection)}
          onRetry={() => void retryPull()}
          onClose={() => setProbeImport(null)}
        />
      ) : null}

      {drawer !== null ? (
        <ModelDrawer
          mode={drawer.mode}
          kind={drawer.kind}
          {...(drawer.mode === 'edit' ? { model: drawer.model } : {})}
          providers={providers}
          allModels={models}
          busy={drawerBusy}
          error={drawerError}
          onSubmit={(body) => void submitModel(body)}
          {...(drawer.mode === 'edit'
            ? {
                onDelete: () => {
                  setConfirmError(null);
                  setConfirm({ kind: 'model', id: drawer.model.id, name: drawer.model.displayName });
                },
              }
            : {})}
          onClose={() => setDrawer(null)}
        />
      ) : null}

      {confirm !== null ? (
        <ConfirmDialog
          title={confirm.kind === 'provider' ? '删除供应商渠道' : '删除模型'}
          message={
            confirm.kind === 'provider'
              ? `确定删除渠道「${confirm.name}」？该渠道下仍有模型时无法删除，请先删除或迁移模型。`
              : `确定删除模型「${confirm.name}」？`
          }
          confirmLabel="删除"
          tone="danger"
          busy={confirmBusy}
          error={confirmError}
          onConfirm={() => void runDelete()}
          onCancel={() => setConfirm(null)}
        />
      ) : null}

      {toast !== null ? (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed bottom-6 left-1/2 z-[80] -translate-x-1/2 rounded-lg bg-text-primary px-4 py-2 font-body-sm text-body-sm text-surface shadow-lg"
        >
          {toast}
        </div>
      ) : null}
    </div>
  );
}
