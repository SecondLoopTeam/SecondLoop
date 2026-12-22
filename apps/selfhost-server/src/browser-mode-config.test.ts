import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const REQUIRED = {
  SECONDLOOP_DATABASE_URL: 'postgres://secondloop@127.0.0.1:5432/secondloop',
  SECONDLOOP_SIGNING_KEY: 'test-signing-key',
  SECONDLOOP_EVENT_KEY: 'test-event-key',
} as const;

const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const [key, value] of Object.entries(REQUIRED)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});

afterEach(() => {
  for (const key of [
    ...Object.keys(REQUIRED),
    'SECONDLOOP_BROWSER_MODE',
    'SECONDLOOP_EGRESS_TUNNEL_DIR',
    'SECONDLOOP_EGRESS_TUNNEL_BIN_XRAY',
    'SECONDLOOP_EGRESS_TUNNEL_BIN_HYSTERIA',
    'SECONDLOOP_EGRESS_RELAY_BIND',
    'SECONDLOOP_BROWSER_SCREEN',
    'SECONDLOOP_BROWSER_LOCALE',
    'SECONDLOOP_BROWSER_TIMEZONE',
  ]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('BROWSER_MODE and egress tunnel config (Issue #57 M2/M3)', () => {
  it('defaults BROWSER_MODE to headful and accepts headless', () => {
    delete process.env['SECONDLOOP_BROWSER_MODE'];
    expect(loadConfig().browserMode).toBe('headful');

    process.env['SECONDLOOP_BROWSER_MODE'] = 'headless';
    expect(loadConfig().browserMode).toBe('headless');
  });

  it('rejects any other value with a named Chinese error', () => {
    process.env['SECONDLOOP_BROWSER_MODE'] = 'headed';
    expect(() => loadConfig()).toThrow(/SECONDLOOP_BROWSER_MODE.*headless.*headful/u);
  });

  it('resolves the tunnel dir default and operator binary overrides', () => {
    delete process.env['SECONDLOOP_EGRESS_TUNNEL_DIR'];
    delete process.env['SECONDLOOP_EGRESS_TUNNEL_BIN_XRAY'];
    delete process.env['SECONDLOOP_EGRESS_TUNNEL_BIN_HYSTERIA'];
    const base = loadConfig();
    expect(base.egressTunnelDir.endsWith('/.secondloop/storage/egress-tunnels')).toBe(true);
    expect(base.egressTunnelBinXray).toBeUndefined();
    expect(base.egressTunnelBinHysteria).toBeUndefined();

    process.env['SECONDLOOP_EGRESS_TUNNEL_DIR'] = '/opt/secondloop/tunnels';
    process.env['SECONDLOOP_EGRESS_TUNNEL_BIN_XRAY'] = '/usr/local/bin/xray';
    process.env['SECONDLOOP_EGRESS_TUNNEL_BIN_HYSTERIA'] = '/usr/local/bin/hysteria';
    const overridden = loadConfig();
    expect(overridden.egressTunnelDir).toBe('/opt/secondloop/tunnels');
    expect(overridden.egressTunnelBinXray).toBe('/usr/local/bin/xray');
    expect(overridden.egressTunnelBinHysteria).toBe('/usr/local/bin/hysteria');
  });
});


describe('SECONDLOOP_EGRESS_RELAY_BIND (Issue #57 R4 P1-1)', () => {
  it('parses comma-separated extra bind addresses and omits empty entries', () => {
    delete process.env['SECONDLOOP_EGRESS_RELAY_BIND'];
    expect(loadConfig().egressRelayBind).toBeUndefined();
    process.env['SECONDLOOP_EGRESS_RELAY_BIND'] = ' 192.168.50.10 , , 172.30.0.1 ';
    expect(loadConfig().egressRelayBind).toEqual(['192.168.50.10', '172.30.0.1']);
  });

  it('refuses wildcard bind addresses with a Chinese error', () => {
    for (const wildcard of ['0.0.0.0', '::', '*']) {
      process.env['SECONDLOOP_EGRESS_RELAY_BIND'] = `127.0.0.1,${wildcard}`;
      expect(() => loadConfig()).toThrow(/SECONDLOOP_EGRESS_RELAY_BIND.*通配地址/u);
    }
  });
});


describe('SECONDLOOP_BROWSER_SCREEN / LOCALE / TIMEZONE (Issue #57 M6B)', () => {
  it('defaults to 1920x1080, zh-CN and Asia/Shanghai', () => {
    delete process.env['SECONDLOOP_BROWSER_SCREEN'];
    delete process.env['SECONDLOOP_BROWSER_LOCALE'];
    delete process.env['SECONDLOOP_BROWSER_TIMEZONE'];
    const config = loadConfig();
    expect(config.browserScreen).toEqual({ width: 1920, height: 1080 });
    expect(config.browserLocale).toBe('zh-CN');
    expect(config.browserTimezone).toBe('Asia/Shanghai');
  });

  it('accepts a custom WxH screen and locale/timezone', () => {
    process.env['SECONDLOOP_BROWSER_SCREEN'] = '1600x1000';
    process.env['SECONDLOOP_BROWSER_LOCALE'] = 'en-US';
    process.env['SECONDLOOP_BROWSER_TIMEZONE'] = 'America/New_York';
    const config = loadConfig();
    expect(config.browserScreen).toEqual({ width: 1600, height: 1000 });
    expect(config.browserLocale).toBe('en-US');
    expect(config.browserTimezone).toBe('America/New_York');
  });

  it('rejects a malformed or out-of-range screen with a Chinese error', () => {
    for (const value of ['1920', 'abc', '1920*1080', '700x500', '1920x4000', '4097x2160']) {
      process.env['SECONDLOOP_BROWSER_SCREEN'] = value;
      expect(() => loadConfig()).toThrow(/SECONDLOOP_BROWSER_SCREEN/u);
    }
  });

  it('rejects a locale that does not match xx or xx-XX', () => {
    for (const value of ['zh_CN', 'zh-cn', 'zho-CN', 'zh-CN-x', 'ZH-CN']) {
      process.env['SECONDLOOP_BROWSER_LOCALE'] = value;
      expect(() => loadConfig()).toThrow(/SECONDLOOP_BROWSER_LOCALE/u);
    }
  });

  it('rejects an unknown IANA timezone', () => {
    process.env['SECONDLOOP_BROWSER_TIMEZONE'] = 'Mars/Olympus';
    expect(() => loadConfig()).toThrow(/SECONDLOOP_BROWSER_TIMEZONE/u);
  });
});
