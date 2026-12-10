import { describe, it, expect, vi } from "vitest";
import { env } from "cloudflare:workers";
import { revalidateExtensions } from "../../../../src/services/extensions/v2/revalidate";
vi.mock("../../../../src/services/extensions/v2/revalidate", () => ({
  revalidateExtensions: vi.fn()
}));
import {
  publicationHeaders,
  setupExtensionsV2Tests,
  db,
  authHeaders,
  get,
  post,
  put,
  sampleContent,
  sampleCreate,
  seedOwnedExtension,
  seedDeveloper
} from "./harness";
import {
  insertRevision,
  getExtension,
  getRevision,
  listRevisions,
  insertUser
} from "./db-fixtures";
import { wrapD1WithHook } from "./db-interceptor";
vi.mock("../../../../src/lib/github-app", async () =>
  (await import("../../../mocks/octokit")).githubClientMock()
);
vi.mock("@octokit/request", async () =>
  (await import("../../../mocks/octokit")).octokitRequestMock()
);
setupExtensionsV2Tests();
const path = "/extensions/v2/extensions/existing-ext";
describe("self-service publishing and atomic publication preconditions", () => {
  it("keeps first publication pending and records later publications without a moderator review", async () => {
    await seedDeveloper("dev", "owner");
    await insertUser(db, { id: "mod", is_moderator: 1 });
    const owner = await authHeaders("owner");
    const first = await post(
      "/extensions/v2/extensions",
      owner,
      sampleCreate()
    );
    expect(first.status).toBe(201);
    const { result } = (await first.json()) as {
      result: { revision_id: string };
    };
    expect((await get("/extensions/v2/extensions/new-ext", {})).status).toBe(
      404
    );
    expect(
      (
        await post(
          `/extensions/v2/extensions/new-ext/revisions/${result.revision_id}/approve?notify=false`,
          await authHeaders("mod"),
          {}
        )
      ).status
    ).toBe(200);
    const before = await getExtension(db, "new-ext");
    const response = await put(
      "/extensions/v2/extensions/new-ext",
      await publicationHeaders("new-ext", owner),
      sampleContent({ name: "Updated" })
    );
    expect(response.status).toBe(200);
    const second = (await response.json()) as {
      result: { revision_id: string };
    };
    expect(await getRevision(db, second.result.revision_id)).toMatchObject({
      status: "published",
      reviewer_id: null,
      reviewed_at: null,
      publication_method: "owner_update",
      published_at: expect.any(String)
    });
    expect(await getExtension(db, "new-ext")).toMatchObject({
      name: "Updated",
      published_at: before!.published_at,
      published_revision_id: second.result.revision_id
    });
  });
  it("rejects a stale publication snapshot instead of losing another release", async () => {
    await seedOwnedExtension();
    const owner = { ...(await authHeaders("owner-1")), "If-Match": '"none"' };
    const base = sampleContent();
    const payload = (version: string) => ({
      ...base,
      version,
      releases: [...base.releases, { ...base.releases[0], tag: version }]
    });
    const first = await put(path, owner, payload("1.1.0"));
    expect(first.status).toBe(200);
    const second = await put(path, owner, payload("1.2.0"));
    expect(second.status).toBe(412);
    await expect(second.json()).resolves.toMatchObject({
      error: { code: "PRECONDITION_FAILED" }
    });
    expect(
      JSON.parse((await getExtension(db, "existing-ext"))!.releases!)
    ).toHaveLength(2);
    expect(await listRevisions(db)).toHaveLength(1);
    const fresh = await get(path, await authHeaders("owner-1"));
    expect(fresh.headers.get("ETag")).not.toBe('"none"');
    expect(
      (
        await put(
          path,
          { ...owner, "If-Match": fresh.headers.get("ETag")! },
          sampleContent()
        )
      ).status
    ).toBe(200);
  });
  it("requires a strong token and rejects missing or malformed preconditions without a write", async () => {
    await seedOwnedExtension();
    const owner = await authHeaders("owner-1");
    expect((await put(path, owner, sampleContent())).status).toBe(428);
    expect(
      (await put(path + "/revisions/proposal", owner, sampleContent())).status
    ).toBe(428);
    for (const value of ["*", "none", 'W/"none"', '"none", "another"'])
      expect(
        (await put(path, { ...owner, "If-Match": value }, sampleContent()))
          .status
      ).toBe(422);
    expect(await listRevisions(db)).toHaveLength(0);
  });
  it("claims the pending revision and published snapshot together", async () => {
    await seedOwnedExtension();
    const first = await put(
      path,
      await publicationHeaders("existing-ext", await authHeaders("owner-1")),
      sampleContent()
    );
    expect(first.status).toBe(200);
    await insertRevision(db, {
      id: "proposal",
      extension_identifier: "existing-ext",
      developer_identifier: "owner-developer",
      submitted_by: "owner-1",
      content: JSON.stringify(sampleContent())
    });
    expect(
      (
        await put(
          path + "/revisions/proposal",
          { ...(await authHeaders("owner-1")), "If-Match": '"none"' },
          sampleContent()
        )
      ).status
    ).toBe(412);
    expect((await getRevision(db, "proposal"))!.status).toBe("pending");
    expect(
      (
        await put(
          path + "/revisions/proposal",
          await publicationHeaders(
            "existing-ext",
            await authHeaders("owner-1")
          ),
          sampleContent()
        )
      ).status
    ).toBe(200);
    expect(await getRevision(db, "proposal")).toBeNull();
  });
  it("updates delisted content without restoring public visibility", async () => {
    await seedOwnedExtension();
    await db
      .prepare(
        "UPDATE extensions SET delisted_at='2026-01-01', delist_reason='Investigation'"
      )
      .run();
    expect(
      (
        await put(
          path,
          await publicationHeaders(
            "existing-ext",
            await authHeaders("owner-1")
          ),
          sampleContent({ name: "Fixed" })
        )
      ).status
    ).toBe(200);
    expect(await getExtension(db, "existing-ext")).toMatchObject({
      name: "Fixed",
      delisted_at: "2026-01-01"
    });
    expect((await get(path, {})).status).toBe(404);
  });
  it("also protects full moderator corrections from stale publication snapshots", async () => {
    await seedOwnedExtension();
    await insertUser(db, { id: "mod", is_moderator: 1 });
    const moderator = await authHeaders("mod");
    const correction = path + "/moderator-correct";
    const content = { ...sampleContent(), correction_note: "Fix description" };
    expect((await post(correction, moderator, content)).status).toBe(428);
    expect(
      (await post(correction, { ...moderator, "If-Match": "*" }, content))
        .status
    ).toBe(422);
    expect(
      (
        await put(
          path,
          await publicationHeaders(
            "existing-ext",
            await authHeaders("owner-1")
          ),
          sampleContent({ name: "Concurrent release" })
        )
      ).status
    ).toBe(200);
    expect(
      (await post(correction, { ...moderator, "If-Match": '"none"' }, content))
        .status
    ).toBe(412);
    expect(await listRevisions(db)).toHaveLength(1);
    expect((await getExtension(db, "existing-ext"))!.name).toBe(
      "Concurrent release"
    );
    expect(
      (
        await post(
          correction,
          await publicationHeaders("existing-ext", moderator),
          content
        )
      ).status
    ).toBe(200);
    expect(
      (await listRevisions(db)).find(
        (r) => r.publication_method === "moderator_correction"
      )
    ).toMatchObject({ status: "published", reviewer_id: "mod" });
  });
  it("purges public content only when an owner write publishes", async () => {
    await seedDeveloper("dev", "owner");
    const headers = await authHeaders("owner");
    expect(
      (await post("/extensions/v2/extensions", headers, sampleCreate())).status
    ).toBe(201);
    expect(revalidateExtensions).not.toHaveBeenCalled();
    await seedOwnedExtension();
    const owner = await authHeaders("owner-1");
    expect(
      (
        await put(
          path,
          await publicationHeaders("existing-ext", owner),
          sampleContent()
        )
      ).status
    ).toBe(200);
    expect(revalidateExtensions).toHaveBeenCalledTimes(1);
    await insertRevision(db, {
      id: "proposal",
      extension_identifier: "existing-ext",
      developer_identifier: "owner-developer",
      submitted_by: "owner-1",
      content: JSON.stringify(sampleContent())
    });
    expect(
      (
        await put(
          path + "/revisions/proposal",
          await publicationHeaders("existing-ext", owner),
          sampleContent()
        )
      ).status
    ).toBe(200);
    expect(revalidateExtensions).toHaveBeenCalledTimes(2);
    expect(
      (await put(path, { ...owner, "If-Match": '"none"' }, sampleContent()))
        .status
    ).toBe(412);
    expect(revalidateExtensions).toHaveBeenCalledTimes(2);
  });
  it("rolls back the replacement, charges, and publication together", async () => {
    await seedOwnedExtension();
    await insertRevision(db, {
      id: "proposal",
      extension_identifier: "existing-ext",
      developer_identifier: "owner-developer",
      submitted_by: "owner-1",
      content: JSON.stringify(sampleContent())
    });
    const before = await getExtension(db, "existing-ext");
    const usage = await db
      .prepare("SELECT * FROM extension_resource_usage ORDER BY scope,subject")
      .all();
    const events = await db
      .prepare("SELECT * FROM extension_write_events ORDER BY id")
      .all();
    env.DB_EXTENSIONS = wrapD1WithHook(db, (sql) =>
      sql.startsWith("UPDATE extensions")
        ? db.prepare("SELECT json('invalid')")
        : undefined
    );
    expect(
      (
        await put(
          path + "/revisions/proposal",
          await publicationHeaders(
            "existing-ext",
            await authHeaders("owner-1")
          ),
          sampleContent()
        )
      ).status
    ).toBe(503);
    expect(await getExtension(db, "existing-ext")).toEqual(before);
    expect((await getRevision(db, "proposal"))!.status).toBe("pending");
    expect(
      (
        await db
          .prepare(
            "SELECT * FROM extension_resource_usage ORDER BY scope,subject"
          )
          .all()
      ).results
    ).toEqual(usage.results);
    expect(
      (
        await db
          .prepare("SELECT * FROM extension_write_events ORDER BY id")
          .all()
      ).results
    ).toEqual(events.results);
  });
});
