import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CreateModelRequest,
  ModelCapabilities,
  ModelDefaultsView,
  ModelKind,
  ProviderView,
} from '@secondloop/core';
import type { ThemePreference } from '../../theme.js';
import { ConfirmDialog } from '../ConfirmDialog.js';
import {
  ModelHttpError,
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
import {
  DeleteBlockedDialog,
  DisableGuardDialog,
  type BlockedModelEntry,
  type DeleteBlockCode,
} from './ModelGuardDialog.js';
import type { LibraryModel, ModelTestState } from './ModelLibrary.js';
import { ModelDrawer } from './ModelDrawer.js';
import { ModelLibrary } from './ModelLibrary.js';
import { ProbeImportModal, type ImportSelection, type ProbeModelOption } from './ProbeImportModal.js';
import { ProviderDrawer, type ProviderDraft } from './ProviderDrawer.js';
import {
  ProvidersSection,
  type ProviderPullState,
  type ProviderTestState,
} from './ProvidersSection.js';
import { SystemDefaultsSection } from './SystemDefaultsSection.js';

export interface ModelCenterPanelProps {
  theme: ThemePreference;
  onThemeChange(preference: ThemePreference): void;
}

type ProviderFormState = { mode: 'create' } | { mode: 'edit'; provider: ProviderView };
type DrawerState =
  | { mode: 'create'; kind: ModelKind }
  | { mode: 'edit'; kind: ModelKind; model: LibraryModel };
type ConfirmState =
  | { kind: 'provider'; id: string; name: string }
  | { kind: 'model'; id: string; name: string };

/** A pending disable confirmation, carrying the references the dialog has to show. */
type DisableTarget =
  | { kind: 'model'; model: LibraryModel }
  | { kind: 'provider'; provider: ProviderView };

/** The data one blocked-delete dialog renders (from local references or a server 409). */
interface BlockedDeleteState {
  name: string;
  code: DeleteBlockCode;
  message: string;
  workflowNames: string[];
  defaultRoles: ('llm' | 'image')[];
  models: BlockedModelEntry[];
}

const DEFAULT_ROLE_TEXT: Record<'llm' | 'image', string> = {
  llm: '主 Agent 默认模型',
  image: '默认生图模型',
};

/** The default role(s) a model kind would occupy, used when the list omitted `defaultRoles`. */
function kindDefaultRoles(kind: ModelKind): ('llm' | 'image')[] {
  if (kind === 'llm') return ['llm'];
  if (kind === 'image') return ['image'];
  return [];
}

/** The S3B disable-confirmation copy, built from the row's reference summary. */
function buildDisableView(
  target: DisableTarget,
  models: LibraryModel[],
): {
  target: 'model' | 'provider';
  name: string;
  intro: string;
  workflowNames: string[];
  referenceCount: number;
  defaultRoles: ('llm' | 'image')[];
} {
  if (target.kind === 'model') {
    const refs = target.model.references;
    const count = refs?.count ?? 0;
    const workflowNames = refs?.workflowNames ?? [];
    const defaultRoles = refs?.defaultRoles ?? [];
    const intro =
      count > 0
        ? `该模型当前正在被 ${String(count)} 个工作流使用。停用后这些工作流下次运行前需重新指定模型；也可以继续停用，稍后再恢复。`
        : defaultRoles.length > 0
          ? '该模型当前是系统默认模型。停用后相关工作流在重新指定模型前将不可用；也可以继续停用，稍后再恢复。'
          : '停用后该模型将不再出现在可选列表中，随时可以重新启用。';
    return {
      target: 'model',
      name: target.model.displayName,
      intro,
      workflowNames,
      referenceCount: count,
      defaultRoles,
    };
  }
  const owned = models.filter((model) => model.providerId === target.provider.id);
  const nameSet = new Set<string>();
  const roleSet = new Set<'llm' | 'image'>();
  for (const model of owned) {
    for (const name of model.references?.workflowNames ?? []) nameSet.add(name);
    for (const role of model.references?.defaultRoles ?? []) roleSet.add(role);
  }
  const workflowNames = [...nameSet];
  const intro =
    workflowNames.length > 0
      ? `该渠道下的模型当前正在被 ${String(workflowNames.length)} 个工作流使用。停用后这些工作流下次运行前需重新指定模型；也可以继续停用，稍后再恢复。`
      : '停用后该渠道下的模型将不可用，随时可以重新启用。';
  return {
    target: 'provider',
    name: target.provider.name,
    intro,
    workflowNames,
    referenceCount: workflowNames.length,
    defaultRoles: [...roleSet],
  };
}

/** The backend's model_is_default wording, rebuilt locally when the block is known in advance. */
function localDefaultDeleteMessage(model: LibraryModel): string {
  const refs = model.references;
  const roles = refs?.defaultRoles ?? kindDefaultRoles(model.kind);
  const roleText =
    roles.length === 0 ? '系统默认模型' : roles.map((role) => DEFAULT_ROLE_TEXT[role]).join('和');
  const base = `该模型正作为${roleText}使用，请先切换默认模型后再删除。`;
  const count = refs?.count ?? 0;
  if (count === 0) return base;
  return `${base}此外它仍被 ${String(count)} 个工作流引用（${(refs?.workflowNames ?? []).join('、')}）。`;
}

/** Turn a server 409 into the dialog state, or null when it is not a lifecycle block. */
function blockedFromError(
  error: unknown,
  target: ConfirmState,
  models: LibraryModel[],
): BlockedDeleteState | null {
  if (!(error instanceof ModelHttpError) || error.status !== 409) return null;
  const code = error.code;
  const details =
    typeof error.details === 'object' && error.details !== null
      ? (error.details as Record<string, unknown>)
      : {};
  const readNames = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
  const readRoles = (value: unknown): ('llm' | 'image')[] =>
    Array.isArray(value)
      ? value.filter((entry): entry is 'llm' | 'image' => entry === 'llm' || entry === 'image')
      : [];
  const workflowNames = readNames(details['workflowNames']);
  const defaultRoles = readRoles(details['defaultRoles']);
  if (code === 'model_referenced' || code === 'model_is_default') {
    return {
      name: target.name,
      code,
      message: error.message,
      workflowNames,
      defaultRoles,
      models: [],
    };
  }
  if (code === 'provider_has_models') {
    const modelIds = readNames(details['modelIds']);
    const referencedIds = new Set(readNames(details['referencedModelIds']));
    const entries = modelIds.map((id) => {
      const model = models.find((entry) => entry.id === id);
      return { id, name: model?.displayName ?? id, referenced: referencedIds.has(id) };
    });
    const names = new Set<string>(workflowNames);
    const roles = new Set<'llm' | 'image'>(defaultRoles);
    for (const entry of entries) {
      const model = models.find((candidate) => candidate.id === entry.id);
      for (const name of model?.references?.workflowNames ?? []) names.add(name);
      for (const role of model?.references?.defaultRoles ?? []) roles.add(role);
    }
    return {
      name: target.name,
      code,
      message: error.message,
      workflowNames: [...names],
      defaultRoles: [...roles],
      models: entries,
    };
  }
  return null;
}

interface ProbeImportState {
  provider: ProviderView;
  models: ProbeModelOption[];
  loading: boolean;
  /** Friendly server message for an empty model list; null when there is nothing to show. */
  notice: string | null;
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
  const [models, setModels] = useState<LibraryModel[]>([]);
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

  const [disableTarget, setDisableTarget] = useState<DisableTarget | null>(null);
  const [disableBusy, setDisableBusy] = useState(false);
  const [disableError, setDisableError] = useState<string | null>(null);
  const [blockedDelete, setBlockedDelete] = useState<BlockedDeleteState | null>(null);

  const [providerTest, setProviderTest] = useState<Record<string, ProviderTestState>>({});
  const [providerPull, setProviderPull] = useState<Record<string, ProviderPullState>>({});
  const [modelTest, setModelTest] = useState<Record<string, ModelTestState>>({});
  const pullInFlightRef = useRef<Set<string>>(new Set());
  const pullSeqRef = useRef(0);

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
    if (!enabled) {
      // Disabling a channel is allowed, but show the workflows its models still feed first.
      setDisableError(null);
      setDisableTarget({ kind: 'provider', provider });
      return;
    }
    try {
      await updateProvider(provider.id, { enabled: true });
      // A channel's enabled flag feeds each model's readiness, so the list must be re-read too.
      await Promise.all([refreshProviders(), refreshModels()]);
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
    // One in-flight pull per channel: the synchronous ref lock closes the gap before React
    // has re-rendered the button as disabled, so a double click never sends two requests.
    if (pullInFlightRef.current.has(provider.id)) return;
    pullInFlightRef.current.add(provider.id);
    const seq = (pullSeqRef.current += 1);
    setProviderPull((current) => ({ ...current, [provider.id]: { busy: true } }));
    setImportError(null);
    // Open the dialog immediately with its loading state instead of waiting for HTTP.
    setProbeImport({ provider, models: [], loading: true, notice: null, error: null });
    try {
      const result = await probe({ scope: 'provider', providerId: provider.id, listOnly: true });
      if (!mountedRef.current || seq !== pullSeqRef.current) return;
      const models = result.models ?? [];
      setProbeImport({
        provider,
        models,
        loading: false,
        notice: result.ok && models.length === 0 ? result.message : null,
        error: result.ok ? null : result.message,
      });
    } catch (error) {
      if (!mountedRef.current || seq !== pullSeqRef.current) return;
      setProbeImport({
        provider,
        models: [],
        loading: false,
        notice: null,
        error: describeModelError(error),
      });
    } finally {
      pullInFlightRef.current.delete(provider.id);
      if (mountedRef.current) {
        setProviderPull((current) => ({ ...current, [provider.id]: { busy: false } }));
      }
    }
  };

  const retryPull = async () => {
    if (probeImport === null || probeImport.loading) return;
    await openPull(probeImport.provider);
  };

  const closePull = () => {
    // Bump the epoch so an in-flight response arriving after close is dropped instead of
    // reopening the dialog or writing into a newer pull's rows.
    pullSeqRef.current += 1;
    setImportError(null);
    setProbeImport(null);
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
                reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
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

  const toggleModel = async (model: LibraryModel, enabled: boolean) => {
    if (!enabled) {
      // Disabling is allowed but guarded: confirm after showing the affected workflows.
      setDisableError(null);
      setDisableTarget({ kind: 'model', model });
      return;
    }
    try {
      await updateModel(model.id, { enabled: true });
      await refreshModels();
    } catch (error) {
      showToast(describeModelError(error));
    }
  };

  const testModel = async (model: LibraryModel) => {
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
      // Changing a default flips the models' `references` (isDefault/defaultRoles); re-read the
      // list so badges, delete pre-checks and disable guards use the new assignment at once.
      await refreshModels();
      if (!mountedRef.current) return;
      showToast('默认模型已保存');
    } catch (error) {
      if (mountedRef.current) setDefaultsError(describeModelError(error));
    } finally {
      if (mountedRef.current) setDefaultsSaving(false);
    }
  };

  /* ----- disable ----- */

  const confirmDisable = async () => {
    if (disableTarget === null) return;
    setDisableBusy(true);
    setDisableError(null);
    try {
      if (disableTarget.kind === 'model') {
        await updateModel(disableTarget.model.id, { enabled: false });
      } else {
        await updateProvider(disableTarget.provider.id, { enabled: false });
      }
      await Promise.all([refreshProviders(), refreshModels()]);
      if (!mountedRef.current) return;
      setDisableTarget(null);
      showToast('已停用');
    } catch (error) {
      if (mountedRef.current) setDisableError(describeModelError(error));
    } finally {
      if (mountedRef.current) setDisableBusy(false);
    }
  };

  /* ----- delete ----- */

  // Deleting a model whose references are already known opens the guidance dialog directly; the
  // server would answer a guaranteed 409, so there is no point in a round trip or a plain confirm.
  const requestDeleteModel = (model: LibraryModel) => {
    const refs = model.references;
    const count = refs?.count ?? 0;
    if (refs?.isDefault === true) {
      setBlockedDelete({
        name: model.displayName,
        code: 'model_is_default',
        message: localDefaultDeleteMessage(model),
        workflowNames: refs?.workflowNames ?? [],
        defaultRoles: refs?.defaultRoles ?? kindDefaultRoles(model.kind),
        models: [],
      });
      return;
    }
    if (count > 0) {
      setBlockedDelete({
        name: model.displayName,
        code: 'model_referenced',
        message: `该模型仍被 ${String(count)} 个工作流引用（${(refs?.workflowNames ?? []).join('、')}），请先解除绑定或停用后再删除。`,
        workflowNames: refs?.workflowNames ?? [],
        defaultRoles: refs?.defaultRoles ?? [],
        models: [],
      });
      return;
    }
    setConfirmError(null);
    setConfirm({ kind: 'model', id: model.id, name: model.displayName });
  };

  // A channel blocks when any of its models is enabled or still referenced/默认 — the same rule
  // the server enforces (`provider_has_models`), computed here so the dialog opens without a call.
  const requestDeleteProvider = (provider: ProviderView) => {
    const owned = models.filter((model) => model.providerId === provider.id);
    const enabled = owned.filter((model) => model.enabled);
    const referenced = owned.filter(
      (model) => (model.references?.count ?? 0) > 0 || model.references?.isDefault === true,
    );
    if (enabled.length > 0 || referenced.length > 0) {
      const affected = new Set<string>();
      const roles = new Set<'llm' | 'image'>();
      for (const model of owned) {
        for (const name of model.references?.workflowNames ?? []) affected.add(name);
        for (const role of model.references?.defaultRoles ?? []) roles.add(role);
      }
      setBlockedDelete({
        name: provider.name,
        code: 'provider_has_models',
        message: `该渠道下仍有 ${String(enabled.length)} 个已启用模型、${String(referenced.length)} 个被工作流或默认设置引用的模型，请先停用并解除引用、或迁移后再删除渠道。`,
        workflowNames: [...affected],
        defaultRoles: [...roles],
        models: owned.map((model) => ({
          id: model.id,
          name: model.displayName,
          referenced:
            (model.references?.count ?? 0) > 0 || model.references?.isDefault === true,
        })),
      });
      return;
    }
    setConfirmError(null);
    setConfirm({ kind: 'provider', id: provider.id, name: provider.name });
  };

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
      setProviderForm(null);
    } catch (error) {
      const blocked = blockedFromError(error, confirm, models);
      if (blocked !== null) {
        if (mountedRef.current) {
          setConfirm(null);
          setBlockedDelete(blocked);
        }
        return;
      }
      if (mountedRef.current) setConfirmError(describeModelError(error));
    } finally {
      if (mountedRef.current) setConfirmBusy(false);
    }
  };

  /** Jump from a blocked-delete dialog to the partition that can resolve it. */
  const goResolve = () => {
    if (blockedDelete === null) return;
    const onlyImageDefault =
      blockedDelete.defaultRoles.length === 1 && blockedDelete.defaultRoles[0] === 'image';
    const targetId =
      blockedDelete.code === 'model_is_default'
        ? onlyImageDefault
          ? 'default-image-model'
          : 'default-agent-model'
        : 'model-library-section';
    if (mountedRef.current) setBlockedDelete(null);
    const element = document.getElementById(targetId);
    element?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  };

  const disableView = disableTarget === null ? null : buildDisableView(disableTarget, models);
  // The env channel is read-only and hides its row-level pull button, so the library's
  // empty-state pull targets a writable DB channel first instead of the env fallback.
  const pullableProviders = providers.filter((entry) => entry.source !== 'env');
  const libraryPullProvider =
    pullableProviders.find((entry) => entry.enabled) ?? pullableProviders[0];
  const libraryPullBusy =
    libraryPullProvider !== undefined && providerPull[libraryPullProvider.id]?.busy === true;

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
        pullState={providerPull}
        onAdd={() => {
          setProviderError(null);
          setProviderForm({ mode: 'create' });
        }}
        onEdit={(provider) => {
          setProviderError(null);
          setProviderForm({ mode: 'edit', provider });
        }}
        onToggle={(provider, enabled) => void toggleProvider(provider, enabled)}
        onDelete={requestDeleteProvider}
        onTest={(provider) => void testProvider(provider)}
        onPull={(provider) => void openPull(provider)}
      />

      <ModelLibrary
        models={models}
        providers={providers}
        writable={writable}
        testState={modelTest}
        pullBusy={libraryPullBusy}
        onAdd={(kind) => {
          setDrawerError(null);
          setDrawer({ mode: 'create', kind });
        }}
        onEdit={(model) => {
          setDrawerError(null);
          setDrawer({ mode: 'edit', kind: model.kind, model });
        }}
        onToggle={(model, enabled) => void toggleModel(model, enabled)}
        onDelete={requestDeleteModel}
        onTest={(model) => void testModel(model)}
        onPull={() => {
          if (libraryPullProvider === undefined) {
            showToast('请先添加供应商渠道');
            return;
          }
          void openPull(libraryPullProvider);
        }}
      />

      {providerForm !== null ? (
        <ProviderDrawer
          mode={providerForm.mode}
          {...(providerForm.mode === 'edit' ? { provider: providerForm.provider } : {})}
          busy={providerBusy}
          error={providerError}
          onSubmit={(draft) => void submitProvider(draft)}
          onClose={() => setProviderForm(null)}
          {...(providerForm.mode === 'edit'
            ? {
                onTest: () => void testProvider(providerForm.provider),
                testState: providerTest[providerForm.provider.id],
                onDelete: () => requestDeleteProvider(providerForm.provider),
              }
            : {})}
        />
      ) : null}

      {probeImport !== null ? (
        <ProbeImportModal
          provider={probeImport.provider}
          models={probeImport.models}
          busy={importBusy}
          loading={probeImport.loading}
          notice={probeImport.notice}
          error={importError ?? probeImport.error}
          onImport={(selection) => void importModels(selection)}
          onRetry={() => void retryPull()}
          onClose={closePull}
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
                onDelete: () => requestDeleteModel(drawer.model),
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
              ? `确定删除渠道「${confirm.name}」？此操作不可撤销。`
              : `确定删除模型「${confirm.name}」？此操作不可撤销。`
          }
          confirmLabel="删除"
          tone="danger"
          busy={confirmBusy}
          error={confirmError}
          onConfirm={() => void runDelete()}
          onCancel={() => setConfirm(null)}
        />
      ) : null}

      {disableView !== null ? (
        <DisableGuardDialog
          target={disableView.target}
          name={disableView.name}
          intro={disableView.intro}
          workflowNames={disableView.workflowNames}
          referenceCount={disableView.referenceCount}
          defaultRoles={disableView.defaultRoles}
          busy={disableBusy}
          error={disableError}
          onConfirm={() => void confirmDisable()}
          onCancel={() => setDisableTarget(null)}
        />
      ) : null}

      {blockedDelete !== null ? (
        <DeleteBlockedDialog
          name={blockedDelete.name}
          code={blockedDelete.code}
          message={blockedDelete.message}
          workflowNames={blockedDelete.workflowNames}
          defaultRoles={blockedDelete.defaultRoles}
          models={blockedDelete.models}
          onClose={() => setBlockedDelete(null)}
          onResolve={goResolve}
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
