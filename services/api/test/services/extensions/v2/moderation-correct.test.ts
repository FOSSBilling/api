import { UUID_V7 } from "./db-fixtures";
import { describe, it, expect, vi } from "vitest";
import { env } from "cloudflare:workers";
import { wrapD1WithHook } from "./db-interceptor";
import {
  publicationHeaders,
  setupExtensionsV2Tests,
  db,
  authHeaders,
  post,
  sampleContent,
  sampleCreate,
  seedDeveloper
} from "./harness";
import {
  insertUser,
  insertRevision,
  insertExtension,
  insertUnpublishedExtension,
  countRevisions,
  getDeveloper,
  getExtension,
  getRevision,
  listRevisions
} from "./db-fixtures";

// Hoisted so no v2 suite can make a real GitHub call. harness.ts applies the
// default "not found" behaviour in beforeEach and documents why.
vi.mock("../../../../src/lib/github-app", async () =>
  (await import("../../../mocks/octokit")).githubClientMock()
);

vi.mock("@octokit/request", async () =>
  (await import("../../../mocks/octokit")).octokitRequestMock()
);

setupExtensionsV2Tests();

const PATH = "/extensions/v2/extensions/live-ext/moderator-correct";

function correctBody(overrides?: Record<string, unknown>) {
  return {
    ...sampleContent(),
    correction_note: "Fix truncated readme",
    ...overrides
  };
}

async function seedPublished(): Promise<void> {
  await insertUser(db, { id: "mod-1", is_moderator: 1 });
  await seedDeveloper("new-developer", "user-1");
  await insertExtension(db, {
    identifier: "live-ext",
    developer_identifier: "new-developer",
    readme: "old readme"
  });
}

describe("POST /extensions/{id}/moderator-correct (api#251)", () => {
  it("charges a first-time moderator exactly once and keeps totals reconciled", async () => {
    await seedPublished();
    const response = await post(
      PATH,
      await publicationHeaders("live-ext", await authHeaders("mod-1")),
      correctBody()
    );
    expect(response.status).toBe(200);
    const { correction_note: _note, ...content } = correctBody();
    const bytes = new TextEncoder().encode(JSON.stringify(content)).byteLength;
    expect(
      await db
        .prepare(
          "SELECT bytes,revisions,extensions FROM extension_resource_usage WHERE scope='account' AND subject='mod-1'"
        )
        .first()
    ).toEqual({ bytes, revisions: 1, extensions: 0 });
    const expected = await db
      .prepare(
        "SELECT (SELECT COALESCE(SUM(content_bytes),0) FROM extension_revisions)+(SELECT COALESCE(SUM(published_bytes),0) FROM extensions) AS bytes, (SELECT COUNT(*) FROM extension_revisions) AS revisions, (SELECT COUNT(*) FROM extensions) AS extensions"
      )
      .first();
    expect(
      await db
        .prepare(
          "SELECT bytes,revisions,extensions FROM extension_resource_usage WHERE scope='global'"
        )
        .first()
    ).toEqual(expected);
    for (const scope of ["account", "developer"]) {
      expect(
        await db
          .prepare(
            "SELECT SUM(bytes) AS bytes, SUM(revisions) AS revisions, SUM(extensions) AS extensions FROM extension_resource_usage WHERE scope=?"
          )
          .bind(scope)
          .first()
      ).toEqual(expected);
    }
  });
  it("requires auth", async () => {
    const res = await post(
      PATH,
      await publicationHeaders("live-ext", {
        "Content-Type": "application/json"
      }),
      correctBody()
    );
    expect(res.status).toBe(401);
  });

  it("blocks non-moderators", async () => {
    await seedPublished();
    const res = await post(
      PATH,
      await publicationHeaders("live-ext", await authHeaders("user-1")),
      correctBody()
    );
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      error: { code: "FORBIDDEN" }
    });
  });

  it("reports 403 when the moderator is deactivated mid-correct", async () => {
    await seedPublished();
    const headers = await authHeaders("mod-1");

    let done = false;
    env.DB_EXTENSIONS = wrapD1WithHook(db, async (sql) => {
      if (!done && sql.includes("extension_revisions")) {
        done = true;
        await db
          .prepare("UPDATE users SET deleted_at = ? WHERE id = ?")
          .bind(new Date().toISOString(), "mod-1")
          .run();
      }
    });

    const res = await post(
      PATH,
      await publicationHeaders("live-ext", headers),
      correctBody()
    );
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      error: { code: "ACCOUNT_INACTIVE" }
    });
    expect((await getExtension(db, "live-ext"))?.readme).toBe("old readme");
    // The guarded INSERT never ran, so no orphan revision row is left behind.
    expect(await countRevisions(db)).toBe(0);
  });

  it("404s for an unknown extension", async () => {
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    const res = await post(
      "/extensions/v2/extensions/no-such-extension/moderator-correct",
      await publicationHeaders("no-such-extension", await authHeaders("mod-1")),
      correctBody()
    );
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toMatchObject({
      error: { code: "NOT_FOUND" }
    });
  });

  it("409s for an unpublished extension", async () => {
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    await seedDeveloper("new-developer", "user-1");
    await insertUnpublishedExtension(db, {
      identifier: "draft-ext",
      developer_identifier: "new-developer"
    });
    const res = await post(
      "/extensions/v2/extensions/draft-ext/moderator-correct",
      await publicationHeaders("draft-ext", await authHeaders("mod-1")),
      correctBody()
    );
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      error: { code: "CONFLICT" }
    });
    expect(await countRevisions(db)).toBe(0);
  });

  it("409s for a delisted extension", async () => {
    await seedPublished();
    await db
      .prepare(
        "UPDATE extensions SET delisted_at = ?, delist_reason = ? WHERE identifier= ?"
      )
      .bind(new Date().toISOString(), "cause", "live-ext")
      .run();
    const res = await post(
      PATH,
      await publicationHeaders("live-ext", await authHeaders("mod-1")),
      correctBody()
    );
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      error: { code: "CONFLICT" }
    });
    expect(await countRevisions(db)).toBe(0);
  });

  it("409s when a pending revision exists", async () => {
    await seedPublished();
    await insertRevision(db, {
      id: "pending-author-edit",
      extension_identifier: "live-ext",
      developer_identifier: "new-developer",
      submitted_by: "user-1",
      content: JSON.stringify(sampleContent({ name: "Author Edit" }))
    });

    const res = await post(
      PATH,
      await publicationHeaders("live-ext", await authHeaders("mod-1")),
      correctBody()
    );
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      error: {
        code: "CONFLICT",
        message:
          "An edit to this extension is already awaiting review; approve or reject it first"
      }
    });
    // Neither the live content nor the pending edit moves.
    expect((await getExtension(db, "live-ext"))?.readme).toBe("old readme");
    // Only the author's pending revision exists: the failed correction added
    // no row of its own.
    expect(await countRevisions(db)).toBe(1);
  });

  it("422s on a blank correction_note", async () => {
    await seedPublished();
    const res = await post(
      PATH,
      await publicationHeaders("live-ext", await authHeaders("mod-1")),
      correctBody({ correction_note: "   " })
    );
    expect(res.status).toBe(422);
  });

  it("422s on an overlong correction_note", async () => {
    await seedPublished();
    const res = await post(
      PATH,
      await publicationHeaders("live-ext", await authHeaders("mod-1")),
      correctBody({ correction_note: "x".repeat(2001) })
    );
    expect(res.status).toBe(422);
    expect(await countRevisions(db)).toBe(0);
  });

  it("422s on invalid content", async () => {
    await seedPublished();
    const res = await post(
      PATH,
      await publicationHeaders("live-ext", await authHeaders("mod-1")),
      correctBody({ readme: "" })
    );
    expect(res.status).toBe(422);
  });

  it("corrects live content and records an published moderator revision", async () => {
    await seedPublished();
    const before = await getExtension(db, "live-ext");
    expect(before?.published_at).not.toBeNull();

    const res = await post(
      PATH,
      await publicationHeaders("live-ext", await authHeaders("mod-1")),
      correctBody({ name: "Fixed Extension", readme: "# Fixed" })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: {
        id: string;
        identifier: string;
        revision_id: string;
        status: string;
      };
    };
    expect(body.result).toMatchObject({
      id: expect.stringMatching(UUID_V7),
      identifier: "live-ext",
      status: "published"
    });
    expect(typeof body.result.revision_id).toBe("string");
    // No notification envelope on this route (api#251: history only).
    expect("notified" in body.result).toBe(false);

    const after = await getExtension(db, "live-ext");
    expect(after?.name).toBe("Fixed Extension");
    expect(after?.readme).toBe("# Fixed");
    expect(after?.published_at).toBe(before?.published_at);
    expect(after?.published_revision_id).toBe(body.result.revision_id);

    const revision = await getRevision(db, body.result.revision_id);
    expect(revision).toMatchObject({
      extension_id: expect.stringMatching(UUID_V7),
      status: "published",
      submitted_by: "mod-1",
      reviewer_id: "mod-1",
      review_note: "Fix truncated readme"
    });
    expect(JSON.parse(revision!.content)).toMatchObject({
      name: "Fixed Extension",
      readme: "# Fixed"
    });

    // Ownership is untouched: developer, owner, and epoch survive.
    expect(await getDeveloper(db, "new-developer")).toMatchObject({
      id: expect.stringMatching(UUID_V7),
      identifier: "new-developer",
      owner_user_id: "user-1",
      ownership_epoch: 1
    });
    expect(
      (await listRevisions(db)).filter((r) => r.status === "pending")
    ).toHaveLength(0);
  });

  it("corrects only the README of a legacy listing and preserves its published fields", async () => {
    await seedPublished();
    const releases = JSON.stringify(sampleContent().releases);
    const icon = "https://example.com/legacy.svg";
    await db
      .prepare(
        "UPDATE extensions SET releases = ?, icon_url = ? WHERE identifier = 'live-ext'"
      )
      .bind(releases, icon)
      .run();
    const before = (await getExtension(db, "live-ext"))!;
    const headers = await publicationHeaders(
      "live-ext",
      await authHeaders("mod-1")
    );
    const correction = {
      readme: "# Corrected",
      correction_note: "Close the code fence"
    };
    const invalid = await post(PATH, headers, {
      ...correction,
      description: "Other edit"
    });
    expect(invalid.status).toBe(422);
    expect(await countRevisions(db)).toBe(0);

    const response = await post(PATH, headers, correction);
    expect(response.status).toBe(200);
    const after = (await getExtension(db, "live-ext"))!;
    expect(after).toEqual({
      ...before,
      readme: correction.readme,
      published_revision_id: expect.any(String),
      published_bytes: expect.any(Number),
      updated_at: expect.any(String)
    });
    const revision = (await getRevision(db, after.published_revision_id!))!;
    expect(revision).toMatchObject({
      publication_method: "moderator_correction",
      review_note: correction.correction_note
    });
    expect(JSON.parse(revision.content)).toMatchObject({
      readme: correction.readme,
      icon_url: icon,
      releases: sampleContent().releases
    });

    const stale = await post(PATH, headers, {
      ...correction,
      readme: "# Stale"
    });
    expect(stale.status).toBe(412);
    expect((await getExtension(db, "live-ext"))?.readme).toBe(
      correction.readme
    );
    expect(await countRevisions(db)).toBe(1);
  });

  it("rejects a README-only correction on a listing with a managed release", async () => {
    await seedPublished();
    await db
      .prepare(
        "UPDATE extensions SET releases = ? WHERE identifier = 'live-ext'"
      )
      .bind(
        JSON.stringify([
          { ...sampleContent().releases[0], artifact_id: crypto.randomUUID() }
        ])
      )
      .run();
    const response = await post(
      PATH,
      await publicationHeaders("live-ext", await authHeaders("mod-1")),
      { readme: "# Corrected", correction_note: "Close the code fence" }
    );
    expect(response.status).toBe(409);
    expect((await getExtension(db, "live-ext"))?.readme).toBe("old readme");
    expect(await countRevisions(db)).toBe(0);
  });

  it("matches identifiers case-insensitively and returns the canonical identifier", async () => {
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    await seedDeveloper("new-developer", "user-1");
    await insertExtension(db, {
      identifier: "LIVE-ext",
      developer_identifier: "new-developer"
    });
    const res = await post(
      "/extensions/v2/extensions/live-EXT/moderator-correct",
      await publicationHeaders("live-EXT", await authHeaders("mod-1")),
      correctBody()
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      result: {
        id: expect.stringMatching(UUID_V7),
        identifier: "LIVE-ext",
        status: "published"
      }
    });
  });

  it("creates through the full owner flow then corrects, preserving history", async () => {
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    await seedDeveloper("new-developer", "user-1");
    const created = await post(
      "/extensions/v2/extensions",
      await authHeaders("user-1"),
      sampleCreate({ extensionId: "history-ext" })
    );
    expect(created.status).toBe(201);
    const { result: pending } = (await created.json()) as {
      result: { id: string; identifier: string; revision_id: string };
    };
    expect(
      (
        await post(
          `/extensions/v2/extensions/${pending.identifier}/revisions/${pending.revision_id}/approve?notify=false`,
          await authHeaders("mod-1"),
          {}
        )
      ).status
    ).toBe(200);

    const res = await post(
      "/extensions/v2/extensions/history-ext/moderator-correct",
      await publicationHeaders("history-ext", await authHeaders("mod-1")),
      { ...sampleContent(), readme: "# Corrected", correction_note: "typo" }
    );
    expect(res.status).toBe(200);

    // The owner's approval and the moderator's correction are both in
    // history as published revisions.
    const revisions = await listRevisions(db);
    expect(
      revisions
        .filter((r) => r.extension_id === pending.id)
        .map((r) => r.status)
        .sort()
    ).toEqual(["published", "published"]);
  });
});
