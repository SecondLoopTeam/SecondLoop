import { describe, expect, it } from 'vitest';
import type { ProxyRuleView } from '@secondloop/core';
import { buildEgressSessionPolicy, buildRemoteDnsFor } from '../src/browser-provider.js';

/**
 * Issue #57 R6 follow-up: the relay must stamp `remoteDns`/`tier` from the route a CONNECT
 * actually hit, not from the session-wide AND. `deps.ts` annotates each rule with its own
 * `remoteDns`, and the provider turns that into the policy's `remoteDnsFor(selection)`.
 */
const rule = (id: string, remoteDns: boolean): ProxyRuleView =>
  ({ id, remoteDns }) as unknown as ProxyRuleView;

describe('buildRemoteDnsFor (Issue #57 R6 follow-up)', () => {
  const rules = [rule('rule-remote', true), rule('rule-local', false)];

  it('answers from the decisive rule, and from the session default for a settings default', () => {
    const resolve = buildRemoteDnsFor(true, rules);
    expect(
      resolve({ kind: 'node', targetId: 'n1', ruleId: 'rule-remote', source: 'domain_rule' }),
    ).toBe(true);
    expect(
      resolve({ kind: 'node', targetId: 'n2', ruleId: 'rule-local', source: 'domain_rule' }),
    ).toBe(false);
    // `ruleId: null` = settings default: use the session-level answer.
    expect(resolve({ kind: 'node', targetId: 'n3', ruleId: null, source: 'global_default' })).toBe(
      true,
    );
    expect(buildRemoteDnsFor(false, rules)({ kind: 'pool', ruleId: null, source: 'global_default' })).toBe(
      false,
    );
  });

  it('falls back (undefined) for an unknown rule and never claims direct is remote', () => {
    const resolve = buildRemoteDnsFor(true, rules);
    expect(
      resolve({ kind: 'node', targetId: 'n1', ruleId: 'rule-unknown', source: 'domain_rule' }),
    ).toBeUndefined();
    expect(resolve({ kind: 'direct', ruleId: null, source: 'fallback_direct' })).toBe(false);
  });
});

describe('buildEgressSessionPolicy (Issue #57 R6 follow-up)', () => {
  it('carries remoteDnsFor in the relay policy and evaluates it per rule', () => {
    const policy = buildEgressSessionPolicy({
      sessionId: 's1',
      workspaceId: 'ws-1',
      egress: { kind: 'node', targetId: 'n-default', remoteDns: true },
      rules: [rule('rule-remote', true), rule('rule-local', false)],
      allowedDomains: [],
    });
    expect(policy.remoteDns).toBe(true);
    expect(typeof policy.remoteDnsFor).toBe('function');
    expect(
      policy.remoteDnsFor?.({ kind: 'node', targetId: 'r', ruleId: 'rule-remote', source: 'domain_rule' }),
    ).toBe(true);
    expect(
      policy.remoteDnsFor?.({ kind: 'node', targetId: 'l', ruleId: 'rule-local', source: 'domain_rule' }),
    ).toBe(false);
    expect(
      policy.remoteDnsFor?.({ kind: 'node', targetId: 'd', ruleId: null, source: 'global_default' }),
    ).toBe(true);
    // Routing still comes from the same frozen input.
    expect(policy.routing.defaultEgress).toEqual({ kind: 'node', targetId: 'n-default' });
  });

  it('keeps an empty allowedDomains as public-open and a direct session at class D inputs', () => {
    const policy = buildEgressSessionPolicy({
      sessionId: 's2',
      workspaceId: 'ws-1',
      egress: undefined,
      rules: [],
      allowedDomains: [],
    });
    expect(policy.allowedDomains).toBeUndefined();
    expect(policy.remoteDns).toBe(false);
    expect(policy.routing.defaultEgress).toEqual({ kind: 'direct' });
    expect(policy.remoteDnsFor?.({ kind: 'direct', ruleId: null, source: 'fallback_direct' })).toBe(
      false,
    );
  });
});
