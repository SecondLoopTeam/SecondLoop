import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type {
  AgentMutateResponse,
  AgentScope,
  ApprovalDecision,
  ArtifactPreviewResponse,
  BlackboardSnapshot,
  CanvasPositions,
  DataTypeSpec,
  GraphMutation,
  RunSummary,
} from '@secondloop/core';
import { canRun, validateTypes } from '@secondloop/core';
import {
  AgentPanel,
  ApiRequestError,
  ApprovalPanel,
  BlackboardPanel,
  Canvas,
  ConfigDrawer,
  DiffPreview,
  LinkingPanel,
  MetaAgentComposer,
  SkillVariantPanel,
  canApply,
  deriveNodeStreams,
  highlightFromDiff,
  emptyHighlight,
  initialPreviewState,
  layoutGraph,
  linkingMutation,
  previewReducer,
  relaxOverlaps,
  useRunStream,
  useWorkbench,
} from '@secondloop/ui-canvas';
import type {
  AgentMode,
  ApprovalSubmission,
  DecisionOptions,
  DrawerMode,
  FlowHighlight,
  LinkingAction,
  MetaAgentMessage,
  PendingPreview,
  SkillOption,
} from '@secondloop/ui-canvas';
import {
  abortNode,
  agentMutate,
  getArtifactPreview,
  getWorkbench,
  listRuns,
  listSkills,
  mutateWorkbench,
  operatorToken,
  rerunNode,
  saveWorkbench,
  startRun,
  steerNode,
  submitApproval,
  undoWorkbench,
} from './api.js';
import { STARTER_POSITIONS, starterBlackboard, starterGraph } from './starter-graph.js';
import { TracePanel } from './TracePanel.js';
import { useRunView } from './useRunView.js';

/**
 * The workbench shell.
 *
 * Every network call lives here, so the canvas package stays usable with a different
 * transport. The shell owns three things the canvas must not: the draft revision, the
 * preview-then-apply machine, and which panel is open.
 *
 * The revision rule is the one worth stating: it advances only from a server response
 * that wrote something. A preview is a dry run, so cancelling it leaves the draft
 * exactly where it was — which is what makes "preview, change your mind, try again"
 * cheap enough to be the default.
 */

/** Single-operator self-host has no accounts, so the actor is a fixed label. */
const ACTOR_ID = 'local-operator';

/** A run started from a script or another tab shows up here only by polling. */
const RUNS_POLL_MS = 5000;

/** Long enough to swallow a burst of keystrokes, short enough to feel saved. */
const BLACKBOARD_DEBOUNCE_MS = 600;

type AgentReply = AgentMutateResponse;

export function App() {
  const workbenchApi = useMemo(() => ({ load: getWorkbench, save: saveWorkbench }), []);
  const workbench = useWorkbench(workbenchApi);
  const [preview, dispatch] = useReducer(previewReducer, initialPreviewState(0, false));

  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [drawer, setDrawer] = useState<{ nodeId: string; mode: DrawerMode } | null>(null);
  const [agentNodeId, setAgentNodeId] = useState<string | null>(null);
  const [traceNodeId, setTraceNodeId] = useState<string | null>(null);
  const [previews, setPreviews] = useState<Record<string, ArtifactPreviewResponse>>({});
  const [previewErrors, setPreviewErrors] = useState<Record<string, string>>({});
  const [skills, setSkills] = useState<SkillOption[]>([]);
  const [skillsError, setSkillsError] = useState<string | null>(null);
  const [agentReply, setAgentReply] = useState<AgentReply | null>(null);
  /**
   * The instruction behind the current preview.
   *
   * "Widen the scope" re-asks the *same* instruction at graph scope; without keeping it,
   * the widen button would have to guess what the operator originally asked for.
   */
  const [lastAgent, setLastAgent] = useState<string | null>(null);
  const [agentPending, setAgentPending] = useState(false);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [decisionPending, setDecisionPending] = useState(false);
  const [shellError, setShellError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [tidying, setTidying] = useState(false);
  const [bootstrapping, setBootstrapping] = useState(false);
  const [agentMessages, setAgentMessages] = useState<MetaAgentMessage[]>([]);
  /**
   * The pre-run gate.
   *
   * `blocked` and `warn` are different outcomes and must not share a dialog. A warning is
   * the operator's call, so it offers "Run anyway" and sends `acknowledgeWarnings`. An
   * `incompatible` connection is not a call: the plan treats it as a hard block, so offering
   * the same button would invite a request the server will refuse — or worse, one it
   * accepts and then runs against an input the step cannot read.
   */
  const [runGate, setRunGate] = useState<{ kind: 'blocked' | 'warn'; reasons: string[] } | null>(
    null,
  );

  /**
   * Blackboard edits arrive once per keystroke, so they are debounced into one proposal.
   */
  const blackboardTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // A debounced write that fires after unmount would post a mutation for a screen the
  // operator has already left, and set state on a dead component doing it.
  useEffect(
    () => () => {
      if (blackboardTimer.current !== null) clearTimeout(blackboardTimer.current);
    },
    [],
  );

  const stream = useRunStream(selectedRunId, { token: operatorToken() });
  const { run: fetchedRun } = useRunView(selectedRunId, stream.events);
  const streams = useMemo(() => deriveNodeStreams(stream.events), [stream.events]);

  // The draft's revision seeds the preview machine once, on load. Seeding it on every
  // render would reset an open preview the moment anything else changed.
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || workbench.loading) return;
    seeded.current = true;
    dispatch({
      type: 'reset',
      revision: workbench.loadedRevision,
      // A saved draft can already have undo history from an earlier session, so Undo has
      // to start out describing the server rather than assuming an empty stack.
      canUndo: workbench.canUndo,
    });
  }, [workbench.loading, workbench.loadedRevision, workbench.canUndo]);

  useEffect(() => {
    // The drawer is a full-height overlay on the same edge as the side panel, so a preview
    // that arrives behind it would be invisible. Closing on arrival is what makes "Preview
    // changes" actually show the changes; a *failed* dry run leaves the drawer open with the
    // error, because there is nothing to look at and the form is still worth keeping.
    if (preview.preview !== null) setDrawer(null);
  }, [preview.preview]);

  useEffect(() => {
    let active = true;
    const poll = (): void => {
      listRuns()
        .then((next) => {
          if (active) setRuns(next);
        })
        .catch((cause: unknown) => {
          if (active) setShellError(cause instanceof Error ? cause.message : String(cause));
        });
    };
    poll();
    const timer = setInterval(poll, RUNS_POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    let active = true;
    listSkills()
      .then((next) => {
        if (!active) return;
        setSkills(
          next.map((skill) => ({
            skillId: skill.name,
            name: skill.name,
            executionTier: skill.executionTier,
            inputs: skill.inputs,
            outputs: skill.outputs,
            configSchema: skill.configSchema,
          })),
        );
      })
      .catch((cause: unknown) => {
        if (active) setSkillsError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      active = false;
    };
  }, []);

  // Follow the newest run, but never override a selection made by hand.
  useEffect(() => {
    if (selectedRunId !== null) return;
    const newest = runs[0];
    if (newest === undefined) return;
    setSelectedRunId(newest.runId);
  }, [runs, selectedRunId]);

  const graph = workbench.graph;
  const blackboard = workbench.blackboard;
  // A `RunView` fetched for the previous selection stays in state until the next fetch
  // resolves. Acting on it would post decisions to the run the operator just left.
  const run = fetchedRun !== null && fetchedRun.runId === selectedRunId ? fetchedRun : null;
  const runId = run?.runId ?? null;

  const reportError = useCallback((cause: unknown) => {
    setShellError(cause instanceof Error ? cause.message : String(cause));
  }, []);

  const reloadAfterConflict = useCallback(async () => {
    try {
      // The returned state, not `workbench.loadedRevision`: that field still holds the value
      // from the render that started this call, so seeding from it would re-arm the same
      // stale revision that just lost the race.
      const state = await workbench.reload();
      // The reloaded revision is the only one the client may build on now, so the preview
      // computed against the old one is dropped instead of being replayed. It is reported as
      // a conflict rather than an error: the operator's edit did not fail, it lost a race.
      dispatch({
        type: 'conflicted',
        revision: state.revision,
        canUndo: state.canUndo,
        error: 'revision_conflict',
      });
    } catch (cause) {
      // Recovery is best-effort. The caller is already in a catch block for the original
      // 409, so letting this throw would replace "someone else saved first" with a raw
      // network error and hide what actually happened.
      dispatch({ type: 'conflicted', revision: preview.revision, error: messageOf(cause) });
    }
  }, [preview.revision, workbench]);

  /**
   * Dry-run a batch and open the preview.
   *
   * The dry run goes through the same endpoint the apply does, so the diff on screen is
   * produced by the code that will write it — a preview built by a second implementation
   * would be a second thing to keep correct.
   *
   * `conflicts` are carried through from an agent reply: they are damage the agent saw and
   * was not allowed to fix, and the panel offers exactly one response to them — widen the
   * scope. They are never auto-applied, because "the agent noticed it would break a
   * neighbour" is the one case where a silent repair is least acceptable.
   */
  const propose = useCallback(
    async (mutations: GraphMutation[], label: string, reply?: AgentReply) => {
      dispatch({ type: 'previewStarted' });
      try {
        const result = await mutateWorkbench({
          mutations,
          baseRevision: preview.revision,
          dryRun: true,
          label,
        });
        const pending: PendingPreview = {
          baseRevision: preview.revision,
          mutations,
          diff: result.diff,
          diagnostics: result.diagnostics,
          issues: result.issues,
          label,
          ...(reply === undefined ? {} : { summary: reply.summary }),
          conflicts: reply?.conflicts ?? [],
        };
        dispatch({ type: 'previewReady', preview: pending });
      } catch (cause) {
        if (cause instanceof ApiRequestError && cause.status === 409) {
          await reloadAfterConflict();
          return;
        }
        dispatch({ type: 'previewFailed', error: messageOf(cause) });
      }
    },
    [preview.revision, reloadAfterConflict],
  );

  const applyPreview = useCallback(async () => {
    if (preview.preview === null) return;
    dispatch({ type: 'applyStarted' });
    try {
      const result = await mutateWorkbench({
        mutations: [...preview.preview.mutations],
        baseRevision: preview.preview.baseRevision,
        label: preview.preview.label,
      });
      if (result.revision === undefined) {
        // A dry run that came back without a revision means the batch did not land; the
        // preview stays open so the operator can retry rather than silently losing it.
        dispatch({ type: 'applyFailed', error: 'the server did not commit this batch' });
        return;
      }
      workbench.replace(result.graph, result.blackboard, result.canUndo);
      dispatch({
        type: 'applied',
        revision: result.revision,
        canUndo: result.canUndo,
        diff: result.diff,
      });
    } catch (cause) {
      if (cause instanceof ApiRequestError && cause.status === 409) {
        await reloadAfterConflict();
        return;
      }
      dispatch({ type: 'applyFailed', error: messageOf(cause) });
    }
  }, [preview.preview, workbench, reloadAfterConflict]);

  const handleUndo = useCallback(async () => {
    dispatch({ type: 'applyStarted' });
    try {
      const result = await undoWorkbench({ baseRevision: preview.revision });
      workbench.replace(result.graph, result.blackboard, result.canUndo);
      dispatch({
        type: 'undone',
        revision: result.revision,
        canUndo: result.canUndo,
        diff: result.diff,
      });
    } catch (cause) {
      if (cause instanceof ApiRequestError && cause.status === 409) {
        await reloadAfterConflict();
        return;
      }
      dispatch({ type: 'applyFailed', error: messageOf(cause) });
    }
  }, [preview.revision, workbench, reloadAfterConflict]);

  const handleBootstrap = useCallback(async () => {
    setBootstrapping(true);
    setShellError(null);
    try {
      await saveWorkbench({
        graph: starterGraph(),
        blackboard: starterBlackboard(),
        positions: STARTER_POSITIONS,
        baseRevision: 0,
      });
      // The reload is what makes the bootstrap authoritative: the server may normalise the
      // graph (ids, defaults), and the client's copy must be the saved one, not the one it
      // just posted.
      const state = await workbench.reload();
      dispatch({ type: 'reset', revision: state.revision, canUndo: state.canUndo });
    } catch (cause) {
      reportError(cause);
    } finally {
      setBootstrapping(false);
    }
  }, [reportError, workbench]);

  const handleSave = useCallback(async () => {
    setShellError(null);
    try {
      const saved = await workbench.save(preview.revision);
      // A save is pushed onto the server's undo stack like any other edit, so Undo becomes
      // available even though this call reports only a revision.
      dispatch({ type: 'reset', revision: saved.revision, canUndo: true });
    } catch (cause) {
      if (cause instanceof ApiRequestError && cause.status === 409) {
        await reloadAfterConflict();
        return;
      }
      reportError(cause);
    }
  }, [preview.revision, reloadAfterConflict, reportError, workbench]);

  const handleStartRun = useCallback(
    async (acknowledgeWarnings: boolean) => {
      if (graph === null) return;
      const gate = canRun(graph);
      // Only `incompatible` blocks. A warning is the operator's call, so it becomes a
      // confirmation instead of a refusal — otherwise the acknowledge path is unreachable.
      if (!gate.ok) {
        setRunGate({ kind: 'blocked', reasons: gate.reasons });
        return;
      }
      const warnings = validateTypes(graph)
        .filter((diagnostic) => diagnostic.state === 'warning')
        .map((diagnostic) => diagnostic.message);
      if (warnings.length > 0 && !acknowledgeWarnings) {
        setRunGate({ kind: 'warn', reasons: warnings });
        return;
      }

      setStarting(true);
      setShellError(null);
      try {
        const started = await startRun(acknowledgeWarnings ? { acknowledgeWarnings: true } : {});
        setSelectedRunId(started.runId);
        setRuns(await listRuns());
        setRunGate(null);
      } catch (cause) {
        reportError(cause);
      } finally {
        setStarting(false);
      }
    },
    [graph, reportError],
  );

  const handleTidy = useCallback(async () => {
    if (graph === null) return;
    setTidying(true);
    setShellError(null);
    try {
      // ELK lays out the *whole* graph, so overlaps are relaxed after it, not before: the
      // relaxation pass exists for cards whose real height exceeds the box ELK was given.
      workbench.setPositions(relaxOverlaps(await layoutGraph(graph)));
    } catch (cause) {
      reportError(cause);
    } finally {
      setTidying(false);
    }
  }, [graph, reportError, workbench]);

  const withNode = useCallback(
    async (nodeId: string, action: (targetRunId: string, targetNodeId: string) => Promise<void>) => {
      if (runId === null) return;
      setShellError(null);
      try {
        await action(runId, nodeId);
      } catch (cause) {
        reportError(cause);
      }
    },
    [runId, reportError],
  );

  const sendDecision = useCallback(
    async (submission: ApprovalSubmission) => {
      if (runId === null) return;
      setDecisionPending(true);
      setDecisionError(null);
      try {
        await submitApproval({
          runId,
          nodeId: submission.nodeId,
          attempt: submission.attempt,
          decision: submission.decision,
          actorId: ACTOR_ID,
          idempotencyKey: submission.idempotencyKey,
          ...(submission.selectedBranchNodeId === undefined
            ? {}
            : { selectedBranchNodeId: submission.selectedBranchNodeId }),
          ...(submission.revisionInstruction === undefined
            ? {}
            : { revisionInstruction: submission.revisionInstruction }),
        });
      } catch (cause) {
        setDecisionError(messageOf(cause));
      } finally {
        setDecisionPending(false);
      }
    },
    [runId],
  );

  const handleCardDecision = useCallback(
    (nodeId: string, decision: ApprovalDecision, options: DecisionOptions) => {
      const attempt = run?.nodes.find((node) => node.nodeId === nodeId)?.attempt ?? 0;
      void sendDecision({
        nodeId,
        attempt,
        decision,
        idempotencyKey: options.idempotencyKey,
        ...(options.selectedBranchNodeId === undefined
          ? {}
          : { selectedBranchNodeId: options.selectedBranchNodeId }),
        ...(options.revisionInstruction === undefined
          ? {}
          : { revisionInstruction: options.revisionInstruction }),
      });
    },
    [run, sendDecision],
  );

  const handleConnectEdge = useCallback(
    (source: string, target: string, slot: string) => {
      // The canvas already refused an incompatible drop, so this is the accepted path:
      // it still goes through the server, which is the only authority on the edge id and
      // on whether the slot is still free.
      void propose(
        [{ kind: 'connect', edge: { source, target, slot } }],
        `connect ${source} → ${target}`,
      );
    },
    [propose],
  );

  const handleLoadPreview = useCallback(
    (nodeId: string) => {
      const artifactId = run?.nodes.find((node) => node.nodeId === nodeId)?.artifact?.artifactId;
      if (artifactId === undefined) return;
      getArtifactPreview(artifactId)
        .then((result) => setPreviews((current) => ({ ...current, [nodeId]: result })))
        .catch((cause: unknown) => {
          setPreviewErrors((current) => ({ ...current, [nodeId]: messageOf(cause) }));
        });
    },
    [run],
  );

  const handleEditArtifactType = useCallback(
    (nodeId: string, dataType: DataTypeSpec) => {
      void propose([{ kind: 'updateArtifactType', nodeId, dataType }], `retype ${nodeId}`);
    },
    [propose],
  );

  const handleLinkingAction = useCallback(
    (action: LinkingAction) => {
      const mutation = linkingMutation(action);
      if (mutation !== null) {
        void propose([mutation], action.label);
        return;
      }
      // Everything else needs a proposal the agent makes: a hand-built mutation for a
      // skill swap or an inserted adapter would be guessing at a contract. Opening the
      // node-scoped panel is the honest handoff.
      setAgentNodeId(action.nodeId);
    },
    [propose],
  );

  const submitAgent = useCallback(
    async (
      scope: AgentScope,
      instruction: string,
      mode: AgentMode,
    ) => {
      setAgentPending(true);
      setAgentError(null);
      setAgentReply(null);
      setLastAgent(instruction);
      try {
        const reply = await agentMutate({
          scope,
          instruction,
          baseRevision: preview.revision,
          ...(runId === null ? {} : { runId }),
        });
        setAgentReply(reply);
        // A runtime reply is a steering instruction, not a draft edit: it must never be
        // routed into the preview machine, or Apply would write an empty batch.
        if (reply.steering !== undefined) {
          setAgentMessages((current) => [
            ...current,
            {
              id: `assistant-${String(current.length)}`,
              role: 'assistant',
              text: `Steering ${reply.steering?.nodeId ?? 'the node'} on run ${reply.steering?.runId ?? ''}: ${reply.steering?.instruction ?? instruction}`,
            },
          ]);
          return;
        }
        setAgentMessages((current) => [
          ...current,
          { id: `assistant-${String(current.length)}`, role: 'assistant', text: reply.summary },
        ]);
        if (reply.mutations.length > 0) {
          await propose(reply.mutations, `${mode} agent edit`, reply);
        }
      } catch (cause) {
        if (cause instanceof ApiRequestError && cause.status === 409) {
          await reloadAfterConflict();
          return;
        }
        setAgentError(messageOf(cause));
      } finally {
        setAgentPending(false);
      }
    },
    [preview.revision, propose, reloadAfterConflict, runId],
  );

  const handleGraphAgentSubmit = useCallback(
    async (text: string) => {
      setAgentMessages((current) => [
        ...current,
        { id: `user-${String(current.length)}`, role: 'user', text },
      ]);
      await submitAgent({ kind: 'graph' }, text, 'design');
    },
    [submitAgent],
  );

  /**
   * Blackboard edits arrive once per keystroke, so they are debounced into one proposal.
   *
   * They go through the same preview machine as every other edit rather than writing
   * directly. Two reasons, and the second is the one that forced it: a blackboard entry has
   * no shape to diff, so "just write it" looks tempting — but a direct write would advance
   * the revision underneath an open preview and silently discard it. One machine means the
   * revision only ever moves by an operator's explicit Apply.
   */
  const handleBlackboardChange = useCallback(
    (next: BlackboardSnapshot) => {
      workbench.setBlackboard(next);
      if (blackboardTimer.current !== null) clearTimeout(blackboardTimer.current);
      blackboardTimer.current = setTimeout(() => {
        void propose(
          [{ kind: 'setBlackboard', entries: next.entries, assetUris: next.assetUris }],
          'edit the blackboard',
        );
      }, BLACKBOARD_DEBOUNCE_MS);
    },
    [propose, workbench],
  );

  const highlight: FlowHighlight = useMemo(() => {
    // After an apply the diff stays highlighted so the operator can see what landed, but a
    // new proposal replaces it: two diffs on screen at once would describe states that never
    // coexisted.
    const diff = preview.preview?.diff ?? preview.lastDiff;
    if (diff === null || graph === null) return emptyHighlight();
    return highlightFromDiff(diff, graph);
  }, [preview.preview, preview.lastDiff, graph]);

  const diagnostics = preview.preview?.diagnostics ?? [];

  const drawerNode =
    graph === null || drawer === null
      ? undefined
      : graph.nodes.find((node) => node.id === drawer.nodeId && node.nodeType === 'step');

  const agentNode =
    graph === null || agentNodeId === null
      ? undefined
      : graph.nodes.find((node) => node.id === agentNodeId);

  /**
   * The step whose source the side panel describes.
   *
   * Keyed on the selection, not on `agentNodeId`: "what am I running here, and may I change
   * it?" is a question about the card the operator has picked, and it has to be answerable
   * before they have opened any dialog. The agent panel is keyed separately because opening
   * it is an explicit act.
   */
  const selectedNode =
    graph === null || selectedNodeId === null
      ? undefined
      : graph.nodes.find((node) => node.id === selectedNodeId);

  if (workbench.loading) {
    return <main className="slc-app slc-app--loading">Loading workbench…</main>;
  }

  if (workbench.missing) {
    return (
      <main className="slc-app slc-app--empty">
        <h1>No draft yet</h1>
        <p>
          This workspace has never been saved, so there is no graph to show. Start from the
          Xiaohongshu card pipeline — brief → note → cover — and edit it from there.
        </p>
        <button
          type="button"
          className="slc-toolbar__primary"
          onClick={() => void handleBootstrap()}
          disabled={bootstrapping}
        >
          {bootstrapping ? 'Creating…' : 'Create the starter draft'}
        </button>
        {shellError === null ? null : <p className="slc-banner slc-banner--error">{shellError}</p>}
      </main>
    );
  }

  if (graph === null || blackboard === null) {
    return (
      <main className="slc-app slc-app--error">
        <h1>Workbench unavailable</h1>
        <p>{workbench.error ?? 'the server returned no workbench state'}</p>
        <button type="button" onClick={() => void workbench.reload()}>
          Retry
        </button>
      </main>
    );
  }

  const busy = preview.status !== 'idle';

  return (
    <main className="slc-app">
      <header className="slc-toolbar">
        <h1 className="slc-toolbar__title">SecondLoop</h1>

        <button
          type="button"
          className="slc-toolbar__primary"
          onClick={() => void handleStartRun(false)}
          disabled={starting}
        >
          {starting ? 'Starting…' : 'Start run'}
        </button>

        <button type="button" onClick={() => void handleTidy()} disabled={tidying}>
          {tidying ? 'Tidying…' : 'Tidy up'}
        </button>

        <button type="button" onClick={() => void handleSave()} disabled={workbench.dirty === false}>
          {workbench.dirty ? 'Save draft *' : 'Save draft'}
        </button>

        <button
          type="button"
          onClick={() => void handleUndo()}
          disabled={!preview.canUndo || busy}
          title="Undo the last batch the server committed"
        >
          Undo
        </button>

        <label className="slc-toolbar__runs">
          <span>Run</span>
          <select
            value={selectedRunId ?? ''}
            onChange={(event) => {
              setSelectedRunId(event.target.value === '' ? null : event.target.value);
              setSelectedNodeId(null);
              setTraceNodeId(null);
            }}
          >
            <option value="">none</option>
            {runs.map((candidate) => (
              <option key={candidate.runId} value={candidate.runId}>
                {candidate.runId} · {candidate.status}
              </option>
            ))}
          </select>
        </label>

        <span className={`slc-badge slc-badge--${run?.status ?? 'idle'}`}>
          {run === null ? 'no run' : run.status}
        </span>

        <span
          className={`slc-badge slc-badge--${
            selectedRunId === null ? 'idle' : stream.connected ? 'live' : 'reconnecting'
          }`}
        >
          {selectedRunId === null
            ? 'no stream'
            : stream.connected
              ? `live · seq ${String(stream.lastSeq)}`
              : 'reconnecting'}
        </span>

        <span className="slc-toolbar__rev">rev {preview.revision}</span>
      </header>

      {preview.lastDiff === null || preview.preview !== null ? null : (
        <p className="slc-banner slc-banner--info">
          Highlighting what the last batch changed.{' '}
          <button type="button" onClick={() => dispatch({ type: 'dismissDiff' })}>
            Clear
          </button>
        </p>
      )}
      {preview.conflict === null ? null : (
        <p className="slc-banner slc-banner--warn">
          This draft moved on the server. Reloaded the newer revision; re-apply your edit.
        </p>
      )}
      {workbench.error === null ? null : (
        <p className="slc-banner slc-banner--error">{workbench.error}</p>
      )}
      {shellError === null ? null : <p className="slc-banner slc-banner--error">{shellError}</p>}
      {stream.error === null ? null : <p className="slc-banner slc-banner--warn">{stream.error}</p>}
      {preview.error === null ? null : <p className="slc-banner slc-banner--error">{preview.error}</p>}
      {skillsError === null ? null : <p className="slc-banner slc-banner--warn">{skillsError}</p>}

      {runGate === null ? null : (
        <div
          className={`slc-gate slc-gate--${runGate.kind}`}
          role="alertdialog"
          aria-label="Run gate"
        >
          <h2>
            {runGate.kind === 'blocked'
              ? 'This graph cannot run yet'
              : 'This graph will run with warnings'}
          </h2>
          <ul>
            {runGate.reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
          <div className="slc-gate__actions">
            {runGate.kind === 'warn' ? (
              <button type="button" onClick={() => void handleStartRun(true)} disabled={starting}>
                Run anyway
              </button>
            ) : (
              // No override on a hard block: the fix is on the canvas, so the dialog points
              // there and closes rather than offering a request the server will refuse.
              <button
                type="button"
                onClick={() => {
                  setRunGate(null);
                  setSelectedNodeId(graph.nodes[0]?.id ?? null);
                }}
              >
                Show me on the canvas
              </button>
            )}
            <button type="button" onClick={() => setRunGate(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      <div className="slc-layout">
        <section className="slc-layout__canvas" aria-label="Graph canvas">
          <Canvas
            graph={graph}
            positions={workbench.positions}
            run={run}
            events={stream.events}
            previews={previews}
            previewErrors={previewErrors}
            selectedNodeId={selectedNodeId}
            highlight={highlight}
            diagnostics={diagnostics}
            onPositionsChange={(positions: CanvasPositions) => workbench.setPositions(positions)}
            onConnectEdge={handleConnectEdge}
            onSelectNode={setSelectedNodeId}
            onRerun={(nodeId) => void withNode(nodeId, rerunNode)}
            onAbort={(nodeId) => void withNode(nodeId, abortNode)}
            onSteer={(nodeId, instruction) =>
              void withNode(nodeId, (targetRunId, targetNodeId) =>
                steerNode(targetRunId, targetNodeId, { instruction }),
              )
            }
            onDecision={handleCardDecision}
            onOpenTrace={setTraceNodeId}
            onOpenConfig={(nodeId) => setDrawer({ nodeId, mode: 'config' })}
            onOpenAgent={setAgentNodeId}
            onEditArtifactType={handleEditArtifactType}
            onLoadPreview={handleLoadPreview}
            onError={(error) => setShellError(error.message)}
          />
          <MetaAgentComposer
            messages={agentMessages}
            onSubmit={(text) => void handleGraphAgentSubmit(text)}
            pending={agentPending}
            disabled={starting}
          />
        </section>

        <aside className="slc-layout__side">
          <BlackboardPanel
            blackboard={blackboard}
            onChange={handleBlackboardChange}
            dirty={workbench.dirty}
          />

          <ApprovalPanel
            run={run}
            activeNodeId={selectedNodeId}
            streams={streams}
            pending={decisionPending}
            error={decisionError}
            onSelectNode={setSelectedNodeId}
            onSubmit={(submission) => void sendDecision(submission)}
          />

          <LinkingPanel
            graph={graph}
            selectedNodeId={selectedNodeId}
            onAction={handleLinkingAction}
            busy={busy}
            error={null}
          />

          {selectedNode === undefined || selectedNode.nodeType !== 'step' ? null : (
            <SkillVariantPanel
              node={selectedNode}
              skills={skills}
              // Each door opens the drawer in the mode that door is about. A parameter tune
              // and an instruction rewrite take different mutation paths (an override vs a
              // private fork), so routing them both to one generic form would leave the
              // operator unable to tell which one they are doing — the exact confusion this
              // panel exists to prevent.
              onOpenConfig={() => setDrawer({ nodeId: selectedNode.id, mode: 'config' })}
              onFork={() => setDrawer({ nodeId: selectedNode.id, mode: 'contract' })}
              onPromote={() => setDrawer({ nodeId: selectedNode.id, mode: 'publish' })}
              onExportLight={() => setDrawer({ nodeId: selectedNode.id, mode: 'publish' })}
              busy={busy}
              error={null}
            />
          )}

          {agentNode === undefined ? null : (
            <AgentPanel
              nodeId={agentNode.id}
              nodeLabel={agentNode.label}
              runId={runId}
              nodeIsStep={agentNode.nodeType === 'step'}
              busy={agentPending}
              error={agentError}
              reply={agentReply}
              onSubmit={(resolved, instruction, mode) => {
                if (resolved.ok) void submitAgent(resolved.scope, instruction, mode);
              }}
              onClose={() => setAgentNodeId(null)}
            />
          )}

          {preview.preview === null ? null : (
            <DiffPreview
              label={preview.preview.label}
              {...(preview.preview.summary === undefined
                ? {}
                : { summary: preview.preview.summary })}
              diff={preview.preview.diff}
              graph={graph.nodes}
              diagnostics={preview.preview.diagnostics}
              issues={preview.preview.issues}
              conflicts={preview.preview.conflicts}
              canApply={canApply(preview)}
              busy={busy}
              error={preview.error}
              onApply={() => void applyPreview()}
              onCancel={() => dispatch({ type: 'cancelled' })}
              // The only sanctioned response to a conflict. It re-asks the same instruction
              // at graph scope, where the agent is allowed to touch the neighbours it
              // refused to touch from a node scope. Nothing is repaired behind the
              // operator's back, and the result arrives as a new preview.
              {...(lastAgent === null || preview.preview.conflicts.length === 0
                ? {}
                : {
                    onWiden: () => {
                      void submitAgent({ kind: 'graph' }, lastAgent, 'design');
                    },
                  })}
            />
          )}
        </aside>
      </div>

      {drawerNode === undefined || drawerNode.nodeType !== 'step' || drawer === null ? null : (
        <ConfigDrawer
          node={drawerNode}
          mode={drawer.mode}
          skills={skills}
          busy={busy}
          // A failed dry run reports here rather than only in the banner behind the drawer:
          // the drawer is where the operator is looking, and losing the form they filled in
          // to chase an error message would be the worst possible response to a bad value.
          error={preview.error}
          onClose={() => setDrawer(null)}
          onPropose={(mutations, label) => {
            void propose(mutations, label);
          }}
        />
      )}

      <TracePanel run={run} nodeId={traceNodeId} onClose={() => setTraceNodeId(null)} />
    </main>
  );
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export default App;
