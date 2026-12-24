import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AUTH_WALL_EVIDENCE_MAX_BYTES, sanitizeAuthWallEvidence } from '@secondloop/core';
import { browserSessions } from './schema.js';

/**
 * Issue #107 Wave 0 migration 0031 + the hardened `sanitizeAuthWallEvidence` contract.
 *
 * The static half pins `browser_sessions.auth_wall_evidence` to migration 0031. The pure half
 * proves whitelist generation: URLs lose credentials/query/fragment (never falling back to raw),
 * signals are drawn only from a closed cue vocabulary, descriptors only from tag/role/static
 * tokens, enum scalars only from their closed sets, contact data / raw page text / input values
 * are dropped, and the whole object is bounded to <=2KiB.
 */

const migrationSql = readFileSync(
  new URL('../migrations/0031_authwall_evidence.sql', import.meta.url),
  'utf8',
);

function byteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

function baseRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    evaluatedAt: '2026-01-01T00:00:00.000Z',
    detector: 'rules',
    branch: 'main',
    kind: 'login_wall',
    confidence: 'high',
    signals: ['login'],
    ...overrides,
  };
}

const LEAK_MARKERS = ['alice', 'hunter2', 'pwvalue', 'abc123', 'token=', '#frag', 'example.com', '原始页面文本', '13800138000'];

function expectNoLeak(serialized: string): void {
  for (const marker of LEAK_MARKERS) {
    expect(serialized).not.toContain(marker);
  }
}

describe('authwall evidence schema (Issue #107 Wave 0)', () => {
  it('adds the nullable browser_sessions.auth_wall_evidence column', () => {
    const column = (browserSessions as unknown as Record<string, unknown>)['authWallEvidence'] as
      | { name?: unknown }
      | undefined;
    expect(column?.name).toBe('auth_wall_evidence');
    expect(migrationSql).toContain(
      'ALTER TABLE "browser_sessions" ADD COLUMN IF NOT EXISTS "auth_wall_evidence" jsonb;',
    );
  });

  it('never leaks credentials/query/fragment from malformed, protocol-relative or ftp URLs', () => {
    const variants = [
      'https://user:pwvalue@example.com/path?token=abc123',
      'https://user:pwvalue@',
      '//user:pwvalue@example.com/path?token=abc123',
      'ftp://user:pwvalue@example.com/path?token=abc123',
      'https://user:pwvalue?w@host/x',
      'https://user:pwvalue#f@host/x',
      'https://example.com/path?token=abc123',
    ];
    for (const url of variants) {
      const out = sanitizeAuthWallEvidence(
        baseRaw({
          signals: ['login', url],
          candidate: { descriptor: 'div ' + url },
          dismiss: { outcome: 'still_present', reasonCode: 'other', clickMode: 'selector' },
          vision: { requested: true, state: 'done', verdict: 'wall' },
        }),
      );
      expect(out).toBeDefined();
      const serialized = JSON.stringify(out);
      expectNoLeak(serialized);
      expect(byteLength(out)).toBeLessThanOrEqual(AUTH_WALL_EVIDENCE_MAX_BYTES);
    }
  });

  it('drops Chinese and English credential tokens from signals and descriptors', () => {
    const chinese = ['私钥', '密钥', '秘钥', '密码', '口令', '令牌', '验证码', '凭证'];
    const english = [
      'secret',
      'token',
      'passwd',
      'credential',
      'auth',
      'cookie',
      'session',
      'bearer',
      'api_key',
    ];
    const out = sanitizeAuthWallEvidence(
      baseRaw({
        signals: ['login', 'qr', ...chinese, ...english],
        candidate: { descriptor: 'div ' + chinese.join(' ') + ' ' + english.join(' ') + ' 登录' },
        dismiss: { controlDescriptor: 'button ' + chinese.join(' ') },
      }),
    );
    expect(out).toBeDefined();
    expect(out!.signals).toEqual(['login', 'qr']);
    for (const token of [...chinese, ...english]) {
      expect(JSON.stringify(out)).not.toContain(token);
    }
    // The safe Chinese static label survives; the secret words do not.
    expect(out!.candidate?.descriptor).toBe('div 登录');
  });

  it('keeps only closed-vocabulary cue signals; drops emails, phones, numbers and phrases', () => {
    const signals: unknown[] = [
      'login',
      'qr',
      'short_body',
      123,
      'x'.repeat(49),
      'alice@example.com',
      '13800138000',
      '123456789',
      'please log in to your account to view this private page',
      'unknown_token',
      'secret',
      '密码',
    ];
    const out = sanitizeAuthWallEvidence(baseRaw({ signals }));
    expect(out).toBeDefined();
    expect(out!.signals).toEqual(['login', 'qr', 'short_body']);
    expect(out!.signals.length).toBeLessThanOrEqual(24);
    expect(out!.signals.every((signal) => signal.length <= 48)).toBe(true);
  });

  it('reduces descriptors to whitelisted tags/roles/static tokens only', () => {
    const out = sanitizeAuthWallEvidence(
      baseRaw({
        candidate: {
          descriptor: 'input type="hunter2" name="alice@example.com" 13800138000 原始页面文本 登录',
          rect: { x: 0, y: 0, width: 100, height: 50 },
        },
      }),
    );
    expect(out).toBeDefined();
    expect(out!.candidate?.descriptor).toBe('input 登录');
    expect(JSON.stringify(out)).not.toContain('hunter2');
    expect(JSON.stringify(out)).not.toContain('alice');
    expect(JSON.stringify(out)).not.toContain('13800138000');
    expect(JSON.stringify(out)).not.toContain('原始页面文本');
  });

  it('rejects a split sensitive token in a descriptor', () => {
    const out = sanitizeAuthWallEvidence(baseRaw({ candidate: { descriptor: '登录 密 码' } }));
    // 登录 survives as a static token; the sensitive word cannot be reassembled.
    expect(JSON.stringify(out)).not.toContain('密');
    expect(JSON.stringify(out)).not.toContain('码');
  });

  it('clamps non-enumerable scalar strings to closed sets or drops them', () => {
    const out = sanitizeAuthWallEvidence(
      baseRaw({
        evaluatedAt: 'not-a-date',
        branch: 'here is some raw page text',
        candidate: { descriptor: 'div', edge: 'somewhere-private' },
        dismiss: { outcome: 'alice@example.com', reasonCode: 'sort of leaked text', clickMode: 'zap' },
        vision: {
          requested: true,
          state: 'done',
          verdict: 'totally a wall from page text',
          errorKind: 'raw text',
          modelId: 'hunter2',
          screenshotHash: 'x'.repeat(200),
        },
      }),
    );
    expect(out).toBeDefined();
    expect(out!.evaluatedAt).toBe('');
    expect(out!.branch).toBe('main');
    expect(out!.candidate?.edge).toBeUndefined();
    expect(out!.dismiss?.outcome).toBeUndefined();
    expect(out!.dismiss?.reasonCode).toBeUndefined();
    expect(out!.dismiss?.clickMode).toBeUndefined();
    expect(out!.vision?.verdict).toBeUndefined();
    expect(out!.vision?.errorKind).toBeUndefined();
    expect(out!.vision?.modelId).toBeUndefined();
    expect(out!.vision?.screenshotHash).toBeUndefined();
    expectNoLeak(JSON.stringify(out));
  });

  it('keeps a valid model id and ISO timestamp when well formed', () => {
    const out = sanitizeAuthWallEvidence(
      baseRaw({ evaluatedAt: '2026-01-01T00:00:00.000Z', vision: { state: 'done', modelId: 'gpt-4o-mini', verdict: 'wall' } }),
    );
    expect(out!.evaluatedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(out!.vision?.modelId).toBe('gpt-4o-mini');
    expect(out!.vision?.state).toBe('done');
  });

  it('never carries unknown raw keys such as page text or input values', () => {
    const out = sanitizeAuthWallEvidence(
      baseRaw({
        pageText: '原始页面文本 raw text',
        passwordField: 'hunter2',
        inputValue: 'hunter2',
        email: 'alice@example.com',
        phone: '13800138000',
      }),
    );
    expect(out).toBeDefined();
    expectNoLeak(JSON.stringify(out));
    expect(JSON.stringify(out)).not.toContain('raw text');
  });

  it('bounds the whole object to <= 2KiB', () => {
    const big = baseRaw({
      branch: 'b'.repeat(4096),
      signals: Array.from({ length: 60 }, (_, index) => `login-${index}-${'z'.repeat(20)}`),
      candidate: { descriptor: 'a'.repeat(5000) },
      vision: { modelId: 'm'.repeat(5000), verdict: 'v'.repeat(5000) },
    });
    const out = sanitizeAuthWallEvidence(big);
    expect(out).toBeDefined();
    expect(byteLength(out)).toBeLessThanOrEqual(AUTH_WALL_EVIDENCE_MAX_BYTES);
  });

  it('returns undefined for a non-object, an array, or a missing/unknown kind', () => {
    expect(sanitizeAuthWallEvidence(null)).toBeUndefined();
    expect(sanitizeAuthWallEvidence('nope')).toBeUndefined();
    expect(sanitizeAuthWallEvidence(42)).toBeUndefined();
    expect(sanitizeAuthWallEvidence([])).toBeUndefined();
    expect(sanitizeAuthWallEvidence({})).toBeUndefined();
    expect(sanitizeAuthWallEvidence({ kind: 'not_a_wall' })).toBeUndefined();
  });

  it('preserves whitelisted roles in a descriptor', () => {
    for (const role of ['textbox', 'listbox', 'progressbar', 'alertdialog']) {
      const out = sanitizeAuthWallEvidence(
        baseRaw({ candidate: { descriptor: 'div role=' + role + ' 登录' } }),
      );
      const descriptor = out!.candidate?.descriptor ?? '';
      expect(descriptor).toContain('role=' + role);
      expect(descriptor).toContain('div');
    }
  });

  it('drops an unknown role and a sensitive role token from a descriptor', () => {
    const out = sanitizeAuthWallEvidence(
      baseRaw({ candidate: { descriptor: 'div role=foobar button role=secret' } }),
    );
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain('role=foobar');
    expect(serialized).not.toContain('secret');
    // The plain tag survives, so the descriptor is not fully discarded.
    expect(out!.candidate?.descriptor).toContain('button');
  });

  it('rejects natural-language phrases in modelId and screenshotHash', () => {
    const out = sanitizeAuthWallEvidence(
      baseRaw({ vision: { modelId: 'please-log-in', screenshotHash: 'please-log-in-to-your-account' } }),
    );
    expect(out!.vision?.modelId).toBeUndefined();
    expect(out!.vision?.screenshotHash).toBeUndefined();
  });

  it('keeps a genuine hex/base64url screenshot hash and a provider model id', () => {
    const hex = 'a'.repeat(64);
    const outHex = sanitizeAuthWallEvidence(baseRaw({ vision: { screenshotHash: hex } }));
    expect(outHex!.vision?.screenshotHash).toBe(hex);
    const outModel = sanitizeAuthWallEvidence(baseRaw({ vision: { modelId: 'claude-3-5-sonnet' } }));
    expect(outModel!.vision?.modelId).toBe('claude-3-5-sonnet');
  });

  it('accepts ISO timestamps with an offset and microsecond precision', () => {
    const offset = sanitizeAuthWallEvidence(baseRaw({ evaluatedAt: '2026-01-01T00:00:00+08:00' }));
    expect(offset!.evaluatedAt).toBe('2026-01-01T00:00:00+08:00');
    const micro = sanitizeAuthWallEvidence(baseRaw({ evaluatedAt: '2026-01-01T00:00:00.123456Z' }));
    expect(micro!.evaluatedAt).toBe('2026-01-01T00:00:00.123456Z');
    const bad = sanitizeAuthWallEvidence(baseRaw({ evaluatedAt: '2026-13-99T99:99:99Z' }));
    expect(bad!.evaluatedAt).toBe('');
  });

  it('is idempotent: sanitising the sanitised output changes nothing', () => {
    const once = sanitizeAuthWallEvidence(
      baseRaw({
        candidate: { descriptor: 'div role=button 登录', viewportRatio: 0.5 },
        dismiss: { attempted: true, clicked: false, outcome: 'still_present' },
      }),
    );
    const twice = sanitizeAuthWallEvidence(once);
    expect(JSON.stringify(twice)).toBe(JSON.stringify(once));
  });
});
