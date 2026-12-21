import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { describeStoragePortContract } from '@secondloop/adapter-tests';
import { createLocalStorage, workspaceObjectKey, type LocalStorage } from '../src/storage.js';

/** Unique-per-call segment so each case starts from an empty namespace. */
function uid(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}

/**
 * Storage needs no external service: the adapter's whole substrate is a temp directory.
 * The signed endpoints are exercised through `handleHttpRequest`, so the HMAC path is
 * covered by the same test that covers the port.
 */

let storageRoot = '';
let storage: LocalStorage;

beforeAll(async () => {
  storageRoot = await mkdtemp(join(tmpdir(), 'secondloop-storage-'));
  storage = createLocalStorage({
    storageRoot,
    publicBaseUrl: 'http://127.0.0.1:3000',
    signingSecret: 'test-signing-secret',
    defaultTtlSec: 900,
  });
});

afterAll(async () => {
  await rm(storageRoot, { recursive: true, force: true });
});

describeStoragePortContract('selfhost local volume', () => storage);

describe('LocalStorage signed endpoints', () => {
  it('serves bytes back through a signed upload followed by a signed download', async () => {
    const key = 'roundtrip/upload.bin';
    const target = await storage.createUploadTarget({
      key,
      maxBytes: 64,
      allowedMimeTypes: ['application/octet-stream'],
    });

    const upload = await storage.handleHttpRequest(
      new Request(target.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream' },
        body: new TextEncoder().encode('signed body'),
      }),
    );
    expect(upload.status).toBe(200);

    const downloadUrl = await storage.getDownloadUrl(key);
    const download = await storage.handleHttpRequest(new Request(downloadUrl));
    expect(download.status).toBe(200);
    expect(await download.text()).toBe('signed body');
  });

  it('serves a download with the content type it was stored under', async () => {
    // An <img> pointed at an octet-stream response does not render, so the type has to
    // survive the round trip rather than being flattened on write.
    const key = 'roundtrip/picture.png';
    const target = await storage.createUploadTarget({
      key,
      maxBytes: 64,
      allowedMimeTypes: ['image/png'],
    });
    const upload = await storage.handleHttpRequest(
      new Request(target.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'image/png' },
        body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      }),
    );
    expect(upload.status).toBe(200);

    const download = await storage.handleHttpRequest(
      new Request(await storage.getDownloadUrl(key)),
    );
    expect(download.status).toBe(200);
    expect(download.headers.get('content-type')).toBe('image/png');
  });

  it('rejects an upload whose bytes are declared as another type', async () => {
    // The target is issued for text/plain; sending image bytes under an image content type
    // used to be accepted, which let a file masquerade as whatever the uploader claimed.
    const target = await storage.createUploadTarget({
      key: 'roundtrip/mismatch.bin',
      maxBytes: 64,
      allowedMimeTypes: ['text/plain'],
    });
    const response = await storage.handleHttpRequest(
      new Request(target.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'image/png' },
        body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      }),
    );
    expect(response.status).toBe(415);
  });

  it('accepts the declared type even when the client adds a charset parameter', async () => {
    const target = await storage.createUploadTarget({
      key: 'roundtrip/charset.txt',
      maxBytes: 64,
      allowedMimeTypes: ['text/plain'],
    });
    const response = await storage.handleHttpRequest(
      new Request(target.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: new TextEncoder().encode('hello'),
      }),
    );
    expect(response.status).toBe(200);
  });

  it('rejects an upload whose signature was tampered with', async () => {
    const target = await storage.createUploadTarget({
      key: 'roundtrip/tampered.bin',
      maxBytes: 64,
      allowedMimeTypes: ['application/octet-stream'],
    });
    const tampered = new URL(target.uploadUrl);
    tampered.searchParams.set('maxBytes', '999999');

    const response = await storage.handleHttpRequest(
      new Request(tampered, { method: 'PUT', body: new TextEncoder().encode('x') }),
    );
    expect(response.status).toBe(403);
  });

  it('refuses a key that tries to escape the storage root', async () => {
    await expect(storage.putObject('../escape.txt', new ArrayBuffer(1), 'text/plain')).rejects.toThrow();
    await expect(storage.getDownloadUrl('a/../../escape.txt')).rejects.toThrow();
  });

  it('keeps bytes under storageRoot, not beside it', async () => {
    const key = 'layout/nested/file.txt';
    await storage.putObject(key, new TextEncoder().encode('nested').buffer as ArrayBuffer, 'text/plain');
    const onDisk = await readFile(join(storageRoot, key), 'utf8');
    expect(onDisk).toBe('nested');
  });
});

describe('LocalStorage same-origin safety headers (F-01)', () => {
  async function serve(key: string, contentType: string, bytes: Uint8Array): Promise<Response> {
    await storage.putObject(key, bytes.slice().buffer, contentType);
    const url = await storage.getDownloadUrl(key);
    return storage.handleHttpRequest(new Request(url));
  }

  it('always sends nosniff and a script-neutering CSP sandbox', async () => {
    const response = await serve('safety/plain.png', 'image/png', new Uint8Array([1, 2, 3]));
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toContain('sandbox');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('object-src \'none\'');
  });

  it('forces an attachment disposition for active HTML / SVG content even without download=1', async () => {
    for (const [key, type] of [
      ['safety/evil.html', 'text/html; charset=utf-8'],
      ['safety/evil.svg', 'image/svg+xml'],
      ['safety/evil.xhtml', 'application/xhtml+xml'],
      ['safety/evil.js', 'text/javascript'],
      ['safety/evil.xml', 'application/xml'],
      ['safety/unknown.bin', 'application/octet-stream'],
    ] as const) {
      const response = await serve(key, type, new TextEncoder().encode('<script>alert(1)</script>'));
      const disposition = response.headers.get('content-disposition') ?? '';
      expect(disposition.toLowerCase()).toContain('attachment');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      const csp = response.headers.get('content-security-policy') ?? '';
      expect(csp).toContain('sandbox');
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("object-src 'none'");
    }
  });

  it('serves a safe image inline (no forced attachment)', async () => {
    const response = await serve('safety/ok.png', 'image/png', new Uint8Array([1, 2, 3]));
    expect(response.headers.get('content-disposition')).toBeNull();
  });

  it('serves an inline PDF under a Chromium-compatible CSP without sandbox', async () => {
    const response = await serve(
      'safety/report.pdf',
      'application/pdf',
      new TextEncoder().encode('%PDF-1.7'),
    );
    expect(response.headers.get('content-disposition')).toBeNull();
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).not.toContain('sandbox');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("object-src 'self'");
    expect(csp).toContain("style-src 'unsafe-inline'");
  });

  it('keeps the strict sandbox CSP for safe images and a downloaded PDF', async () => {
    const image = await serve('safety/strict.png', 'image/png', new Uint8Array([1, 2, 3]));
    const imageCsp = image.headers.get('content-security-policy') ?? '';
    expect(imageCsp).toContain('sandbox');
    expect(imageCsp).toContain("object-src 'none'");

    const pdfUrl = await storage.getDownloadUrl('safety/report.pdf');
    const downloaded = await storage.handleHttpRequest(new Request(`${pdfUrl}&download=1`));
    expect((downloaded.headers.get('content-disposition') ?? '').toLowerCase()).toContain('attachment');
    expect(downloaded.headers.get('content-security-policy') ?? '').toContain('sandbox');
  });

  it('still forces attachment when ?download=1 is requested', async () => {
    const url = await storage.getDownloadUrl('safety/plain.png');
    const response = await storage.handleHttpRequest(new Request(`${url}&download=1&name=a.png`));
    expect((response.headers.get('content-disposition') ?? '').toLowerCase()).toContain('attachment');
  });
});

describe('LocalStorage workspace key prefix + legacy double-read (Issue #52)', () => {
  it('workspaceObjectKey namespaces a key under ws/<workspaceId>/', () => {
    expect(workspaceObjectKey('ws-1', 'artifacts/run/n/0/x.md')).toBe(
      'ws/ws-1/artifacts/run/n/0/x.md',
    );
    // A leading slash on the inner key is normalized away rather than doubling the separator.
    expect(workspaceObjectKey('ws-1', '/uploads/x.bin')).toBe('ws/ws-1/uploads/x.bin');
  });

  it('reads an object written under the new workspace path', async () => {
    const key = workspaceObjectKey('ws-new', `artifacts/new-${uid('run')}/report.md`);
    await storage.putObject(key, new TextEncoder().encode('new-path').buffer as ArrayBuffer, 'text/markdown');
    const bytes = await storage.readObject(key);
    expect(new TextDecoder().decode(bytes)).toBe('new-path');
  });

  it('falls back to the legacy path when the new workspace key does not exist', async () => {
    // Write only at the legacy layout (as pre-#52 objects were stored).
    const legacyKey = `artifacts/legacy-${uid('run')}/node/0/report.md`;
    await storage.putObject(
      legacyKey,
      new TextEncoder().encode('legacy-bytes').buffer as ArrayBuffer,
      'text/markdown',
    );

    // Reading through the new namespace resolves the fallback.
    const newKey = workspaceObjectKey('ws-legacy', legacyKey);
    const bytes = await storage.readObject(newKey);
    expect(new TextDecoder().decode(bytes)).toBe('legacy-bytes');

    // The signed download path resolves it too, so a browser GET still works.
    const url = await storage.getDownloadUrl(newKey);
    const response = await storage.handleHttpRequest(new Request(url));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('legacy-bytes');
  });

  it('prefers the new path over the legacy fallback when both exist', async () => {
    const legacyKey = `runs/dual-${uid('run')}/out.txt`;
    const newKey = workspaceObjectKey('ws-dual', legacyKey);
    await storage.putObject(legacyKey, new TextEncoder().encode('legacy').buffer as ArrayBuffer, 'text/plain');
    await storage.putObject(newKey, new TextEncoder().encode('new').buffer as ArrayBuffer, 'text/plain');

    const bytes = await storage.readObject(newKey);
    expect(new TextDecoder().decode(bytes)).toBe('new');
  });

  it('does not fall back for a key outside the workspace namespace', async () => {
    // A legacy key read directly never consults a fallback (there is no prefix to strip).
    await expect(storage.readObject(`artifacts/missing-${uid('run')}/x`)).rejects.toThrow();
  });

  it('listObjects/deleteObjects operate on the workspace prefix', async () => {
    const workspaceId = `ws-${uid('scope')}`;
    const prefix = `${workspaceObjectKey(workspaceId, 'artifacts')}/`;
    const a = workspaceObjectKey(workspaceId, 'artifacts/a.txt');
    const b = workspaceObjectKey(workspaceId, 'artifacts/nested/b.txt');
    await storage.putObject(a, new TextEncoder().encode('aa').buffer as ArrayBuffer, 'text/plain');
    await storage.putObject(b, new TextEncoder().encode('bbb').buffer as ArrayBuffer, 'text/plain');

    const listed = await storage.listObjects(prefix);
    const byKey = new Map(listed.map((object) => [object.key, object.size]));
    expect(byKey.get(a)).toBe(2);
    expect(byKey.get(b)).toBe(3);

    const removed = await storage.deleteObjects({ prefix });
    expect(removed).toBe(2);
    await expect(storage.listObjects(prefix)).resolves.toEqual([]);
  });
});

describe('LocalStorage cross-tenant fallback rejection (P0-1)', () => {
  const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

  it('refuses to fall back across tenants via a nested ws/ key', async () => {
    const wsA = uid('ws-a');
    const wsB = uid('ws-b');
    // ws-A owns a workspace-namespaced object.
    const target = workspaceObjectKey(wsA, `runs/${uid('run')}/shot.png`);
    await storage.putObject(target, bytes('tenant-a-bytes'), 'image/png');

    // ws-B asks within its own namespace but nests ws-A's whole workspace key inside it.
    const attack = workspaceObjectKey(wsB, target);
    await expect(storage.readObject(attack)).rejects.toThrow();
    await expect(storage.getDownloadUrl(attack)).rejects.toThrow();
  });

  it("refuses to fall back to another tenant's uploads/ object", async () => {
    const wsA = uid('ws-a');
    const wsB = uid('ws-b');
    // Legacy uploads are workspace-scoped by path: uploads/<workspaceId>/<uuid>.
    const legacyUpload = `uploads/${wsA}/${randomUUID()}.png`;
    await storage.putObject(legacyUpload, bytes('upload-a-bytes'), 'image/png');

    const attack = workspaceObjectKey(wsB, legacyUpload);
    await expect(storage.readObject(attack)).rejects.toThrow();
    await expect(storage.getDownloadUrl(attack)).rejects.toThrow();

    // The owning workspace still resolves its own legacy upload through the new namespace.
    const own = workspaceObjectKey(wsA, legacyUpload);
    expect(new TextDecoder().decode(await storage.readObject(own))).toBe('upload-a-bytes');
  });

  it('rejects a non-whitelisted legacy prefix', async () => {
    const ws = uid('ws');
    await storage.putObject('secrets/global.txt', bytes('global'), 'text/plain');
    // `secrets/...` is not an allowed legacy prefix, so no cross-namespace fallback occurs.
    const attack = workspaceObjectKey(ws, 'secrets/global.txt');
    await expect(storage.readObject(attack)).rejects.toThrow();
  });
});

describe('LocalStorage prefix guards (P0-3)', () => {
  it('deleteObjects refuses an empty or slash-only prefix', async () => {
    await expect(storage.deleteObjects({ prefix: '' })).rejects.toThrow();
    await expect(storage.deleteObjects({ prefix: '/' })).rejects.toThrow();
    await expect(storage.deleteObjects({ prefix: '///' })).rejects.toThrow();
  });

  it('listObjects rejects a prefix with a leading slash instead of treating it as root', async () => {
    await expect(storage.listObjects('/')).rejects.toThrow();
    await expect(storage.listObjects('/artifacts')).rejects.toThrow();
  });

  it('workspaceObjectKey validates the workspaceId', () => {
    expect(() => workspaceObjectKey('', 'a')).toThrow();
    expect(() => workspaceObjectKey('ws/other', 'a')).toThrow();
    expect(() => workspaceObjectKey('..', 'a')).toThrow();
    expect(() => workspaceObjectKey('ws-A/..', 'a')).toThrow();
    expect(() => workspaceObjectKey('ws\u0000A', 'a')).toThrow();
  });
});
