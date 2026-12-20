import { lazy, Suspense, useEffect, useState } from 'react';
import { WorkflowAgentTriggerSurface } from './WorkflowAgentTriggerSurface.js';
import type { WorkflowAgentPanelProps } from './workflow-agent-shared.js';

/**
 * The workflow agent panel — light shell.
 *
 * The collapsed trigger and the heavy conversation body are split on purpose: `useChat`,
 * the AI SDK, zod and the Markdown renderer all live in `WorkflowAgentPanelBody`, which is
 * loaded lazily. A first paint that never opens the agent therefore downloads none of them.
 *
 * `activated` latches on the first open and never resets, so once the body is loaded it stays
 * mounted: collapsing the panel hides it (the body renders the trigger while closed) but does
 * not unmount `useChat`, which is what keeps a background streaming turn alive and lets the
 * collapsed capsule show its "running" pulse.
 */

const LazyBody = lazy(async () => {
  const module = await import('./WorkflowAgentPanelBody.js');
  return { default: module.WorkflowAgentPanelBody };
});

export type { WorkflowAgentPanelProps } from './workflow-agent-shared.js';

export function WorkflowAgentPanel(props: WorkflowAgentPanelProps) {
  const [activated, setActivated] = useState(props.open);

  useEffect(() => {
    if (props.open) setActivated(true);
  }, [props.open]);

  if (!activated) {
    return (
      <WorkflowAgentTriggerSurface
        running={false}
        hasOpenPreview={props.hasOpenPreview}
        suppressed={props.suppressed}
        onOpen={() => {
          setActivated(true);
          props.onOpen();
        }}
        portalTarget={props.triggerPortalTarget}
      />
    );
  }

  return (
    <Suspense fallback={<WorkflowAgentTriggerSurface running={false} hasOpenPreview={props.hasOpenPreview} suppressed={props.suppressed} onOpen={props.onOpen} portalTarget={props.triggerPortalTarget} />}>
      <LazyBody {...props} />
    </Suspense>
  );
}
