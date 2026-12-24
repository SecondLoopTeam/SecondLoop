// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { AUTH_WALL_EVIDENCE_MAX_BYTES, sanitizeAuthWallEvidence } from '@secondloop/core';
import { detectAuthWall } from '../src/browser-provider.js';

/**
 * Issue #111 — auth-wall evidence: the detector fills a desensitised candidate segment, and the
 * contract sanitizer is the single gate that guarantees no raw page text / credential survives
 * and the serialized evidence stays within the 2KiB budget.
 */

const doc = (globalThis as unknown as { document: any }).document;
const encoder = new TextEncoder();
const byteLength = (value: unknown): number => encoder.encode(JSON.stringify(value)).length;

function setHtml(html: string): void {
  doc.body.innerHTML = html;
}

const rect = (w: number, h: number, x = 0, y = 0) => ({
  x,
  y,
  top: y,
  left: x,
  right: x + w,
  bottom: y + h,
  width: w,
  height: h,
  toJSON: () => ({}),
});

afterEach(() => {
  doc.body.innerHTML = '';
  delete (doc as any).elementFromPoint;
  delete (doc.body as any).getBoundingClientRect;
  delete (doc.documentElement as any).getBoundingClientRect;
});

describe('detectAuthWall — filled candidate evidence passes the sanitizer', () => {
  it('attaches viewportRatio / hitRatio / coveredRatio + auth-control flags, desensitised', () => {
    setHtml(
      '<div id="m" role="dialog" aria-modal="true" style="position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999">' +
        '<input id="pw" type="password" /><button>登录</button></div>',
    );
    doc.body.getBoundingClientRect = () => rect(1024, 768);
    doc.documentElement.getBoundingClientRect = () => rect(1024, 768);
    const modal = doc.getElementById('m');
    modal.getBoundingClientRect = () => rect(1024, 768);
    doc.getElementById('pw').getBoundingClientRect = () => rect(320, 44);
    doc.elementFromPoint = () => doc.getElementById('pw');

    const wall = detectAuthWall('https://example.com/feed');
    expect(wall?.kind).toBe('login_modal');
    const candidate = wall?.evidence?.candidate;
    expect(candidate?.viewportRatio).toBeGreaterThan(0.08);
    expect(candidate?.hitRatio).toBeGreaterThan(0);
    expect(candidate?.coveredRatio).toBeGreaterThan(0);
    expect(candidate?.ariaModal).toBe(true);
    expect(candidate?.hasVisiblePassword).toBe(true);
    expect(candidate?.hasVisibleAuthControl).toBe(true);

    const sanitized = sanitizeAuthWallEvidence(wall?.evidence);
    expect(sanitized?.kind).toBe('login_modal');
    expect(sanitized?.schemaVersion).toBe(1);
    expect(sanitized?.candidate?.hasVisiblePassword).toBe(true);
    expect(byteLength(sanitized)).toBeLessThanOrEqual(AUTH_WALL_EVIDENCE_MAX_BYTES);
  });
});

describe('sanitizeAuthWallEvidence — whitelist generation (Issue #111)', () => {
  it('drops raw page text, emails, password words and maps internal reason codes to the closed enum', () => {
    const raw = {
      schemaVersion: 1,
      evaluatedAt: new Date(0).toISOString(),
      detector: 'rules',
      branch: 'login_modal',
      kind: 'login_modal',
      confidence: 'high',
      signals: ['登录到你的账户 example@secret.test', 'hunter2', 'login'],
      candidate: {
        descriptor: 'div secret hunter2 密码 hunter2@x.com',
        viewportRatio: 1,
        coveredRatio: 0.5,
        hasVisiblePassword: true,
        ariaModal: true,
      },
      dismiss: {
        attempted: true,
        allowed: false,
        clicked: true,
        clickMode: 'selector',
        outcome: 'dismissed',
        reasonCode: 'not_allowed',
      },
    };
    const sanitized = sanitizeAuthWallEvidence(raw);
    expect(sanitized).toBeDefined();
    const json = JSON.stringify(sanitized);
    expect(json).not.toContain('hunter2');
    expect(json).not.toContain('example@secret.test');
    expect(json).not.toContain('hunter2@x.com');
    // Only the closed-set cue survives.
    expect(sanitized?.signals).toEqual(['login']);
    // The gateway maps internal `unsafe_real_wall`→`not_allowed` before sanitising; the contract
    // enum keeps that allowed value (an out-of-enum code would be dropped).
    expect(sanitized?.dismiss?.reasonCode).toBe('not_allowed');
    // Descriptor keeps only whitelisted tokens (`div`).
    expect(sanitized?.candidate?.descriptor).toBe('div');
  });

  it('is always within the 2KiB serialized budget even for a padded evidence', () => {
    const raw = {
      schemaVersion: 1,
      evaluatedAt: new Date(0).toISOString(),
      detector: 'rules',
      branch: 'login_modal',
      kind: 'login_modal',
      confidence: 'high',
      signals: Array.from({ length: 60 }, () => 'login'),
      candidate: {
        descriptor: 'div role=dialog',
        viewportRatio: 1,
        hitRatio: 0.4,
        coveredRatio: 1,
        hitSamples: 250,
        hasBackdrop: true,
        scrollLocked: true,
        ariaModal: true,
        hasVisiblePassword: true,
        hasVisibleQr: false,
        hasVisibleSso: false,
        hasVisibleAuthControl: true,
        closable: true,
        edge: 'center',
      },
      dismiss: {
        attempted: true,
        allowed: false,
        clicked: true,
        clickMode: 'selector',
        sameLayerVerified: true,
        outcome: 'dismissed',
        reasonCode: 'not_allowed',
        controlDescriptor: 'button role=button',
      },
    };
    const sanitized = sanitizeAuthWallEvidence(raw);
    expect(sanitized).toBeDefined();
    expect(sanitized?.signals.length).toBeLessThanOrEqual(24);
    expect(byteLength(sanitized)).toBeLessThanOrEqual(AUTH_WALL_EVIDENCE_MAX_BYTES);
  });
});

describe('sanitizeAuthWallEvidence — dismiss detail fields (Issue #111 P1-2③)', () => {
  it('preserves attempts/polls/settleMs/afterKind and the settle_timeout reason', () => {
    const raw = {
      schemaVersion: 1,
      evaluatedAt: new Date(0).toISOString(),
      detector: 'rules',
      branch: 'login_modal',
      kind: 'login_modal',
      confidence: 'high',
      signals: ['login_modal'],
      dismiss: {
        attempted: true,
        allowed: true,
        clicked: true,
        clickMode: 'selector',
        sameLayerVerified: true,
        outcome: 'still_present',
        reasonCode: 'settle_timeout',
        controlDescriptor: 'button role=button',
        attempts: 1,
        polls: 7,
        settleMs: 280,
        afterKind: 'login_modal',
      },
    };
    const sanitized = sanitizeAuthWallEvidence(raw);
    expect(sanitized?.dismiss).toMatchObject({
      attempted: true,
      allowed: true,
      clicked: true,
      clickMode: 'selector',
      sameLayerVerified: true,
      outcome: 'still_present',
      reasonCode: 'settle_timeout',
      controlDescriptor: 'button role=button',
      attempts: 1,
      polls: 7,
      settleMs: 280,
      afterKind: 'login_modal',
    });
    expect(byteLength(sanitized)).toBeLessThanOrEqual(AUTH_WALL_EVIDENCE_MAX_BYTES);
  });
});
