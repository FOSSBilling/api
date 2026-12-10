import { describe, it, expect, vi, afterEach } from "vitest";
import { env } from "cloudflare:workers";
import {
  setupExtensionsV2Tests,
  db,
  authHeaders,
  put,
  del,
  sampleDeveloper
} from "./harness";
import { insertDeveloper } from "./db-fixtures";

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

const GITHUB = "https://avatars.githubusercontent.com/u/9754650";

// S3 answers for the assets bucket: HEAD reports a version (B2 needs it
// for a real delete) and DELETE succeeds.
function mockAssetStorage() {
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
  const deletes: string[] = [];
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const request =
      typeof input === "string" ? new Request(input, init) : (input as Request);
    const url = new URL(request.url);
    if (url.hostname !== "s3.test-region.backblazeb2.com") {
      return new Response(null, { status: 404 });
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
  return { deletes };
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
});
