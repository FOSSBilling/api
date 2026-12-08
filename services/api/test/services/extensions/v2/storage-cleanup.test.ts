import { describe, it, expect, vi, afterEach } from "vitest";
import { env } from "cloudflare:workers";
import {
  setupExtensionsV2Tests,
  db,
  authHeaders,
  put,
  del,
  post,
  sampleDeveloper
} from "./harness";
import { insertUser, insertDeveloper } from "./db-fixtures";
import { findAvatarOrphans } from "../../../../src/services/extensions/v2/avatars/sweep";

// Hoisted so no suite can make a real network call.
vi.mock("../../../../src/lib/github-app", async () =>
  (await import("../../../mocks/octokit")).githubClientMock()
);
vi.mock("@octokit/request", async () =>
  (await import("../../../mocks/octokit")).octokitRequestMock()
);

setupExtensionsV2Tests();

afterEach(() => {
  vi.unstubAllGlobals();
});

const FROZEN_AVATAR =
  "https://extensions-assets.fossbilling.net/developers/019a0000-0000-7000-8000-000000000001/avatars/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08.png";
const OLD_KEY =
  "developers/019a0000-0000-7000-8000-000000000001/avatars/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08.png";
const GITHUB = "https://avatars.githubusercontent.com/u/9754650";

// S3 answers for the assets bucket: HEAD reports a version (B2 needs it
// for a real delete), DELETE succeeds, ListObjectsV2 answers from a queue.
function mockAssetStorage(listPages: string[] = []) {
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
  const requests: Request[] = [];
  const deletes: string[] = [];
  const prefixes: (string | null)[] = [];
  let listCalls = 0;
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const request =
      typeof input === "string" ? new Request(input, init) : (input as Request);
    const url = new URL(request.url);
    if (url.hostname !== "s3.test-region.backblazeb2.com") {
      return new Response(null, { status: 404 });
    }
    requests.push(request);
    if (url.searchParams.get("list-type") === "2") {
      prefixes.push(url.searchParams.get("prefix"));
      // A request without a continuation token starts a fresh listing.
      if (!url.searchParams.get("continuation-token")) listCalls = 0;
      const xml =
        listPages[Math.min(listCalls++, Math.max(listPages.length - 1, 0))] ??
        emptyListing();
      return new Response(xml, {
        status: 200,
        headers: { "Content-Type": "application/xml" }
      });
    }
    if (request.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { "x-amz-version-id": "v1" }
      });
    }
    if (request.method === "DELETE") {
      deletes.push(url.pathname);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { requests, deletes, prefixes };
}

function emptyListing() {
  return `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated></ListBucketResult>`;
}

function listing(
  entries: { key: string; lastModified: string | null }[],
  truncated = false
) {
  const contents = entries
    .map(({ key, lastModified }) =>
      lastModified === null
        ? `<Contents><Key>${key}</Key></Contents>`
        : `<Contents><Key>${key}</Key><LastModified>${lastModified}</LastModified></Contents>`
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>${truncated}</IsTruncated>${truncated ? "<NextContinuationToken>tok</NextContinuationToken>" : ""}${contents}</ListBucketResult>`;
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

// Seeds a profile whose frozen avatar lives under its own id prefix — the
// only shape the write path stores (foreign CDN keys are re-frozen, never
// adopted), so freeze gates treat it as already-frozen.
async function seedOwnFrozenAvatar(
  identifier: string,
  owner: string
): Promise<string> {
  await insertDeveloper(db, {
    identifier,
    type: "user",
    name: identifier,
    owner_user_id: owner
  });
  const row = await db
    .prepare("SELECT id FROM developers WHERE identifier = ?")
    .bind(identifier)
    .first<{ id: string }>();
  const url = `https://extensions-assets.fossbilling.net/developers/${row!.id}/avatars/${"ab".repeat(32)}.png`;
  await db
    .prepare("UPDATE developers SET avatar_url = ? WHERE id = ?")
    .bind(url, row!.id)
    .run();
  return url;
}

describe("findAvatarOrphans", () => {
  const now = Date.parse("2026-06-01T00:00:00.000Z");
  const day = 86400_000;
  const stored = (key: string, lastModified: string | null) => ({
    key,
    lastModified
  });

  it("keeps referenced keys and fresh unreferenced keys", () => {
    expect(
      findAvatarOrphans(
        [
          stored(OLD_KEY, "2020-01-01T00:00:00.000Z"),
          stored(
            "developers/019a0000-0000-7000-8000-000000000001/avatars/new.png",
            "2020-01-01T00:00:00.000Z"
          ),
          stored(
            "developers/019a0000-0000-7000-8000-000000000001/avatars/fresh.png",
            "2026-05-30T00:00:00.000Z"
          )
        ],
        [FROZEN_AVATAR],
        now,
        7 * day
      )
    ).toEqual([
      "developers/019a0000-0000-7000-8000-000000000001/avatars/new.png"
    ]);
  });

  it("never treats keys without a parseable timestamp as orphans", () => {
    expect(
      findAvatarOrphans(
        [
          stored(
            "developers/019a0000-0000-7000-8000-000000000001/avatars/a.png",
            null
          ),
          stored(
            "developers/019a0000-0000-7000-8000-000000000001/avatars/b.png",
            "not-a-date"
          )
        ],
        [],
        now,
        7 * day
      )
    ).toEqual([]);
  });
});

describe("avatar storage cleanup", () => {
  it("deletes the frozen key when a profile replaces its avatar", async () => {
    const { deletes } = mockAssetStorage();
    const oldUrl = await seedOwnFrozenAvatar("replace-dev", "replace-owner");
    const oldKey = oldUrl.replace(
      "https://extensions-assets.fossbilling.net/",
      ""
    );
    const headers = await authHeaders("replace-owner");
    const response = await put("/extensions/v2/developers/me", headers, {
      ...sampleDeveloper({ id: "replace-dev" }),
      avatar_url: `${GITHUB}?v=4`
    });
    expect(response.status).toBe(200);
    expect(await avatarUrl("replace-dev")).toBe(
      "https://avatars.githubusercontent.com/u/9754650?s=128&v=4"
    );
    expect(deletes.some((path) => path.endsWith(`/${oldKey}`))).toBe(true);
  });

  it("leaves storage alone when the avatar does not change", async () => {
    const { deletes } = mockAssetStorage();
    const sameUrl = await seedOwnFrozenAvatar("same-dev", "same-owner");
    const headers = await authHeaders("same-owner");
    const response = await put("/extensions/v2/developers/me", headers, {
      ...sampleDeveloper({ id: "same-dev" }),
      avatar_url: sameUrl
    });
    expect(response.status).toBe(200);
    expect(deletes).toEqual([]);
  });

  it("deletes the frozen key when a profile is deleted", async () => {
    const { deletes } = mockAssetStorage();
    const oldUrl = await seedOwnFrozenAvatar("gone-dev", "gone-owner");
    const oldKey = oldUrl.replace(
      "https://extensions-assets.fossbilling.net/",
      ""
    );
    const headers = await authHeaders("gone-owner");
    const response = await del("/extensions/v2/developers/me", headers);
    expect(response.status).toBe(200);
    expect(deletes.some((path) => path.endsWith(`/${oldKey}`))).toBe(true);
  });

  it("sweeps only old unreferenced keys, dry-run first", async () => {
    const orphanKey =
      "developers/019a0000-0000-7000-8000-000000000001/avatars/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png";
    const freshKey =
      "developers/019a0000-0000-7000-8000-000000000001/avatars/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png";
    const sweptUrl = await seedOwnFrozenAvatar("swept-dev", "swept-owner");
    const sweptKey = sweptUrl.replace(
      "https://extensions-assets.fossbilling.net/",
      ""
    );
    const { deletes, prefixes } = mockAssetStorage([
      listing(
        [
          {
            key: sweptKey,
            lastModified: "2020-01-01T00:00:00.000Z"
          },
          {
            key: orphanKey,
            lastModified: "2020-01-01T00:00:00.000Z"
          }
        ],
        true
      ),
      listing([{ key: freshKey, lastModified: new Date().toISOString() }])
    ]);
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    const headers = await authHeaders("mod-1");
    const dry = await post("/extensions/v2/moderation/avatars/sweep", headers, {
      dry_run: true,
      older_than_days: 7
    });
    expect(dry.status).toBe(200);
    await expect(dry.json()).resolves.toMatchObject({
      result: {
        dry_run: true,
        listed: 3,
        referenced: 1,
        orphans: [orphanKey],
        deleted: [],
        failed: []
      }
    });
    expect(deletes).toEqual([]);
    // The sweep only ever lists the avatar tree, across both pages.
    expect(prefixes.length).toBeGreaterThan(0);
    expect(new Set(prefixes)).toEqual(new Set(["developers/"]));
    const live = await post(
      "/extensions/v2/moderation/avatars/sweep",
      headers,
      { dry_run: false, older_than_days: 7 }
    );
    expect(live.status).toBe(200);
    await expect(live.json()).resolves.toMatchObject({
      result: { dry_run: false, deleted: [orphanKey], failed: [] }
    });
    expect(deletes.some((path) => path.endsWith(`/${orphanKey}`))).toBe(true);
    expect(deletes.some((path) => path.endsWith(`/${sweptKey}`))).toBe(false);
  });

  it("rejects the sweep for non-moderators", async () => {
    mockAssetStorage();
    await insertUser(db, { id: "plain-1" });
    const response = await post(
      "/extensions/v2/moderation/avatars/sweep",
      await authHeaders("plain-1"),
      { dry_run: true }
    );
    expect(response.status).toBe(403);
  });
});
