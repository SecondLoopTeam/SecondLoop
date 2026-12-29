import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { artifacts as artifactsTable, runs } from '@secondloop/db/schema';
import { MEDIA_MIME_TYPES, MEDIA_EXTENSIONS } from '@secondloop/core';
import type {
  ApprovalPayload,
  ArtifactEnvelope,
  CanvasStreamEvent,
  DeliverableEntry,
  GraphIR,
  ListDeliverablesResponse,
  SaveArtifactVersionRequest,
  SaveArtifactVersionResponse,
  SkillDetailResponse,
} from '@secondloop/core';
import { deliverableIds, isArtifactNode, manualInputHash, pickArtifactRow } from '@secondloop/core';
import { loadSkillManifest } from '@secondloop/skill-runner';
import type { Dependencies } from './deps.js';
import { buildZip, type ZipEntry } from './zip.js';
import { cachedArtifactIdFromEvents } from './routes.js';

/**
 * Artifact editing, deliverables, entry uploads and skill detail.
 *
 * The four share one theme: each is a *narrow* door onto something the control plane
 * already stores, and each deliberately refuses to be a general-purpose one. The manual
 * version takes metadata only and never bytes; the upload target mints a signature rather
 * than accepting a body; the deliverable list reads what the graph already marked instead
 * of guessing from graph shape.
 */


/**
 * The bytes decide the file type, not the media kind.
 *
 * An image step can return JPEG while the graph's media kind says `image` and the artifact
 * row says `image/png`; naming that file `.png` produces a download that most viewers open
 * and strict tools refuse. Sniffing the signature at the download boundary is cheap and
 * keeps the stored key stable.
 */
const IMAGE_SIGNATURES: ReadonlyArray<{
  extension: string;
  mimeType: string;
  test: (bytes: Uint8Array) => boolean;
}> = [
  {
    extension: 'jpg',
    mimeType: 'image/jpeg',
    test: (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  },
  {
    extension: 'png',
    mimeType: 'image/png',
    test: (bytes) =>
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47,
  },
  {
    extension: 'gif',
    mimeType: 'image/gif',
    test: (bytes) => bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46,
  },
  {
    extension: 'webp',
    mimeType: 'image/webp',
    test: (bytes) =>
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50,
  },
];

function sniffImage(bytes: Uint8Array): { extension: string; mimeType: string } | null {
  return IMAGE_SIGNATURES.find((signature) => signature.test(bytes)) ?? null;
}

async function sniffStoredImage(
  deps: Dependencies,
  storageUri: string,
): Promise<{ extension: string; mimeType: string } | null> {
  try {
    const bytes = await deps.storage.readObject(storageUri.slice('sl://local/'.length));
    return sniffImage(bytes);
  } catch {
    // A missing object is reported by the download itself; naming falls back to the
    // declared media kind rather than failing the whole listing.
    return null;
  }
}

function toEnvelope(row: typeof artifactsTable.$inferSelect): ArtifactEnvelope {
  return {
    artifactId: row.id,
    runId: row.runId,
    nodeId: row.nodeId,
    attempt: row.attempt,
    inputHash: row.inputHash,
    type: row.type as ArtifactEnvelope['type'],
    summary: row.summary,
    storageUri: row.storageUri,
    sizeBytes: row.sizeBytes,
    origin: row.origin as ArtifactEnvelope['origin'],
    ...(row.manifestUri === null ? {} : { manifestUri: row.manifestUri }),
    ...(row.previewMeta === null
      ? {}
      : { previewMeta: row.previewMeta as Record<string, unknown> }),
  };
}

/** A signed URL as a path, so it resolves against whichever origin served the SPA. */
/**
 * A signed URL for one object, optionally as a save-as.
 *
 * `attachment` is what a deliverable list needs: clicking a row should download the file,
 * while the same URL without it is what the canvas puts into an `<img>`.
 */
async function downloadPath(
  deps: Dependencies,
  storageUri: string,
  attachment?: { name: string },
): Promise<string> {
  const key = storageUri.slice('sl://local/'.length);
  return await deps.storage
    .getDownloadUrl(key)
    .then((signed) => {
      const url = new URL(signed);
      if (attachment !== undefined) {
        url.searchParams.set('download', '1');
        url.searchParams.set('name', attachment.name);
      }
      return url.pathname + url.search;
    })
    .catch(() => '');
}

/** The next event sequence number for a run, so a hand-written event cannot collide. */
async function nextSeq(deps: Dependencies, runId: string): Promise<number> {
  const published = await deps.eventBus.replayAfterSeq(runId, 0);
  return published.reduce((max, item) => Math.max(max, item.seq), 0) + 1;
}

/**
 * Attach the manual row an approving operator saved at this checkpoint to the decision.
 *
 * "Save edits and release" writes the manual row and then approves. The interpreter only
 * swaps the AI draft for the edited version if the decision carries that row, so without
 * this a real run resumes downstream on the AI original even though the canvas shows the
 * edit. Reading the stored row here — not a client-supplied artifact — keeps the consumed
 * version the one the server actually persisted. A rejection re-runs the producer and never
 * reads an edited row, so it is passed through untouched.
 */
export async function withApprovedManualArtifact(
  deps: Dependencies,
  runId: string,
  nodeId: string,
  decision: ApprovalPayload,
): Promise<ApprovalPayload> {
  if (decision.decision !== 'approve') return decision;
  const rows = await deps.db
    .select()
    .from(artifactsTable)
    .where(
      and(
        eq(artifactsTable.runId, runId),
        eq(artifactsTable.nodeId, nodeId),
        // Issue #191 [P0] R2-P1-1 (S4): a rejected (invalidated) manual edit must never be
        // attached to a later approval over a newer valid AI artifact.
        eq(artifactsTable.invalidated, false),
      ),
    );
  const manual = pickArtifactRow(
    rows.map(toEnvelope).filter((row) => row.origin === 'manual'),
  );
  return manual === undefined ? decision : { ...decision, artifact: manual };
}

/**
 * The artifact a deliverable resolves to for one node.
 *
 * A run that hit the cache never wrote a row of its own: the interpreter reuses an earlier
 * run's artifact and emits `artifact_ready { fromCache: true, artifactId }`. That is the
 * correct behaviour — an unchanged input *should* reuse the prior output — but it means a
 * plain `WHERE run_id = this_run` sees nothing and the deliverable list came back empty
 * while the card on the canvas was showing a finished cover. The card reads the cache hit
 * through the event log, so the download path has to read it the same way.
 */
export async function resolveDeliverableArtifact(
  deps: Dependencies,
  runId: string,
  nodeId: string,
  ownRows: readonly ArtifactEnvelope[],
  events: readonly CanvasStreamEvent[],
): Promise<ArtifactEnvelope | undefined> {
  const own = pickArtifactRow([...ownRows]);
  if (own !== undefined) return own;
  const cachedId = cachedArtifactIdFromEvents(events, nodeId);
  if (cachedId === undefined) return undefined;
  const found = await deps.db
    .select()
    .from(artifactsTable)
    .where(eq(artifactsTable.id, cachedId))
    .limit(1);
  const row = found[0];
  return row === undefined ? undefined : toEnvelope(row);
}

export function registerArtifactRoutes(api: Hono, deps: Dependencies): void {
  const requireIdentity = async (context: {
    req: { raw: Request };
    json: (body: unknown, status?: 400 | 401 | 403 | 404 | 409 | 500) => Response;
  }) => {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) {
      return { identity: null, response: context.json({ error: 'unauthorized' }, 401) };
    }
    return { identity, response: null };
  };

  /**
   * The manual rows for one artifact node, newest rule first.
   *
   * `pickArtifactRow` is shared with the interpreter, so "which version does the card
   * show" and "which version does the next step consume" cannot drift apart.
   */
  const rowsForNode = async (runId: string, nodeId: string) =>
    await deps.db
      .select()
      .from(artifactsTable)
      .where(and(eq(artifactsTable.runId, runId), eq(artifactsTable.nodeId, nodeId)));

  /**
   * Write the single `manual` row for one artifact node, replacing any previous one.
   *
   * Shared by the explicit "save" endpoint and the approval handler's save-then-release, so
   * both produce byte-identical rows: the same `manualInputHash` namespace and the same
   * one-manual-row invariant. Duplicated, the two writers could drift and leave the
   * selection rule choosing between two manual rows.
   */
  const writeManualVersion = async (
    base: typeof artifactsTable.$inferSelect,
    input: {
      storageUri: string;
      type: ArtifactEnvelope['type'];
      summary: string;
      sizeBytes: number;
    },
  ): Promise<ArtifactEnvelope> => {
    const aiRow = (await rowsForNode(base.runId, base.nodeId)).find(
      (row) => row.origin !== 'manual' && row.origin !== 'human_relay',
    );

    // Replace rather than append: one node has at most one manual version at a time, which
    // is what lets "restore" be a plain delete and keeps the selection rule two-valued.
    await deps.db
      .delete(artifactsTable)
      .where(
        and(
          eq(artifactsTable.runId, base.runId),
          eq(artifactsTable.nodeId, base.nodeId),
          eq(artifactsTable.origin, 'manual'),
        ),
      );

    const manualId = randomUUID();
    // Its own namespace, so it can never collide with a real cache key.
    const inputHash = manualInputHash(aiRow?.id ?? base.id, 1);
    await deps.db.insert(artifactsTable).values({
      id: manualId,
      workspaceId: deps.config.workspaceId,
      runId: base.runId,
      nodeId: base.nodeId,
      attempt: base.attempt,
      inputHash,
      type: input.type,
      summary: input.summary,
      storageUri: input.storageUri,
      sizeBytes: input.sizeBytes,
      origin: 'manual',
    });

    return {
      artifactId: manualId,
      runId: base.runId,
      nodeId: base.nodeId,
      attempt: base.attempt,
      inputHash,
      type: input.type,
      summary: input.summary,
      storageUri: input.storageUri,
      sizeBytes: input.sizeBytes,
      origin: 'manual',
    };
  };

  /** Every deliverable this run produced, in graph order. */
  api.get('/runs/:runId/deliverables', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    // Scope by workspace: a guessed id from another tenant reads as "not found", matching
    // the run subresource routes in `routes.ts`, so it cannot list their deliverables.
    const found = await deps.db
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .limit(1);
    const row = found[0];
    if (row === undefined) return c.json({ error: 'not found' }, 404);

    const graph = row.graphSnapshot as GraphIR;
    const wanted = new Set(deliverableIds(graph));
    const artifactRows = await deps.db
      .select()
      .from(artifactsTable)
      .where(eq(artifactsTable.runId, runId));

    const byNode = new Map<string, ArtifactEnvelope[]>();
    for (const artifact of artifactRows) {
      const list = byNode.get(artifact.nodeId) ?? [];
      list.push(toEnvelope(artifact));
      byNode.set(artifact.nodeId, list);
    }
    const events = await deps.eventBus.replayAfterSeq(runId, 0);

    const deliverables: DeliverableEntry[] = [];
    for (const node of graph.nodes) {
      if (!isArtifactNode(node) || !wanted.has(node.id)) continue;
      const chosen = await resolveDeliverableArtifact(
        deps,
        runId,
        node.id,
        byNode.get(node.id) ?? [],
        events,
      );
      if (chosen === undefined) continue;
      // The graph's label is what the operator named this deliverable; the artifact's own
      // summary is a model's description of the body and makes a poor file name.
      const sniffed = chosen.type === 'image' ? await sniffStoredImage(deps, chosen.storageUri) : null;
      const name = `${node.label || node.id}.${sniffed?.extension ?? MEDIA_EXTENSIONS[chosen.type]}`;
      deliverables.push({
        artifactId: chosen.artifactId,
        nodeId: node.id,
        name,
        url: await downloadPath(deps, chosen.storageUri, { name }),
        mimeType: sniffed?.mimeType ?? MEDIA_MIME_TYPES[chosen.type],
        sizeBytes: chosen.sizeBytes,
      });
    }

    const response: ListDeliverablesResponse = { deliverables };
    return c.json(response);
  });

  /**
   * Every deliverable in one archive.
   *
   * Separate from the JSON listing because a browser has to *navigate* to it: a `fetch`
   * would have to buffer the archive and mint an object URL to trigger the save, and the
   * plain link is both shorter and works from the overlay's `<a>`.
   */
  api.get('/runs/:runId/deliverables.zip', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    // Same workspace scoping as the JSON listing above: never pack another tenant's run.
    const found = await deps.db
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .limit(1);
    const row = found[0];
    if (row === undefined) return c.json({ error: 'not found' }, 404);

    const graph = row.graphSnapshot as GraphIR;
    const wanted = new Set(deliverableIds(graph));
    const artifactRows = await deps.db
      .select()
      .from(artifactsTable)
      .where(eq(artifactsTable.runId, runId));

    const byNode = new Map<string, ArtifactEnvelope[]>();
    for (const artifact of artifactRows) {
      const list = byNode.get(artifact.nodeId) ?? [];
      list.push(toEnvelope(artifact));
      byNode.set(artifact.nodeId, list);
    }

    const events = await deps.eventBus.replayAfterSeq(runId, 0);
    const entries: ZipEntry[] = [];
    const used = new Set<string>();
    for (const node of graph.nodes) {
      if (!isArtifactNode(node) || !wanted.has(node.id)) continue;
      const chosen = await resolveDeliverableArtifact(
        deps,
        runId,
        node.id,
        byNode.get(node.id) ?? [],
        events,
      );
      if (chosen === undefined) continue;

      let bytes: Uint8Array;
      try {
        bytes = await deps.storage.readObject(chosen.storageUri.slice('sl://local/'.length));
      } catch {
        // A deliverable whose bytes are gone is skipped rather than failing the archive:
        // the operator still wants the other files, and an empty entry would look like a
        // successful download of an empty picture.
        continue;
      }

      // Two nodes may share a label; a duplicate name inside a ZIP silently overwrites, so
      // the later one gets a numeric suffix instead.
      const sniffed = chosen.type === 'image' ? sniffImage(bytes) : null;
      const base = `${node.label || node.id}.${sniffed?.extension ?? MEDIA_EXTENSIONS[chosen.type]}`;
      let name = base;
      let suffix = 2;
      while (used.has(name)) {
        name = `${base.replace(/(\.[^.]+)$/, '')} (${String(suffix)})${base.match(/\.[^.]+$/)?.[0] ?? ''}`;
        suffix += 1;
      }
      used.add(name);
      entries.push({ name, bytes });
    }

    if (entries.length === 0) return c.json({ error: 'no deliverables' }, 404);

    const archive = buildZip(entries);
    const name = `${(graph as { name?: string }).name ?? 'deliverables'}.zip`;
    return new Response(archive, {
      headers: {
        'content-type': 'application/zip',
        'content-length': String(archive.byteLength),
        'content-disposition': `attachment; filename="deliverables.zip"; filename*=UTF-8''${encodeURIComponent(name)}`,
      },
    });
  });

  /**
   * Save a manual version of one artifact.
   *
   * Metadata only, by design: the bytes went through `POST /storage/upload-target` first
   * and this call names the resulting URI. The AI row is never touched — it is the cache
   * entry and the audit record — so this appends a `manual` row alongside it and the
   * shared selection rule makes the manual one win.
   */
  api.put('/artifacts/:artifactId', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const artifactId = c.req.param('artifactId');
    const body = (await c.req.json().catch(() => ({}))) as Partial<SaveArtifactVersionRequest>;
    if (
      typeof body.storageUri !== 'string' ||
      typeof body.summary !== 'string' ||
      typeof body.sizeBytes !== 'number' ||
      body.type === undefined
    ) {
      return c.json({ error: 'storageUri, type, summary and sizeBytes are required' }, 400);
    }

    const rows = await deps.db
      .select()
      .from(artifactsTable)
      .where(eq(artifactsTable.id, artifactId))
      .limit(1);
    const base = rows[0];
    if (base === undefined) return c.json({ error: 'not found' }, 404);

    const artifact = await writeManualVersion(base, {
      storageUri: body.storageUri,
      type: body.type,
      summary: body.summary,
      sizeBytes: body.sizeBytes,
    });

    const event: CanvasStreamEvent = {
      runId: base.runId,
      nodeId: base.nodeId,
      attempt: base.attempt,
      seq: await nextSeq(deps, base.runId),
      ts: Date.now(),
      kind: 'artifact_edited',
      payload: { artifactId: artifact.artifactId },
    };
    await deps.eventBus.publish(base.runId, event);

    const response: SaveArtifactVersionResponse = { artifact };
    return c.json(response);
  });

  /**
   * Restore the AI original by dropping the manual row.
   *
   * There is nothing to restore *to* and nothing to back up: the AI row was never
   * modified, so "restored" is simply the absence of a manual row and every reader falls
   * back through the same selection rule it always used.
   */
  api.delete('/artifacts/:artifactId/manual-version', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const artifactId = c.req.param('artifactId');
    const rows = await deps.db
      .select()
      .from(artifactsTable)
      .where(eq(artifactsTable.id, artifactId))
      .limit(1);
    const base = rows[0];
    if (base === undefined) return c.json({ error: 'not found' }, 404);

    await deps.db
      .delete(artifactsTable)
      .where(
        and(
          eq(artifactsTable.runId, base.runId),
          eq(artifactsTable.nodeId, base.nodeId),
          eq(artifactsTable.origin, 'manual'),
        ),
      );

    return c.body(null, 204);
  });

  /**
   * Mint a signed upload target for an entry file or an artifact replacement.
   *
   * The control plane never buffers the bytes: it hands out a key and a signature, the
   * browser PUTs straight to `/storage/upload`, and the resulting URI is what the caller
   * names afterwards. That is the same reason `PUT /artifacts/:id` takes no body.
   */
  api.post('/storage/upload-target', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json().catch(() => ({}))) as {
      fileName?: unknown;
      contentType?: unknown;
    };
    const fileName = typeof body.fileName === 'string' ? body.fileName : '';
    if (fileName === '') return c.json({ error: 'fileName required' }, 400);

    // Only the extension survives into the key, and only as a known-safe token: the name
    // is browser-supplied and a `../` in it would otherwise choose the write location.
    const extension = fileName.includes('.') ? (fileName.split('.').pop() ?? '') : '';
    const safeExtension = /^[a-zA-Z0-9]{1,8}$/.test(extension) ? extension.toLowerCase() : 'bin';
    // Built as a literal rather than through `join`: object keys are POSIX paths, and
    // `join` would emit backslashes on a Windows host.
    const key = `uploads/${deps.config.workspaceId}/${randomUUID()}.${safeExtension}`;

    const target = await deps.storage.createUploadTarget({
      key,
      // The plan's cap for a single entry material or replacement image. Larger inputs
      // belong in storage out of band, not in one browser upload.
      maxBytes: 64 * 1024 * 1024,
      allowedMimeTypes:
        typeof body.contentType === 'string' && body.contentType !== ''
          ? [body.contentType]
          : [],
    });

    return c.json({
      // A path, not the absolute URL the storage adapter minted: that one names the
      // *sandbox-facing* origin (`host.docker.internal`), which no browser can resolve.
      // The signature covers key+expiry+size and not the host, so resolving against
      // whichever origin served the SPA is what makes the upload work from the canvas.
      uploadUrl: (() => {
        const url = new URL(target.uploadUrl);
        return url.pathname + url.search;
      })(),
      storageUri: target.storageUri,
      key,
    });
  });

  /** One skill's real body, for the second-level drawer and public-skill prefill. */
  api.get('/skills/:skillId', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const skillId = c.req.param('skillId');
    // `..` and separators would let the id walk out of `skills/`; the palette only ever
    // hands back plain directory names, so anything else is a malformed request.
    if (skillId === '' || skillId.includes('/') || skillId.includes('\\') || skillId === '..') {
      return c.json({ error: 'unknown skill' }, 400);
    }

    try {
      const manifest = await loadSkillManifest(join(deps.config.skillsRoot, skillId));
      const response: SkillDetailResponse = {
        uri: `skill://${skillId}`,
        name: manifest.frontmatter.name,
        body: manifest.body.trim(),
        frontmatter: manifest.frontmatter as unknown as Record<string, unknown>,
        allowedTools: manifest.frontmatter.allowedTools,
      };
      return c.json(response);
    } catch {
      // A missing package and an unparseable `SKILL.md` are both "there is nothing to
      // show here"; the drawer renders the palette's summary rather than an error page.
      return c.json({ error: 'unknown skill' }, 404);
    }
  });
}
