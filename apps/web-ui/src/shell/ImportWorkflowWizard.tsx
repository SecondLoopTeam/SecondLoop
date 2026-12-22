import { useEffect, useRef, useState, type JSX } from 'react';
import type {
  ImportWorkflowResult,
  ModelView,
  WorkflowExportV1,
  WorkflowExportV2,
  WorkflowImportRemap,
  WorkflowImportUnmapped,
} from '@secondloop/core';
import { STEP_MODEL_SLOT_LABEL } from '@secondloop/core';
import { importWorkflow } from '../api.js';
import { Icon } from '../icons/Icon.js';
import { loadLocalModelsForImport } from './model-replace-dialog/loader.js';
import { isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';

/**
 * Import wizard for a workflow export file.
 *
 * The file is read locally with `File.text()` — it is never posted to a third party — and
 * only `POST /api/workflows/import` receives the parsed document. Discovery runs with
 * `dryRun: true`, so the server reports which requirements auto-matched and which need a
 * decision without creating a workflow; v1 exports have no model requirements and are
 * imported for real once. Unmatched slots are then remapped (local same-kind enabled model,
 * or 「跟随默认」 = `null`) and imported for real exactly once. That real import is terminal:
 * a `201` is the workflow, even if some slot falls back to the default (shown on the success
 * screen, never fed into another import); only a failure before it returns to the mapping
 * screen, and that retry previews again first. A clean import opens the workflow through
 * `onImported`; when slots fell back the operator opens it from the success screen. Cancelling
 * or failing before the real call leaves nothing behind.
 */

export interface ImportWorkflowWizardProps {
  open: boolean;
  onClose(): void;
  onImported(result: ImportWorkflowResult): void;
}

type WizardPhase = 'idle' | 'busy' | 'review' | 'done';

/** The matched/unmapped plan a `dryRun` response carries; the wizard never reads the
 * placeholder `graphId`/`name`. */
type ImportPreview = Pick<ImportWorkflowResult, 'matched' | 'unmapped'>;

const DEFAULT_CHOICE = '__default__';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatVersionOf(document: unknown): number | undefined {
  return isRecord(document) && typeof document.formatVersion === 'number'
    ? document.formatVersion
    : undefined;
}

function stepLabelOf(document: unknown, stepId: string): string {
  if (!isRecord(document) || !isRecord(document['graph'])) return stepId;
  const nodes = document['graph']['nodes'];
  if (!Array.isArray(nodes)) return stepId;
  for (const node of nodes) {
    if (!isRecord(node) || node['id'] !== stepId) continue;
    const label = node['label'];
    if (typeof label === 'string' && label.trim() !== '') return label;
  }
  return stepId;
}

async function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsText(file);
  });
}

function WizardShell(props: {
  children: JSX.Element | null;
  footer: JSX.Element;
  onClose(): void;
}): JSX.Element {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  const closeRef = useRef(props.onClose);
  closeRef.current = props.onClose;
  const scopeRef = useRef('import-workflow-wizard');
  useEffect(() => {
    const release = pushEscapeScope(scopeRef.current);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(scopeRef.current)) return;
      event.preventDefault();
      closeRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, []);
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-text-primary/25 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-workflow-title"
        data-import-wizard="true"
        className="flex w-full max-w-[680px] flex-col overflow-hidden rounded-xl border border-border bg-surface modal-shadow"
      >
        <header className="flex items-start justify-between gap-space-md border-b border-border px-space-xl pb-space-lg pt-space-xl">
          <div className="min-w-0">
            <h1
              id="import-workflow-title"
              className="font-headline-md text-headline-md text-text-primary"
            >
              导入工作流
            </h1>
            <p className="mt-1 break-words font-body-sm text-body-sm text-text-secondary">
              选择由 SecondLoop 导出的 JSON 文件，本地读取后导入为新的工作流。
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={props.onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
          >
            <Icon name="close" size={20} />
          </button>
        </header>
        {props.children}
        <footer className="flex items-center justify-end gap-2 border-t border-border bg-surface-sunken/40 px-space-xl py-space-md">
          {props.footer}
        </footer>
      </div>
    </div>
  );
}

export function ImportWorkflowWizard(props: ImportWorkflowWizardProps): JSX.Element | null {
  const { open } = props;
  const [phase, setPhase] = useState<WizardPhase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [document, setDocument] = useState<WorkflowExportV1 | WorkflowExportV2 | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [imported, setImported] = useState<ImportWorkflowResult | null>(null);
  const [localModels, setLocalModels] = useState<readonly ModelView[]>([]);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [legacy, setLegacy] = useState(false);
  const [busyLabel, setBusyLabel] = useState('正在导入…');
  // A real import that failed must preview again before it retries: the state that made it
  // fail (a model disabled after the preview) only shows up in a fresh dry run, and resending
  // the same real import would fail the same way instead of adapting to it.
  const [retryNeedsDiscovery, setRetryNeedsDiscovery] = useState(false);
  // Bumped on every open/cancel/close. An in-flight request captured before a cancel must not
  // touch state or open the workflow after the operator already dismissed the wizard.
  const sessionRef = useRef(0);

  useEffect(() => {
    sessionRef.current += 1;
    if (!open) return;
    setPhase('idle');
    setError(null);
    setDocument(null);
    setPreview(null);
    setImported(null);
    setLocalModels([]);
    setChoices({});
    setLegacy(false);
    setBusyLabel('正在导入…');
    setRetryNeedsDiscovery(false);
  }, [open]);

  if (!open) return null;

  const closeWizard = (): void => {
    sessionRef.current += 1;
    props.onClose();
  };

  const completeImport = (next: ImportWorkflowResult, isLegacy: boolean): void => {
    setImported(next);
    setLegacy(isLegacy);
    setPhase('done');
    // A clean import opens the workflow right away. When slots fell back to the default we
    // keep the wizard on its success screen so the notice is read and the operator picks
    // 「打开工作流」; the real import already happened, so this is never a retry.
    if (next.unmapped.length === 0) props.onImported(next);
  };

  const buildRemap = (
    plan: ImportPreview,
    currentChoices: Record<string, string>,
  ): WorkflowImportRemap => {
    const remap: WorkflowImportRemap = {};
    for (const item of plan.unmapped) {
      const key = `${item.stepId}:${item.slot}`;
      const choice = currentChoices[key] ?? DEFAULT_CHOICE;
      remap[key] = {
        slot: item.slot,
        modelId: choice === DEFAULT_CHOICE ? null : choice,
      };
    }
    return remap;
  };

  const handleFile = async (file: File): Promise<void> => {
    const session = sessionRef.current;
    setError(null);
    setPhase('busy');
    setBusyLabel('正在读取并导入…');
    setLegacy(false);
    try {
      const text = await readFileText(file);
      if (session !== sessionRef.current) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        throw new Error('文件不是有效的 JSON，请选择工作流导出的 .json 文件');
      }
      if (!isRecord(parsed)) {
        throw new Error('导入文件内容必须是 JSON 对象');
      }
      const isLegacy = formatVersionOf(parsed) === 1;
      setDocument(parsed as unknown as WorkflowExportV2 | WorkflowExportV1);
      if (isLegacy) {
        // v1 has no model requirements: a single real import is all there is to do.
        const created = await importWorkflow({ export: parsed });
        if (session !== sessionRef.current) return;
        completeImport(created, true);
        return;
      }
      // Discovery must not persist: ask for the match plan without creating a workflow, or
      // cancelling/remapping would leave the orphan the P0 report found.
      const plan = await importWorkflow({ export: parsed, dryRun: true });
      if (session !== sessionRef.current) return;
      if (plan.unmapped.length === 0) {
        setBusyLabel('正在导入…');
        const created = await importWorkflow({ export: parsed });
        if (session !== sessionRef.current) return;
        completeImport(created, false);
        return;
      }
      setBusyLabel('正在读取本地模型…');
      const models = await loadLocalModelsForImport().catch(() => [] as readonly ModelView[]);
      if (session !== sessionRef.current) return;
      const initialChoices: Record<string, string> = {};
      for (const item of plan.unmapped) {
        initialChoices[`${item.stepId}:${item.slot}`] = DEFAULT_CHOICE;
      }
      setLocalModels(models);
      setChoices(initialChoices);
      setPreview({ matched: plan.matched, unmapped: plan.unmapped });
      setRetryNeedsDiscovery(false);
      setPhase('review');
    } catch (cause) {
      if (session !== sessionRef.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
      setPhase('idle');
    }
  };

  const submitRemap = async (): Promise<void> => {
    if (document === null || preview === null) return;
    const session = sessionRef.current;
    setError(null);
    setPhase('busy');
    let plan: ImportPreview = preview;
    let currentChoices = choices;
    try {
      // A retry after a failed real import previews again first: the failure is the discovery
      // state moving under us, so a fresh dry run yields the current match plan instead of
      // replaying an import that would fail the same way. The first attempt skips this.
      if (retryNeedsDiscovery) {
        setBusyLabel('正在重新检查模型匹配…');
        const refreshed = await importWorkflow({ export: document, dryRun: true });
        if (session !== sessionRef.current) return;
        plan = { matched: refreshed.matched, unmapped: refreshed.unmapped };
        const nextChoices: Record<string, string> = {};
        for (const item of refreshed.unmapped) {
          const key = `${item.stepId}:${item.slot}`;
          nextChoices[key] = choices[key] ?? DEFAULT_CHOICE;
        }
        currentChoices = nextChoices;
        setPreview(plan);
        setChoices(nextChoices);
      }
      setBusyLabel('正在按映射重新导入…');
      const created = await importWorkflow({
        export: document,
        remap: buildRemap(plan, currentChoices),
      });
      if (session !== sessionRef.current) return;
      // A 201 means the workflow exists. A residual `unmapped` (a model disabled after the
      // preview) is shown on the success screen, never fed back into another import.
      completeImport(created, false);
    } catch (cause) {
      if (session !== sessionRef.current) return;
      // Stay on the mapping screen with the operator's choices intact so a retry is one click.
      setError(cause instanceof Error ? cause.message : String(cause));
      setRetryNeedsDiscovery(true);
      setPhase('review');
    }
  };

  const fileInput = (
    <input
      type="file"
      accept="application/json,.json"
      data-import-file-input="true"
      className="hidden"
      onChange={(event) => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file !== undefined) void handleFile(file);
      }}
    />
  );

  if (phase === 'busy') {
    return (
      <WizardShell
        onClose={closeWizard}
        footer={
          <>
            <button
              type="button"
              onClick={closeWizard}
              className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
            >
              取消
            </button>
          </>
        }
      >
        <div className="space-y-space-md px-space-xl py-space-lg">
          <p role="status" className="font-body-md text-body-md text-text-secondary">
            {busyLabel}
          </p>
        </div>
      </WizardShell>
    );
  }

  if (phase === 'done' && imported !== null) {
    return (
      <WizardShell
        onClose={closeWizard}
        footer={
          <>
            <button
              type="button"
              onClick={closeWizard}
              className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
            >
              完成
            </button>
            {imported.unmapped.length > 0 ? (
              <button
                type="button"
                onClick={() => props.onImported(imported)}
                className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover"
              >
                打开工作流
              </button>
            ) : null}
          </>
        }
      >
        <div className="space-y-space-md px-space-xl py-space-lg">
          <p
            role="status"
            data-import-success="true"
            className="rounded-lg border border-success/40 bg-success-soft/50 px-3 py-2 font-body-md text-body-md text-success-ink"
          >
            已导入工作流「{imported.name}」
            {legacy ? '（旧版格式已直接导入，无需模型映射）' : ''}
          </p>
          {imported.matched.length > 0 ? (
            <p className="font-body-sm text-body-sm text-text-secondary">
              已自动匹配 {imported.matched.length} 处模型，导入后可直接在画布中编辑。
            </p>
          ) : null}
          {imported.unmapped.length > 0 ? (
            <p
              role="alert"
              data-import-unmapped-fallback="true"
              className="rounded-lg border border-warning/40 bg-warning-soft/40 px-3 py-2 font-body-sm text-body-sm text-warning-ink"
            >
              以下槽位已回退为跟随默认：
              {imported.unmapped
                .map(
                  (item) =>
                    `「${stepLabelOf(document, item.stepId)}」${STEP_MODEL_SLOT_LABEL[item.slot]}`,
                )
                .join('、')}
              。可在工作流画布中为这些步骤重新选择模型。
            </p>
          ) : null}
        </div>
      </WizardShell>
    );
  }

  if (phase === 'review' && preview !== null && document !== null) {
    const unmapped = preview.unmapped;
    const slotLabel = (item: WorkflowImportUnmapped): string =>
      STEP_MODEL_SLOT_LABEL[item.slot];
    return (
      <WizardShell
        onClose={closeWizard}
        footer={
          <>
            <button
              type="button"
              onClick={closeWizard}
              className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void submitRemap()}
              className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover"
            >
              确认映射并导入
            </button>
          </>
        }
      >
        <div className="max-h-[calc(100vh-260px)] space-y-space-lg overflow-y-auto px-space-xl py-space-lg">
          {error === null ? null : (
            <p
              role="alert"
              className="rounded-lg border border-danger/40 bg-danger-soft/50 px-3 py-2 font-body-sm text-body-sm text-danger-ink"
            >
              {error}
            </p>
          )}

          {preview.matched.length > 0 ? (
            <section data-import-matched="true">
              <h2 className="font-title-md text-title-md text-text-primary">
                已自动匹配（{preview.matched.length} 项）
              </h2>
              <ul className="mt-2 space-y-1.5">
                {preview.matched.map((item) => (
                  <li
                    key={`${item.stepId}:${item.slot}`}
                    className="flex flex-wrap items-center gap-2 rounded-lg border border-border/60 bg-surface-sunken/60 px-2.5 py-1.5 font-body-sm text-body-sm text-text-secondary"
                  >
                    <span className="font-semibold text-text-primary">
                      {stepLabelOf(document, item.stepId)}
                    </span>
                    <span className="rounded bg-surface px-1.5 py-0.5 font-label-sm text-label-sm">
                      {STEP_MODEL_SLOT_LABEL[item.slot]}
                    </span>
                    <span>
                      {item.modelKey} → {item.displayName ?? item.modelId}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {unmapped.length > 0 ? (
            <section data-import-unmapped="true" className="space-y-space-sm">
              <h2 className="font-title-md text-title-md text-text-primary">
                需要确认映射（{unmapped.length} 项）
              </h2>
              <p className="font-body-sm text-body-sm text-text-secondary">
                这些步骤引用的模型在本机没有可用匹配，可为每项选择本地同类型模型，或跟随默认模型。
              </p>
              <div className="space-y-space-sm">
                {unmapped.map((item) => {
                  const key = `${item.stepId}:${item.slot}`;
                  const candidates = localModels.filter(
                    (model) =>
                      model.enabled && model.kind === item.requirement.kind,
                  );
                  const value = choices[key] ?? DEFAULT_CHOICE;
                  const stepLabel = stepLabelOf(document, item.stepId);
                  return (
                    <div
                      key={key}
                      data-import-unmapped-row={key}
                      className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface-raised p-3.5 md:flex-row md:items-center md:justify-between"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-title-md text-title-md text-text-primary">
                            {stepLabel}
                          </span>
                          <span className="rounded-lg bg-surface-sunken px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary">
                            {slotLabel(item)}
                          </span>
                        </div>
                        <p className="mt-1 break-words font-mono-sm text-mono-sm text-text-secondary">
                          原模型：{item.requirement.displayName}（{item.requirement.modelKey}）
                        </p>
                        <p className="mt-1 break-words font-body-sm text-body-sm text-text-muted">
                          {item.reason}
                        </p>
                      </div>
                      <div className="w-full shrink-0 md:w-[260px]">
                        <select
                          aria-label={`为步骤「${stepLabel}」选择${slotLabel(item)}`}
                          value={value}
                          onChange={(event) => {
                            const next = event.target.value;
                            setChoices((current) => ({ ...current, [key]: next }));
                          }}
                          className="h-8 w-full rounded-lg border border-border bg-surface px-2.5 font-body-sm text-body-sm text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-focus-ring/20"
                        >
                          <option value={DEFAULT_CHOICE}>跟随默认</option>
                          {candidates.map((model) => (
                            <option key={model.id} value={model.id}>
                              {model.displayName} · {model.providerName}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}
        </div>
      </WizardShell>
    );
  }

  return (
    <WizardShell
      onClose={closeWizard}
      footer={
        <button
          type="button"
          onClick={closeWizard}
          className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
        >
          取消
        </button>
      }
    >
      <div className="space-y-space-md px-space-xl py-space-lg">
        <p className="font-body-md text-body-md text-text-secondary">
          导出文件是一个 JSON 文件。选择后将由本工作区导入为新工作流，原始工作流不会被修改。
        </p>
        {error === null ? null : (
          <p
            role="alert"
            className="rounded-lg border border-danger/40 bg-danger-soft/50 px-3 py-2 font-body-sm text-body-sm text-danger-ink"
          >
            {error}
          </p>
        )}
        <div className="flex items-center gap-2">
          <label className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover">
            <Icon name="upload_file" size={15} />
            <span>选择导出 JSON 文件</span>
            {fileInput}
          </label>
          <span className="font-body-sm text-body-sm text-text-muted">
            仅读取本地文件，不会上传给第三方
          </span>
        </div>
      </div>
    </WizardShell>
  );
}
