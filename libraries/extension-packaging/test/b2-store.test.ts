import { afterEach, describe, expect, it, vi } from "vitest";
import { b2ObjectStore } from "../src/adapters/b2";
import { sha256 } from "../src/checksum";
import { PACKAGE_LIMITS } from "../src/limits";

const objectId = "134cf413-b5ab-4f57-b2ad-520020af880d";
const config: Record<string, string> = {
  ENDPOINT: "https://s3.eu-central-003.backblazeb2.com",
  BUCKET: "private-packages",
  ACCESS_KEY_ID: "test-key",
  SECRET_ACCESS_KEY: "test-secret"
};
const store = (overrides: Record<string, string | undefined> = {}) =>
  b2ObjectStore(
    (name) =>
      ({ ...config, ...overrides })[name.replace("EXTENSION_PACKAGES_S3_", "")],
    "packages"
  );
afterEach(() => vi.unstubAllGlobals());

describe("B2 object storage", () => {
  it("preserves a caller deadline while reading from B2", async () => {
    const controller = new AbortController();
    let started!: () => void;
    const fetching = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.stubGlobal(
      "fetch",
      (request: Request) =>
        new Promise((_resolve, reject) => {
          request.signal.addEventListener(
            "abort",
            () => reject(request.signal.reason),
            { once: true }
          );
          started();
        })
    );
    const storage = b2ObjectStore(
      (name) => config[name.replace("EXTENSION_PACKAGES_S3_", "")],
      "packages",
      controller.signal
    );
    const deadline = new DOMException(
      "Processor deadline exceeded",
      "TimeoutError"
    );
    const read = expect(storage.get(objectId)).rejects.toBe(deadline);
    await fetching;
    controller.abort(deadline);
    await read;
  });

  it("signs ZIP writes and verifies downloaded bytes", async () => {
    const bytes = new Uint8Array(new TextEncoder().encode("synthetic ZIP"));
    const checksum = await sha256(bytes);
    const requests: Request[] = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      requests.push(request);
      if (request.method === "PUT") {
        expect(new Uint8Array(await request.arrayBuffer())).toEqual(bytes);
        return new Response(null, { status: 200 });
      }
      return new Response(bytes, {
        headers: { "x-amz-meta-sha256": checksum }
      });
    });
    const storage = store({
      ENDPOINT: "https://s3.us-west-004.backblazeb2.com",
      BUCKET: "preview-packages"
    });
    await storage.put(objectId, bytes, checksum);
    expect(await storage.get(objectId, checksum)).toEqual(bytes);
    expect(requests.map((r) => r.method)).toEqual(["PUT", "GET"]);
    for (const request of requests) {
      expect(request.url).toBe(
        `https://s3.us-west-004.backblazeb2.com/preview-packages/packages/${objectId}`
      );
      expect(request.headers.get("Authorization")).toMatch(
        /^AWS4-HMAC-SHA256 Credential=test-key\/\d{8}\/us-west-004\/s3\/aws4_request,/
      );
      expect(request.redirect).toBe("manual");
      expect(request.cache).toBe("no-store");
    }
    expect(requests[0].headers.get("Cache-Control")).toBe("private, no-store");
    expect(requests[0].headers.get("x-amz-content-sha256")).toBe(checksum);
  });

  it.each(["svg", "avif", "png"])(
    "stores and cleans up public %s assets under their UUID path",
    async (format) => {
      const bytes = new Uint8Array(new TextEncoder().encode("prepared image"));
      const checksum = await sha256(bytes);
      const key = `extensions/${objectId}/icons/${objectId}.${format}`;
      const requests: Request[] = [];
      vi.stubGlobal("fetch", async (request: Request) => {
        requests.push(request);
        return new Response(request.method === "GET" ? bytes : null, {
          headers: {
            "x-amz-meta-sha256": checksum,
            "x-amz-version-id": "asset-version"
          }
        });
      });
      const storage = b2ObjectStore(
        (name) =>
          name === "EXTENSION_ASSETS_PUBLIC_URL"
            ? "https://assets.example.test"
            : { ...config, BUCKET: "public-assets" }[
                name.replace("EXTENSION_ASSETS_S3_", "")
              ],
        "assets"
      );
      await storage.put(key, bytes, checksum);
      expect(await new Response(await storage.get(key, checksum)).text()).toBe(
        "prepared image"
      );
      await storage.delete(key);
      expect(requests.map((r) => r.method)).toEqual([
        "PUT",
        "GET",
        "HEAD",
        "DELETE"
      ]);
      for (const request of requests) {
        expect(new URL(request.url).pathname).toBe(`/public-assets/${key}`);
        expect(request.headers.get("Authorization")).toMatch(
          /^AWS4-HMAC-SHA256 Credential=test-key\/\d{8}\/eu-central-003\/s3\/aws4_request,/
        );
        expect(request.cache).toBe("no-store");
      }
      expect(requests[0].headers.get("Content-Type")).toBe(
        format === "svg" ? "image/svg+xml" : `image/${format}`
      );
      expect(requests[0].headers.get("Cache-Control")).toBe(
        "public, max-age=31536000, immutable"
      );
      expect(new URL(requests[3].url).searchParams.get("versionId")).toBe(
        "asset-version"
      );
    }
  );

  it("lists keys under a prefix with last-modified times, following pages", async () => {
    const requests: Request[] = [];
    const entry = (key: string, lastModified: string) =>
      `<Contents><Key>${key}</Key><LastModified>${lastModified}</LastModified></Contents>`;
    const page = (truncated: boolean, contents: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>${truncated}</IsTruncated>${truncated ? "<NextContinuationToken>tok</NextContinuationToken>" : ""}${contents}</ListBucketResult>`;
    const pages = [
      page(
        true,
        entry(
          "developers/019a0000-0000-7000-8000-000000000001/avatars/new.png",
          "2026-02-01T00:00:00.000Z"
        )
      ),
      page(
        false,
        entry(
          "developers/019a0000-0000-7000-8000-000000000001/avatars/old.png",
          "2026-01-01T00:00:00.000Z"
        )
      )
    ];
    let calls = 0;
    vi.stubGlobal("fetch", async (request: Request) => {
      requests.push(request);
      return new Response(pages[Math.min(calls++, pages.length - 1)], {
        headers: { "Content-Type": "application/xml" }
      });
    });
    const storage = b2ObjectStore(
      (name) =>
        name === "EXTENSION_ASSETS_PUBLIC_URL"
          ? "https://assets.example.test"
          : { ...config, BUCKET: "public-assets" }[
              name.replace("EXTENSION_ASSETS_S3_", "")
            ],
      "assets"
    );
    const listed = await storage.list("developers/");
    // Pages arrive newest-first; the store returns oldest-first.
    expect(listed).toEqual([
      {
        key: "developers/019a0000-0000-7000-8000-000000000001/avatars/old.png",
        lastModified: "2026-01-01T00:00:00.000Z"
      },
      {
        key: "developers/019a0000-0000-7000-8000-000000000001/avatars/new.png",
        lastModified: "2026-02-01T00:00:00.000Z"
      }
    ]);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      const url = new URL(request.url);
      expect(url.pathname).toBe("/public-assets/");
      expect(url.searchParams.get("list-type")).toBe("2");
      expect(url.searchParams.get("prefix")).toBe("developers/");
      expect(request.headers.get("Authorization")).toMatch(
        /^AWS4-HMAC-SHA256 Credential=test-key\/\d{8}\/eu-central-003\/s3\/aws4_request,/
      );
    }
    expect(
      new URL(requests[1].url).searchParams.get("continuation-token")
    ).toBe("tok");
    await expect(storage.list("../other")).rejects.toThrow("prefix");
    await expect(storage.list("developers/" + "x".repeat(101))).rejects.toThrow(
      "prefix"
    );
  });

  it("rejects malformed listing responses instead of returning partial inventory", async () => {
    const storage = b2ObjectStore(
      (name) =>
        name === "EXTENSION_ASSETS_PUBLIC_URL"
          ? "https://assets.example.test"
          : { ...config, BUCKET: "public-assets" }[
              name.replace("EXTENSION_ASSETS_S3_", "")
            ],
      "assets"
    );
    for (const xml of [
      "<ListBucketResult></ListBucketResult>",
      "<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>"
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(xml))
      );
      await expect(storage.list("developers/")).rejects.toThrow(
        "listing response"
      );
    }
  });

  it("rejects corrupted bodies even when checksum metadata matches", async () => {
    const checksum = await sha256(
      new Uint8Array(new TextEncoder().encode("expected"))
    );
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response("corrupted", {
          headers: { "x-amz-meta-sha256": checksum }
        })
    );
    await expect(store().get(objectId, checksum)).rejects.toThrow(
      "checksum verification"
    );
  });

  it("bounds chunked downloads without trusting Content-Length", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new Uint8Array(PACKAGE_LIMITS.expandedBytes + 1024 * 1024 + 1)
              );
              controller.close();
            }
          })
        )
    );
    await expect(store().get(objectId)).rejects.toThrow("size limit");
  });

  it("deletes the stored version rather than creating a delete marker", async () => {
    const requests: Request[] = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      requests.push(request);
      return request.method === "HEAD"
        ? new Response(null, {
            headers: { "x-amz-version-id": "stored-version+1" }
          })
        : new Response(null, { status: 204 });
    });
    await store().delete(objectId);
    expect(requests.map((r) => r.method)).toEqual(["HEAD", "DELETE"]);
    expect(new URL(requests[1].url).searchParams.get("versionId")).toBe(
      "stored-version+1"
    );
  });

  it("treats missing reads and cleanup as absent, but fails closed on storage errors", async () => {
    const fetch = vi
      .fn()
      .mockImplementation(async () => new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    expect(await store().get(objectId)).toBeNull();
    await store().delete(objectId);
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch.mockImplementation(async () => new Response(null, { status: 403 }));
    await expect(store().get(objectId)).rejects.toThrow("unavailable");
    await expect(store().delete(objectId)).rejects.toThrow("cleanup");
    fetch.mockImplementation(async () => {
      throw new Error("upstream timeout");
    });
    await expect(store().get(objectId)).rejects.toThrow("request failed");
  });

  it("rejects failed uploads and retains cleanup failures for retry", async () => {
    const bytes = new Uint8Array(new TextEncoder().encode("ZIP"));
    vi.stubGlobal("fetch", async (request: Request) =>
      request.method === "HEAD"
        ? new Response(null, { headers: { "x-amz-version-id": "v1" } })
        : new Response(null, { status: 503 })
    );
    await expect(
      store().put(objectId, bytes, await sha256(bytes))
    ).rejects.toThrow("upload failed");
    await expect(store().delete(objectId)).rejects.toThrow("cleanup failed");
  });

  it("restricts local S3 endpoints to development", () => {
    const settings: Record<string, string> = {
      ...config,
      ENDPOINT: "http://127.0.0.1:8787/cdn-cgi/local/r2/s3/"
    };
    for (const environment of [undefined, "production", "preview"]) {
      expect(() =>
        b2ObjectStore(
          (name) =>
            name === "ENVIRONMENT"
              ? environment
              : settings[name.replace("EXTENSION_PACKAGES_S3_", "")],
          "packages"
        )
      ).toThrow("configuration");
    }
  });

  it("rejects unsafe configuration, keys and malformed upload checksums before network access", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const ENDPOINT of [
      "http://s3.eu-central-003.backblazeb2.com",
      "https://key:secret@s3.eu-central-003.backblazeb2.com",
      "https://s3.eu-central-003.backblazeb2.com/path",
      "https://s3.eu-central-003.backblazeb2.com?key=value",
      "https://s3.example.test",
      "https://s3..backblazeb2.com",
      "https://s3.eu-central-003.backblazeb2.com.example.test"
    ])
      expect(() => store({ ENDPOINT })).toThrow("configuration");
    expect(() => store({ SECRET_ACCESS_KEY: undefined })).toThrow("incomplete");
    await expect(store().get("../other")).rejects.toThrow("object ID");
    await expect(
      store().put(objectId, new Uint8Array([1]), "wrong")
    ).rejects.toThrow("checksum");
    expect(fetch).not.toHaveBeenCalled();
  });
});
