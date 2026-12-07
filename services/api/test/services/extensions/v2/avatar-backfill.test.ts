import { describe, it, expect, vi } from "vitest";
import { env } from "cloudflare:workers";
import {
  setupExtensionsV2Tests,
  db,
  authHeaders,
  post,
  put,
  sampleDeveloper
} from "./harness";
import { insertUser, insertDeveloper } from "./db-fixtures";
import { getExtensionsDb } from "../../../../src/lib/db";
import { DeveloperProfilesDatabase } from "../../../../src/services/extensions/v2/db/developer-profiles";
import { setDeveloperAvatarUrl } from "../../../../src/services/extensions/v2/avatars/backfill";

// Hoisted so no suite can make a real network call.
vi.mock("../../../../src/lib/github-app", async () =>
  (await import("../../../mocks/octokit")).githubClientMock()
);
vi.mock("@octokit/request", async () =>
  (await import("../../../mocks/octokit")).octokitRequestMock()
);

setupExtensionsV2Tests();

const png = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNQTvnfAAAEOwIHOVGdNAAAAABJRU5ErkJggg=="
  ),
  (c) => c.charCodeAt(0)
);

const GITHUB_AVATAR = "https://avatars.githubusercontent.com/u/9754650?v=4";
const CUSTOM_AVATAR = "https://talkieon.com/icon-512.png";
const FROZEN_AVATAR =
  "https://extensions-assets.fossbilling.net/developers/019a0000-0000-7000-8000-000000000001/avatars/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08.png";

// Fake S3 for asset puts + canned avatar bytes for source fetches. Mirrors
// packages.test.ts's mockB2, extended so untrusted avatar hosts resolve.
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
    return new Response(png, {
      status: 200,
      headers: { "content-type": "image/png" }
    });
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

describe("POST /moderation/avatars/backfill", () => {
  it("requires moderator access", async () => {
    mockAvatarFetch();
    const headers = await authHeaders("plain-user");
    const response = await post(
      "/extensions/v2/moderation/avatars/backfill",
      headers,
      {
        dry_run: true
      }
    );
    expect(response.status).toBe(403);
  });

  it("dry-runs without writing: migrates customs, skips trusted and frozen", async () => {
    mockAvatarFetch();
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    const headers = await authHeaders("mod-1");
    await insertDeveloper(db, {
      identifier: "trusted-dev",
      type: "user",
      name: "Trusted",
      avatar_url: GITHUB_AVATAR
    });
    await insertDeveloper(db, {
      identifier: "custom-dev",
      type: "user",
      name: "Custom",
      avatar_url: CUSTOM_AVATAR
    });
    await insertDeveloper(db, {
      identifier: "frozen-dev",
      type: "user",
      name: "Frozen",
      avatar_url: FROZEN_AVATAR
    });

    const response = await post(
      "/extensions/v2/moderation/avatars/backfill",
      headers,
      { dry_run: true }
    );
    expect(response.status).toBe(200);
    const { result } = (await response.json()) as {
      result: {
        processed: number;
        migrated: number;
        cleared: number;
        skipped: number;
        failed: number;
        next_cursor: string | null;
      };
    };
    expect(result.processed).toBe(3);
    expect(result.migrated).toBe(1);
    expect(result.cleared).toBe(0);
    expect(result.skipped).toBe(2);
    expect(result.failed).toBe(0);
    expect(result.next_cursor).toBeNull();
    // Dry run reports the would-be URL but stores nothing.
    expect(await avatarUrl("custom-dev")).toBe(CUSTOM_AVATAR);
  });

  it("freezes customs live and skips them on re-run", async () => {
    mockAvatarFetch();
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    const headers = await authHeaders("mod-1");
    await insertDeveloper(db, {
      identifier: "custom-dev",
      type: "user",
      name: "Custom",
      avatar_url: CUSTOM_AVATAR
    });

    const live = await post(
      "/extensions/v2/moderation/avatars/backfill",
      headers,
      { dry_run: false }
    );
    expect(live.status).toBe(200);
    const liveResult = ((await live.json()) as { result: { migrated: number } })
      .result;
    expect(liveResult.migrated).toBe(1);
    const stored = await avatarUrl("custom-dev");
    expect(stored).toMatch(
      /^https:\/\/extensions-assets\.fossbilling\.net\/developers\/[0-9a-f-]+\/avatars\/[0-9a-f]{64}\.png$/
    );

    const rerun = await post(
      "/extensions/v2/moderation/avatars/backfill",
      headers,
      { dry_run: false }
    );
    const rerunResult = (await rerun.json()) as {
      result: { processed: number; migrated: number; skipped: number };
    };
    expect(rerunResult.result.migrated).toBe(0);
    expect(rerunResult.result.skipped).toBe(rerunResult.result.processed);
  });

  it("pages with limit+1 so next_cursor is null on the last page", async () => {
    mockAvatarFetch();
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    const headers = await authHeaders("mod-1");
    for (const identifier of ["page-a", "page-b", "page-c"]) {
      await insertDeveloper(db, {
        identifier,
        type: "user",
        name: identifier,
        avatar_url: CUSTOM_AVATAR
      });
    }
    const first = await post(
      "/extensions/v2/moderation/avatars/backfill",
      headers,
      { dry_run: true, limit: 2 }
    );
    const firstResult = (await first.json()) as {
      result: { processed: number; next_cursor: string | null };
    };
    expect(firstResult.result.processed).toBe(2);
    expect(firstResult.result.next_cursor).not.toBeNull();
    const second = await post(
      "/extensions/v2/moderation/avatars/backfill",
      headers,
      { dry_run: true, limit: 2, cursor: firstResult.result.next_cursor }
    );
    const secondResult = (await second.json()) as {
      result: { processed: number; next_cursor: string | null };
    };
    expect(secondResult.result.processed).toBe(1);
    expect(secondResult.result.next_cursor).toBeNull();
  });

  it("setDeveloperAvatarUrl: stale expected value is a no-op, revoked actor is denied", async () => {
    const extDb = getExtensionsDb(db);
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
    // Wrong expected value: someone else saved first.
    expect(
      await setDeveloperAvatarUrl(extDb, {
        developerId,
        avatarUrl: FROZEN_AVATAR,
        expectedCurrent: "https://other.example/avatar.png",
        actorUserId: "mod-1",
        requireModerator: true
      })
    ).toBe("stale");
    expect(await avatarUrl("cas-dev")).toBe(CUSTOM_AVATAR);
    // Deactivated actor: denied even with a matching expected value.
    await insertUser(db, { id: "ghost" });
    await db
      .prepare("UPDATE users SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?")
      .bind("ghost")
      .run();
    expect(
      await setDeveloperAvatarUrl(extDb, {
        developerId,
        avatarUrl: FROZEN_AVATAR,
        expectedCurrent: CUSTOM_AVATAR,
        actorUserId: "ghost",
        requireModerator: true
      })
    ).toBe("denied");
    expect(await avatarUrl("cas-dev")).toBe(CUSTOM_AVATAR);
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
