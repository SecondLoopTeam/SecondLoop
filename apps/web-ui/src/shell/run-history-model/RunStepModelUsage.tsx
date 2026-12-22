import type { RunStepModelSnapshot } from '@secondloop/core';
import type { JSX } from 'react';
import { formatStepModelUsage } from './format.js';

export interface RunStepModelUsageProps {
  snapshot?: RunStepModelSnapshot | null;
  /** Compact styling for dense history lists; the text stays identical. */
  compact?: boolean;
  className?: string;
}

/** 「本次使用：<渠道名> · <模型显示名>（思考档）」 line for one run step. */
export function RunStepModelUsage(props: RunStepModelUsageProps): JSX.Element {
  const text = formatStepModelUsage(props.snapshot);
  const classes =
    props.compact === true
      ? 'block truncate font-body-sm text-[11px] leading-4 text-text-muted'
      : 'break-words font-body-sm text-body-sm text-text-secondary';
  return (
    <p
      data-run-model-usage="true"
      title={text}
      className={props.className === undefined ? classes : `${classes} ${props.className}`}
    >
      {text}
    </p>
  );
}
