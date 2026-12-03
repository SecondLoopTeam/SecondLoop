import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ApprovalDecision, CanvasPositions, GraphIR, RunSummary } from '@secondloop/core';
import {
  ApprovalPanel,
  BlackboardPanel,
  Canvas,
  deriveNodeStreams,
  layoutGraph,
  relaxOverlaps,
  MetaAgentComposer,
  useRunStream,
  useWorkbench,
} from '@secondloop/ui-canvas';
import type {
  ApprovalSubmission,
  DecisionOptions,
  MetaAgentMessage,
} from '@secondloop/ui-canvas';
import {
  abortNode,
  getWorkbench,
  listRuns,
  operatorToken,
  rerunNode,
  saveWorkbench,
  startRun,
  steerNode,
  submitApproval,
} from './api.js';
import { TracePanel } from './TracePanel.js';
import { useRunView } from './useRunView.js';

/**
 * The workbench shell.
 *
 * Three regions: the canvas, the blackboard, and the approval panel. Every network call
 * lives here rather than in the canvas package, so the canvas components stay usable
 * with a different transport, in a test, or on their own.
 */

/** Single-operator self-host has no auth, so the actor is a fixed label. */
const ACTOR_ID = 'local-operator';

/** A run only appears in the list when something starts one; polling is the simplest
 *  way to notice a run started from a script or another tab. */
const RUNS_POLL_MS = 5000;

export function App() {
  const workbenchApi = useMemo(() => ({ load: getWorkbench, save: saveWorkbench }), []);
  const workbench = useWorkbench(workbenchApi);

  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null);
  const [traceNodeId, setTraceNodeId] = useState<string | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [decisionPending, setDecisionPending] = useState(false);
  const [shellError, setShellError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [tidying, setTidying] = useState(false);
  const [agentMessages, setAgentMessages] = useState<MetaAgentMessage[]>([]);
  const [agentPending, setAgentPending] = useState(false);

  // The token is needed by the stream too: EventSource cannot send an auth header.
  const stream = useRunStream(selectedRunId, { token: operatorToken() });
  const { run: fetchedRun } = useRunView(selectedRunId, stream.events);
  const streams = useMemo(() => deriveNodeStreams(stream.events), [stream.events]);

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

  // Follow the newest run, but never override a selection the operator made by hand.
  useEffect(() => {
    if (selectedRunId !== null) return;
    const newest = runs[0];
    if (newest === undefined) return;
    setSelectedRunId(newest.runId);
  }, [runs, selectedRunId]);

  const graph = workbench.graph;
  const blackboard = workbench.blackboard;
  // A `RunView` fetched for the previous selection stays in state until the next fetch
  // resolves. Acting on it would post decisions to the run the operator just left, so
  // only a view that matches the current selection is used at all.
  const run = fetchedRun !== null && fetchedRun.runId === selectedRunId ? fetchedRun : null;
  const runId = run?.runId ?? null;

  const reportError = useCallback((cause: unknown) => {
    setShellError(cause instanceof Error ? cause.message : String(cause));
  }, []);

  const handleStartRun = useCallback(async () => {
    setStarting(true);
    setShellError(null);
    try {
      const started = await startRun({});
      setSelectedRunId(started.runId);
      setRuns(await listRuns());
    } catch (cause) {
      reportError(cause);
    } finally {
      setStarting(false);
    }
  }, [reportError]);

  /**
   * The meta-agent turn.
   *
   * It is a starting point, not a chat product: the operator types what they want and the
   * shell starts a run with it. The instruction is written to the blackboard first, because
   * that is what the graph's nodes actually read — posting it as a message alone would show
   * a conversation that has no effect on the run.
   */
  const handleAgentSubmit = useCallback(
    async (text: string) => {
      setAgentMessages((current) => [
        ...current,
        { id: `user-${String(current.length)}`, role: 'user', text },
      ]);
      setAgentPending(true);
      setShellError(null);
      try {
        const current = workbench.blackboard;
        if (current === null) throw new Error('the workbench has not loaded yet');
        // The setters only mark the draft dirty; `startRun` reads the *saved* draft on the
        // server, so a topic that was never saved is silently dropped and the run goes out
        // with whatever topic was there before.
        workbench.setBlackboard({
          ...current,
          entries: { ...current.entries, topic: text },
        });
        await workbench.save();
        const started = await startRun({});
        setSelectedRunId(started.runId);
        setRuns(await listRuns());
        setAgentMessages((current) => [
          ...current,
          {
            id: `assistant-${String(current.length)}`,
            role: 'assistant',
            text: `Started a run with that topic. Watching run ${started.runId.slice(0, 8)}.`,
          },
        ]);
      } catch (cause) {
        reportError(cause);
        setAgentMessages((current) => [
          ...current,
          {
            id: `assistant-${String(current.length)}`,
            role: 'assistant',
            text: `Could not start a run: ${cause instanceof Error ? cause.message : String(cause)}`,
          },
        ]);
      } finally {
        setAgentPending(false);
      }
    },
    [reportError, workbench],
  );

  const handleTidy = useCallback(async () => {
    if (graph === null) return;
    setTidying(true);
    setShellError(null);
    try {
      // ELK gives the reading order; the relaxation pass only separates cards that the
      // layered algorithm still packed closer than the card height allows.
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
    async (
      nodeId: string,
      decision: ApprovalDecision,
      idempotencyKey: string,
      options?: { selectedBranchNodeId?: string; revisionInstruction?: string },
    ) => {
      if (runId === null) return;
      setDecisionPending(true);
      setDecisionError(null);
      try {
        await submitApproval(runId, nodeId, {
          decision,
          actorId: ACTOR_ID,
          idempotencyKey,
          ...(options?.selectedBranchNodeId === undefined
            ? {}
            : { selectedBranchNodeId: options.selectedBranchNodeId }),
          ...(options?.revisionInstruction === undefined
            ? {}
            : { revisionInstruction: options.revisionInstruction }),
        });
      } catch (cause) {
        setDecisionError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setDecisionPending(false);
      }
    },
    [runId],
  );

  /** A card has no revision box, so its rejection carries no instruction. */
  const handleCardDecision = useCallback(
    (nodeId: string, decision: ApprovalDecision, options: DecisionOptions) => {
      void sendDecision(nodeId, decision, options.idempotencyKey, {
        ...(options.selectedBranchNodeId === undefined
          ? {}
          : { selectedBranchNodeId: options.selectedBranchNodeId }),
      });
    },
    [sendDecision],
  );

  const handlePanelSubmit = useCallback(
    (submission: ApprovalSubmission) => {
      void sendDecision(submission.nodeId, submission.decision, submission.idempotencyKey, {
        ...(submission.selectedBranchNodeId === undefined
          ? {}
          : { selectedBranchNodeId: submission.selectedBranchNodeId }),
        ...(submission.revisionInstruction === undefined
          ? {}
          : { revisionInstruction: submission.revisionInstruction }),
      });
    },
    [sendDecision],
  );

  const handleConnectEdge = useCallback(
    (source: string, target: string) => {
      if (graph === null) return;
      const id = `e-${source}-${target}`;
      if (graph.edges.some((edge) => edge.id === id)) return;
      const next: GraphIR = {
        ...graph,
        edges: [...graph.edges, { id, source, target, kind: 'data', inputSlot: 'default' }],
      };
      workbench.setGraph(next);
    },
    [graph, workbench],
  );

  const handlePositionsChange = useCallback(
    (positions: CanvasPositions) => workbench.setPositions(positions),
    [workbench],
  );

  if (workbench.loading) {
    return <main className="slc-app slc-app--loading">Loading workbench…</main>;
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

  return (
    <main className="slc-app">
      <header className="slc-toolbar">
        <h1 className="slc-toolbar__title">SecondLoop</h1>

        <button
          type="button"
          className="slc-toolbar__primary"
          onClick={() => void handleStartRun()}
          disabled={starting}
        >
          {starting ? 'Starting…' : 'Start run'}
        </button>

        <button type="button" onClick={() => void handleTidy()} disabled={tidying}>
          {tidying ? 'Tidying…' : 'Tidy up'}
        </button>

        <button type="button" onClick={() => void workbench.save()} disabled={workbench.saving}>
          {workbench.saving ? 'Saving…' : workbench.dirty ? 'Save draft *' : 'Save draft'}
        </button>

        <label className="slc-toolbar__runs">
          <span>Run</span>
          <select
            value={selectedRunId ?? ''}
            onChange={(event) => {
              setSelectedRunId(event.target.value === '' ? null : event.target.value);
              setFocusedNodeId(null);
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
      </header>

      {workbench.conflict === null ? null : (
        <p className="slc-banner slc-banner--warn">{workbench.conflict}</p>
      )}
      {workbench.error === null ? null : (
        <p className="slc-banner slc-banner--error">{workbench.error}</p>
      )}
      {shellError === null ? null : <p className="slc-banner slc-banner--error">{shellError}</p>}
      {stream.error === null ? null : <p className="slc-banner slc-banner--warn">{stream.error}</p>}

      <div className="slc-layout">
        <section className="slc-layout__canvas" aria-label="Graph canvas">
          <Canvas
            graph={graph}
            positions={workbench.positions}
            run={run}
            events={stream.events}
            onPositionsChange={handlePositionsChange}
            onConnectEdge={handleConnectEdge}
            onRerun={(nodeId) => void withNode(nodeId, rerunNode)}
            onAbort={(nodeId) => void withNode(nodeId, abortNode)}
            onSteer={(nodeId, instruction) =>
              void withNode(nodeId, (targetRunId, targetNodeId) =>
                steerNode(targetRunId, targetNodeId, instruction),
              )
            }
            onDecision={handleCardDecision}
            onOpenTrace={setTraceNodeId}
            onError={(error) => setShellError(error.message)}
          />
          <MetaAgentComposer
            messages={agentMessages}
            onSubmit={(text) => void handleAgentSubmit(text)}
            pending={agentPending}
            disabled={starting}
          />
        </section>

        <aside className="slc-layout__side">
          <BlackboardPanel
            blackboard={blackboard}
            onChange={workbench.setBlackboard}
            dirty={workbench.dirty}
          />
          <ApprovalPanel
            run={run}
            activeNodeId={focusedNodeId}
            streams={streams}
            pending={decisionPending}
            error={decisionError}
            onSelectNode={setFocusedNodeId}
            onSubmit={handlePanelSubmit}
          />
        </aside>
      </div>

      <TracePanel run={run} nodeId={traceNodeId} onClose={() => setTraceNodeId(null)} />
    </main>
  );
}

export default App;
