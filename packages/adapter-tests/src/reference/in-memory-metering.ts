import type { MeteringPort } from '@secondloop/core';
import { makeUsageReport } from '../fixtures.js';
import type { LedgerMeteringFixture } from '../metering.suite.js';
import { uniqueId } from '../support.js';

// ------------------------------------------------------------------- metering

const STARTING_BALANCE = 10_000;

interface ReservationRecord {
  reservationId: string;
  userId: string;
  estimatedCredits: number;
  closed: boolean;
}

interface AccountRecord {
  balance: number;
  reserved: number;
}

function createAccountLedger() {
  const accounts = new Map<string, AccountRecord>();
  const reservations = new Map<string, ReservationRecord>();
  const reserveKeys = new Map<string, string>();
  const closeKeys = new Set<string>();

  function account(userId: string): AccountRecord {
    const found = accounts.get(userId);
    if (found !== undefined) return found;
    const created: AccountRecord = { balance: STARTING_BALANCE, reserved: 0 };
    accounts.set(userId, created);
    return created;
  }

  return { accounts, reservations, reserveKeys, closeKeys, account };
}

/** Cloud-shaped meter: a real ledger with holds, settles and releases. */
export function createLedgerMetering(): LedgerMeteringFixture {
  const ledger = createAccountLedger();

  const metering: MeteringPort = {
    async reserveQuota(params) {
      const existing = ledger.reserveKeys.get(params.idempotencyKey);
      if (existing !== undefined) {
        return { ok: true, reservationId: existing };
      }

      const account = ledger.account(params.userId);
      if (account.balance < params.estimatedCredits) {
        return { ok: false };
      }

      const reservationId = uniqueId('reservation');
      account.balance -= params.estimatedCredits;
      account.reserved += params.estimatedCredits;
      ledger.reservations.set(reservationId, {
        reservationId,
        userId: params.userId,
        estimatedCredits: params.estimatedCredits,
        closed: false,
      });
      ledger.reserveKeys.set(params.idempotencyKey, reservationId);
      return { ok: true, reservationId };
    },

    async settleReservation(params): Promise<void> {
      if (ledger.closeKeys.has(params.idempotencyKey)) return;
      ledger.closeKeys.add(params.idempotencyKey);
      const reservation = ledger.reservations.get(params.reservationId);
      if (reservation === undefined || reservation.closed) return;
      reservation.closed = true;
      const account = ledger.account(reservation.userId);
      account.reserved -= reservation.estimatedCredits;
      account.balance -= params.actualUsage.estimatedCostUsdMicros ?? 0;
    },

    async releaseReservation(params): Promise<void> {
      if (ledger.closeKeys.has(params.idempotencyKey)) return;
      ledger.closeKeys.add(params.idempotencyKey);
      const reservation = ledger.reservations.get(params.reservationId);
      if (reservation === undefined || reservation.closed) return;
      reservation.closed = true;
      const account = ledger.account(reservation.userId);
      account.reserved -= reservation.estimatedCredits;
      account.balance += reservation.estimatedCredits;
    },
  };

  return {
    metering,
    async readCredits(userId: string) {
      const account = ledger.account(userId);
      return { balance: account.balance, reserved: account.reserved };
    },
  };
}

/** Self-hosted meter: nothing to charge, so it never refuses work. */
export function createPassthroughMetering(): MeteringPort {
  return {
    async reserveQuota() {
      return { ok: true, reservationId: uniqueId('passthrough') };
    },
    async settleReservation(): Promise<void> {
      // No ledger on a self-hosted install.
    },
    async releaseReservation(): Promise<void> {
      // No ledger on a self-hosted install.
    },
  };
}

/** Convenience for local debugging: a fully wired set of reference ports. */
