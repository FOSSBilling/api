import { v7 as uuidv7 } from "uuid";

export const UUID_V7 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// Raw-SQL test fixtures against the real local D1 (see
// test/utils/apply-migrations.ts) - deliberately not going through Drizzle,
// since these exist to seed/read rows for assertions, not to exercise the
// production query layer. Row shapes are plain snake_case objects matching
// the real column names directly.

export interface DeveloperRow {
  id: string;
  identifier: string;
  type: string;
  name: string;
  url: string | null;
  owner_user_id: string | null;
  approved_at: string | null;
  created_at: string;
  updated_at: string;
  avatar_url: string | null;
  contact_email: string | null;
  ownership_epoch: number;
  content_revision: number;
  profile_generation: string;
  approved_revision: number | null;
  approved_by: string | null;
  github_org_verified: number | null;
  github_verification_note: string | null;
  github_verified_at: string | null;
  github_url_verified: number | null;
}

export interface ExtensionRow {
  id: string;
  identifier: string;
  developer_id: string;
  published_at: string | null;
  published_revision_id: string | null;
  manifest: string | null;
  type: string | null;
  name: string | null;
  description: string | null;
  releases: string | null;
  website: string | null;
  license: string | null;
  icon_url: string | null;
  readme: string | null;
  source: string | null;
  version: string | null;
  download_url: string | null;
  created_at: string;
  updated_at: string;
  delisted_at: string | null;
  delist_reason: string | null;
}

export interface RevisionRow {
  id: string;
  extension_id: string;
  developer_id: string;
  submitted_by: string;
  status: string;
  content: string;
  reviewer_id: string | null;
  review_note: string | null;
  created_at: string;
  reviewed_at: string | null;
  published_at: string | null;
  publication_method: string | null;
  ownership_epoch: number;
}

export interface DeveloperClaimRow {
  id: string;
  developer_id: string;
  claimant_id: string;
  status: string;
  note: string | null;
  review_note: string | null;
  reviewer_id: string | null;
  created_at: string;
  reviewed_at: string | null;
  github_org_verified: number | null;
  github_verification_note: string | null;
}

export interface DeveloperTransferRow {
  id: string;
  developer_id: string;
  token_hash: string;
  created_by: string;
  created_at: string;
  expires_at: string;
  accepted_by: string | null;
  accepted_at: string | null;
  revoked_at: string | null;
}

export interface DeveloperHistoryRow {
  id: string;
  developer_id: string;
  type: string;
  name: string;
  url: string | null;
  changed_by: string;
  changed_at: string;
}

// developer_history is genuinely append-only in production (see migrations
// 0005/0008's trg_developer_history_no_update/_no_delete triggers) - there
// is no real way to clear it that doesn't briefly drop those triggers,
// which is fine here since this only ever runs against a test-local D1,
// never anywhere the append-only guarantee actually matters.
async function clearDeveloperHistory(db: D1Database): Promise<void> {
  await db
    .prepare("DROP TRIGGER IF EXISTS trg_developer_history_no_update")
    .run();
  await db
    .prepare("DROP TRIGGER IF EXISTS trg_developer_history_no_delete")
    .run();
  await db.prepare("DELETE FROM developer_history").run();
  await db
    .prepare(
      `CREATE TRIGGER trg_developer_history_no_update
       BEFORE UPDATE ON developer_history
       BEGIN
         SELECT RAISE(ABORT, 'developer_history is append-only: rows cannot be updated');
       END`
    )
    .run();
  await db
    .prepare(
      `CREATE TRIGGER trg_developer_history_no_delete
       BEFORE DELETE ON developer_history
       BEGIN
         SELECT RAISE(ABORT, 'developer_history is append-only: rows cannot be deleted');
       END`
    )
    .run();
}

export async function resetExtensionsDb(db: D1Database): Promise<void> {
  // Test reset only: temporarily lift the immutable-row delete guards.
  const guards = [
    ["package_sources", "package_source_immutable"],
    ["package_artifacts", "package_artifact_immutable"],
    ["package_icons", "package_icons_immutable"]
  ];
  await db.batch([
    ...guards.map(([table]) => db.prepare(`DROP TRIGGER ${table}_no_delete`)),
    db.prepare("DELETE FROM package_jobs"),
    db.prepare("DELETE FROM package_artifacts"),
    db.prepare("DELETE FROM package_icons"),
    db.prepare("DELETE FROM package_sources"),
    db.prepare("DELETE FROM package_objects"),
    ...guards.map(([table, message]) =>
      db.prepare(
        `CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, '${message}'); END`
      )
    )
  ]);
  await db.prepare("DELETE FROM extension_write_events").run();
  await db.prepare("DELETE FROM claim_verification_budgets").run();
  await clearDeveloperHistory(db);
  for (const table of [
    "extension_revisions",
    "developer_transfers",
    "developer_claims",
    "extensions",
    "m2m_publisher_clients",
    "developers",
    "users"
  ]) {
    await db.prepare(`DELETE FROM ${table}`).run();
  }
  await db
    .prepare("DELETE FROM extension_resource_usage WHERE scope != 'global'")
    .run();
}

export async function insertUser(
  db: D1Database,
  row: {
    id: string;
    is_moderator?: number;
    email?: string | null;
    github_login?: string;
    github_orgs?: string;
    github_orgs_expires_at?: string | null;
  }
): Promise<void> {
  const githubOrgsExpiresAt =
    row.github_orgs_expires_at !== undefined
      ? row.github_orgs_expires_at
      : row.github_orgs != null
        ? "2099-01-01T00:00:00.000Z"
        : null;
  // Upsert rather than a plain INSERT: ensureUser() (called automatically
  // by the other insert* helpers below, and by authHeaders() in
  // index.test.ts, to satisfy users(id) FKs - e.g. developers.owner_user_id
  // - the same way a real caller always already has a users row by the
  // time they call this API, since auth happens first) may have already
  // created a bare stub row for this id before this richer call runs.
  await db
    .prepare(
      `INSERT INTO users (id, created_at, updated_at, is_moderator, email, github_login, github_orgs, github_orgs_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         updated_at = excluded.updated_at,
         is_moderator = excluded.is_moderator,
         email = excluded.email,
         github_login = excluded.github_login,
         github_orgs = excluded.github_orgs,
         github_orgs_expires_at = excluded.github_orgs_expires_at`
    )
    .bind(
      row.id,
      new Date().toISOString(),
      new Date().toISOString(),
      row.is_moderator ?? 0,
      row.email ?? null,
      row.github_login ?? null,
      row.github_orgs ?? null,
      githubOrgsExpiresAt
    )
    .run();
}

// Satisfies a users(id) FK minimally, without clobbering a richer row
// insertUser() may set up separately (before or after this runs).
export async function ensureUser(db: D1Database, id: string): Promise<void> {
  await db
    .prepare(
      "INSERT OR IGNORE INTO users (id, created_at, updated_at) VALUES (?, ?, ?)"
    )
    .bind(id, new Date().toISOString(), new Date().toISOString())
    .run();
}

export async function insertDeveloper(
  db: D1Database,
  row: Omit<Partial<DeveloperRow>, "id"> & {
    identifier: string;
    type: string;
    name: string;
  }
): Promise<void> {
  if (row.owner_user_id) {
    await ensureUser(db, row.owner_user_id);
  }
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO developers
         (id, identifier, type, name, url, owner_user_id, approved_at, created_at, updated_at,
          avatar_url, contact_email, ownership_epoch, content_revision,
          approved_revision, approved_by, github_org_verified, github_verification_note,
          github_verified_at, github_url_verified)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      uuidv7(),
      row.identifier,
      row.type,
      row.name,
      row.url ?? null,
      row.owner_user_id ?? null,
      row.approved_at ?? null,
      row.created_at ?? now,
      row.updated_at ?? now,
      row.avatar_url ?? null,
      row.contact_email ?? null,
      row.ownership_epoch ?? 1,
      row.content_revision ?? 1,
      row.approved_revision !== undefined
        ? row.approved_revision
        : row.approved_at
          ? (row.content_revision ?? 1)
          : null,
      row.approved_by ?? null,
      row.github_org_verified ?? null,
      row.github_verification_note ?? null,
      row.github_verified_at ?? null,
      row.github_url_verified ?? null
    )
    .run();
}

// Seeds a published extension: the content columns and published_at go in
// together, which is what extensions_published_content_check requires.
export async function insertExtension(
  db: D1Database,
  row: Omit<Partial<ExtensionRow>, "id" | "developer_id"> & {
    identifier: string;
    developer_identifier: string;
  }
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO extensions
         (id, identifier, developer_id, published_at, published_revision_id, type, name,
          description, releases, website, license, icon_url, readme, source,
          version, download_url, created_at, updated_at, delisted_at,
          delist_reason, manifest)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      uuidv7(),
      row.identifier,
      (await getDeveloper(db, row.developer_identifier))!.id,
      row.published_at !== undefined ? row.published_at : now,
      row.published_revision_id ?? null,
      row.type ?? "module",
      row.name ?? "Extension",
      row.description ?? "d",
      row.releases ?? "[]",
      row.website ?? "https://e.com",
      row.license ?? '"MIT"',
      row.icon_url ?? null,
      row.readme ?? "r",
      row.source ?? '{"type":"github","repo":"example/ext"}',
      row.version ?? "1.0.0",
      row.download_url ?? "https://e.com/d.zip",
      row.created_at ?? now,
      row.updated_at ?? now,
      row.delisted_at ?? null,
      row.delist_reason ?? null,
      row.manifest ??
        JSON.stringify({
          manifest_version: 1,
          author: { name: "Developer" },
          requires: { fossbilling: ">=0.6.0", php: ">=8.3" }
        })
    )
    .run();
}

// An extension that exists but has never been published: no content, no
// published_at. This is the state a POST /extensions leaves behind.
export async function insertUnpublishedExtension(
  db: D1Database,
  row: { identifier: string; developer_identifier: string; created_at?: string }
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO extensions (id, identifier, developer_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(
      uuidv7(),
      row.identifier,
      (await getDeveloper(db, row.developer_identifier))!.id,
      row.created_at ?? now,
      now
    )
    .run();
}

export async function insertRevision(
  db: D1Database,
  row: Omit<Partial<RevisionRow>, "developer_id" | "extension_id"> & {
    id: string;
    extension_identifier: string;
    developer_identifier: string;
    submitted_by: string;
    content: string;
  }
): Promise<void> {
  await ensureUser(db, row.submitted_by);
  if (row.reviewer_id) {
    await ensureUser(db, row.reviewer_id);
  }
  await db
    .prepare(
      `INSERT INTO extension_revisions
         (id, extension_id, developer_id, submitted_by, status, content,
          reviewer_id, review_note, created_at, reviewed_at, ownership_epoch, published_at, publication_method)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      row.id,
      (await getExtension(db, row.extension_identifier))!.id,
      (await getDeveloper(db, row.developer_identifier))!.id,
      row.submitted_by,
      row.status ?? "pending",
      row.content,
      row.reviewer_id ?? null,
      row.review_note ?? null,
      row.created_at ?? new Date().toISOString(),
      row.reviewed_at ?? null,
      row.ownership_epoch ?? 1,
      row.published_at ?? null,
      row.publication_method ?? null
    )
    .run();
}

export async function insertDeveloperClaim(
  db: D1Database,
  row: Omit<Partial<DeveloperClaimRow>, "developer_id"> & {
    id: string;
    developer_identifier: string;
    claimant_id: string;
  }
): Promise<void> {
  await ensureUser(db, row.claimant_id);
  if (row.reviewer_id) {
    await ensureUser(db, row.reviewer_id);
  }
  await db
    .prepare(
      `INSERT INTO developer_claims
         (id, developer_id, claimant_id, status, note, review_note, reviewer_id,
          created_at, reviewed_at, github_org_verified, github_verification_note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      row.id,
      (await getDeveloper(db, row.developer_identifier))!.id,
      row.claimant_id,
      row.status ?? "pending",
      row.note ?? null,
      row.review_note ?? null,
      row.reviewer_id ?? null,
      row.created_at ?? new Date().toISOString(),
      row.reviewed_at ?? null,
      row.github_org_verified ?? null,
      row.github_verification_note ?? null
    )
    .run();
}

export async function insertDeveloperTransfer(
  db: D1Database,
  row: Omit<Partial<DeveloperTransferRow>, "developer_id"> & {
    id: string;
    developer_identifier: string;
    created_by: string;
    token_hash: string;
    expires_at: string;
  }
): Promise<void> {
  await ensureUser(db, row.created_by);
  if (row.accepted_by) {
    await ensureUser(db, row.accepted_by);
  }
  await db
    .prepare(
      `INSERT INTO developer_transfers
         (id, developer_id, token_hash, created_by, created_at, expires_at,
          accepted_by, accepted_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      row.id,
      (await getDeveloper(db, row.developer_identifier))!.id,
      row.token_hash,
      row.created_by,
      row.created_at ?? new Date().toISOString(),
      row.expires_at,
      row.accepted_by ?? null,
      row.accepted_at ?? null,
      row.revoked_at ?? null
    )
    .run();
}

export async function insertDeveloperHistory(
  db: D1Database,
  row: Omit<Partial<DeveloperHistoryRow>, "developer_id"> & {
    id: string;
    developer_identifier: string;
    type: string;
    name: string;
    changed_by: string;
  }
): Promise<void> {
  await ensureUser(db, row.changed_by);
  await db
    .prepare(
      `INSERT INTO developer_history
         (id, developer_id, type, name, url, changed_by, changed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      row.id,
      (await getDeveloper(db, row.developer_identifier))!.id,
      row.type,
      row.name,
      row.url ?? null,
      row.changed_by,
      row.changed_at ?? new Date().toISOString()
    )
    .run();
}

export async function getDeveloper(
  db: D1Database,
  identifier: string
): Promise<DeveloperRow | null> {
  return db
    .prepare("SELECT * FROM developers WHERE lower(identifier) = lower(?)")
    .bind(identifier)
    .first<DeveloperRow>();
}

export async function hasDeveloper(
  db: D1Database,
  id: string
): Promise<boolean> {
  return (await getDeveloper(db, id)) !== null;
}

export async function listDevelopers(db: D1Database): Promise<DeveloperRow[]> {
  const result = await db
    .prepare("SELECT * FROM developers")
    .all<DeveloperRow>();
  return result.results ?? [];
}

export async function countExtensions(db: D1Database): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS count FROM extensions")
    .first<{ count: number }>();
  return row?.count ?? 0;
}

export async function getExtension(
  db: D1Database,
  identifier: string
): Promise<ExtensionRow | null> {
  return db
    .prepare("SELECT * FROM extensions WHERE lower(identifier) = lower(?)")
    .bind(identifier)
    .first<ExtensionRow>();
}

export async function countRevisions(db: D1Database): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS count FROM extension_revisions")
    .first<{ count: number }>();
  return row?.count ?? 0;
}

export async function listRevisions(db: D1Database): Promise<RevisionRow[]> {
  const result = await db
    .prepare("SELECT * FROM extension_revisions")
    .all<RevisionRow>();
  return result.results ?? [];
}

export async function getRevision(
  db: D1Database,
  id: string
): Promise<RevisionRow | null> {
  return db
    .prepare("SELECT * FROM extension_revisions WHERE id = ?")
    .bind(id)
    .first<RevisionRow>();
}

export async function countDeveloperClaims(db: D1Database): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS count FROM developer_claims")
    .first<{ count: number }>();
  return row?.count ?? 0;
}

export async function getDeveloperClaim(
  db: D1Database,
  id: string
): Promise<DeveloperClaimRow | null> {
  return db
    .prepare("SELECT * FROM developer_claims WHERE id = ?")
    .bind(id)
    .first<DeveloperClaimRow>();
}

export async function listDeveloperTransfers(
  db: D1Database
): Promise<DeveloperTransferRow[]> {
  const result = await db
    .prepare("SELECT * FROM developer_transfers")
    .all<DeveloperTransferRow>();
  return result.results ?? [];
}

export async function listDeveloperClaims(
  db: D1Database
): Promise<DeveloperClaimRow[]> {
  const result = await db
    .prepare("SELECT * FROM developer_claims")
    .all<DeveloperClaimRow>();
  return result.results ?? [];
}

export async function listDeveloperHistory(
  db: D1Database
): Promise<DeveloperHistoryRow[]> {
  const result = await db
    .prepare("SELECT * FROM developer_history")
    .all<DeveloperHistoryRow>();
  return result.results ?? [];
}

// Used by the expired-token test in place of directly mutating a stored
// row object (there's no in-memory row to mutate against real D1).
export async function expireAllDeveloperTransfers(
  db: D1Database
): Promise<void> {
  await db
    .prepare("UPDATE developer_transfers SET expires_at = ?")
    .bind("2000-01-01 00:00:00")
    .run();
}

// Used by the ownership-changes-mid-approval test: the submission's
// ownership_epoch is captured at creation time and only compared later, so
// unlike the deleteOwn/upsertOwn races, this one is a state change, not a
// mid-request timing race - a plain UPDATE before the approve() call
// reproduces it exactly.
export async function bumpDeveloperOwnership(
  db: D1Database,
  developerIdentifier: string,
  newOwnerUserId: string
): Promise<void> {
  await ensureUser(db, newOwnerUserId);
  await db
    .prepare(
      "UPDATE developers SET owner_user_id = ?, ownership_epoch = ownership_epoch + 1 WHERE lower(identifier) = lower(?)"
    )
    .bind(newOwnerUserId, developerIdentifier)
    .run();
}
