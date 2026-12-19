import { describe, expect, it } from 'vitest';
import {
  normalizeOrigin,
  normalizeSiteHost,
  registrableDomain,
  siteProfileKey,
} from './site-domain.js';

describe('normalizeSiteHost', () => {
  it('extracts, lowercases and strips www. and the trailing root dot', () => {
    expect(normalizeSiteHost('https://www.Example.COM./path?q=1')).toBe('example.com');
    expect(normalizeSiteHost('www.douyin.com')).toBe('douyin.com');
    expect(normalizeSiteHost('WWW.Douyin.COM:8443')).toBe('douyin.com');
    expect(normalizeSiteHost('shop.example.com')).toBe('shop.example.com');
  });

  it('punycodes internationalized domains', () => {
    expect(normalizeSiteHost('例子.测试')).toBe('xn--fsqu00a.xn--0zwm56d');
    expect(normalizeSiteHost('https://www.例子.测试/a')).toBe('xn--fsqu00a.xn--0zwm56d');
  });

  it('leaves IP literals and localhost alone', () => {
    expect(normalizeSiteHost('http://127.0.0.1:8080/a')).toBe('127.0.0.1');
    expect(normalizeSiteHost('127.0.0.1')).toBe('127.0.0.1');
    expect(normalizeSiteHost('http://[::1]:3000/')).toBe('::1');
    expect(normalizeSiteHost('::1')).toBe('::1');
    expect(normalizeSiteHost('http://localhost:3000')).toBe('localhost');
    expect(normalizeSiteHost('LOCALHOST')).toBe('localhost');
    expect(normalizeSiteHost('')).toBe('');
  });
});

describe('registrableDomain', () => {
  it('returns eTLD+1 for ordinary and www-prefixed hosts', () => {
    expect(registrableDomain('www.douyin.com')).toBe('douyin.com');
    expect(registrableDomain('douyin.com')).toBe('douyin.com');
    expect(registrableDomain('a.b.example.com')).toBe('example.com');
  });

  it('handles multi-level public suffixes instead of taking the last two labels', () => {
    expect(registrableDomain('a.b.co.uk')).toBe('b.co.uk');
    expect(registrableDomain('shop.example.com.cn')).toBe('example.com.cn');
    expect(registrableDomain('www.news.com.cn')).toBe('news.com.cn');
    expect(registrableDomain('a.b.com.au')).toBe('b.com.au');
    expect(registrableDomain('x.y.co.jp')).toBe('y.co.jp');
    expect(registrableDomain('a.b.com.br')).toBe('b.com.br');
  });

  it('isolates shared hosting tenants and province-level cn suffixes', () => {
    expect(registrableDomain('my-app.fly.dev')).toBe('my-app.fly.dev');
    expect(registrableDomain('api.onrender.com')).toBe('api.onrender.com');
    expect(registrableDomain('d111.cloudfront.net')).toBe('d111.cloudfront.net');
    expect(registrableDomain('foo.amazonaws.com')).toBe('foo.amazonaws.com');
    expect(registrableDomain('bucket.s3.amazonaws.com')).toBe('bucket.s3.amazonaws.com');
    expect(registrableDomain('abc.execute-api.amazonaws.com')).toBe(
      'abc.execute-api.amazonaws.com',
    );
    expect(registrableDomain('app.vercel.app')).toBe('app.vercel.app');
    expect(registrableDomain('user.github.io')).toBe('user.github.io');
    expect(registrableDomain('shop.bj.cn')).toBe('shop.bj.cn');
    expect(registrableDomain('a.shop.sh.cn')).toBe('shop.sh.cn');
    expect(registrableDomain('www.gd.cn')).toBe('www.gd.cn');
    expect(registrableDomain('bj.cn')).toBeNull();
    expect(registrableDomain('sh.cn')).toBeNull();
  });

  it('handles wildcard public suffixes and their exceptions', () => {
    expect(registrableDomain('a.b.ck')).toBe('a.b.ck');
    expect(registrableDomain('www.ck')).toBe('www.ck');
    expect(registrableDomain('a.b.np')).toBe('a.b.np');
  });

  it('returns the punycoded registrable domain for IDN hosts', () => {
    expect(registrableDomain('例子.测试')).toBe('xn--fsqu00a.xn--0zwm56d');
    expect(registrableDomain('www.xn--fsqu00a.xn--0zwm56d')).toBe('xn--fsqu00a.xn--0zwm56d');
  });

  it('returns null for IPs, localhost, internal hosts and bare public suffixes', () => {
    for (const host of [
      '127.0.0.1',
      '192.168.1.10',
      '[::1]',
      'localhost',
      'app.localhost',
      'printer.local',
      'metadata.google.internal',
      'redis',
      '',
      'co.uk',
      'com.cn',
    ]) {
      expect(registrableDomain(host), host).toBeNull();
    }
  });
});

describe('siteProfileKey', () => {
  it('builds auto.<registrableDomain> for public sites', () => {
    expect(siteProfileKey('https://www.douyin.com/video/1')).toBe('auto.douyin.com');
    expect(siteProfileKey('a.b.co.uk')).toBe('auto.b.co.uk');
  });

  it('returns null for IP/localhost targets so they never get a site session', () => {
    expect(siteProfileKey('http://localhost:3000')).toBeNull();
    expect(siteProfileKey('127.0.0.1')).toBeNull();
    expect(siteProfileKey('[::1]')).toBeNull();
  });
});

describe('normalizeOrigin', () => {
  it('normalizes scheme/host case and default ports', () => {
    expect(normalizeOrigin('HTTP://LocalHost:80/path')).toBe('http://localhost');
    expect(normalizeOrigin('https://Example.COM:443/x')).toBe('https://example.com');
    expect(normalizeOrigin('http://localhost:3000/anything')).toBe('http://localhost:3000');
    expect(normalizeOrigin('localhost:3000')).toBe('http://localhost:3000');
    expect(normalizeOrigin('https://例子.测试')).toBe('https://xn--fsqu00a.xn--0zwm56d');
  });

  it('rejects non-http(s) and unparseable input', () => {
    expect(normalizeOrigin('file:///etc/passwd')).toBeNull();
    expect(normalizeOrigin('javascript:alert(1)')).toBeNull();
    expect(normalizeOrigin('')).toBeNull();
  });
});
