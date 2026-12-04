import { isolateEdgeCache } from "../../../utils/isolate-edge-cache";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  createExecutionContext,
  waitOnExecutionContext
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import app from "../../../../src/app/index";
import {
  mockGitHubReleases,
  mockComposerJson
} from "../../../mocks/github-releases";
import {
  suppressConsole,
  createGraphQLImplementation
} from "../../../utils/mock-helpers";
import {
  MockGitHubGraphQL,
  MockGitHubRequest,
  ApiResponse,
  VersionInfo
} from "../../../utils/test-types";

vi.mock("../../../../src/lib/github-app", async () =>
  (await import("../../../mocks/octokit")).githubClientMock()
);

vi.mock("@octokit/request", async () =>
  (await import("../../../mocks/octokit")).octokitRequestMock()
);

vi.mock("@octokit/graphql", () => ({
  graphql: vi.fn()
}));

import { request as ghRequest } from "@octokit/request";
import { graphql } from "@octokit/graphql";
import { resetUpdateTokenCache } from "../../../../src/services/versions/v1/index";

// Arbitrary credentials must behave like anonymous public requests.
// Edge entries are cleared between tests to exercise live handlers.
const PUBLIC_HEADERS = { authorization: "test-bypass-cache" } as const;

let restoreConsole: (() => void) | null = null;

const resetEdgeCache = isolateEdgeCache();

describe("Versions API v1 - Error Handling", () => {
  beforeEach(async () => {
    restoreConsole = suppressConsole();
    await env.CACHE_KV.delete("gh-fossbilling-releases");
    resetUpdateTokenCache();
    await env.AUTH_KV.put("UPDATE_TOKEN", "test-update-token-12345");

    vi.resetAllMocks();
    resetEdgeCache();
    (vi.mocked(ghRequest) as MockGitHubRequest).mockImplementation(
      async (route: string) => {
        if (route === "GET /repos/{owner}/{repo}/releases") {
          return { data: mockGitHubReleases };
        }
        throw new Error("Unexpected route");
      }
    );
    (vi.mocked(graphql) as unknown as MockGitHubGraphQL).mockImplementation(
      createGraphQLImplementation(mockComposerJson)
    );
  });

  afterEach(() => {
    if (restoreConsole) {
      restoreConsole();
      restoreConsole = null;
    }
  });

  describe("Update Endpoint Authentication", () => {
    it("should handle missing UPDATE_TOKEN from KV storage", async () => {
      await env.AUTH_KV.delete("UPDATE_TOKEN");

      const ctx = createExecutionContext();
      const response = await app.request(
        "/versions/v1/update",
        {
          headers: {
            Authorization: "Bearer some-token"
          }
        },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(500);
      const data = (await response.json()) as {
        error: { message: string; code: string };
      };
      expect(data.error.message).toBe("Internal Server Error");
      expect(data.error.message).not.toContain("UPDATE_TOKEN");
    });

    // The 400s for malformed Authorization headers come from hono's
    // bearer-auth header parsing; one representative pins the wiring.
    it("should reject a malformed Authorization header", async () => {
      const ctx = createExecutionContext();
      const response = await app.request(
        "/versions/v1/update",
        {
          headers: {
            Authorization: "NotBearer test-token"
          }
        },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(400);
    });
  });

  it("reports a failed cache write when an update joins a public release lookup", async () => {
    const fetchStarted = Promise.withResolvers<void>();
    const finishFetch = Promise.withResolvers<void>();
    (vi.mocked(ghRequest) as MockGitHubRequest).mockImplementation(async () => {
      fetchStarted.resolve();
      await finishFetch.promise;
      return { data: mockGitHubReleases };
    });
    const get = vi.spyOn(env.CACHE_KV, "get");
    const put = vi
      .spyOn(env.CACHE_KV, "put")
      .mockRejectedValueOnce(new Error("KV write failed"));
    const publicContext = createExecutionContext();
    const updateContext = createExecutionContext();
    try {
      const read = app.request(
        "/versions/v1",
        { headers: PUBLIC_HEADERS },
        env,
        publicContext
      );
      await fetchStarted.promise;
      const update = app.request(
        "/versions/v1/update",
        { headers: { Authorization: "Bearer test-update-token-12345" } },
        env,
        updateContext
      );
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
      finishFetch.resolve();

      const [published, refreshed] = await Promise.all([read, update]);
      await waitOnExecutionContext(publicContext);
      await waitOnExecutionContext(updateContext);

      expect(ghRequest).toHaveBeenCalledTimes(1);
      expect(put).toHaveBeenCalledTimes(1);
      expect(published.status).toBe(200);
      expect(refreshed.status).toBe(500);
      expect(refreshed.headers.get("Cache-Control")).toBe("no-store");
      expect(await refreshed.json()).toEqual({
        result: null,
        error_code: 500,
        message: "Failed to write releases cache",
        stale: false
      });
    } finally {
      finishFetch.resolve();
      get.mockRestore();
      put.mockRestore();
    }
  });

  describe("GitHub API Failures", () => {
    it("reports a failed refresh when it can only serve stale releases", async () => {
      const ctx = createExecutionContext();
      const warm = await app.request(
        "/versions/v1/count",
        { headers: PUBLIC_HEADERS },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);
      expect(warm.status).toBe(200);
      const original = await env.CACHE_KV.get("gh-fossbilling-releases");
      expect(original).toBeTruthy();

      (vi.mocked(ghRequest) as MockGitHubRequest).mockRejectedValueOnce({
        status: 401,
        message: "Bad credentials"
      });
      const updateContext = createExecutionContext();
      const response = await app.request(
        "/versions/v1/update",
        { headers: { Authorization: "Bearer test-update-token-12345" } },
        env,
        updateContext
      );
      await waitOnExecutionContext(updateContext);

      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({
        result: null,
        error_code: 500,
        message: "Failed to fetch releases: Bad credentials",
        details: { http_status: 401 },
        stale: true
      });
      expect(await env.CACHE_KV.get("gh-fossbilling-releases")).toBe(original);
    });

    it("reports a failed refresh when GitHub returns no usable releases", async () => {
      (vi.mocked(ghRequest) as MockGitHubRequest).mockImplementation(
        async () => ({
          data: []
        })
      );
      const ctx = createExecutionContext();
      const response = await app.request(
        "/versions/v1/update",
        { headers: { Authorization: "Bearer test-update-token-12345" } },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        result: null,
        error_code: 500,
        message: "No usable releases to cache",
        stale: false
      });
      expect(await env.CACHE_KV.get("gh-fossbilling-releases")).toBeNull();
    });

    // The details block is the /update failure contract; the generic
    // message shape is covered by the test above.
    it("should expose error details in /update endpoint on failure", async () => {
      const errorResponse = {
        status: 401,
        message: "Bad credentials"
      };
      (vi.mocked(ghRequest) as MockGitHubRequest).mockRejectedValueOnce(
        errorResponse
      );

      const ctx = createExecutionContext();
      const response = await app.request(
        "/versions/v1/update",
        {
          headers: {
            Authorization: "Bearer test-update-token-12345"
          }
        },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(500);
      const data = (await response.json()) as ApiResponse<string>;
      expect(data.error_code).toBe(500);
      expect(data.message).toContain("Failed to fetch releases");
      expect(data.details?.http_status).toBe(401);
    });

    it("should return 503 when GitHub API fails and no cache available", async () => {
      await env.CACHE_KV.delete("gh-fossbilling-releases");
      (vi.mocked(ghRequest) as MockGitHubRequest).mockRejectedValueOnce(
        new Error("GitHub API Error")
      );

      const ctx = createExecutionContext();
      const response = await app.request(
        "/versions/v1",
        { headers: PUBLIC_HEADERS },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(503);
      const data = (await response.json()) as ApiResponse<
        Record<string, unknown>
      >;
      expect(data.error_code).toBe(503);
      expect(data.message).toContain("Unable to fetch releases");
      expect(data.details).toBeDefined();
    });

    it("should serve cached data when available", async () => {
      await env.CACHE_KV.put(
        "gh-fossbilling-releases",
        JSON.stringify({
          "1.0.0": {
            version: "1.0.0",
            released_on: "2023-01-01T00:00:00Z",
            minimum_php_version: "8.1",
            download_url: "https://example.com/file.zip",
            size_bytes: 1000,
            is_prerelease: false,
            github_release_id: 1,
            changelog: "Release notes",
            // Present (as null) so this entry isn't treated as predating the
            // mirror fields entirely - see the "R2 release mirror" describe
            // block in index.test.ts for that invalidation behavior.
            mirror_download_url: null,
            mirror_digest: null
          }
        })
      );

      const ctx = createExecutionContext();
      const response = await app.request(
        "/versions/v1",
        { headers: PUBLIC_HEADERS },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(200);
      const data = (await response.json()) as ApiResponse<
        Record<string, VersionInfo>
      >;
      expect(data.error_code).toBe(0);
      expect(data.result["1.0.0"]).toBeDefined();
      expect(data.stale).toBe(false);
      // Cached before the `digest` field existed; should be normalized to null.
      expect(data.result["1.0.0"]).toHaveProperty("digest", null);
    });

    it("should handle GitHub API returning invalid JSON", async () => {
      (vi.mocked(ghRequest) as MockGitHubRequest).mockImplementation(
        async () => ({
          data: "not an array"
        })
      );

      const ctx = createExecutionContext();
      const response = await app.request(
        "/versions/v1",
        { headers: PUBLIC_HEADERS },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(200);
      const data = (await response.json()) as ApiResponse<
        Record<string, unknown>
      >;
      expect(Object.keys(data.result)).toHaveLength(0);
    });

    it("should handle releases without FOSSBilling.zip asset", async () => {
      const releasesWithoutZip = [
        {
          id: 1,
          tag_name: "1.0.0",
          name: "1.0.0",
          published_at: "2023-01-01T00:00:00Z",
          prerelease: false,
          body: "Release notes",
          assets: [
            {
              name: "other-file.tar.gz",
              browser_download_url: "https://example.com/file.tar.gz",
              size: 1000
            }
          ]
        }
      ];

      (vi.mocked(ghRequest) as MockGitHubRequest).mockImplementation(
        async (route: string) => {
          if (route === "GET /repos/{owner}/{repo}/releases") {
            return { data: releasesWithoutZip };
          }
          throw new Error("Unexpected route");
        }
      );

      const ctx = createExecutionContext();
      const response = await app.request(
        "/versions/v1",
        { headers: PUBLIC_HEADERS },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(200);
      const data = (await response.json()) as ApiResponse<
        Record<string, unknown>
      >;
      expect(Object.keys(data.result)).toHaveLength(0);
    });
  });

  describe("Cache Corruption", () => {
    it("should attempt fresh fetch on corrupt cache", async () => {
      await env.CACHE_KV.put("gh-fossbilling-releases", "invalid json {{{");

      const ctx = createExecutionContext();
      const response = await app.request(
        "/versions/v1",
        { headers: PUBLIC_HEADERS },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(200);
    });

    it("should handle empty string cache by fetching fresh data", async () => {
      await env.CACHE_KV.put("gh-fossbilling-releases", "");

      const ctx = createExecutionContext();
      const response = await app.request(
        "/versions/v1",
        { headers: PUBLIC_HEADERS },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(200);
    });

    it("should handle null string cache value", async () => {
      await env.CACHE_KV.put("gh-fossbilling-releases", "null");

      const ctx = createExecutionContext();
      const response = await app.request(
        "/versions/v1",
        { headers: PUBLIC_HEADERS },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(200);
    });

    it("should return 503 on corrupt cache and failed fresh fetch", async () => {
      await env.CACHE_KV.put("gh-fossbilling-releases", "invalid json {{{");
      (vi.mocked(ghRequest) as MockGitHubRequest).mockRejectedValueOnce(
        new Error("GitHub API Error")
      );

      const ctx = createExecutionContext();
      const response = await app.request(
        "/versions/v1",
        { headers: PUBLIC_HEADERS },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(503);
    });
  });

  describe("Invalid Semver Handling", () => {
    it("should skip releases with invalid semver tags", async () => {
      const releasesWithInvalidSemver = [
        ...mockGitHubReleases,
        {
          id: 999,
          tag_name: "not-a-version",
          name: "Invalid Version",
          published_at: "2023-01-01T00:00:00Z",
          prerelease: false,
          body: "Bad release",
          assets: [
            {
              name: "FOSSBilling.zip",
              browser_download_url: "https://example.com/file.zip",
              size: 1000
            }
          ]
        }
      ];

      (vi.mocked(ghRequest) as MockGitHubRequest).mockImplementation(
        async (route: string) => {
          if (route === "GET /repos/{owner}/{repo}/releases") {
            return { data: releasesWithInvalidSemver };
          }
          throw new Error("Unexpected route");
        }
      );

      const ctx = createExecutionContext();
      const response = await app.request(
        "/versions/v1",
        { headers: PUBLIC_HEADERS },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(200);
      const data = (await response.json()) as ApiResponse<
        Record<string, VersionInfo>
      >;
      expect(data.result["not-a-version"]).toBeUndefined();
    });
  });

  describe("Partial Release Data", () => {
    it("should handle releases missing required fields", async () => {
      const incompleteReleases = [
        {
          id: 1,
          tag_name: "1.0.0",
          published_at: "2023-01-01T00:00:00Z",
          prerelease: false,
          assets: [
            {
              name: "FOSSBilling.zip",
              browser_download_url: "https://example.com/file.zip",
              size: 1000
            }
          ]
        }
      ];

      (vi.mocked(ghRequest) as MockGitHubRequest).mockImplementation(
        async (route: string) => {
          if (route === "GET /repos/{owner}/{repo}/releases") {
            return { data: incompleteReleases };
          }
          throw new Error("Unexpected route");
        }
      );

      const ctx = createExecutionContext();
      const response = await app.request(
        "/versions/v1",
        { headers: PUBLIC_HEADERS },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(200);
      const data = (await response.json()) as ApiResponse<
        Record<string, VersionInfo>
      >;
      if (data.result["1.0.0"]) {
        expect(data.result["1.0.0"].changelog).toBe("");
      }
    });

    it("should handle missing published_at timestamp", async () => {
      const releasesWithoutTimestamp = [
        {
          id: 1,
          tag_name: "1.0.0",
          name: "1.0.0",
          prerelease: false,
          body: "Release",
          assets: [
            {
              name: "FOSSBilling.zip",
              browser_download_url: "https://example.com/file.zip",
              size: 1000
            }
          ]
        }
      ];

      (vi.mocked(ghRequest) as MockGitHubRequest).mockImplementation(
        async (route: string) => {
          if (route === "GET /repos/{owner}/{repo}/releases") {
            return { data: releasesWithoutTimestamp };
          }
          throw new Error("Unexpected route");
        }
      );

      const ctx = createExecutionContext();
      const response = await app.request(
        "/versions/v1",
        { headers: PUBLIC_HEADERS },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(200);
    });
  });

  // Missing-composer graceful handling is covered in index.test.ts
  // ("should handle missing composer.json"); this block keeps the malformed
  // variant, which exercises a different GraphQL failure shape.
  describe("Composer.json Errors", () => {
    it("should handle malformed composer.json", async () => {
      (vi.mocked(graphql) as unknown as MockGitHubGraphQL).mockImplementation(
        createGraphQLImplementation(null, "not valid json {{{")
      );

      const ctx = createExecutionContext();
      const response = await app.request(
        "/versions/v1/0.5.0",
        { headers: PUBLIC_HEADERS },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(200);
      const data = (await response.json()) as ApiResponse<VersionInfo>;
      if (data.result) {
        expect(data.result.minimum_php_version).toBe("");
      }
    });

    it("should handle composer.json without php requirement", async () => {
      (vi.mocked(graphql) as unknown as MockGitHubGraphQL).mockImplementation(
        createGraphQLImplementation({ require: {} })
      );

      const ctx = createExecutionContext();
      const response = await app.request(
        "/versions/v1/0.5.0",
        { headers: PUBLIC_HEADERS },
        env,
        ctx
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(200);
      const data = (await response.json()) as ApiResponse<VersionInfo>;
      if (data.result) {
        expect(data.result.minimum_php_version).toBe("");
      }
    });
  });
});
