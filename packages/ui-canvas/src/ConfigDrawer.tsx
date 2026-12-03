import { useCallback, useMemo, useState } from 'react';
import type { GraphMutation, StepNode } from '@secondloop/core';
import type { SkillOption } from './skill-variant.js';
import {
  canPublish,
  configFields,
  parseConfigValue,
  planPublish,
  planStepEdit,
  SOURCE_LABEL,
  stepSource,
} from './skill-variant.js';
import type { StepEditDraft } from './skill-variant.js';

/**
 * The step drawer, in one of three modes.
 *
 * The modes exist because the three edits are not interchangeable and only one of them may
 * write `skills/`:
 *
 * - `config` tunes declared keys. It never creates a variant.
 * - `contract` rewrites the instructions, which forks a draft-private copy.
 * - `publish` writes a public skill package — the only mode that does.
 *
 * They share one component because they share the node and the submit path, not because
 * they are the same act. The drawer never writes the draft: it turns the form into a
 * mutation batch and hands it to the shell, which dry-runs it, shows the diff and applies
 * it. That indirection is what lets a config tweak and a prompt rewrite take different
 * paths without the drawer knowing the difference — `planStepEdit` decides, and the drawer
 * only reports what the operator typed.
 */

export type DrawerMode = 'config' | 'contract' | 'publish';

export interface ConfigDrawerProps {
  node: StepNode;
  mode: DrawerMode;
  /** Declared schemas, by skill id; empty when the palette has not loaded. */
  skills: readonly SkillOption[];
  onClose(): void;
  /** Hands the batch to the shell, which dry-runs and previews it. */
  onPropose(mutations: GraphMutation[], label: string): void;
  busy: boolean;
  error: string | null;
}

const MODE_TITLE: Record<DrawerMode, string> = {
  config: 'Parameters',
  contract: 'Instructions',
  publish: 'Publish',
};

export function ConfigDrawer({
  node,
  mode,
  skills,
  onClose,
  onPropose,
  busy,
  error,
}: ConfigDrawerProps) {
  const skillId = node.skillRef?.skillId;
  const schema = useMemo(
    () => skills.find((skill) => skill.skillId === skillId)?.configSchema ?? [],
    [skills, skillId],
  );
  const fields = useMemo(() => configFields(node, schema), [node, schema]);
  const source = stepSource(node);

  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      fields.map((field) => [
        field.key,
        field.type === 'string' ? String(field.value ?? '') : JSON.stringify(field.value ?? null),
      ]),
    ),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [label, setLabel] = useState(node.label);
  const [prompt, setPrompt] = useState(node.lightSpec?.prompt ?? '');
  const [markdown, setMarkdown] = useState(node.skillRef?.variant?.skillMarkdown ?? '');
  const [publishTarget, setPublishTarget] = useState('');

  const submitConfig = useCallback(() => {
    const config: Record<string, unknown> = {};
    const nextErrors: Record<string, string> = {};
    for (const field of fields) {
      const raw = values[field.key];
      if (raw === undefined) continue;
      const parsed = parseConfigValue(raw, field.type);
      if (!parsed.ok) {
        nextErrors[field.key] = parsed.error;
        continue;
      }
      if (parsed.value !== undefined) config[field.key] = parsed.value;
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    const draft: StepEditDraft = {
      label,
      config,
      ...(node.kind === 'light' ? { lightPrompt: prompt } : {}),
    };
    const plan = planStepEdit({ node, draft, declaredKeys: schema.map((entry) => entry.key) });
    if (plan.mutations.length === 0) return;
    onPropose(plan.mutations, `${node.label}: ${plan.note}`);
  }, [fields, label, node, onPropose, prompt, schema, values]);

  const submitContract = useCallback(() => {
    const body = markdown.trim();
    if (body.length === 0) {
      setErrors({ markdown: 'the derived body cannot be empty' });
      return;
    }
    setErrors({});
    const plan = planStepEdit({
      node,
      draft: { label, skillMarkdown: body },
      declaredKeys: schema.map((entry) => entry.key),
    });
    if (plan.mutations.length === 0) return;
    onPropose(plan.mutations, `${node.label}: ${plan.note}`);
  }, [label, markdown, node, onPropose, schema]);

  const submitPublish = useCallback(() => {
    const target = publishTarget.trim();
    if (target.length === 0) {
      setErrors({ publish: 'a target skill id is required' });
      return;
    }
    setErrors({});
    onPropose([planPublish(node, target)], `publish ${target}`);
  }, [node, onPropose, publishTarget]);

  return (
    <aside className="slc-drawer" aria-label={`${MODE_TITLE[mode]} for ${node.label}`}>
      <header className="slc-drawer__head">
        <h2>{node.label}</h2>
        <span className={`slc-badge slc-badge--source-${source}`}>{SOURCE_LABEL[source]}</span>
        <button type="button" onClick={onClose} aria-label="Close the drawer">
          ×
        </button>
      </header>

      <p className="slc-drawer__note">
        {mode === 'config'
          ? source === 'public'
            ? 'Config values are overrides on this step. The public skill package is not modified.'
            : source === 'variant'
              ? "Overrides on this graph's private copy. The public skill package is not modified."
              : 'A light step lives only in this graph.'
          : mode === 'contract'
            ? source === 'light'
              ? 'This rewrites the light step in place; nothing is written to skills/.'
              : 'Rewriting the instructions forks a copy private to this graph. The public skill package is not modified.'
            : 'This writes a package under skills/. The preview names the directory before anything lands.'}
      </p>

      {mode === 'config' ? (
        <>
          <label className="slc-field">
            <span>Label</span>
            <input value={label} onChange={(event) => setLabel(event.target.value)} />
          </label>

          {node.kind === 'light' && node.lightSpec?.mode === 'inline_prompt' ? (
            <label className="slc-field">
              <span>Prompt</span>
              <textarea
                rows={5}
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                placeholder="One instruction for a single fast-tier model turn"
              />
            </label>
          ) : null}

          <h3 className="slc-drawer__subhead">Config</h3>
          {fields.length === 0 ? (
            <p className="slc-empty">
              {skillId === undefined
                ? 'This step binds no skill.'
                : 'This skill declares no config fields; anything in its config is hand-written JSON.'}
            </p>
          ) : null}
          {fields.map((field) => (
            <label className="slc-field" key={field.key}>
              <span>
                {field.label}
                {field.declared ? null : <em className="slc-field__hint"> (undeclared, JSON)</em>}
              </span>
              {field.type === 'boolean' ? (
                <select
                  value={values[field.key] ?? 'false'}
                  onChange={(event) => setValues({ ...values, [field.key]: event.target.value })}
                >
                  <option value="true">true</option>
                  <option value="false">false</option>
                </select>
              ) : field.type === 'string' ? (
                <input
                  value={values[field.key] ?? ''}
                  onChange={(event) => setValues({ ...values, [field.key]: event.target.value })}
                />
              ) : (
                <textarea
                  rows={3}
                  value={values[field.key] ?? ''}
                  onChange={(event) => setValues({ ...values, [field.key]: event.target.value })}
                />
              )}
              {field.description === undefined ? null : (
                <small className="slc-field__hint">{field.description}</small>
              )}
              {errors[field.key] === undefined ? null : (
                <small className="slc-field__error">{errors[field.key]}</small>
              )}
            </label>
          ))}

          <h3 className="slc-drawer__subhead">Budget</h3>
          {/* `updateStep`'s patch has no budget field, so this reads out rather than
              offering a form whose values the server would silently drop. */}
          <dl className="slc-budget">
            <div>
              <dt>Max steps</dt>
              <dd>{node.budget.maxSteps}</dd>
            </div>
            <div>
              <dt>Max tokens</dt>
              <dd>{node.budget.maxTokens.toLocaleString()}</dd>
            </div>
            <div>
              <dt>Timeout</dt>
              <dd>{node.budget.timeoutSec} s</dd>
            </div>
          </dl>
        </>
      ) : null}

      {mode === 'contract' ? (
        <>
          <label className="slc-field">
            <span>Derived SKILL.md</span>
            <textarea
              rows={14}
              value={markdown}
              onChange={(event) => setMarkdown(event.target.value)}
              placeholder={
                node.skillRef === undefined
                  ? 'Instructions for this step'
                  : `# ${node.label}\n\nDerived from ${node.skillRef.skillId}.`
              }
            />
            <small className="slc-field__hint">
              The body is folded into this step&apos;s input hash, so its cache entry stays its own.
            </small>
            {errors.markdown === undefined ? null : (
              <small className="slc-field__error">{errors.markdown}</small>
            )}
          </label>
        </>
      ) : null}

      {mode === 'publish' ? (
        <>
          <label className="slc-field">
            <span>Target skill id</span>
            <input
              value={publishTarget}
              onChange={(event) => setPublishTarget(event.target.value)}
              placeholder="my-derived-skill"
            />
            <small className="slc-field__hint">
              {source === 'light'
                ? 'A new directory under skills/ named after this id.'
                : "Replaces this graph's copy with a public package named after this id."}
            </small>
            {errors.publish === undefined ? null : (
              <small className="slc-field__error">{errors.publish}</small>
            )}
          </label>
          {canPublish(node) ? null : (
            <p className="slc-panel__error">
              This step runs the public skill directly; there is no copy of it to publish.
            </p>
          )}
        </>
      ) : null}

      {error === null ? null : <p className="slc-drawer__error">{error}</p>}

      <footer className="slc-drawer__actions">
        <button
          type="button"
          onClick={
            mode === 'config' ? submitConfig : mode === 'contract' ? submitContract : submitPublish
          }
          disabled={busy || (mode === 'publish' && !canPublish(node))}
        >
          Preview changes
        </button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </footer>
    </aside>
  );
}
