import { describePassthroughMeteringPortContract } from '@secondloop/adapter-tests';
import { createPassthroughMetering } from '../src/metering.js';

/**
 * Self-hosted metering is the pass-through shape, not the ledger shape: running it through
 * `describeMeteringPortContract` would assert credit movements that must never happen on an
 * install that bills nobody.
 */

describePassthroughMeteringPortContract('selfhost pass-through', () => createPassthroughMetering());
