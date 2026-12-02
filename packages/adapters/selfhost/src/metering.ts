import type { MeteringPort } from '@secondloop/core';

/**
 * Self-hosted metering: a pass-through with no ledger.
 *
 * A self-hosted install bills nobody, so the honest implementation is "never refuse work".
 * The reservation id is still minted (not a constant) because the control plane records it
 * on the node execution and a constant would make two concurrent attempts indistinguishable
 * in the audit trail.
 */

export function createPassthroughMetering(): MeteringPort {
  let counter = 0;

  return {
    async reserveQuota(): Promise<{ ok: boolean; reservationId: string }> {
      counter += 1;
      return { ok: true, reservationId: `selfhost-passthrough-${counter.toString(36)}` };
    },

    async settleReservation(): Promise<void> {
      // No ledger on a self-hosted install.
    },

    async releaseReservation(): Promise<void> {
      // No ledger on a self-hosted install.
    },
  };
}
