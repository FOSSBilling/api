import type { ExtensionsDb } from "../../../../lib/db";

// Rows whose avatar_url still points at an external (or empty) value.
// Trusted GitHub URLs and already-frozen CDN URLs are filtered in code via
// the trust table — SQL only excludes the CDN prefix and empties.
export interface AvatarBackfillRow {
  id: string;
  identifier: string;
  avatarUrl: string | null;
}

export async function listAvatarsForBackfill(
  db: ExtensionsDb,
  limit: number,
  cursor?: string | null
): Promise<AvatarBackfillRow[]> {
  const rows = (await db.$client
    .prepare(
      `SELECT id, identifier, avatar_url AS avatarUrl FROM developers
       WHERE avatar_url IS NOT NULL AND avatar_url != ''
         AND avatar_url NOT LIKE 'https://extensions-assets.fossbilling.net/developers/%'
         AND (? IS NULL OR id > ?)
       ORDER BY id ASC LIMIT ?`
    )
    .bind(cursor ?? null, cursor ?? null, limit + 1)
    .all()) as unknown as {
    results: AvatarBackfillRow[];
  };
  return (rows.results ?? []).slice(0, limit);
}

// Direct UPDATE that preserves approval state: freezing swaps the same image
// from external to CDN, so it must not invalidate manual approval the way a
// user-chosen avatar change does in upsertOwn.
export async function setDeveloperAvatarUrl(
  db: ExtensionsDb,
  developerId: string,
  avatarUrl: string | null
): Promise<boolean> {
  const result = await db.$client
    .prepare(
      `UPDATE developers SET avatar_url = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    )
    .bind(avatarUrl, developerId)
    .run();
  return Boolean(result.meta?.changes);
}
