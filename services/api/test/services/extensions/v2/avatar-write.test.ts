import { describe, it, expect, vi } from "vitest";
import { env } from "cloudflare:workers";
import {
  setupExtensionsV2Tests,
  db,
  authHeaders,
  put,
  sampleDeveloper
} from "./harness";
import { insertUser, insertDeveloper } from "./db-fixtures";
import { getExtensionsDb } from "../../../../src/lib/db";
import { DeveloperProfilesDatabase } from "../../../../src/services/extensions/v2/db/developer-profiles";

// Hoisted so no suite can make a real network call.
vi.mock("../../../../src/lib/github-app", async () =>
  (await import("../../../mocks/octokit")).githubClientMock()
);
vi.mock("@octokit/request", async () =>
  (await import("../../../mocks/octokit")).octokitRequestMock()
);

setupExtensionsV2Tests();

const CUSTOM_AVATAR = "https://talkieon.com/icon-512.png";
const FROZEN_AVATAR =
  "https://extensions-assets.fossbilling.net/developers/019a0000-0000-7000-8000-000000000001/avatars/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08.png";

// Canned avatar bytes for source fetches. The freeze path is never expected
// to write here (budget gate / CAS), so S3 answers 200 to PUTs blindly.
function mockAvatarFetch() {
  Object.assign(env, {
    ENVIRONMENT: "local",
    EXTENSION_PACKAGES_MODE: "local",
    EXTENSION_PACKAGES_BASE_URL: "http://localhost:8789/extensions/v2",
    EXTENSION_PACKAGES_S3_ENDPOINT: "https://s3.test-region.backblazeb2.com",
    EXTENSION_PACKAGES_S3_BUCKET: "test-packages",
    EXTENSION_PACKAGES_S3_ACCESS_KEY_ID: "test-key",
    EXTENSION_PACKAGES_S3_SECRET_ACCESS_KEY: "test-secret",
    EXTENSION_ASSETS_S3_ENDPOINT: "https://s3.test-region.backblazeb2.com",
    EXTENSION_ASSETS_S3_BUCKET: "test-assets",
    EXTENSION_ASSETS_S3_ACCESS_KEY_ID: "test-key",
    EXTENSION_ASSETS_S3_SECRET_ACCESS_KEY: "test-secret",
    EXTENSION_ASSETS_PUBLIC_URL: "https://extensions-assets.fossbilling.net"
  });
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const request =
      typeof input === "string" ? new Request(input, init) : (input as Request);
    const url = new URL(request.url);
    if (url.hostname === "s3.test-region.backblazeb2.com") {
      if (request.method !== "PUT") return new Response(null, { status: 405 });
      return new Response(null, { status: 200 });
    }
    return new Response(
      Uint8Array.from(
        atob(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNQTvnfAAAEOwIHOVGdNAAAAABJRU5ErkJggg=="
        ),
        (c) => c.charCodeAt(0)
      ),
      { status: 200, headers: { "content-type": "image/png" } }
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock };
}

async function avatarUrl(identifier: string): Promise<string | null> {
  const row = await db
    .prepare(
      "SELECT avatar_url AS avatarUrl FROM developers WHERE identifier = ?"
    )
    .bind(identifier)
    .first<{ avatarUrl: string | null }>();
  return row?.avatarUrl ?? null;
}

describe("developer avatar writes", () => {
  it("setAvatarUrl writes on a match, no-ops on stale, denies revoked actors", async () => {
    const database = new DeveloperProfilesDatabase(getExtensionsDb(db));
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    await insertDeveloper(db, {
      identifier: "cas-dev",
      type: "user",
      name: "Cas",
      avatar_url: CUSTOM_AVATAR
    });
    const row = await db
      .prepare("SELECT id FROM developers WHERE identifier = ?")
      .bind("cas-dev")
      .first<{ id: string }>();
    const developerId = row!.id;
    // Matching expected value: written.
    expect(
      await database.setAvatarUrl({
        developerId,
        avatarUrl: FROZEN_AVATAR,
        expectedCurrent: CUSTOM_AVATAR,
        actorUserId: "mod-1",
        requireModerator: true
      })
    ).toBe("written");
    expect(await avatarUrl("cas-dev")).toBe(FROZEN_AVATAR);
    // Wrong expected value: someone else saved first.
    expect(
      await database.setAvatarUrl({
        developerId,
        avatarUrl: CUSTOM_AVATAR,
        expectedCurrent: CUSTOM_AVATAR,
        actorUserId: "mod-1",
        requireModerator: true
      })
    ).toBe("stale");
    expect(await avatarUrl("cas-dev")).toBe(FROZEN_AVATAR);
    // Deactivated actor: denied even with a matching expected value.
    await insertUser(db, { id: "ghost" });
    await db
      .prepare("UPDATE users SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?")
      .bind("ghost")
      .run();
    expect(
      await database.setAvatarUrl({
        developerId,
        avatarUrl: CUSTOM_AVATAR,
        expectedCurrent: FROZEN_AVATAR,
        actorUserId: "ghost",
        requireModerator: true
      })
    ).toBe("denied");
    expect(await avatarUrl("cas-dev")).toBe(FROZEN_AVATAR);
    // Demoted moderator (active, no longer moderator): denied even with a
    // matching expected value.
    await insertUser(db, { id: "plain" });
    expect(
      await database.setAvatarUrl({
        developerId,
        avatarUrl: CUSTOM_AVATAR,
        expectedCurrent: FROZEN_AVATAR,
        actorUserId: "plain",
        requireModerator: true
      })
    ).toBe("denied");
    expect(await avatarUrl("cas-dev")).toBe(FROZEN_AVATAR);
  });

  it("setAvatarUrl owner scope pins the write to the current owner", async () => {
    const database = new DeveloperProfilesDatabase(getExtensionsDb(db));
    await insertUser(db, { id: "owner-1" });
    await insertUser(db, { id: "owner-2" });
    await insertDeveloper(db, {
      identifier: "owned-dev",
      type: "user",
      name: "Owned",
      avatar_url: CUSTOM_AVATAR,
      owner_user_id: "owner-1"
    });
    const row = await db
      .prepare("SELECT id FROM developers WHERE identifier = ?")
      .bind("owned-dev")
      .first<{ id: string }>();
    const developerId = row!.id;
    // Matching owner and epoch: written.
    expect(
      await database.setAvatarUrl({
        developerId,
        avatarUrl: FROZEN_AVATAR,
        expectedCurrent: CUSTOM_AVATAR,
        actorUserId: "owner-1",
        owner: { ownerUserId: "owner-1", ownershipEpoch: 1 }
      })
    ).toBe("written");
    expect(await avatarUrl("owned-dev")).toBe(FROZEN_AVATAR);
    // Transferred away (or claimed): a concurrent write with the stale
    // owner/epoch is a no-op, not a mutation of someone else's profile.
    expect(
      await database.setAvatarUrl({
        developerId,
        avatarUrl: CUSTOM_AVATAR,
        expectedCurrent: FROZEN_AVATAR,
        actorUserId: "owner-1",
        owner: { ownerUserId: "owner-2", ownershipEpoch: 1 }
      })
    ).toBe("stale");
    expect(
      await database.setAvatarUrl({
        developerId,
        avatarUrl: CUSTOM_AVATAR,
        expectedCurrent: FROZEN_AVATAR,
        actorUserId: "owner-1",
        owner: { ownerUserId: "owner-1", ownershipEpoch: 2 }
      })
    ).toBe("stale");
    expect(await avatarUrl("owned-dev")).toBe(FROZEN_AVATAR);
  });

  it("writeBudgetAvailable mirrors the upsert guards", async () => {
    const database = new DeveloperProfilesDatabase(getExtensionsDb(db));
    await insertUser(db, { id: "spender" });
    expect(await database.writeBudgetAvailable("spender")).toBe(true);
    // Exhaust the daily write allowance: upsertOwn would 429 from here.
    for (let i = 0; i < 20; i++) {
      await db
        .prepare(
          "INSERT INTO developer_history (id, developer_id, type, name, url, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)"
        )
        .bind(
          `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
          "00000000-0000-4000-8000-000000000000",
          "user",
          "Spender",
          null,
          "spender"
        )
        .run();
    }
    expect(await database.writeBudgetAvailable("spender")).toBe(false);
    // Deactivated accounts fail even with budget left.
    await insertUser(db, { id: "gone" });
    await db
      .prepare("UPDATE users SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?")
      .bind("gone")
      .run();
    expect(await database.writeBudgetAvailable("gone")).toBe(false);
  });

  it("over-budget updates never pay for a pre-freeze fetch", async () => {
    const { fetchMock } = mockAvatarFetch();
    const headers = await authHeaders("throttled-owner");
    // Creation succeeds (no avatar, no freeze), then the budget is spent.
    expect(
      (
        await put(
          "/extensions/v2/developers/me",
          headers,
          sampleDeveloper({ id: "throttled-dev" })
        )
      ).status
    ).toBe(200);
    const profile = await db
      .prepare("SELECT id FROM developers WHERE identifier = ?")
      .bind("throttled-dev")
      .first<{ id: string }>();
    for (let i = 0; i < 20; i++) {
      await db
        .prepare(
          "INSERT INTO developer_history (id, developer_id, type, name, url, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)"
        )
        .bind(
          `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
          profile!.id,
          "user",
          "Throttled",
          null,
          "throttled-owner"
        )
        .run();
    }
    fetchMock.mockClear();
    const rejected = await put("/extensions/v2/developers/me", headers, {
      ...sampleDeveloper({ id: "throttled-dev" }),
      avatar_url: CUSTOM_AVATAR
    });
    expect(rejected.status).toBe(429);
    // Gated pre-freeze: the external host was never fetched (exact
    // hostname match, not a substring, per CodeQL sanitization rules).
    expect(
      fetchMock.mock.calls.some(([input]) => {
        try {
          return (
            new URL(typeof input === "string" ? input : (input as Request).url)
              .hostname === "talkieon.com"
          );
        } catch {
          return false;
        }
      })
    ).toBe(false);
    expect(await avatarUrl("throttled-dev")).toBeNull();
  });
});
