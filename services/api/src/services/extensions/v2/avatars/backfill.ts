import type { ExtensionsDb } from "../../../../lib/db";

// Rows with a non-empty avatar_url. Trust classification happens in code via
// the exact trust check (normalizeTrustedAvatarUrl / isDeveloperAssetUrl) —
// SQL only excludes empties so malformed CDN-prefixed values can't be
// skipped forever.
export interface AvatarBackfillRow {
  id: string;
  identifier: string;
  avatarUrl: string | null;
}

export async function listAvatarsForBackfill(
  db: ExtensionsDb,
  limit: number,
  cursor?: string | null
): Promise<{ rows: AvatarBackfillRow[]; hasMore: boolean }> {
  const probed = (await db.$client
    .prepare(
      `SELECT id, identifier, avatar_url AS avatarUrl FROM developers
       WHERE avatar_url IS NOT NULL AND avatar_url != ''
         AND (? IS NULL OR id > ?)
       ORDER BY id ASC LIMIT ?`
    )
    .bind(cursor ?? null, cursor ?? null, limit + 1)
    .all()) as unknown as {
    results: AvatarBackfillRow[];
  };
  const results = probed.results ?? [];
  return { rows: results.slice(0, limit), hasMore: results.length > limit };
}

// Direct UPDATE that preserves approval state: freezing swaps the same image
// from external to CDN, so it must not invalidate manual approval the way a
// user-chosen avatar change does in upsertOwn. Compare-and-set on the
// expected current value keeps a stale freeze (one that finishes after a
// newer avatar save) a no-op, and the actor predicate keeps a second write
// from landing after the caller's account was deactivated.
export async function setDeveloperAvatarUrl(
  db: ExtensionsDb,
  developerId: string,
  avatarUrl: string | null,
  expectedCurrent: string | null,
  actorUserId: string
): Promise<boolean> {
  const result = await db.$client
    .prepare(
      `UPDATE developers SET avatar_url = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND avatar_url IS ? AND EXISTS (
         SELECT 1 FROM users WHERE id = ? AND deleted_at IS NULL
       )`
    )
    .bind(avatarUrl, developerId, expectedCurrent, actorUserId)
    .run();
  return Boolean(result.meta?.changes);
}
