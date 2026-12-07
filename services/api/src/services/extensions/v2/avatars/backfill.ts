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

export type AvatarWriteResult = "written" | "stale" | "denied";

// Direct UPDATE that preserves approval state: freezing swaps the same image
// from external to CDN, so it must not invalidate manual approval the way a
// user-chosen avatar change does in upsertOwn.
//
// Compare-and-set on the expected current value keeps a stale freeze (one
// that finishes after a newer avatar save) a no-op, and the actor predicate
// keeps a write from landing after the caller's account was deactivated — or,
// on the moderator path, after a demotion. The owner predicate pins the
// self-service path to the profile the caller still owns at this instant
// (ownership can move via an accepted transfer/claim between the upsert and
// this write).
export async function setDeveloperAvatarUrl(
  db: ExtensionsDb,
  input: {
    developerId: string;
    avatarUrl: string | null;
    expectedCurrent: string | null;
    actorUserId: string;
    requireModerator?: boolean;
    owner?: { ownerUserId: string; ownershipEpoch: number };
  }
): Promise<AvatarWriteResult> {
  const {
    developerId,
    avatarUrl,
    expectedCurrent,
    actorUserId,
    requireModerator,
    owner
  } = input;
  const predicates = [
    "id = ?",
    "avatar_url IS ?",
    `EXISTS (SELECT 1 FROM users WHERE id = ? AND deleted_at IS NULL${requireModerator ? " AND is_moderator = 1" : ""})`
  ];
  const params: unknown[] = [
    avatarUrl,
    developerId,
    expectedCurrent,
    actorUserId
  ];
  if (owner) {
    predicates.push("owner_user_id = ?", "ownership_epoch = ?");
    params.push(owner.ownerUserId, owner.ownershipEpoch);
  }
  const result = await db.$client
    .prepare(
      `UPDATE developers SET avatar_url = ?, updated_at = CURRENT_TIMESTAMP
       WHERE ${predicates.join(" AND ")}`
    )
    .bind(...params)
    .run();
  if (result.meta?.changes) return "written";
  // No row matched: distinguish a revoked actor (deny) from a moved target
  // (stale) so callers can answer 403 vs. no-op instead of guessing.
  let actor:
    { deleted_at: string | null; is_moderator: number | null } | undefined;
  try {
    const diagnosed = (await db.$client
      .prepare("SELECT deleted_at, is_moderator FROM users WHERE id = ?")
      .bind(actorUserId)
      .all()) as unknown as {
      results?: { deleted_at: string | null; is_moderator: number | null }[];
    };
    actor = diagnosed.results?.[0];
  } catch {
    actor = undefined;
  }
  if (!actor || actor.deleted_at !== null) return "denied";
  if (requireModerator && actor.is_moderator !== 1) return "denied";
  return "stale";
}
