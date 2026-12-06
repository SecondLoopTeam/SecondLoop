import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import type { Dependencies } from './deps.js';
import { registerArtifactRoutes, resolveDeliverableArtifact } from './artifact-routes.js';

/**
 * The two paths in the artifact module that need no database, and that are worth pinning
 * because both take a browser-supplied string and turn it into a server-side decision:
 *
 *   - the upload target derives an object key from a file name, so a `..` in the name must
 *     not be able to choose where the bytes land;
 *   - the skill detail route turns a path segment into a directory to read, so a separator
 *     or `..` must be refused rather than resolved.
 *
 * The rest of the module (manual versions, deliverables) is exercised against a real
 * database by the route-level checks; a stubbed query builder that ignores `WHERE` would
 * make those assertions pass without proving anything.
 */

function harness(overrides: Partial<Dependencies> = {}): Dependencies {
  return {
    config: { workspaceId: 'ws-test', skillsRoot: '/nonexistent-skills-root' },
    auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
    storage: {
      createUploadTarget: async (params: { key: string }) => ({
        uploadUrl: `http://x/storage/upload?key=${encodeURIComponent(params.key)}`,
        storageUri: `sl://local/${params.key}`,
      }),
    },
    ...overrides,
  } as unknown as Dependencies;
}

async function call(deps: Dependencies, request: Request): Promise<Response> {
  const api = new Hono();
  registerArtifactRoutes(api as never, deps);
  return await api.request(request);
}

const uploadTarget = (body: unknown): Request =>
  new Request('http://127.0.0.1/storage/upload-target', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('POST /storage/upload-target', () => {
  it('mints a signed target and returns the URI rather than the bytes', async () => {
    const response = await call(harness(), uploadTarget({ fileName: 'photo.png', contentType: 'image/png' }));

    expect(response.status).toBe(200);
    const body = (await response.json()) as { uploadUrl: string; storageUri: string; key: string };
    expect(body.storageUri).toBe(`sl://local/${body.key}`);
    expect(body.key.endsWith('.png')).toBe(true);
    // The URL is a path on purpose. The adapter mints it against the sandbox-facing origin
    // (`host.docker.internal`), and a browser cannot resolve that name; the signature does
    // not cover the host, so the canvas's own origin can serve the upload.
    expect(body.uploadUrl.startsWith('/storage/upload?')).toBe(true);
  });

  it('discards the directory part of a hostile file name', async () => {
    const response = await call(harness(), uploadTarget({ fileName: '../../etc/passwd' }));

    const body = (await response.json()) as { key: string };
    expect(body.key.includes('..')).toBe(false);
    // The generated key is entirely under `uploads/`; only a safe extension token survives.
    expect(body.key.startsWith('uploads/ws-test/')).toBe(true);
  });

  it('falls back to a safe extension when the name has none worth keeping', async () => {
    const response = await call(harness(), uploadTarget({ fileName: 'archive.tar.gz!' }));

    const body = (await response.json()) as { key: string };
    expect(body.key.endsWith('.bin')).toBe(true);
  });

  it('refuses a request that names no file', async () => {
    const response = await call(harness(), uploadTarget({}));
    expect(response.status).toBe(400);
  });
});

describe('GET /skills/:skillId', () => {
  it('answers 404 for a skill that is not installed', async () => {
    const response = await call(harness(), new Request('http://127.0.0.1/skills/no-such-skill'));
    expect(response.status).toBe(404);
  });
});

/**
 * A deliverable download has to resolve the same artifact the canvas is showing.
 *
 * A run that hits the cache writes no row of its own; the interpreter reuses an earlier
 * run's artifact and emits `artifact_ready { fromCache: true }`. Reading only
 * `artifacts.run_id` therefore returned an empty list while the card on screen displayed a
 * finished cover — the operator could see the file but not download it.
 */
describe('resolveDeliverableArtifact', () => {
  const hitEvent = (artifactId: string) =>
    ({ nodeId: 'cover', kind: 'artifact_ready', payload: { fromCache: true, artifactId } }) as never;

  it('prefers a row written by this run over any cache hit', async () => {
    const own = { artifactId: 'own-row' } as never;
    const deps = {} as never;
    const chosen = await resolveDeliverableArtifact(deps, 'run-1', 'cover', [own], [hitEvent('cached')]);
    expect(chosen?.artifactId).toBe('own-row');
  });

  it('falls back to the cached artifact when this run wrote no row', async () => {
    const row = {
      id: 'cached',
      workspaceId: 'ws',
      runId: 'older-run',
      nodeId: 'cover',
      attempt: 1,
      inputHash: 'h',
      type: 'image',
      summary: 'cover.png',
      storageUri: 'sl://local/cover.png',
      sizeBytes: 179,
      manifestUri: null,
      previewMeta: null,
      createdAt: new Date(),
      origin: 'run',
    };
    // The only database call the resolver makes is `select().from().where().limit()`.
    const deps = {
      db: {
        select: () => ({
          from: () => ({ where: () => ({ limit: async () => [row] }) }),
        }),
      },
    } as never;
    const chosen = await resolveDeliverableArtifact(deps, 'run-1', 'cover', [], [hitEvent('cached')]);
    expect(chosen?.artifactId).toBe('cached');
    expect(chosen?.sizeBytes).toBe(179);
  });

  it('returns nothing when neither a row nor a cache hit exists', async () => {
    const deps = {} as never;
    expect(await resolveDeliverableArtifact(deps, 'run-1', 'cover', [], [])).toBeUndefined();
  });
});
