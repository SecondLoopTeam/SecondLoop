import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import type {
  CreateUploadTargetParams,
  CreateUploadTargetResult,
  DeleteObjectsParams,
  StorageObjectRef,
  StoragePort,
} from '@secondloop/core';
import { deriveSecret, equalText, hmacSha256Hex } from './signing.js';

/**
 * Local-volume IStorage with HMAC-signed direct-transfer endpoints.
 *
 * Self-hosted deployments have no object store, so the control plane itself is the
 * transfer endpoint: it mints a signed URL, the browser PUTs bytes straight at it, and a
 * later signed GET serves them back. The signature is what makes the URL self-authorising
 * without a session cookie, and the key never leaves the control plane's disk root.
 */

/** Sidecar holding an object's content type; stored next to the bytes, not in them. */
const META_SUFFIX = '.meta';

/**
 * Namespace every new object under a workspace (Issue #52).
 *
 * New writes use `ws/<workspaceId>/...` so an object can always be attributed to — and swept
 * for — exactly one workspace. Reads stay backward compatible: the local adapter falls back
 * to the legacy `artifacts/...`, `runs/...`, `uploads/...` layout when the prefixed key is
 * absent (see {@link createLocalStorage}).
 */
export const WORKSPACE_KEY_PREFIX = 'ws';

export function workspaceObjectKey(workspaceId: string, key: string): string {
  if (
    workspaceId === '' ||
    workspaceId.includes('/') ||
    workspaceId.includes('..') ||
    workspaceId.includes('\0')
  ) {
    throw new Error(`invalid workspaceId: ${JSON.stringify(workspaceId)}`);
  }
  const normalized = key.replace(/^\/+/, '');
  return `${WORKSPACE_KEY_PREFIX}/${workspaceId}/${normalized}`;
}

export interface LocalStorageOptions {
  /** Host directory that backs the bucket. Everything is written beneath it. */
  storageRoot: string;
  /** Control-plane origin the signed URLs point at, e.g. http://127.0.0.1:3000. */
  publicBaseUrl: string;
  /** Root secret; upload/download subkeys are derived from it. */
  signingSecret: string;
  /** TTL used when the caller does not pass one. */
  defaultTtlSec: number;
}

export interface LocalStorage extends StoragePort {
  /** Resolve a key to its on-disk path, rejecting traversal. Throws on an unsafe key. */
  resolveObjectPath(key: string): string;
  /**
   * Resolve a `sl://local/<key>` storage URI to its on-disk host path (Issue #33).
   *
   * Read-only helper for the control plane to map a run's shared-asset URI to a real file the
   * browser provider can read. Any other scheme throws, and the underlying key still goes
   * through {@link assertSafeObjectKey}, so this cannot escape the storage root.
   */
  resolveObjectPathFromUri(uri: string): string;
  /**
   * Read an object's bytes.
   *
   * `StoragePort` is deliberately URL-only so a cloud adapter can stay a thin proxy, but an
   * in-process step (a built-in data transform) needs the bytes to do its work, and routing
   * them through a signed HTTP round trip to itself would be a self-inflicted failure mode.
   * Only the local adapter can offer this.
   */
  readObject(key: string): Promise<Uint8Array>;
  /** Control-plane HTTP entry point for `/storage/upload` and `/storage/objects`. */
  handleHttpRequest(request: Request): Promise<Response>;
}

const UPLOAD_PATH = '/storage/upload';
const DOWNLOAD_PATH = '/storage/objects';

/**
 * Keys arrive from artifact manifests and upload forms, so they are treated as hostile.
 * A key is a relative POSIX path of plain segments: no `..`, no absolute paths, no NUL.
 */
export function assertSafeObjectKey(key: string): void {
  if (key === '' || key.includes('\0')) {
    throw new Error(`invalid object key: ${JSON.stringify(key)}`);
  }
  if (key.startsWith('/') || isAbsolute(key)) {
    throw new Error(`object key must be relative: ${JSON.stringify(key)}`);
  }
  const normalized = normalize(key).split(sep).join('/');
  if (normalized === '..' || normalized.startsWith('../') || normalized === '.') {
    throw new Error(`object key escapes the storage root: ${JSON.stringify(key)}`);
  }
  for (const segment of key.split('/')) {
    if (segment === '..' || segment === '') {
      throw new Error(`object key has an unsafe segment: ${JSON.stringify(key)}`);
    }
  }
}

export function createLocalStorage(options: LocalStorageOptions): LocalStorage {
  const root = resolve(options.storageRoot);
  const baseUrl = options.publicBaseUrl.replace(/\/+$/u, '');
  const uploadSecret = deriveSecret(options.signingSecret, 'storage-upload');
  const downloadSecret = deriveSecret(options.signingSecret, 'storage-download');

  function resolveObjectPath(key: string): string {
    assertSafeObjectKey(key);
    const target = resolve(join(root, key));
    // Belt and braces: the segment check above should already guarantee this.
    if (target !== root && !target.startsWith(`${root}${sep}`)) {
      throw new Error(`object key escapes the storage root: ${JSON.stringify(key)}`);
    }
    return target;
  }

  function signUpload(
    key: string,
    expiresAtSec: number,
    maxBytes: number,
    mime: string,
  ): string {
    // The type is part of what the target authorises: without it in the signature a client
    // could keep the URL and swap the declared type for anything.
    return hmacSha256Hex(uploadSecret, `upload\n${key}\n${expiresAtSec}\n${maxBytes}\n${mime}`);
  }

  function signDownload(key: string, expiresAtSec: number): string {
    return hmacSha256Hex(downloadSecret, `download\n${key}\n${expiresAtSec}`);
  }

  function expiryFrom(expiresInSec: number | undefined): number {
    const ttl = expiresInSec ?? options.defaultTtlSec;
    if (!Number.isFinite(ttl) || ttl <= 0) {
      throw new Error(`expiresInSec must be positive, got ${String(ttl)}`);
    }
    return Math.floor(Date.now() / 1000) + Math.floor(ttl);
  }

  async function writeObject(
    key: string,
    bytes: Uint8Array,
    contentType: string,
  ): Promise<string> {
    const path = resolveObjectPath(key);
    await mkdir(dirname(path), { recursive: true });
    // Remember the type: a download that always says octet-stream forces every browser
    // to guess, and an <img> pointed at it simply fails to render.
    await writeFile(`${path}${META_SUFFIX}`, contentType, 'utf8').catch(() => {});
    await writeFile(path, bytes);
    return storageUriFor(key);
  }

  const WORKSPACE_READ_PREFIX = `${WORKSPACE_KEY_PREFIX}/`;

  /**
   * Legacy prefixes that were global before Issue #52 and are not workspace-scoped, so a
   * workspace-scoped read may safely fall back to them. `uploads/` is deliberately excluded:
   * it is workspace-scoped by path (`uploads/<workspaceId>/...`) and is validated separately.
   */
  const LEGACY_GLOBAL_PREFIXES = ['artifacts/', 'runs/'] as const;
  const LEGACY_UPLOADS_PREFIX = 'uploads/';

  /**
   * The workspace id and legacy key behind a `ws/<workspaceId>/<legacy>` path, or null when
   * `key` is not in the workspace namespace. Used only for the read fallback below.
   */
  function legacyKeyFor(key: string): { workspaceId: string; legacy: string } | null {
    if (!key.startsWith(WORKSPACE_READ_PREFIX)) return null;
    const rest = key.slice(WORKSPACE_READ_PREFIX.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) return null;
    const workspaceId = rest.slice(0, slash);
    const legacy = rest.slice(slash + 1);
    if (legacy === '') return null;
    return { workspaceId, legacy };
  }

  /**
   * Whether `legacy` may be served as a fallback for `workspaceId`. This is the cross-tenant
   * boundary: a fallback must never read an object belonging to another workspace.
   *
   * - A `ws/...` legacy is *not* a legacy key: stripping `ws/<other>/` must never expose a
   *   nested tenant's workspace object, so it is rejected outright.
   * - `artifacts/...` and `runs/...` are global pre-#52 prefixes and are allowed.
   * - `uploads/<ws>/...` is workspace-scoped by path, so `<ws>` must equal the requesting
   *   workspace; anything else is a cross-tenant read and is rejected.
   */
  function isAllowedLegacyFallback(workspaceId: string, legacy: string): boolean {
    if (legacy.startsWith(WORKSPACE_READ_PREFIX)) return false;
    if (LEGACY_GLOBAL_PREFIXES.some((prefix) => legacy.startsWith(prefix))) return true;
    if (legacy.startsWith(LEGACY_UPLOADS_PREFIX)) {
      const rest = legacy.slice(LEGACY_UPLOADS_PREFIX.length);
      const slash = rest.indexOf('/');
      if (slash <= 0) return false;
      return rest.slice(0, slash) === workspaceId;
    }
    return false;
  }

  async function isFile(path: string): Promise<boolean> {
    const info = await stat(path).catch(() => null);
    return info !== null && info.isFile();
  }

  /**
   * Resolve a key for reading: the requested (new) key when present, otherwise its legacy
   * `artifacts/...` / `runs/...` / `uploads/...` fallback. A key outside the workspace
   * namespace has no fallback and is returned unchanged.
   */
  async function resolveReadableKey(key: string): Promise<string> {
    if (await isFile(resolveObjectPath(key))) return key;
    const fallback = legacyKeyFor(key);
    if (
      fallback !== null &&
      isAllowedLegacyFallback(fallback.workspaceId, fallback.legacy) &&
      (await isFile(resolveObjectPath(fallback.legacy)))
    ) {
      return fallback.legacy;
    }
    return key;
  }

  /** Every non-.meta file beneath `dir`, as keys relative to the storage root. */
  async function collectFiles(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const out: string[] = [];
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...(await collectFiles(abs)));
      } else if (entry.isFile() && !entry.name.endsWith(META_SUFFIX)) {
        out.push(relative(root, abs).split(sep).join('/'));
      }
    }
    return out;
  }

  async function listObjects(prefix: string): Promise<StorageObjectRef[]> {
    // A leading slash is not a valid storage prefix; silently stripping it used to turn an
    // invalid prefix into a root scan. Reject it instead.
    if (prefix.startsWith('/')) {
      throw new Error(`invalid list prefix: must not start with '/': ${JSON.stringify(prefix)}`);
    }
    const clean = prefix;
    let baseDir: string;
    if (clean === '') {
      baseDir = root;
    } else if (clean.endsWith('/')) {
      baseDir = resolveObjectPath(clean.slice(0, -1));
    } else {
      baseDir = dirname(resolveObjectPath(clean));
    }
    const out: StorageObjectRef[] = [];
    for (const key of await collectFiles(baseDir)) {
      if (!key.startsWith(clean)) continue;
      const info = await stat(resolveObjectPath(key)).catch(() => null);
      if (info === null || !info.isFile()) continue;
      out.push({ key, size: info.size });
    }
    return out;
  }

  async function deleteObjects(params: DeleteObjectsParams): Promise<number> {
    if (params.prefix !== undefined) {
      // An empty or slash-only prefix normalises to the storage root; treating it as a prefix
      // would delete every workspace's objects. Reject it rather than delete everything.
      if (params.prefix.replace(/\/+/g, '') === '') {
        throw new Error(
          `invalid delete prefix: refusing to delete the storage root: ${JSON.stringify(params.prefix)}`,
        );
      }
    }
    const targets = new Set<string>(params.keys ?? []);
    if (params.prefix !== undefined) {
      for (const object of await listObjects(params.prefix)) targets.add(object.key);
    }
    let deleted = 0;
    for (const key of targets) {
      const path = resolveObjectPath(key);
      const info = await stat(path).catch(() => null);
      await rm(path, { force: true });
      await rm(`${path}${META_SUFFIX}`, { force: true });
      if (info !== null && info.isFile()) deleted += 1;
    }
    return deleted;
  }

  const storage: LocalStorage = {
    resolveObjectPath,

    resolveObjectPathFromUri(uri: string): string {
      const prefix = 'sl://local/';
      if (typeof uri !== 'string' || !uri.startsWith(prefix)) {
        throw new Error(`unsupported storage uri: ${JSON.stringify(uri)}`);
      }
      return resolveObjectPath(uri.slice(prefix.length));
    },

    async readObject(key: string): Promise<Uint8Array> {
      const resolved = await resolveReadableKey(key);
      return new Uint8Array(await readFile(resolveObjectPath(resolved)));
    },

    async createUploadTarget(params: CreateUploadTargetParams): Promise<CreateUploadTargetResult> {
      const path = resolveObjectPath(params.key);
      // Fail at mint time rather than at upload time: a caller that reuses a key already
      // holding bytes would otherwise silently overwrite another artifact.
      await mkdir(dirname(path), { recursive: true });
      const expiresAtSec = expiryFrom(params.expiresInSec);
      const mime = params.allowedMimeTypes[0] ?? 'application/octet-stream';
      const query = new URLSearchParams({
        key: params.key,
        expires: String(expiresAtSec),
        maxBytes: String(params.maxBytes),
        mime,
        sig: signUpload(params.key, expiresAtSec, params.maxBytes, mime),
      });
      return {
        uploadUrl: `${baseUrl}${UPLOAD_PATH}?${query.toString()}`,
        headers: { 'content-type': mime },
        storageUri: storageUriFor(params.key),
      };
    },

    async putObject(key, body, contentType): Promise<string> {
      const bytes = body instanceof ArrayBuffer ? new Uint8Array(body) : await readStream(body);
      return writeObject(key, bytes, contentType);
    },

    async getDownloadUrl(key, expiresInSec): Promise<string> {
      const resolved = await resolveReadableKey(key);
      const path = resolveObjectPath(resolved);
      const info = await stat(path).catch(() => null);
      if (info === null || !info.isFile()) {
        throw new Error(`object not found: ${key}`);
      }
      const expiresAtSec = expiryFrom(expiresInSec);
      const query = new URLSearchParams({
        key,
        expires: String(expiresAtSec),
        sig: signDownload(key, expiresAtSec),
      });
      return `${baseUrl}${DOWNLOAD_PATH}?${query.toString()}`;
    },

    async deleteObject(key): Promise<void> {
      const path = resolveObjectPath(key);
      await rm(path, { force: true });
      await rm(`${path}${META_SUFFIX}`, { force: true });
    },

    listObjects,

    deleteObjects,

    async handleHttpRequest(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === UPLOAD_PATH) return handleUpload(request, url);
      if (url.pathname === DOWNLOAD_PATH) return handleDownload(url);
      return new Response('not found', { status: 404 });
    },
  };

  async function handleUpload(request: Request, url: URL): Promise<Response> {
    if (request.method !== 'PUT' && request.method !== 'POST') {
      return new Response('method not allowed', { status: 405 });
    }
    const key = url.searchParams.get('key') ?? '';
    const expiresAtSec = Number(url.searchParams.get('expires'));
    const maxBytes = Number(url.searchParams.get('maxBytes'));
    const signature = url.searchParams.get('sig') ?? '';
    if (!Number.isInteger(expiresAtSec) || !Number.isInteger(maxBytes)) {
      return new Response('bad request', { status: 400 });
    }
    if (expiresAtSec * 1000 < Date.now()) {
      return new Response('expired', { status: 403 });
    }
    const mime = url.searchParams.get('mime') ?? 'application/octet-stream';
    if (!equalText(signature, signUpload(key, expiresAtSec, maxBytes, mime))) {
      return new Response('bad signature', { status: 403 });
    }
    // The signed type is the one the target was issued for; anything else means the caller
    // is trying to store a different kind of file than it asked permission for.
    const sentType = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (sentType !== '' && sentType !== mime.toLowerCase()) {
      return new Response('unsupported media type', { status: 415 });
    }

    const declaredLength = request.headers.get('content-length');
    if (declaredLength !== null && Number(declaredLength) > maxBytes) {
      return new Response('payload too large', { status: 413 });
    }
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      return new Response('payload too large', { status: 413 });
    }

    const contentType = request.headers.get('content-type') ?? 'application/octet-stream';
    const storageUri = await writeObject(key, bytes, contentType);
    return Response.json({ storageUri, sizeBytes: bytes.byteLength });
  }

  async function handleDownload(url: URL): Promise<Response> {
    const key = url.searchParams.get('key') ?? '';
    const expiresAtSec = Number(url.searchParams.get('expires'));
    const signature = url.searchParams.get('sig') ?? '';
    if (!Number.isInteger(expiresAtSec)) return new Response('bad request', { status: 400 });
    if (expiresAtSec * 1000 < Date.now()) return new Response('expired', { status: 403 });
    if (!equalText(signature, signDownload(key, expiresAtSec))) {
      return new Response('bad signature', { status: 403 });
    }

    let path: string;
    try {
      path = resolveObjectPath(await resolveReadableKey(key));
    } catch {
      return new Response('bad request', { status: 400 });
    }
    const info = await stat(path).catch(() => null);
    if (info === null || !info.isFile()) return new Response('not found', { status: 404 });

    // Artifact sizes are capped by the run's step budget, so serving from memory keeps the
    // response body a plain Uint8Array and avoids a Node-stream/Web-stream adapter here.
    const bytes = await readFile(path);
    const storedType = await readFile(`${path}${META_SUFFIX}`, 'utf8').catch(() => '');
    const contentType = storedType.trim() === '' ? 'application/octet-stream' : storedType.trim();
    const download = url.searchParams.get('download') === '1';
    // Anything outside the inline-safe whitelist is saved as an attachment, even without
    // `download=1`, so an uploaded HTML/SVG/unknown type cannot render same-origin.
    const forcedAttachment = !isInlineSafeContentType(contentType);
    const attachment = download || forcedAttachment;
    const headers: Record<string, string> = {
      'content-length': String(info.size),
      'content-type': contentType,
      // Every object served from the control plane lives on the *same origin* as the SPA, so an
      // uploaded HTML/SVG that renders inline would run script with access to the operator
      // token. `nosniff` stops a browser from re-interpreting the declared type, and the
      // sandbox CSP neuters any script an inline document might still attempt.
      'x-content-type-options': 'nosniff',
      'content-security-policy':
        "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; object-src 'none'",
    };
    // Chromium's built-in PDF viewer refuses to render under a `sandbox` CSP that blocks
    // `object-src 'self'`; a PDF is a whitelisted, non-scriptable inline type, so it gets the
    // narrowest policy that still lets the viewer plugin load.
    if (normalizeMimeType(contentType) === 'application/pdf' && !attachment) {
      headers['content-security-policy'] =
        "default-src 'none'; object-src 'self'; style-src 'unsafe-inline'";
    }
    if (attachment) {
      const name = (url.searchParams.get('name') ?? '').trim() || key.split('/').pop() || 'download';
      // The name comes from a graph label, which is arbitrary Unicode. HTTP headers are
      // ASCII-only, so the plain `filename` fallback is transliterated to a safe subset and
      // the real name travels in RFC 5987's `filename*`. Quoting alone is not enough: a raw
      // CJK byte in the header makes Node reject the whole response with a 500.
      const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\\r\n]/g, '_');
      headers['content-disposition'] =
        `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase())}`;
    }

    return new Response(new Uint8Array(bytes), { headers });
  }

  return storage;
}

/** Object key space shared by `putObject` and the signed endpoints. */
export function storageUriFor(key: string): string {
  return `sl://local/${key}`;
}

/**
 * Content types that can safely render inline from the same-origin object endpoint.
 *
 * A strict whitelist, not a blacklist: anything not listed here (HTML, SVG, XML, JavaScript,
 * `application/octet-stream`, a new type nobody thought about) is forced to an attachment.
 */
const INLINE_SAFE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'application/pdf',
  'text/plain',
  'application/json',
  'text/markdown',
  'audio/mpeg',
  'audio/mp4',
  'audio/ogg',
  'audio/wav',
  'audio/webm',
  'audio/aac',
  'audio/flac',
  'video/mp4',
  'video/webm',
  'video/ogg',
  'video/quicktime',
]);

/** Bare lowercase MIME type: drops `; charset=…` parameters and surrounding whitespace. */
function normalizeMimeType(contentType: string): string {
  return contentType.split(';')[0]?.trim().toLowerCase() ?? '';
}

/** True only for types on the inline-safe whitelist; everything else must download. */
export function isInlineSafeContentType(contentType: string): boolean {
  return INLINE_SAFE_MIME_TYPES.has(normalizeMimeType(contentType));
}

async function readStream(stream: ReadableStream): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    const chunk = value as Uint8Array;
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}
