import type { TestSql } from './db.js';

/**
 * Byte-level test helpers for the browser profile store.
 *
 * These deliberately live outside `src/`: inspecting and corrupting the persisted ciphertext
 * is something only a test should be able to do, and putting it on the production store
 * interface made it part of the port every caller sees.
 */

export async function readStoredCiphertext(
  sql: TestSql,
  workspaceId: string,
  ownerActorId: string,
  profileKey: string,
): Promise<string | null> {
  const rows = await sql`
    select encrypted_state_blob as blob from browser_profiles
    where workspace_id = ${workspaceId}
      and owner_actor_id = ${ownerActorId}
      and profile_key = ${profileKey}
    limit 1
  `;
  const blob = rows[0]?.['blob'];
  return typeof blob === 'string' ? blob : null;
}

/**
 * Flip one character inside the ciphertext body of `v2-gz:<iv>:<ct>:<tag>`.
 *
 * Flipping the body (not the tag) is the interesting case: it must fail the GCM tag rather
 * than decrypt to garbage.
 */
export async function tamperStoredCiphertext(
  sql: TestSql,
  workspaceId: string,
  ownerActorId: string,
  profileKey: string,
): Promise<void> {
  const blob = await readStoredCiphertext(sql, workspaceId, ownerActorId, profileKey);
  if (blob === null) throw new Error('cannot tamper a profile with no stored ciphertext');
  const parts = blob.split(':');
  const body = parts[2];
  if (body === undefined || body === '') throw new Error('stored ciphertext has no body to tamper');
  parts[2] = (body[0] === 'A' ? 'B' : 'A') + body.slice(1);
  await sql`
    update browser_profiles
    set encrypted_state_blob = ${parts.join(':')}, updated_at = now()
    where workspace_id = ${workspaceId}
      and owner_actor_id = ${ownerActorId}
      and profile_key = ${profileKey}
  `;
}
