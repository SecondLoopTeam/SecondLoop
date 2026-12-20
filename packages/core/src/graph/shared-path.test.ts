import { describe, expect, it } from 'vitest';
import {
  matchSharedAssetByFileName,
  secretFileName,
  secretParamEnvName,
  sharedAssetFileName,
} from './shared-path.js';

/**
 * Issue #33 P0-4: the shared-asset / sensitive-key naming must be deterministic and
 * collision-free for non-ASCII (Chinese) names, because the harness, the sandbox prompt, the
 * `browser_file_upload` resolver and the image tool all have to agree on one file name.
 */

describe('sharedAssetFileName', () => {
  it('leaves an ASCII-safe name unchanged', () => {
    expect(sharedAssetFileName('Logo.png')).toBe('Logo.png');
    expect(sharedAssetFileName('guide.md')).toBe('guide.md');
  });

  it('gives two equal-length Chinese asset names distinct file names', () => {
    const a = sharedAssetFileName('品牌图.png');
    const b = sharedAssetFileName('封面图.png');
    expect(a).not.toBe(b);
    // Same extension, still a .png, but different hash suffix.
    expect(a.endsWith('.png')).toBe(true);
    expect(b.endsWith('.png')).toBe(true);
  });

  it('is deterministic (same input, same output)', () => {
    expect(sharedAssetFileName('品牌图.png')).toBe(sharedAssetFileName('品牌图.png'));
  });

  it('strips leading dots so a traversal-shaped name stays inert', () => {
    const name = sharedAssetFileName('../evil.txt');
    expect(name.startsWith('.')).toBe(false);
    expect(name).not.toContain('/');
  });
});

describe('secretFileName and secretParamEnvName', () => {
  it('keeps the familiar form for an ASCII key', () => {
    expect(secretFileName('apiKey')).toBe('apiKey');
    expect(secretParamEnvName('apiKey')).toBe('SECRET_PARAM_APIKEY');
  });

  it('gives two equal-length Chinese secret keys distinct file and env names', () => {
    const fileA = secretFileName('后台密码');
    const fileB = secretFileName('接口密钥');
    expect(fileA).not.toBe(fileB);

    const envA = secretParamEnvName('后台密码');
    const envB = secretParamEnvName('接口密钥');
    expect(envA).not.toBe(envB);
    // A valid POSIX env identifier: letters, digits and underscores only.
    expect(envA).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/u);
    expect(envB).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/u);
  });

  it('disambiguates ASCII keys that sanitise to the same prefix', () => {
    expect(secretParamEnvName('api-key')).not.toBe(secretParamEnvName('api.key'));
  });
});

describe('matchSharedAssetByFileName', () => {
  it('maps a hashed Chinese asset name back to exactly its asset (not the first one)', () => {
    const assets = [
      { slotId: 'a', name: '品牌图.png' },
      { slotId: 'b', name: '封面图.png' },
    ];
    // The harness writes the file under the deterministic name derived from `name`.
    const cover = sharedAssetFileName('封面图.png');
    expect(matchSharedAssetByFileName(assets, cover)).toEqual(assets[1]);
    const brand = sharedAssetFileName('品牌图.png');
    expect(matchSharedAssetByFileName(assets, brand)).toEqual(assets[0]);
  });

  it('falls back to the slot-id-derived name', () => {
    const assets = [{ slotId: '封面图', name: '封面图.png' }];
    expect(matchSharedAssetByFileName(assets, sharedAssetFileName('封面图'))).toEqual(assets[0]);
  });

  it('returns undefined for a name no uploaded asset owns', () => {
    expect(matchSharedAssetByFileName([{ slotId: 'a', name: 'a.png' }], 'ghost.png')).toBeUndefined();
  });
});
