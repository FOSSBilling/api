import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:workers";
import { wrapD1WithHook } from "./db-interceptor";
import {
  publicationHeaders,
  setupExtensionsV2Tests,
  authHeaders,
  post,
  put,
  get,
  del,
  sampleCreate,
  sampleContent,
  seedDeveloper,
  seedUnownedDeveloper,
  db
} from "./harness";
import {
  insertUser,
  getDeveloper,
  insertExtension,
  bumpDeveloperOwnership
} from "./db-fixtures";
import {
  signAccessToken,
  activateM2mJwks,
  deactivateM2mJwks
} from "../../../lib/auth/m2m-helper";

// Hoisted so no v2 suite can make a real GitHub call (see moderation.test.ts).
vi.mock("../../../../src/lib/github-app", async () =>
  (await import("../../../mocks/octokit")).githubClientMock()
);

vi.mock("@octokit/request", async () =>
  (await import("../../../mocks/octokit")).octokitRequestMock()
);

const CLIENT = "modules-publisher";
const DEVELOPER = "foss-developer";
const OWNER = "owner-1";
const MODERATOR = "mod-1";

async function m2mHeaders(
  scopes: string[],
  overrides?: { clientId?: string; aud?: string; typ?: string }
): Promise<Record<string, string>> {
  const token = await signAccessToken({
    clientId: overrides?.clientId ?? CLIENT,
    scopes,
    aud: overrides?.aud,
    typ: overrides?.typ
  });
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json"
  };
}

async function registerPublisher(canPublish = true): Promise<Response> {
  return put(
    `/extensions/v2/m2m/clients/${CLIENT}`,
    await authHeaders(MODERATOR),
    {
      developer_id: (await getDeveloper(db, DEVELOPER))!.id,
      can_publish: canPublish
    }
  );
}

async function revisionRow(id: string) {
  return db
    .prepare("SELECT * FROM extension_revisions WHERE id = ?")
    .bind(id)
    .first<Record<string, unknown>>();
}

setupExtensionsV2Tests();

describe("m2m publisher registration", () => {
  beforeEach(async () => {
    await activateM2mJwks();
  });
  afterEach(() => {
    deactivateM2mJwks();
  });

  it("requires a moderator", async () => {
    await insertUser(db, { id: OWNER });
    const res = await put(
      `/extensions/v2/m2m/clients/${CLIENT}`,
      await authHeaders(OWNER),
      {
        developer_id:
          (await getDeveloper(db, DEVELOPER))?.id ??
          "019a0000-0000-7000-8000-000000000001",
        can_publish: true
      }
    );
    expect(res.status).toBe(403);
  });

  it("registers a client and ensures its synthetic user", async () => {
    await insertUser(db, { id: MODERATOR, is_moderator: 1 });
    await seedDeveloper(DEVELOPER, OWNER);
    const res = await registerPublisher();
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: {
        client_id: string;
        developer_id: string;
        can_publish: boolean;
        revoked_at: string | null;
      };
    };
    expect(body.result).toMatchObject({
      client_id: CLIENT,
      developer_id: (await getDeveloper(db, DEVELOPER))!.id,
      can_publish: true,
      revoked_at: null
    });
    const synthetic = await db
      .prepare("SELECT id FROM users WHERE id = ?")
      .bind(`m2m:${CLIENT}`)
      .first();
    expect(synthetic).not.toBeNull();
  });

  it("rejects unknown and unclaimed developers", async () => {
    await insertUser(db, { id: MODERATOR, is_moderator: 1 });
    await seedUnownedDeveloper("unclaimed-dev");
    const missing = await put(
      `/extensions/v2/m2m/clients/${CLIENT}`,
      await authHeaders(MODERATOR),
      {
        developer_id: "019a0000-0000-7000-8000-000000000001",
        can_publish: true
      }
    );
    expect(missing.status).toBe(404);
    const unclaimed = await put(
      `/extensions/v2/m2m/clients/${CLIENT}`,
      await authHeaders(MODERATOR),
      {
        developer_id: (await getDeveloper(db, "unclaimed-dev"))!.id,
        can_publish: true
      }
    );
    expect(unclaimed.status).toBe(404);
  });

  it("lists mappings", async () => {
    await insertUser(db, { id: MODERATOR, is_moderator: 1 });
    await seedDeveloper(DEVELOPER, OWNER);
    await registerPublisher();
    const res = await get(
      "/extensions/v2/m2m/clients",
      await authHeaders(MODERATOR)
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: Array<{ client_id: string }>;
    };
    expect(body.result).toHaveLength(1);
    expect(body.result[0].client_id).toBe(CLIENT);
  });
});

describe("m2m publisher writes", () => {
  beforeEach(async () => {
    await activateM2mJwks();
    await insertUser(db, { id: MODERATOR, is_moderator: 1 });
    await seedDeveloper(DEVELOPER, OWNER);
  });
  afterEach(() => {
    deactivateM2mJwks();
  });

  it("creates an extension under the mapped developer", async () => {
    await registerPublisher();
    const res = await post(
      "/extensions/v2/extensions",
      await m2mHeaders(["extensions:push"]),
      sampleCreate({ extensionId: "published-ext" })
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      result: { revision_id: string };
    };
    const revision = await revisionRow(body.result.revision_id);
    expect(revision?.submitted_by).toBe(`m2m:${CLIENT}`);
    expect(revision?.developer_id).toBe(
      (await getDeveloper(db, DEVELOPER))!.id
    );
    const ext = await db
      .prepare("SELECT created_by FROM extensions WHERE identifier= ?")
      .bind("published-ext")
      .first<{ created_by: string }>();
    expect(ext?.created_by).toBe(OWNER);
  });

  it("proposes an edit to an extension of the mapped developer", async () => {
    await registerPublisher();
    await insertExtension(db, {
      identifier: "Existing-Ext",
      developer_identifier: DEVELOPER,
      name: "Existing",
      source: '{"type":"github","repo":"example/existing"}'
    });
    const res = await put(
      "/extensions/v2/extensions/existing-ext",
      await publicationHeaders(
        "existing-ext",
        await m2mHeaders(["extensions:push"])
      ),
      sampleContent({ name: "Edited" })
    );
    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      result: { revision_id: string; identifier: string };
    };
    expect(body.result.identifier).toBe("Existing-Ext");
    const revision = await revisionRow(body.result.revision_id);
    expect(revision?.submitted_by).toBe(`m2m:${CLIENT}`);
    const repeated = await put(
      "/extensions/v2/extensions/existing-ext",
      await publicationHeaders(
        "existing-ext",
        await m2mHeaders(["extensions:push"])
      ),
      sampleContent({ name: "Another Edit" })
    );
    expect(repeated.status).toBe(409);
    await expect(repeated.json()).resolves.toMatchObject({
      error: { message: "An edit to this extension is already awaiting review" }
    });
  });

  it("rejects writes for an unregistered client", async () => {
    await insertExtension(db, {
      identifier: "existing-ext",
      developer_identifier: DEVELOPER,
      name: "Existing",
      source: '{"type":"github","repo":"example/existing"}'
    });
    const res = await put(
      "/extensions/v2/extensions/existing-ext",
      await publicationHeaders(
        "existing-ext",
        await m2mHeaders(["extensions:push"])
      ),
      sampleContent({ name: "Edited" })
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as {
      error: { message: string; code: string };
    };
    expect(body.error.code).toBe("FORBIDDEN");
  });

  it("rejects writes without the required scope", async () => {
    await registerPublisher();
    const res = await post(
      "/extensions/v2/extensions",
      await m2mHeaders(["extensions:publish"]),
      sampleCreate({ extensionId: "no-push-scope" })
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as {
      error: { message: string };
    };
    expect(body.error.message).toContain("extensions:push");
  });

  it("rejects a revoked mapping without waiting out the token", async () => {
    await registerPublisher();
    await del(
      `/extensions/v2/m2m/clients/${CLIENT}`,
      await authHeaders(MODERATOR)
    );
    const res = await post(
      "/extensions/v2/extensions",
      await m2mHeaders(["extensions:push"]),
      sampleCreate({ extensionId: "revoked-client" })
    );
    expect(res.status).toBe(403);
  });

  it("rejects machine tokens on human-only routes", async () => {
    await registerPublisher();
    // Machine tokens are not a recognized user credential: role-aware reads
    // fall back to the anonymous projection, and mine requires a bearer.
    const mine = await get(
      "/extensions/v2/extensions?scope=mine",
      await m2mHeaders(["extensions:push"])
    );
    expect(mine.status).toBe(401);
    const profile = await get(
      "/extensions/v2/users/me",
      await m2mHeaders(["extensions:push"])
    );
    expect(profile.status).toBe(403);
    const queue = await get(
      "/extensions/v2/revisions",
      await m2mHeaders(["extensions:push"])
    );
    expect(queue.status).toBe(403);
  });

  it("answers 401 for a token bound to another audience", async () => {
    const res = await post(
      "/extensions/v2/extensions",
      await m2mHeaders(["extensions:push"], { aud: "https://other.example" }),
      sampleCreate({ extensionId: "wrong-aud" })
    );
    expect(res.status).toBe(401);
  });

  it("stops writing after an ownership transfer and recovers on re-registration", async () => {
    await registerPublisher();
    // The mapping holds the epoch from registration; the transfer bumps it.
    await bumpDeveloperOwnership(db, DEVELOPER, "new-owner-1");

    const stale = await post(
      "/extensions/v2/extensions",
      await m2mHeaders(["extensions:push"]),
      sampleCreate({ extensionId: "stale-after-transfer" })
    );
    expect(stale.status).toBe(403);
    const staleBody = (await stale.json()) as { error: { message: string } };
    expect(staleBody.error.message).toContain("stale");

    // Re-registering rebinds to the new epoch and un-revokes.
    const reregistered = await registerPublisher();
    expect(reregistered.status).toBe(200);
    const res = await post(
      "/extensions/v2/extensions",
      await m2mHeaders(["extensions:push"]),
      sampleCreate({ extensionId: "rebound-after-transfer" })
    );
    expect(res.status).toBe(201);
  });
});

describe("m2m self-service publication permissions", () => {
  beforeEach(async () => {
    await activateM2mJwks();
    await insertUser(db, { id: MODERATOR, is_moderator: 1 });
    await seedDeveloper(DEVELOPER, OWNER);
  });
  afterEach(deactivateM2mJwks);
  it("requires a moderator for initial approval even for a full publisher", async () => {
    await registerPublisher(true);
    const headers = await m2mHeaders(["extensions:push", "extensions:publish"]);
    const created = await post(
      "/extensions/v2/extensions",
      headers,
      sampleCreate({ extensionId: "first" })
    );
    expect(created.status).toBe(201);
    const { result } = (await created.json()) as {
      result: { revision_id: string; status: string };
    };
    expect(result.status).toBe("pending");
    const path = `/extensions/v2/extensions/first/revisions/${result.revision_id}/approve?notify=false`;
    expect((await post(path, headers, {})).status).toBe(403);
    expect((await post(path, await authHeaders(MODERATOR), {})).status).toBe(
      200
    );
    expect(await revisionRow(result.revision_id)).toMatchObject({
      status: "published",
      publication_method: "moderator_review",
      reviewer_id: MODERATOR
    });
  });
  it.each([
    {
      grant: true,
      scopes: ["extensions:push", "extensions:publish"],
      code: 200,
      status: "published"
    },
    {
      grant: false,
      scopes: ["extensions:push", "extensions:publish"],
      code: 202,
      status: "pending"
    },
    { grant: true, scopes: ["extensions:push"], code: 202, status: "pending" },
    { grant: false, scopes: ["extensions:push"], code: 202, status: "pending" }
  ])(
    "requires both publication grants: $grant / $scopes",
    async ({ grant, scopes, code, status }) => {
      await registerPublisher(grant);
      await insertExtension(db, {
        identifier: "live",
        developer_identifier: DEVELOPER,
        name: "Original"
      });
      const response = await put(
        "/extensions/v2/extensions/live",
        await publicationHeaders("live", await m2mHeaders(scopes)),
        sampleContent({ name: "Updated" })
      );
      expect(response.status).toBe(code);
      const { result } = (await response.json()) as {
        result: { revision_id: string; status: string };
      };
      expect(result.status).toBe(status);
      expect(await revisionRow(result.revision_id)).toMatchObject({
        status,
        reviewer_id: null,
        reviewed_at: null,
        publication_method: status === "published" ? "machine_publish" : null
      });
    }
  );
  it.each([
    "UPDATE m2m_publisher_clients SET revoked_at=CURRENT_TIMESTAMP",
    "UPDATE m2m_publisher_clients SET can_publish=0",
    "UPDATE developers SET ownership_epoch=ownership_epoch+1",
    "UPDATE users SET deleted_at=CURRENT_TIMESTAMP WHERE id='owner-1'"
  ])("checks machine authority again at publication: %s", async (mutation) => {
    await registerPublisher();
    await insertExtension(db, {
      identifier: "live",
      developer_identifier: DEVELOPER,
      name: "Original"
    });
    const headers = await m2mHeaders(["extensions:push", "extensions:publish"]);
    let changed = false;
    env.DB_EXTENSIONS = wrapD1WithHook(db, async (sql) => {
      if (!changed && sql.startsWith("INSERT INTO extension_revisions")) {
        changed = true;
        await db.prepare(mutation).run();
      }
    });
    const response = await put(
      "/extensions/v2/extensions/live",
      await publicationHeaders("live", headers),
      sampleContent({ name: "Should not publish" })
    );
    expect(changed).toBe(true);
    expect(response.status).toBe(403);
    expect(await db.prepare("SELECT name FROM extensions").first("name")).toBe(
      "Original"
    );
    expect(
      await db
        .prepare("SELECT count(*) FROM extension_revisions")
        .first("count(*)")
    ).toBe(0);
  });
  it("protects the machine history read if registration changes after authentication", async () => {
    await registerPublisher();
    await insertExtension(db, {
      identifier: "hidden",
      developer_identifier: DEVELOPER,
      delisted_at: "2026-01-01"
    });
    const headers = await m2mHeaders(["extensions:push"]);
    let changed = false;
    env.DB_EXTENSIONS = wrapD1WithHook(db, async (sql) => {
      if (!changed && sql.includes("JOIN users actor")) {
        changed = true;
        await db
          .prepare(
            "UPDATE m2m_publisher_clients SET revoked_at=CURRENT_TIMESTAMP"
          )
          .run();
      }
    });
    expect(
      (await get("/extensions/v2/extensions/hidden", headers)).status
    ).toBe(404);
    expect(changed).toBe(true);
  });
  it("reads delisted history privately, but only within its current developer binding", async () => {
    await registerPublisher();
    await insertExtension(db, {
      identifier: "hidden",
      developer_identifier: DEVELOPER,
      delisted_at: "2026-01-01"
    });
    const headers = await m2mHeaders(["extensions:push"]);
    const response = await get("/extensions/v2/extensions/hidden", headers);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    await expect(response.json()).resolves.toMatchObject({
      result: {
        published_revision_id: null,
        published: { releases: [] },
        delisted: { at: "2026-01-01" }
      }
    });
    expect((await get("/extensions/v2/extensions/hidden", {})).status).toBe(
      404
    );
    await seedDeveloper("other-dev", "other-owner");
    await insertExtension(db, {
      identifier: "other",
      developer_identifier: "other-dev"
    });
    const publicView = await get("/extensions/v2/extensions/other", headers);
    expect(publicView.status).toBe(200);
    expect(await publicView.json()).toEqual(
      await (await get("/extensions/v2/extensions/other", {})).json()
    );
    await db
      .prepare(
        "UPDATE extensions SET delisted_at=CURRENT_TIMESTAMP WHERE identifier='other'"
      )
      .run();
    expect((await get("/extensions/v2/extensions/other", headers)).status).toBe(
      404
    );
    expect(
      (
        await get(
          "/extensions/v2/extensions/hidden",
          await m2mHeaders(["extensions:publish"])
        )
      ).status
    ).toBe(403);
    await del(
      `/extensions/v2/m2m/clients/${CLIENT}`,
      await authHeaders(MODERATOR)
    );
    expect(
      (await get("/extensions/v2/extensions/hidden", headers)).status
    ).toBe(403);
  });
});

describe("m2m write pacing", () => {
  beforeEach(async () => {
    await activateM2mJwks();
  });
  afterEach(() => {
    deactivateM2mJwks();
  });

  it("paces machine clients under their client key", async () => {
    await insertUser(db, { id: MODERATOR, is_moderator: 1 });
    await seedDeveloper(DEVELOPER, OWNER);
    await registerPublisher();

    const keys: string[] = [];
    env.EXTENSION_WRITE_RATE_LIMITER = {
      limit: async ({ key }) => {
        keys.push(key);
        return { success: true };
      }
    };
    await post(
      "/extensions/v2/extensions",
      await m2mHeaders(["extensions:push"]),
      sampleCreate({ extensionId: "paced-ext" })
    );
    expect(keys).toContain(`client:${CLIENT}`);
  });
});
