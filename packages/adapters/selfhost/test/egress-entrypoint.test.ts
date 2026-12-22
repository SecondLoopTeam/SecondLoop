/**
 * Unit tests for the browser container's pure SOCKS5 handshake parser (`entrypoint.mjs` wires it
 * to sockets; this file covers the byte-level decisions without Docker or Chrome).
 */
import { describe, expect, it } from 'vitest';
import {
  EGRESS_HANDSHAKE_MAX_BYTES,
  parseSocks5Handshake,
} from '../../../../apps/browser-image/egress-socks5.mjs';

function greeting(methods: number[] = [0x00]): Buffer {
  return Buffer.from([0x05, methods.length, ...methods]);
}

function connectDomain(host: string, port = 443): Buffer {
  const name = Buffer.from(host, 'utf8');
  const tail = Buffer.alloc(2);
  tail.writeUInt16BE(port, 0);
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, name.length]), name, tail]);
}

function connectIpv4(host: string, port = 443): Buffer {
  const tail = Buffer.alloc(2);
  tail.writeUInt16BE(port, 0);
  return Buffer.concat([
    Buffer.from([0x05, 0x01, 0x00, 0x01, ...host.split('.').map(Number)]),
    tail,
  ]);
}

describe('parseSocks5Handshake', () => {
  it('parses a domain CONNECT and a following payload as pending bytes', () => {
    const pending = Buffer.from('client-hello');
    const parsed = parseSocks5Handshake(
      Buffer.concat([greeting(), connectDomain('example.com'), pending]),
    );
    expect(parsed).toMatchObject({ status: 'ok', greetingAccepted: true, host: 'example.com', port: 443 });
    if (parsed.status === 'ok') expect(Buffer.from(parsed.pending).toString()).toBe('client-hello');
  });

  it('parses an IPv4 ATYP CONNECT', () => {
    const parsed = parseSocks5Handshake(Buffer.concat([greeting(), connectIpv4('93.184.216.34', 8080)]));
    expect(parsed).toMatchObject({
      status: 'ok',
      host: '93.184.216.34',
      port: 8080,
    });
  });

  it('reports need_more across fragmented greeting and request bytes', () => {
    const full = Buffer.concat([greeting([0x00, 0x02]), connectDomain('site.example.test', 443)]);
    for (let cut = 1; cut < full.length; cut += 1) {
      const parsed = parseSocks5Handshake(full.subarray(0, cut));
      expect(parsed.status).toBe('need_more');
    }
    expect(parseSocks5Handshake(full).status).toBe('ok');
  });

  it('rejects over-limit buffers before parsing and tolerates exactly the cap', () => {
    const oversized = Buffer.alloc(EGRESS_HANDSHAKE_MAX_BYTES + 1, 0x05);
    expect(parseSocks5Handshake(oversized).status).toBe('too_long');
    const exact = Buffer.alloc(EGRESS_HANDSHAKE_MAX_BYTES, 0x05);
    exact[1] = 0x00;
    expect(parseSocks5Handshake(exact).status).not.toBe('too_long');
  });

  it('rejects an unsupported auth method, command and address type', () => {
    expect(parseSocks5Handshake(greeting([0x02]))).toMatchObject({
      status: 'error',
      action: 'reject_method',
    });
    const badCmd = Buffer.concat([greeting(), Buffer.from([0x05, 0x02, 0x00, 0x01, 1, 2, 3, 4, 0, 80])]);
    expect(parseSocks5Handshake(badCmd)).toMatchObject({ status: 'error', action: 'cmd_unsupported' });
    const badAtyp = Buffer.concat([greeting(), Buffer.from([0x05, 0x01, 0x00, 0x04, 0, 0])]);
    expect(parseSocks5Handshake(badAtyp)).toMatchObject({ status: 'error', action: 'atyp_unsupported' });
  });

  it('rejects newline/space injection in a domain host and a zero port', () => {
    const injected = connectDomain('evil.example\nX-Injected: 1');
    expect(parseSocks5Handshake(Buffer.concat([greeting(), injected]))).toMatchObject({
      status: 'error',
      action: 'server_failure',
    });
    const spaced = connectDomain('bad host');
    expect(parseSocks5Handshake(Buffer.concat([greeting(), spaced]))).toMatchObject({
      status: 'error',
      action: 'server_failure',
    });
    const zeroPort = connectDomain('example.com', 0);
    expect(parseSocks5Handshake(Buffer.concat([greeting(), zeroPort]))).toMatchObject({
      status: 'error',
      action: 'server_failure',
    });
  });
});
