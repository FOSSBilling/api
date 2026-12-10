import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const migrationsDirectory = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../src/services/extensions/v2/db/migrations"
);

const migrationNames = readdirSync(migrationsDirectory)
  .filter((name) => /^\d{4}_.*\.sql$/.test(name))
  .sort();

function migration(name: string): string {
  return readFileSync(join(migrationsDirectory, name), "utf8");
}

function columnNames(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return rows.map((row) => row.name);
}

// This is the users table created by the former Extensions site migration.
// The API's 0000 bootstrap must be able to run after this table already exists
// without replacing its rows or narrowing its identity projection.
const historicalUsersSchema = `
  CREATE TABLE users (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT,
    email TEXT,
    email_verified INTEGER NOT NULL DEFAULT 0,
    picture TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    is_moderator INTEGER NOT NULL DEFAULT 0,
    display_name TEXT,
    github_login TEXT,
    github_orgs TEXT,
    github_orgs_expires_at TEXT
  );
`;

// A published extension owned by an active submitter, the starting point for
// the legacy-submission cases below.
function seedSubmissionFixture(db: DatabaseSync): void {
  const now = "2026-01-01T00:00:00.000Z";
  db.prepare(
    "INSERT INTO users (id, created_at, updated_at) VALUES (?,?,?)"
  ).run("submitter", now, now);
  db.prepare(
    "INSERT INTO developers (id, type, name, owner_user_id) VALUES (?,?,?,?)"
  ).run("acme", "organization", "Acme", "submitter");
  db.prepare(
    `INSERT INTO extensions (
      id, type, author_id, name, description, releases, website, license,
      icon_url, readme, source, version, download_url
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    "live-ext",
    "mod",
    "acme",
    "Live",
    "description",
    "[]",
    "https://example.com",
    '{"name":"MIT"}',
    null,
    "# Live",
    '{"type":"github","repo":"example/live"}',
    "1.0.0",
    "https://example.com/live.zip"
  );
}

// Applies the chain the way D1 does, which is not how the other tests here run
// it: foreign keys enforced, and 0021 inside the transaction D1 wraps
// each migration file in. That combination is what a local apply cannot see,
// and it is what let a broken 0021 reach production.
//
// Held back by `candidate < "0021"` rather than `!== "0021"`: this file seeds
// pre-restructure rows and watches them cross 0021 specifically, so anything
// numbered after it (e.g. 0022, which assumes 0021's published_at/developer_id
// already exist) must stay held back too, not just 0021 itself.
function applyAllAsD1(
  db: DatabaseSync,
  seed?: (db: DatabaseSync) => void
): void {
  db.exec("PRAGMA foreign_keys = ON;");
  for (const name of migrationNames.filter((candidate) => candidate < "0021")) {
    db.exec(migration(name));
  }
  seed?.(db);
  db.exec("BEGIN");
  try {
    db.exec(migration("0021_restructure_extensions_revisions.sql"));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

describe("Extensions D1 migrations", () => {
  it("adopts self-service publication without losing history, pointers, accounting or revision triggers", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys=ON");
      for (const name of migrationNames.filter((name) => name < "0038")) {
        db.exec("BEGIN");
        db.exec(migration(name));
        db.exec("COMMIT");
      }
      const developer = "019a0000-0000-7000-8000-000000000001";
      const extension = "019a0000-0000-7000-8000-000000000002";
      db.exec(
        "INSERT INTO users(id,created_at,updated_at) VALUES('owner',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),('mod',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)"
      );
      db.prepare(
        "INSERT INTO developers(id,identifier,type,name,owner_user_id) VALUES(?, 'acme','user','Acme','owner')"
      ).run(developer);
      db.prepare(
        "INSERT INTO extensions(id,identifier,developer_id,published_at,published_revision_id,manifest,type,name,description,releases,website,license,readme,source,version,download_url) VALUES(?,'live-ext',?,CURRENT_TIMESTAMP,'manual','{}','module','Live','Description','[]','','\"MIT\"','','{}','1.0.0','https://example.test/package.zip')"
      ).run(extension, developer);
      for (const [index, id, status, reviewer, note] of [
        [0, "manual", "approved", "mod", "Approved"],
        [1, "machine", "approved", "owner", "[auto publisher=client]"],
        [2, "rejected", "rejected", "mod", "Fix this"],
        [3, "pending", "pending", null, null]
      ] as const) {
        db.prepare(
          `INSERT INTO extension_revisions(rowid,id,extension_id,developer_id,submitted_by,status,content,reviewer_id,review_note,reviewed_at)
          VALUES(?,?,?,?,? ,?,?,?, ?,?)`
        ).run(
          40 + index,
          id,
          extension,
          developer,
          "owner",
          status,
          JSON.stringify({ name: id, releases: [] }),
          reviewer,
          note,
          status === "pending" || id === "manual" ? null : "2026-01-01 00:00:00"
        );
      }
      db.exec(
        "UPDATE extension_revisions SET content='{}',content_hash='audit-hash',compacted_at='2026-06-01' WHERE id='rejected'"
      );
      const rows = db
        .prepare("SELECT rowid,* FROM extension_revisions ORDER BY rowid")
        .all();
      const usage = db
        .prepare(
          "SELECT * FROM extension_resource_usage ORDER BY scope,subject"
        )
        .all();
      const events = db
        .prepare("SELECT * FROM extension_write_events ORDER BY id")
        .all();
      const triggers = db
        .prepare(
          "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='extension_revisions' ORDER BY name"
        )
        .all();
      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
        )
        .all();
      db.exec("BEGIN");
      db.exec(migration("0038_self_service_publication.sql"));
      db.exec("COMMIT");
      const migrated = db
        .prepare("SELECT rowid,* FROM extension_revisions ORDER BY rowid")
        .all();
      expect(migrated).toEqual(
        rows.map((row) => ({
          ...row,
          status: row.status === "approved" ? "published" : row.status,
          reviewer_id: row.id === "machine" ? null : row.reviewer_id,
          reviewed_at: row.id === "machine" ? null : row.reviewed_at,
          publication_method:
            row.status === "approved"
              ? row.id === "machine"
                ? "machine_publish"
                : "legacy_unknown"
              : null,
          published_at:
            row.status === "approved"
              ? (row.reviewed_at ?? row.created_at)
              : null
        }))
      );
      expect(
        db.prepare("SELECT published_revision_id FROM extensions").get()
      ).toEqual({ published_revision_id: "manual" });
      expect(
        db
          .prepare(
            "SELECT * FROM extension_resource_usage ORDER BY scope,subject"
          )
          .all()
      ).toEqual(usage);
      expect(
        db.prepare("SELECT * FROM extension_write_events ORDER BY id").all()
      ).toEqual(events);
      // Rebuilding a leaf table must recreate all admission, byte and summary triggers.
      const normalize = (sql: unknown) =>
        String(sql).replaceAll('"', "").replace(/\s+/g, " ").trim();
      expect(
        db
          .prepare(
            "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='extension_revisions' ORDER BY name"
          )
          .all()
          .map((row) => ({ name: row.name, sql: normalize(row.sql) }))
      ).toEqual(
        triggers.map((row) => ({ name: row.name, sql: normalize(row.sql) }))
      );
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
          )
          .all()
      ).toEqual(tables);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      db.exec("DELETE FROM extension_revisions WHERE id='pending'");
      db.prepare(
        "INSERT INTO extension_revisions(id,extension_id,developer_id,submitted_by,status,content) VALUES('new',?,?,'owner','published','{\"name\":\"New\"}')"
      ).run(extension, developer);
      expect(
        db
          .prepare(
            "SELECT summary_name,content_bytes FROM extension_revisions WHERE id='new'"
          )
          .get()
      ).toEqual({ summary_name: "New", content_bytes: 14 });
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM extension_write_events").get()
      ).toEqual({ count: 5 });
      expect(() =>
        db
          .prepare(
            "INSERT INTO extension_revisions(id,extension_id,developer_id,submitted_by,status,content) VALUES('over-limit',?,?,'owner','published','{}')"
          )
          .run(extension, developer)
      ).toThrow("extension_write_rate_minute");
    } finally {
      db.close();
    }
  });

  it("upgrades the split-owned schema without losing users or domain references", () => {
    const db = new DatabaseSync(":memory:");

    try {
      db.exec("PRAGMA foreign_keys = ON;");
      db.exec(historicalUsersSchema);
      db.prepare(
        `INSERT INTO users (
          id, name, email, email_verified, picture, created_at, updated_at,
          is_moderator, display_name, github_login, github_orgs,
          github_orgs_expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        "legacy-user",
        "Legacy User",
        "legacy@example.com",
        1,
        "https://example.com/avatar.png",
        "2026-01-01T00:00:00.000Z",
        "2026-01-02T00:00:00.000Z",
        0,
        "Legacy",
        "legacy-github",
        '["legacy-org"]',
        "2030-01-01T00:00:00.000Z"
      );

      // Apply the complete API chain, including the idempotent bootstrap, to
      // the already-populated users table. 0019 is kept separate so the
      // assertions prove that the adoption migration is the only schema
      // change needed for the old split-owned database. 0021 is held back
      // with it so this test can seed pre-0021 rows and then watch them
      // migrate; the assertions after it cover the restructure. Anything
      // numbered 0021 or later (not just 0021 by name) stays out of this
      // first pass too, since it may assume 0021 already ran.
      const heldBack = new Set(["0019_add_user_deleted_at.sql"]);
      for (const name of migrationNames.filter(
        (candidate) => !heldBack.has(candidate) && candidate < "0021"
      )) {
        db.exec(migration(name));
      }

      expect(columnNames(db, "users")).not.toContain("deleted_at");

      db.prepare(
        `INSERT INTO developers (id, type, name, url, owner_user_id)
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        "legacy-developer",
        "user",
        "Legacy Developer",
        null,
        "legacy-user"
      );
      db.prepare(
        `INSERT INTO extensions (
          id, type, author_id, name, description, releases, website, license,
          icon_url, readme, source, version, download_url
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        "legacy-extension",
        "mod",
        "legacy-developer",
        "Legacy Extension",
        "description",
        "[]",
        "https://example.com",
        '{"name":"MIT"}',
        null,
        "# Legacy",
        '{"type":"github","repo":"example/legacy"}',
        "1.0.0",
        "https://example.com/legacy.zip"
      );
      db.prepare(
        `INSERT INTO extension_submissions (
          id, extension_id, developer_id, submitted_by, status, payload,
          target_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        "legacy-submission",
        "legacy-extension",
        "legacy-developer",
        "legacy-user",
        "pending",
        '{"developer":{"id":"legacy-developer"},"extension":{"id":"legacy-extension"}}',
        "legacy-extension"
      );
      db.prepare(
        `INSERT INTO developer_history (
          id, developer_id, type, name, url, changed_by
        ) VALUES (?, ?, ?, ?, ?, ?)`
      ).run(
        "legacy-history",
        "legacy-developer",
        "user",
        "Legacy Developer",
        null,
        "legacy-user"
      );

      db.exec(migration("0019_add_user_deleted_at.sql"));
      db.exec(migration("0021_restructure_extensions_revisions.sql"));

      expect(columnNames(db, "users")).toEqual([
        "id",
        "name",
        "email",
        "email_verified",
        "picture",
        "created_at",
        "updated_at",
        "is_moderator",
        "display_name",
        "github_login",
        "github_orgs",
        "github_orgs_expires_at",
        "deleted_at"
      ]);
      expect(
        db
          .prepare(
            "SELECT id, name, email, github_login, deleted_at FROM users WHERE id = ?"
          )
          .get("legacy-user")
      ).toEqual({
        id: "legacy-user",
        name: "Legacy User",
        email: "legacy@example.com",
        github_login: "legacy-github",
        deleted_at: null
      });
      expect(
        db
          .prepare("SELECT owner_user_id FROM developers WHERE id = ?")
          .get("legacy-developer")
      ).toEqual({ owner_user_id: "legacy-user" });
      expect(
        db
          .prepare("SELECT submitted_by FROM extension_revisions WHERE id = ?")
          .get("legacy-submission")
      ).toEqual({ submitted_by: "legacy-user" });
      expect(
        db
          .prepare("SELECT changed_by FROM developer_history WHERE id = ?")
          .get("legacy-history")
      ).toEqual({ changed_by: "legacy-user" });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  // idx_extensions_id_nocase cannot be created over a directory that already
  // holds a case-colliding pair. Without a check first, the failure lands
  // mid-rebuild as a bare UNIQUE constraint error naming no rows.
  it("0021 refuses to run against ids that differ only in case", () => {
    const db = new DatabaseSync(":memory:");

    try {
      for (const name of migrationNames.filter(
        (candidate) => candidate < "0021"
      )) {
        db.exec(migration(name));
      }
      seedSubmissionFixture(db);
      db.prepare(
        `INSERT INTO extensions (
          id, type, author_id, name, description, releases, website, license,
          icon_url, readme, source, version, download_url
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        "LIVE-EXT",
        "mod",
        "acme",
        "Colliding",
        "description",
        "[]",
        "https://example.com",
        '{"name":"MIT"}',
        null,
        "# Colliding",
        '{"type":"github","repo":"example/colliding"}',
        "1.0.0",
        "https://example.com/colliding.zip"
      );

      expect(() =>
        db.exec(migration("0021_restructure_extensions_revisions.sql"))
      ).toThrow(
        /CHECK constraint failed: extension_ids_must_not_differ_only_by_case/
      );

      // Failed before touching anything, not halfway through the rebuild.
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM extension_submissions").get()
      ).toEqual({ n: 0 });
      expect(columnNames(db, "extensions")).toContain("author_id");
    } finally {
      db.close();
    }
  });

  // Regression guard for the failed remote apply of 0021: it worked locally,
  // where PRAGMA foreign_keys=OFF is honoured, and failed on D1, where it is
  // not. Everything else in this file runs statements outside a transaction
  // with foreign keys off, which cannot see the difference.
  it("applies on D1's terms: foreign keys on, one transaction", () => {
    const db = new DatabaseSync(":memory:");

    try {
      applyAllAsD1(db, (seeded) => {
        seedSubmissionFixture(seeded);
        // extension_id must be set, not null. It is what makes extensions a
        // parent with a child row, and so the only thing that makes dropping
        // it a foreign key violation - without it this test passes on the very
        // ordering it exists to reject.
        seeded
          .prepare(
            `INSERT INTO extension_submissions
               (id, extension_id, developer_id, submitted_by, status, payload, target_key)
             VALUES (?,?,?,?,?,?,?)`
          )
          .run(
            "edit-of-live",
            "live-ext",
            "acme",
            "submitter",
            "pending",
            '{"developer":{"id":"acme"},"extension":{"id":"live-ext","name":"E"}}',
            "live-ext"
          );
      });

      // Committed, so the deferred counter reached zero and the data is sound.
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(
        db
          .prepare("SELECT extension_id FROM extension_revisions WHERE id = ?")
          .get("edit-of-live")
      ).toEqual({ extension_id: "live-ext" });
      expect(db.prepare("SELECT COUNT(*) AS n FROM extensions").get()).toEqual({
        n: 1
      });
      // The holding table used to carry submissions across the rebuild is gone.
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '\\_%' ESCAPE '\\'"
          )
          .get()
      ).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  // The pre-0021 flow could leave a submission naming a developer that does
  // not exist. Such a row is already unapprovable - the old approve() only
  // ever UPDATEd a developer - but it must not vanish without saying so.
  it("0021 refuses to drop a submission whose developer does not exist", () => {
    const db = new DatabaseSync(":memory:");

    try {
      for (const name of migrationNames.filter(
        (candidate) => candidate < "0021"
      )) {
        db.exec(migration(name));
      }
      seedSubmissionFixture(db);
      db.prepare(
        `INSERT INTO extension_submissions
           (id, extension_id, developer_id, submitted_by, status, payload, target_key)
         VALUES (?,?,?,?,?,?,?)`
      ).run(
        "introduces-a-developer",
        null,
        "not-yet-created",
        "submitter",
        "pending",
        '{"developer":{"id":"not-yet-created"},"extension":{"id":"brand-new"}}',
        "brand-new"
      );

      expect(() =>
        db.exec(migration("0021_restructure_extensions_revisions.sql"))
      ).toThrow(
        /CHECK constraint failed: submissions_must_name_an_existing_developer/
      );
    } finally {
      db.close();
    }
  });

  // The same row targeting an extension that already exists is fine: it
  // becomes a revision, and the ownership pass rejects it rather than leaving
  // it pending forever.
  it("0021 keeps a submission whose developer is missing but whose extension exists", () => {
    const db = new DatabaseSync(":memory:");

    try {
      for (const name of migrationNames.filter(
        (candidate) => candidate < "0021"
      )) {
        db.exec(migration(name));
      }
      seedSubmissionFixture(db);
      db.prepare(
        `INSERT INTO extension_submissions
           (id, extension_id, developer_id, submitted_by, status, payload, target_key)
         VALUES (?,?,?,?,?,?,?)`
      ).run(
        "ghost-developer",
        "live-ext",
        "vanished",
        "submitter",
        "pending",
        '{"developer":{"id":"vanished"},"extension":{"id":"live-ext"}}',
        "live-ext"
      );

      db.exec(migration("0021_restructure_extensions_revisions.sql"));

      expect(
        db
          .prepare(
            "SELECT status, review_note FROM extension_revisions WHERE id = ?"
          )
          .get("ghost-developer")
      ).toEqual({
        status: "rejected",
        review_note: "Ownership changed before review"
      });
    } finally {
      db.close();
    }
  });

  // Approval no longer looks at the proposed id - there is nothing to look at,
  // since the id lives on the extension row. So the reserved-id check that
  // used to run at the approval boundary has to run here instead, before a
  // submission can materialise an extension the public route cannot serve.
  it("0021 refuses to materialise a submission targeting a reserved id", () => {
    const db = new DatabaseSync(":memory:");

    try {
      for (const name of migrationNames.filter(
        (candidate) => candidate < "0021"
      )) {
        db.exec(migration(name));
      }
      seedSubmissionFixture(db);
      db.prepare(
        `INSERT INTO extension_submissions
           (id, extension_id, developer_id, submitted_by, status, payload, target_key)
         VALUES (?,?,?,?,?,?,?)`
      ).run(
        "reserved",
        null,
        "acme",
        "submitter",
        "pending",
        '{"developer":{"id":"acme"},"extension":{"id":"Mine"}}',
        "mine"
      );

      expect(() =>
        db.exec(migration("0021_restructure_extensions_revisions.sql"))
      ).toThrow(
        /CHECK constraint failed: submission_target_ids_must_not_be_reserved/
      );
    } finally {
      db.close();
    }
  });

  // At most one revision per extension may be pending, so a legacy row that
  // can never satisfy approve()'s ownership predicate would sit there forever
  // and block the owner from ever submitting another edit.
  it("0021 rejects pending submissions that could never be approved", () => {
    const db = new DatabaseSync(":memory:");

    try {
      for (const name of migrationNames.filter(
        (candidate) => candidate < "0021"
      )) {
        db.exec(migration(name));
      }
      seedSubmissionFixture(db);
      db.prepare(
        "INSERT INTO developers (id, type, name, owner_user_id) VALUES (?,?,?,?)"
      ).run("other", "user", "Other", null);

      const insert = db.prepare(
        `INSERT INTO extension_submissions
           (id, extension_id, developer_id, submitted_by, status, payload, ownership_epoch, target_key)
         VALUES (?,?,?,?,?,?,?,?)`
      );
      // Approvable: developer exists, owned by the submitter, epoch matches,
      // and is the extension's own developer.
      insert.run(
        "ok",
        "live-ext",
        "acme",
        "submitter",
        "pending",
        '{"developer":{"id":"acme"},"extension":{"id":"live-ext","name":"A"}}',
        1,
        "live-ext"
      );
      // Names a developer that is not the extension's.
      insert.run(
        "wrong-developer",
        "live-ext",
        "other",
        "submitter",
        "pending",
        '{"developer":{"id":"other"},"extension":{"id":"live-ext","name":"B"}}',
        1,
        "live-ext-2"
      );
      // Filed under an ownership epoch that has since moved on.
      insert.run(
        "stale-epoch",
        "live-ext",
        "acme",
        "submitter",
        "pending",
        '{"developer":{"id":"acme"},"extension":{"id":"live-ext","name":"C"}}',
        7,
        "live-ext-3"
      );

      db.exec(migration("0021_restructure_extensions_revisions.sql"));

      expect(
        db
          .prepare(
            "SELECT id, status, review_note FROM extension_revisions ORDER BY id"
          )
          .all()
      ).toEqual([
        { id: "ok", status: "pending", review_note: null },
        {
          id: "stale-epoch",
          status: "rejected",
          review_note: "Ownership changed before review"
        },
        {
          id: "wrong-developer",
          status: "rejected",
          review_note: "Ownership changed before review"
        }
      ]);
    } finally {
      db.close();
    }
  });

  // The reads in db/extensions.ts and v1/database.ts inner-join developers and
  // treat the result as always present. That is only sound because 0021
  // refuses to carry a dangling reference through its foreign_keys=OFF
  // rebuild, so the refusal is worth pinning.
  it("0021 refuses to migrate an extension whose developer is missing", () => {
    const db = new DatabaseSync(":memory:");

    try {
      // Run on D1's terms: the pre-flight check has to fire before the copy,
      // because the rebuilt table's real foreign key would otherwise reject
      // the row first with a bare, unattributed error.
      expect(() =>
        applyAllAsD1(db, (seeded) => {
          // Enforcement off only while seeding, which is how such a row could
          // have come to exist before the constraint was there to stop it.
          seeded.exec("PRAGMA foreign_keys = OFF;");
          seeded
            .prepare(
              `INSERT INTO extensions (
                id, type, author_id, name, description, releases, website,
                license, icon_url, readme, source, version, download_url
              ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
            )
            .run(
              "dangling",
              "mod",
              "developer-that-never-existed",
              "Dangling",
              "d",
              "[]",
              "https://example.com",
              '{"name":"MIT"}',
              null,
              "# d",
              '{"type":"github","repo":"example/d"}',
              "1.0.0",
              "https://example.com/d.zip"
            );
          seeded.exec("PRAGMA foreign_keys = ON;");
        })
      ).toThrow(/CHECK constraint failed: extension_references_must_resolve/);
    } finally {
      db.close();
    }
  });

  it("0021 gives every submission a real extension row to hang off", () => {
    const db = new DatabaseSync(":memory:");

    try {
      db.exec("PRAGMA foreign_keys = ON;");
      for (const name of migrationNames.filter(
        (candidate) => candidate < "0021"
      )) {
        db.exec(migration(name));
      }

      const now = "2026-01-01T00:00:00.000Z";
      db.prepare(
        "INSERT INTO users (id, created_at, updated_at) VALUES (?,?,?)"
      ).run("submitter", now, now);
      db.prepare(
        "INSERT INTO developers (id, type, name, owner_user_id) VALUES (?,?,?,?)"
      ).run("acme", "organization", "Acme", "submitter");
      db.prepare(
        `INSERT INTO extensions (
          id, type, author_id, name, description, releases, website, license,
          icon_url, readme, source, version, download_url
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        "live-ext",
        "mod",
        "acme",
        "Live",
        "description",
        "[]",
        "https://example.com",
        '{"name":"MIT"}',
        null,
        "# Live",
        '{"type":"github","repo":"example/live"}',
        "1.0.0",
        "https://example.com/live.zip"
      );

      const payload = (extensionId: string) =>
        JSON.stringify({
          developer: { id: "acme", type: "organization", name: "Acme" },
          extension: { id: extensionId, name: "Proposed", type: "mod" }
        });
      const insertSubmission = db.prepare(
        `INSERT INTO extension_submissions
           (id, extension_id, developer_id, submitted_by, status, payload, created_at, target_key)
         VALUES (?,?,?,?,?,?,?,?)`
      );
      insertSubmission.run(
        "edit-of-live",
        "live-ext",
        "acme",
        "submitter",
        "pending",
        payload("live-ext"),
        "2026-01-02",
        "live-ext"
      );
      insertSubmission.run(
        "brand-new",
        null,
        "acme",
        "submitter",
        "pending",
        payload("not-yet-approved"),
        "2026-01-03",
        "not-yet-approved"
      );

      db.exec(migration("0021_restructure_extensions_revisions.sql"));

      // Rows that were already in the extension directory are published; a submission
      // that only ever proposed an id becomes an unpublished extension.
      expect(
        db
          .prepare(
            "SELECT id, developer_id, published_at IS NOT NULL AS published FROM extensions ORDER BY id"
          )
          .all()
      ).toEqual([
        { id: "live-ext", developer_id: "acme", published: 1 },
        { id: "not-yet-approved", developer_id: "acme", published: 0 }
      ]);

      expect(
        db
          .prepare(
            "SELECT id, extension_id, status FROM extension_revisions ORDER BY id"
          )
          .all()
      ).toEqual([
        {
          id: "brand-new",
          extension_id: "not-yet-approved",
          status: "pending"
        },
        { id: "edit-of-live", extension_id: "live-ext", status: "pending" }
      ]);

      // The payload's developer half and the extension id are both gone: a
      // revision proposes content, and nothing else.
      expect(
        db
          .prepare("SELECT content FROM extension_revisions WHERE id = ?")
          .get("edit-of-live")
      ).toEqual({ content: '{"name":"Proposed","type":"mod"}' });

      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

      // published_at cannot be set on a row with no content.
      expect(() =>
        db
          .prepare("UPDATE extensions SET published_at = ? WHERE id = ?")
          .run(now, "not-yet-approved")
      ).toThrow(/extensions_published_content_check/);
    } finally {
      db.close();
    }
  });
});

describe("Developer profile generation migration", () => {
  it("backfills instances, revokes old approvals, and gives recreated ids fresh tokens", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys = ON");
      for (const name of migrationNames.filter(
        (candidate) => candidate < "0027"
      )) {
        db.exec(migration(name));
      }
      db.prepare(
        "INSERT INTO users(id, created_at, updated_at) VALUES (?, ?, ?)"
      ).run("reviewer", "2026-10-07", "2026-10-07");
      for (const id of ["first", "second"]) {
        db.prepare(
          "INSERT INTO developers(id, type, name, approved_at, approved_revision, approved_by, github_org_verified) VALUES (?, 'user', ?, '2026-10-07', 1, 'reviewer', 1)"
        ).run(id, id);
      }
      db.exec("BEGIN");
      db.exec(migration("0027_bind_developer_profile_generation.sql"));
      db.exec("COMMIT");
      const rows = db
        .prepare("SELECT * FROM developers ORDER BY id")
        .all() as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row).toMatchObject({
          approved_at: null,
          approved_revision: null,
          approved_by: null,
          github_org_verified: 1,
          content_revision: 1
        });
        expect(row.profile_generation).toMatch(/^[0-9a-f]{32}$/);
      }
      expect(rows[0].profile_generation).not.toBe(rows[1].profile_generation);
      db.prepare("DELETE FROM developers WHERE id = 'first'").run();
      // Raw imports/older creation code omit the column and still get a token.
      db.prepare(
        "INSERT INTO developers(id, type, name) VALUES ('first', 'user', 'Replacement')"
      ).run();
      const replacement = db
        .prepare("SELECT profile_generation FROM developers WHERE id = 'first'")
        .get()!;
      expect(replacement.profile_generation).toMatch(/^[0-9a-f]{32}$/);
      expect(replacement.profile_generation).not.toBe(
        rows[0].profile_generation
      );
      db.prepare("DELETE FROM developers WHERE id = 'first'").run();
      db.prepare(
        "INSERT INTO developers(id, type, name, profile_generation) VALUES ('first', 'user', 'Copied generation', ?)"
      ).run(rows[0].profile_generation as string);
      const copied = db
        .prepare("SELECT profile_generation FROM developers WHERE id = 'first'")
        .get()!;
      expect(copied.profile_generation).toMatch(/^[0-9a-f]{32}$/);
      expect(copied.profile_generation).not.toBe(rows[0].profile_generation);
      expect(copied.profile_generation).not.toBe(
        replacement.profile_generation
      );
    } finally {
      db.close();
    }
  });
});

describe("Resource-bound migration", () => {
  it("ranks manual counter discrepancies before limiting the report", () => {
    const db = new DatabaseSync(":memory:");
    try {
      for (const name of migrationNames) db.exec(migration(name));
      const insert = db.prepare(
        "INSERT INTO extension_resource_usage(scope,subject,bytes) VALUES('account',?,?)"
      );
      for (let i = 1; i <= 110; i++) insert.run(`subject-${i}`, i * 10);
      const rows = db
        .prepare(
          readFileSync(
            join(migrationsDirectory, "../resource-inventory.sql"),
            "utf8"
          )
        )
        .all() as Array<{ subject: string }>;
      expect(rows).toHaveLength(100);
      expect(rows[0].subject).toBe("subject-110");
      expect(rows[99].subject).toBe("subject-11");
    } finally {
      db.close();
    }
  });

  it("backfills readability without treating unsafe or malformed legacy bodies as available", () => {
    const db = new DatabaseSync(":memory:");
    try {
      for (const name of migrationNames.filter(
        (candidate) => candidate < "0026"
      ))
        db.exec(migration(name));
      db.exec(
        "INSERT INTO users(id,created_at,updated_at) VALUES('owner',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP); INSERT INTO developers(id,type,name,owner_user_id) VALUES('developer','user','Developer','owner'); INSERT INTO extensions(id,developer_id) VALUES('legacy','developer')"
      );
      const records = [
        ["safe", JSON.stringify({ name: "Safe" }), 1],
        ["malformed", "not JSON", 0],
        ["not-object", "[]", 0],
        [
          "unsafe",
          JSON.stringify({
            releases: Array.from({ length: 101 }, () => ({ tag: "1.0.0" }))
          }),
          0
        ],
        [
          "unicode",
          JSON.stringify({ releases: [{ tag: "😀".repeat(100) }] }),
          1
        ]
      ] as const;
      for (const [id, content] of records)
        db.prepare(
          "INSERT INTO extension_revisions(id,extension_id,developer_id,submitted_by,status,content) VALUES(?,'legacy','developer','owner','rejected',?)"
        ).run(id, content);
      db.exec(migration("0026_resource_bounds.sql"));
      for (const [id, content, content_readable] of records)
        expect(
          db
            .prepare(
              "SELECT content,content_readable FROM extension_revisions WHERE id=?"
            )
            .get(id)
        ).toEqual({ content, content_readable });
    } finally {
      db.close();
    }
  });

  it("preserves oversized legacy content and reconciles accounting", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys=ON");
      for (const name of migrationNames.filter(
        (candidate) => candidate < "0026"
      ))
        db.exec(migration(name));
      db.exec(
        "INSERT INTO users(id,created_at,updated_at) VALUES('owner',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP); INSERT INTO developers(id,type,name,owner_user_id) VALUES('developer','user','Developer','owner'); INSERT INTO extensions(id,developer_id) VALUES('legacy','developer')"
      );
      const content = JSON.stringify({
        name: "Legacy",
        readme: "😀".repeat(70000)
      });
      db.prepare(
        "INSERT INTO extension_revisions(id,extension_id,developer_id,submitted_by,status,content,reviewed_at) VALUES('legacy-revision','legacy','developer','owner','rejected',?,'2000-01-01')"
      ).run(content);
      db.exec("BEGIN");
      db.exec(migration("0026_resource_bounds.sql"));
      db.exec("COMMIT");
      expect(
        db
          .prepare(
            "SELECT content,content_bytes,summary_name,compacted_at FROM extension_revisions"
          )
          .get()
      ).toEqual({
        content,
        content_bytes: Buffer.byteLength(content),
        summary_name: null,
        compacted_at: null
      });
      expect(db.prepare("SELECT created_by FROM extensions").get()).toEqual({
        created_by: "owner"
      });
      expect(
        db
          .prepare(
            readFileSync(
              join(migrationsDirectory, "../resource-inventory.sql"),
              "utf8"
            )
          )
          .all()
      ).toEqual([]);
      expect(() =>
        db
          .prepare(
            "INSERT INTO extension_revisions(id,extension_id,developer_id,submitted_by,status,content) VALUES('new','legacy','developer','owner','rejected',?)"
          )
          .run(content)
      ).toThrow(/extension_content_size/);

      const bounded = JSON.stringify({
        readme: "x".repeat(
          262144 - Buffer.byteLength(JSON.stringify({ readme: "" }))
        )
      });
      expect(Buffer.byteLength(bounded)).toBe(262144);
      db.prepare(
        "INSERT INTO extension_revisions(id,extension_id,developer_id,submitted_by,status,content) VALUES('boundary','legacy','developer','owner','rejected',?)"
      ).run(bounded);
      expect(() =>
        db
          .prepare(
            "UPDATE extension_revisions SET content=? WHERE id='boundary'"
          )
          .run(bounded.replace("xxx", "xxxx"))
      ).toThrow(/extension_content_size/);
      // Existing oversized bodies may shrink without a destructive migration.
      db.prepare(
        "UPDATE extension_revisions SET content=? WHERE id='legacy-revision'"
      ).run(JSON.stringify({ name: "Legacy", readme: "😀".repeat(69999) }));
      db.exec("DELETE FROM extensions WHERE id='legacy'");
      expect(
        db
          .prepare(
            readFileSync(
              join(migrationsDirectory, "../resource-inventory.sql"),
              "utf8"
            )
          )
          .all()
      ).toEqual([]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });
});

it("migrates published manifest metadata without changing reviewed audit bodies", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys=ON");
    for (const name of migrationNames.filter((name) => name < "0029"))
      db.exec(migration(name));
    db.exec(
      "INSERT INTO users(id,created_at,updated_at) VALUES('owner','now','now')"
    );
    db.exec(
      "INSERT INTO developers(id,type,name,url,owner_user_id) VALUES('dev','organization','Developer','https://example.com','owner')"
    );
    const olderRelease = {
      tag: "0.9.0",
      date: "2025-12-01",
      download_url: "https://example.com/older.zip",
      requires: {
        fossbilling: "^0.7",
        php: "^8.2",
        modules: { "old-module": "~1.0" }
      }
    };
    const currentRequirements = {
      fossbilling: ">=0.8.9",
      php: ">=8.3",
      modules: { branding: "^2" }
    };
    const releases = JSON.stringify([
      {
        tag: "1.0.0",
        date: "2026-01-01",
        download_url: "https://example.com/a.zip"
      },
      { ...olderRelease, min_fossbilling_version: "0.7.0" }
    ]);
    db.prepare(
      `INSERT INTO extensions(id,developer_id,type,name,description,releases,website,license,readme,source,version,download_url,published_at)
      VALUES('legacy','dev','mod','Legacy','Description',?,'https://example.com',?,'README','{}','1.0.0','https://example.com/a.zip','now')`
    ).run(
      releases,
      JSON.stringify({
        name: "Apache License",
        spdx_id: "Apache-2.0",
        URL: "https://example.com/license"
      })
    );
    const audit = JSON.stringify({
      type: "mod",
      website: "https://example.com",
      license: { name: "MIT" }
    });
    db.prepare(
      "INSERT INTO extension_revisions(id,extension_id,developer_id,submitted_by,status,content) VALUES('audit','legacy','dev','owner','approved',?)"
    ).run(audit);
    const preflight = readFileSync(
      join(migrationsDirectory, "../manifest-preflight.sql"),
      "utf8"
    );
    expect(db.prepare(preflight).all()).toEqual([
      {
        id: "legacy",
        release_index: 0,
        issue: expect.stringContaining("supply a FOSSBilling constraint")
      }
    ]);
    // Existing over-quota collections must survive a structural backfill.
    db.exec(
      "UPDATE extension_resource_usage SET extensions=101 WHERE scope='developer'"
    );
    db.exec("BEGIN");
    expect(() => db.exec(migration("0029_align_manifest.sql"))).toThrow(
      /manifest_data_requires_manual_correction/
    );
    db.exec("ROLLBACK");
    expect(columnNames(db, "extensions")).not.toContain("manifest");
    expect(
      db.prepare("SELECT type FROM extensions WHERE id='legacy'").get()?.type
    ).toBe("mod");
    const incompleteCorrection = `UPDATE extensions SET releases=json_set(releases,'$[0].requires',json('{"fossbilling":">=0.8.9","php":null}')) WHERE id='legacy';`;
    db.exec("BEGIN");
    expect(() =>
      db.exec(
        migration("0029_align_manifest.sql").replace(
          "-- MANUAL_MANIFEST_CORRECTIONS",
          `-- MANUAL_MANIFEST_CORRECTIONS\n${incompleteCorrection}`
        )
      )
    ).toThrow(/manifest_data_requires_manual_correction/);
    db.exec("ROLLBACK");
    expect(
      db.prepare("SELECT releases FROM extensions WHERE id='legacy'").get()
        ?.releases
    ).toBe(releases);
    expect(columnNames(db, "extensions")).not.toContain("manifest");
    // The operator inserts an explicit correction into the migration's
    // maintenance section; direct growth would still be rejected pre-migration.
    const correction = `UPDATE extensions SET releases=json_set(releases,'$[0].requires',json('${JSON.stringify(currentRequirements)}')) WHERE id='legacy';`;
    expect(() => db.exec(correction)).toThrow(/extension_resource_quota/);
    const preparedMigration = migration("0029_align_manifest.sql").replace(
      "-- MANUAL_MANIFEST_CORRECTIONS",
      `-- MANUAL_MANIFEST_CORRECTIONS\n${correction}`
    );
    db.exec("BEGIN");
    db.exec(preparedMigration);
    db.exec("COMMIT");
    expect(db.prepare(preflight).all()).toEqual([]);
    const row = db
      .prepare(
        "SELECT type,license,manifest,published_bytes FROM extensions WHERE id='legacy'"
      )
      .get()!;
    expect(() =>
      db
        .prepare(
          "UPDATE extensions SET manifest=manifest || ' ' WHERE id='legacy'"
        )
        .run()
    ).toThrow(/extension_resource_quota/);
    db.exec(
      "UPDATE extension_resource_usage SET extensions=1 WHERE scope='developer'"
    );
    expect(
      JSON.parse(
        db.prepare("SELECT releases FROM extensions WHERE id='legacy'").get()
          ?.releases as string
      )
    ).toEqual([
      {
        tag: "1.0.0",
        date: "2026-01-01",
        download_url: "https://example.com/a.zip",
        requires: currentRequirements
      },
      olderRelease
    ]);
    expect(() =>
      db.exec("UPDATE extensions SET manifest=NULL WHERE id='legacy'")
    ).toThrow(/extensions_published_manifest_required/);
    db.exec("INSERT INTO extensions(id,developer_id) VALUES('draft','dev')");
    expect(
      db.prepare("SELECT manifest FROM extensions WHERE id='draft'").get()
        ?.manifest
    ).toBeNull();
    expect(() =>
      db.exec(
        "UPDATE extensions SET published_at='now',type='module',name='Draft',description='d',releases='[]',website='',license='\"MIT\"',readme='r',source='{}',version='1.0.0',download_url='https://example.com' WHERE id='draft'"
      )
    ).toThrow(/extensions_published_manifest_required/);
    expect(() =>
      db.exec(
        "INSERT INTO extensions(id,developer_id,published_at,type,name,description,releases,website,license,readme,source,version,download_url) VALUES('missing','dev','now','module','Missing','d','[]','','\"MIT\"','r','{}','1.0.0','https://example.com')"
      )
    ).toThrow(/extensions_published_manifest_required/);
    expect(row.type).toBe("module");
    expect(JSON.parse(row.license as string)).toBe("Apache-2.0");
    expect(JSON.parse(row.manifest as string)).toEqual({
      manifest_version: 1,
      author: { name: "Developer", url: "https://example.com" },
      requires: currentRequirements
    });
    expect(
      db
        .prepare("SELECT content FROM extension_revisions WHERE id='audit'")
        .get()?.content
    ).toBe(audit);
    expect(
      db
        .prepare(
          readFileSync(
            join(migrationsDirectory, "../resource-inventory.sql"),
            "utf8"
          )
        )
        .all()
    ).toEqual([]);
    db.prepare("UPDATE extensions SET manifest=? WHERE id='legacy'").run(
      JSON.stringify({
        manifest_version: 1,
        author: { name: "Changed" },
        requires: {
          fossbilling: "^0.8.9",
          php: ">=8.3",
          modules: { branding: "^1" }
        }
      })
    );
    expect(
      db
        .prepare(
          readFileSync(
            join(migrationsDirectory, "../resource-inventory.sql"),
            "utf8"
          )
        )
        .all()
    ).toEqual([]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
  }
});

it.each([
  ["license", "not-json", "license:", null],
  ["license", '{"name":42}', "license:", null],
  ["license", "null", "license:", null],
  ["license", "42", "license:", null],
  ["license", "[]", "license:", null],
  ["type", "hook", "type:", null],
  ["developer_url", "javascript:alert(1)", "author:", null],
  ["developer_url", "https://", "author:", null],
  ["developer_url", "https://bad host.example", "author:", null],
  ["developer_url", "https://example.com/" + "x".repeat(2048), "author:", null],
  ["releases", "not-json", "releases:", null],
  [
    "releases",
    JSON.stringify([
      {
        tag: "1.0.0",
        requires: {
          fossbilling: ">=0.8.9",
          php: ">=8.3",
          modules: { branding: 42 }
        }
      }
    ]),
    "requires:",
    0
  ],
  [
    "releases",
    JSON.stringify([
      { tag: "1.0.0", requires: { fossbilling: ">=0.8.9", php: null } }
    ]),
    "requires:",
    0
  ],
  [
    "releases",
    JSON.stringify([
      { tag: "1.0.0", requires: { fossbilling: "*", php: "*" } },
      { tag: "v1.0.0", requires: { fossbilling: "*", php: "*" } }
    ]),
    "version:",
    null
  ]
] as const)(
  "flags %s data for manual correction before migration",
  (column, value, issue, releaseIndex) => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys=ON");
      for (const name of migrationNames.filter((name) => name < "0029"))
        db.exec(migration(name));
      db.exec(
        "INSERT INTO developers(id,type,name) VALUES('dev','organization','Developer')"
      );
      const releases = JSON.stringify([
        {
          tag: "1.0.0",
          date: "2026-01-01",
          download_url: "https://example.com/release.zip",
          requires: { fossbilling: ">=0.8.9", php: ">=8.3" }
        }
      ]);
      db.prepare(
        `INSERT INTO extensions(id,developer_id,type,name,description,releases,website,license,readme,source,version,download_url,published_at)
      VALUES('needs-review','dev','mod','Example','Description',?,'https://example.com','{"name":"MIT"}','README','{}','1.0.0','https://example.com/release.zip','now')`
      ).run(releases);
      const table = column === "developer_url" ? "developers" : "extensions";
      const field = column === "developer_url" ? "url" : column;
      const id = column === "developer_url" ? "dev" : "needs-review";
      db.prepare(`UPDATE ${table} SET ${field}=? WHERE id=?`).run(value, id);
      const preflight = readFileSync(
        join(migrationsDirectory, "../manifest-preflight.sql"),
        "utf8"
      );
      expect(db.prepare(preflight).all()).toEqual(
        expect.arrayContaining([
          {
            id: "needs-review",
            release_index: releaseIndex,
            issue: expect.stringContaining(issue)
          }
        ])
      );
      db.exec("BEGIN");
      expect(() => db.exec(migration("0029_align_manifest.sql"))).toThrow(
        /manifest_data_requires_manual_correction/
      );
      db.exec("ROLLBACK");
      expect(columnNames(db, "extensions")).not.toContain("manifest");
      expect(
        db.prepare(`SELECT ${field} AS value FROM ${table} WHERE id=?`).get(id)
          ?.value
      ).toBe(value);
    } finally {
      db.close();
    }
  }
);

it.each(["", "v"])(
  "migrates legacy requirements with %s-prefixed release tags",
  (prefix) => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys=ON");
      for (const name of migrationNames.filter((name) => name < "0029"))
        db.exec(migration(name));
      db.exec(
        "INSERT INTO developers(id,type,name) VALUES('dev','organization','Developer')"
      );
      const fixtures = [
        {
          id: "legacy",
          tags: ["1.0.0"],
          minimum: "0.6",
          initial: undefined,
          expected: { fossbilling: ">=0.6" }
        },
        {
          id: "BTCPay",
          tags: ["0.1.5", "0.1.4", "0.1.3"],
          minimum: "0.6",
          initial: undefined,
          expected: { fossbilling: ">=0.6", php: ">=8.1" }
        },
        {
          id: "openreceive",
          tags: ["0.4.29"],
          minimum: "0.8.0",
          initial: undefined,
          expected: { fossbilling: ">=0.8.0", php: "^8.2" }
        },
        {
          id: "partial",
          tags: ["1.0.0"],
          minimum: "0.6",
          initial: { php: ">=8.4", modules: { branding: "^1" } },
          expected: {
            fossbilling: ">=0.6",
            php: ">=8.4",
            modules: { branding: "^1" }
          }
        }
      ];
      for (const fixture of fixtures) {
        const releases = fixture.tags.map((tag) => ({
          tag: prefix + tag,
          date: "2026-01-01",
          download_url: "https://example.com/release.zip",
          min_fossbilling_version: fixture.minimum,
          requires: fixture.initial
        }));
        db.prepare(
          `INSERT INTO extensions(id,developer_id,type,name,description,releases,website,license,readme,source,version,download_url,published_at)
        VALUES(?,'dev','mod','Legacy','Description',?,'','{"name":"MIT"}','README','{}',?,'https://example.com/release.zip','now')`
        ).run(fixture.id, JSON.stringify(releases), fixture.tags[0]);
      }
      const preflight = readFileSync(
        join(migrationsDirectory, "../manifest-preflight.sql"),
        "utf8"
      );
      expect(db.prepare(preflight).all()).toEqual([]);
      db.exec("BEGIN");
      db.exec(migration("0029_align_manifest.sql"));
      db.exec("COMMIT");
      expect(db.prepare(preflight).all()).toEqual([]);
      for (const fixture of fixtures) {
        const row = db
          .prepare("SELECT releases,manifest FROM extensions WHERE id=?")
          .get(fixture.id)!;
        const releases = JSON.parse(row.releases as string);
        expect(releases.map((release: { tag: string }) => release.tag)).toEqual(
          fixture.tags.map((tag) => prefix + tag)
        );
        for (const release of releases) {
          expect(release.requires).toEqual(fixture.expected);
          expect(release).not.toHaveProperty("min_fossbilling_version");
        }
        expect(JSON.parse(row.manifest as string).requires).toEqual(
          fixture.expected
        );
      }
      expect(
        db
          .prepare(
            readFileSync(
              join(migrationsDirectory, "../resource-inventory.sql"),
              "utf8"
            )
          )
          .all()
      ).toEqual([]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  }
);

describe("directory UUID identities", () => {
  it("preserves populated relationships and resource accounting in a D1 transaction", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys=ON");
      for (const name of migrationNames.filter((name) => name < "0030"))
        db.exec(migration(name));
      db.exec(`
        INSERT INTO users(id,created_at,updated_at) VALUES ('owner',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
        INSERT INTO developers(id,type,name,owner_user_id,created_at) VALUES ('studio','user','Studio','owner','2026-11-01 00:00:00');
        INSERT INTO developer_history(id,developer_id,type,name,changed_by) VALUES ('deleted-history','deleted-studio','user','Deleted','owner');
        INSERT INTO extensions(id,developer_id,created_by) VALUES ('example','studio','owner');
        INSERT INTO extension_revisions(id,extension_id,developer_id,submitted_by,content) VALUES ('revision','example','studio','owner','{}');
        INSERT INTO developer_claims(id,developer_id,claimant_id) VALUES ('claim','studio','owner');
        INSERT INTO m2m_publisher_clients(client_id,developer_id,can_publish) VALUES ('publisher','studio',1);
      `);
      const before = db
        .prepare(
          "SELECT bytes,extensions,revisions FROM extension_resource_usage WHERE scope='developer' AND subject='studio'"
        )
        .get();
      db.exec("BEGIN");
      db.exec(migration("0030_directory_identity.sql"));
      db.exec("COMMIT");
      const developer = db
        .prepare("SELECT id,identifier FROM developers")
        .get() as { id: string; identifier: string };
      const extension = db
        .prepare("SELECT id,identifier,developer_id FROM extensions")
        .get() as { id: string; identifier: string; developer_id: string };
      const pattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
      expect(developer).toEqual({
        id: expect.stringMatching(pattern),
        identifier: "studio"
      });
      expect(extension).toEqual({
        id: expect.stringMatching(pattern),
        identifier: "example",
        developer_id: developer.id
      });
      expect(
        db
          .prepare("SELECT extension_id,developer_id FROM extension_revisions")
          .get()
      ).toEqual({ extension_id: extension.id, developer_id: developer.id });
      expect(
        db.prepare("SELECT developer_id FROM developer_claims").get()
      ).toEqual({ developer_id: developer.id });
      expect(
        db.prepare("SELECT developer_id FROM m2m_publisher_clients").get()
      ).toEqual({ developer_id: developer.id });
      expect(
        db
          .prepare(
            "SELECT bytes,extensions,revisions FROM extension_resource_usage WHERE scope='developer' AND subject=?"
          )
          .get(developer.id)
      ).toEqual(before);
      const deletedHistory = db
        .prepare(
          "SELECT developer_id FROM developer_history WHERE id='deleted-history'"
        )
        .get() as { developer_id: string };
      expect(deletedHistory.developer_id).toMatch(pattern);
      expect(deletedHistory.developer_id).not.toBe(developer.id);
      for (const filter of ["", " AND type='module'"]) {
        const plan = db
          .prepare(
            `EXPLAIN QUERY PLAN
          SELECT id FROM extensions
          WHERE published_at IS NOT NULL AND delisted_at IS NULL${filter}
          ORDER BY lower(identifier), id LIMIT 50`
          )
          .all() as Array<{ detail: string }>;
        expect(plan.map((row) => row.detail).join(" ")).not.toContain(
          "TEMP B-TREE"
        );
      }
      db.prepare(
        "INSERT INTO extension_revisions(id,extension_id,developer_id,submitted_by,content,status) VALUES ('new-revision',?,?, 'owner','{}','approved')"
      ).run(extension.id, developer.id);
      expect(
        db
          .prepare(
            "SELECT revisions FROM extension_resource_usage WHERE scope='developer' AND subject=?"
          )
          .get(developer.id)
      ).toEqual({ revisions: Number(before!.revisions) + 1 });
      expect(
        db
          .prepare(
            "SELECT subject FROM extension_resource_usage WHERE scope='developer'"
          )
          .all()
      ).toEqual([{ subject: developer.id }]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });
});
