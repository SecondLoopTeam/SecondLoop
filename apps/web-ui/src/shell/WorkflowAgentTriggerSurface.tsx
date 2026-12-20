import { createPortal } from 'react-dom';
import { WorkflowAgentTrigger } from './CanvasFloating.js';

export interface WorkflowAgentTriggerSurfaceProps {
  /** True while the panel is collapsed but the agent is still streaming a turn. */
  running: boolean;
  /** True while a diff preview is open; the capsule escapes to the top safe area. */
  hasOpenPreview?: boolean;
  /** Hide the capsule while the run-data panel is expanded. */
  suppressed?: boolean;
  /**
   * The element (inside the canvas bottom dock) the capsule should be portaled into. When
   * set, the capsule becomes a plain flex child of the dock and the dock owns its position.
   */
  portalTarget?: HTMLElement | null;
  onOpen(): void;
}

/**
 * Renders the collapsed agent capsule where it belongs in the DOM.
 *
 * The capsule's state (`useChat`, the streaming `running` pulse) lives in the panel body, so
 * its React ownership has to stay there. Only its *position* moves: the bottom-centre dock
 * lives inside the visible canvas `<section>`, while the panel is a sibling of that section,
 * so a portal is what lets the capsule share one centred row with the run-data capsule and be
 * measured against the visible canvas (not the whole row, which also holds the settings rail
 * and the right-hand drawers).
 *
 * A diff sheet opening over the canvas floor is the one exception: the capsule escapes to the
 * top safe area as an absolutely positioned element anchored to the canvas row, so it is
 * rendered in place rather than portaled into the bottom dock (which the sheet covers).
 */
export function WorkflowAgentTriggerSurface(props: WorkflowAgentTriggerSurfaceProps) {
  if (props.hasOpenPreview === true) {
    return (
      <WorkflowAgentTrigger
        running={props.running}
        hasOpenPreview
        suppressed={props.suppressed}
        onOpen={props.onOpen}
      />
    );
  }
  if (props.portalTarget != null) {
    return createPortal(
      <WorkflowAgentTrigger
        running={props.running}
        suppressed={props.suppressed}
        onOpen={props.onOpen}
        docked
      />,
      props.portalTarget,
    );
  }
  // Before the dock has registered a target (the very first commit, or the blank workbench
  // which renders no dock), fall back to the inline capsule so the entry point is never gone.
  return (
    <WorkflowAgentTrigger
      running={props.running}
      suppressed={props.suppressed}
      onOpen={props.onOpen}
    />
  );
}
