import { describe, expect, it } from 'vitest';
import { acceptLanguageForLocale, resolveDefaultDeviceProfile } from './deps.js';

describe('resolveDefaultDeviceProfile (Issue #57 M6B)', () => {
  it('builds the default desktop profile from the configured screen/locale/timezone', () => {
    const profile = resolveDefaultDeviceProfile({
      browserScreen: { width: 1920, height: 1080 },
      browserLocale: 'zh-CN',
      browserTimezone: 'Asia/Shanghai',
    });
    expect(profile).toEqual({
      screen: { width: 1920, height: 1080 },
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8',
    });
    // Only the four defaults: DPR/colour scheme/platform must stay the image's own.
    expect(Object.keys(profile).sort()).toEqual([
      'acceptLanguage',
      'locale',
      'screen',
      'timezoneId',
    ]);
  });

  it('honours a custom screen/locale and derives Accept-Language from it', () => {
    const profile = resolveDefaultDeviceProfile({
      browserScreen: { width: 1600, height: 1000 },
      browserLocale: 'ja-JP',
      browserTimezone: 'Asia/Tokyo',
    });
    expect(profile.screen).toEqual({ width: 1600, height: 1000 });
    expect(profile.locale).toBe('ja-JP');
    expect(profile.timezoneId).toBe('Asia/Tokyo');
    expect(profile.acceptLanguage).toBe('ja-JP,ja;q=0.9,en;q=0.9');
  });

  it('keeps the screen larger than the frozen 1280x800 viewport', () => {
    const profile = resolveDefaultDeviceProfile({
      browserScreen: { width: 1920, height: 1080 },
      browserLocale: 'zh-CN',
      browserTimezone: 'Asia/Shanghai',
    });
    expect(profile.screen?.width).toBeGreaterThan(1280);
    expect(profile.screen?.height).toBeGreaterThan(800);
  });
});

describe('acceptLanguageForLocale', () => {
  it('puts the configured language first, its base at q=0.9 and English below it', () => {
    expect(acceptLanguageForLocale('zh-CN')).toBe('zh-CN,zh;q=0.9,en;q=0.8');
    expect(acceptLanguageForLocale('zh')).toBe('zh,en;q=0.8');
    expect(acceptLanguageForLocale('fr-FR')).toBe('fr-FR,fr;q=0.9,en;q=0.9');
    expect(acceptLanguageForLocale('en-US')).toBe('en-US,en;q=0.9');
  });
});
