import type { MeteringPort } from '@secondloop/core';
import { describe, expect, it } from 'vitest';
import { makeUsageReport } from './fixtures.js';
import { uniqueId } from './support.js';

export interface CreditSnapshot {
  /** Spendable credits left on the account. */
  balance: number;
  /** Credits currently held by open reservations. */
  reserved: number;
}

export interface LedgerMeteringFixture {
  metering: MeteringPort;
  readCredits(userId: string): Promise<CreditSnapshot>;
}

/**
 * Cloud-shaped metering: a real ledger. Every assertion below is about credits
 * actually moving, so this suite is only valid for an adapter that has a ledger.
 */
export function describeMeteringPortContract(
  name: string,
  factory: () => LedgerMeteringFixture | Promise<LedgerMeteringFixture>,
): void {
  describe(`MeteringPort ledger contract (${name})`, () => {
    it('reserveQuota grants a reservation with a non-empty reservationId', async () => {
      const { metering } = await factory();
      const result = await metering.reserveQuota({
        userId: uniqueId('user'),
        runId: uniqueId('run'),
        nodeId: 'node-a',
        attempt: 1,
        idempotencyKey: uniqueId('idem'),
        estimatedCredits: 100,
      });

      expect(result.ok).toBe(true);
      expect(typeof result.reservationId).toBe('string');
      expect((result.reservationId ?? '').length).toBeGreaterThan(0);
    });

    it('reserveQuota with the same idempotencyKey deducts exactly once', async () => {
      const { metering, readCredits } = await factory();
      const userId = uniqueId('user');
      const params = {
        userId,
        runId: uniqueId('run'),
        nodeId: 'node-a',
        attempt: 1,
        idempotencyKey: uniqueId('idem'),
        estimatedCredits: 100,
      };
      const before = await readCredits(userId);

      const first = await metering.reserveQuota(params);
      const second = await metering.reserveQuota(params);
      const third = await metering.reserveQuota(params);

      const after = await readCredits(userId);
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      expect(third.ok).toBe(true);
      expect(after.balance).toBe(before.balance - 100);
      expect(after.reserved).toBe(before.reserved + 100);
      // A replay must return the same hold, not open a second one.
      expect(second.reservationId).toBe(first.reservationId);
      expect(third.reservationId).toBe(first.reservationId);
    });

    it('reserveQuota with the same idempotencyKey under concurrent replay deducts exactly once', async () => {
      const { metering, readCredits } = await factory();
      const userId = uniqueId('user');
      const params = {
        userId,
        runId: uniqueId('run'),
        nodeId: 'node-a',
        attempt: 1,
        idempotencyKey: uniqueId('idem'),
        estimatedCredits: 250,
      };
      const before = await readCredits(userId);

      await Promise.all([
        metering.reserveQuota(params),
        metering.reserveQuota(params),
        metering.reserveQuota(params),
      ]);

      const after = await readCredits(userId);
      expect(after.balance).toBe(before.balance - 250);
      expect(after.reserved).toBe(before.reserved + 250);
    });

    it('reserveQuota with a different idempotencyKey deducts again', async () => {
      const { metering, readCredits } = await factory();
      const userId = uniqueId('user');
      const base = {
        userId,
        runId: uniqueId('run'),
        nodeId: 'node-a',
        attempt: 1,
        estimatedCredits: 60,
      };
      const before = await readCredits(userId);

      await metering.reserveQuota({ ...base, idempotencyKey: uniqueId('idem') });
      await metering.reserveQuota({ ...base, idempotencyKey: uniqueId('idem') });

      const after = await readCredits(userId);
      expect(after.balance).toBe(before.balance - 120);
      expect(after.reserved).toBe(before.reserved + 120);
    });

    it('releaseReservation returns the held credits to the balance', async () => {
      const { metering, readCredits } = await factory();
      const userId = uniqueId('user');
      const before = await readCredits(userId);
      const reservation = await metering.reserveQuota({
        userId,
        runId: uniqueId('run'),
        nodeId: 'node-a',
        attempt: 1,
        idempotencyKey: uniqueId('idem'),
        estimatedCredits: 400,
      });
      const held = await readCredits(userId);
      expect(held.balance).toBe(before.balance - 400);

      await metering.releaseReservation({
        reservationId: reservation.reservationId ?? '',
        idempotencyKey: uniqueId('idem-release'),
        reason: 'failed',
      });

      const after = await readCredits(userId);
      expect(after.balance).toBe(before.balance);
      expect(after.reserved).toBe(before.reserved);
    });

    it('releaseReservation is idempotent for a repeated release idempotencyKey', async () => {
      const { metering, readCredits } = await factory();
      const userId = uniqueId('user');
      const before = await readCredits(userId);
      const reservation = await metering.reserveQuota({
        userId,
        runId: uniqueId('run'),
        nodeId: 'node-a',
        attempt: 1,
        idempotencyKey: uniqueId('idem'),
        estimatedCredits: 300,
      });
      const release = {
        reservationId: reservation.reservationId ?? '',
        idempotencyKey: uniqueId('idem-release'),
        reason: 'aborted' as const,
      };

      await metering.releaseReservation(release);
      await metering.releaseReservation(release);

      const after = await readCredits(userId);
      // Releasing twice must not mint credits.
      expect(after.balance).toBe(before.balance);
      expect(after.reserved).toBe(before.reserved);
    });

    it('settleReservation closes the hold exactly once for a repeated idempotencyKey', async () => {
      const { metering, readCredits } = await factory();
      const userId = uniqueId('user');
      const before = await readCredits(userId);
      const reservation = await metering.reserveQuota({
        userId,
        runId: uniqueId('run'),
        nodeId: 'node-a',
        attempt: 1,
        idempotencyKey: uniqueId('idem'),
        estimatedCredits: 500,
      });
      const settle = {
        reservationId: reservation.reservationId ?? '',
        idempotencyKey: uniqueId('idem-settle'),
        actualUsage: makeUsageReport({ estimatedCostUsdMicros: 320 }),
      };

      await metering.settleReservation(settle);
      const once = await readCredits(userId);
      await metering.settleReservation(settle);
      const twice = await readCredits(userId);

      expect(twice).toEqual(once);
      // The hold is closed out; the ledger is no longer reserving the estimate.
      expect(twice.reserved).toBe(before.reserved);
    });
  });
}

/**
 * Self-hosted metering: a pass-through with no ledger. Its whole obligation is
 * "never refuse work", which is a different contract from the ledger above —
 * running a self-hosted adapter through the ledger suite would be a category error.
 */
export function describePassthroughMeteringPortContract(
  name: string,
  factory: () => MeteringPort | Promise<MeteringPort>,
): void {
  describe(`MeteringPort pass-through contract (${name})`, () => {
    it('reserveQuota always returns ok: true with a non-empty reservationId', async () => {
      const metering = await factory();
      for (let index = 0; index < 3; index += 1) {
        const result = await metering.reserveQuota({
          userId: uniqueId('user'),
          runId: uniqueId('run'),
          nodeId: `node-${index}`,
          attempt: 1,
          idempotencyKey: uniqueId('idem'),
          // The pass-through meter has no budget to exhaust.
          estimatedCredits: 1_000_000_000,
        });
        expect(result.ok).toBe(true);
        expect(typeof result.reservationId).toBe('string');
        expect((result.reservationId ?? '').length).toBeGreaterThan(0);
      }
    });

    it('settleReservation and releaseReservation are accepted no-ops', async () => {
      const metering = await factory();
      const reservation = await metering.reserveQuota({
        userId: uniqueId('user'),
        runId: uniqueId('run'),
        nodeId: 'node-a',
        attempt: 1,
        idempotencyKey: uniqueId('idem'),
        estimatedCredits: 10,
      });

      await expect(
        metering.settleReservation({
          reservationId: reservation.reservationId ?? '',
          idempotencyKey: uniqueId('idem-settle'),
          actualUsage: makeUsageReport(),
        }),
      ).resolves.toBeUndefined();
      await expect(
        metering.releaseReservation({
          reservationId: reservation.reservationId ?? '',
          idempotencyKey: uniqueId('idem-release'),
          reason: 'cache_hit',
        }),
      ).resolves.toBeUndefined();
    });
  });
}
