import { PACKAGE_LIMITS } from "../limits";
import { sha256 } from "../checksum";
import { PackageError } from "../errors";
import { isLocalDevelopmentUrl } from "../urls";
import { boundedBytes, type PackageUploadStore } from "../store";
import { presignS3Put, signS3Request, type S3RequestInit } from "./sigv4";

// Allow reads of older published ZIPs built before the upload size limit.
const MAX_STORED_BYTES = PACKAGE_LIMITS.expandedBytes + 1024 * 1024;

export function b2ObjectStore(
  getEnv: (name: string) => string | undefined,
  kind: "packages" | "assets",
  signal?: AbortSignal
): PackageUploadStore {
  const get = (suffix: string) => {
    const value = getEnv(`EXTENSION_${kind.toUpperCase()}_S3_${suffix}`);
    if (!value)
      throw unavailable("Package storage configuration is incomplete");
    return value;
  };
  const origin = new URL(get("ENDPOINT"));
  const bucket = get("BUCKET");
  // The local R2 S3 endpoint is HTTP, path-prefixed and unversioned.
  const local = isLocalDevelopmentUrl(origin, getEnv("ENVIRONMENT"));
  const region = local
    ? "auto"
    : /^s3\.([a-z0-9-]+)\.backblazeb2\.com$/.exec(origin.hostname)?.[1];
  if (
    !region ||
    (origin.protocol !== "https:" && !local) ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    (!local && origin.pathname !== "/") ||
    !/^[a-zA-Z0-9-]+$/.test(bucket)
  )
    throw unavailable("Invalid package storage configuration");
  if (kind === "assets") {
    let base: URL;
    try {
      base = new URL(getEnv("EXTENSION_ASSETS_PUBLIC_URL") ?? "");
    } catch {
      throw unavailable("Invalid public asset URL configuration");
    }
    if (
      (base.protocol !== "https:" &&
        !isLocalDevelopmentUrl(base, getEnv("ENVIRONMENT"))) ||
      base.username ||
      base.password ||
      base.search ||
      base.hash
    )
      throw unavailable("Invalid public asset URL configuration");
  }
  const credentials = {
    accessKeyId: get("ACCESS_KEY_ID"),
    secretAccessKey: get("SECRET_ACCESS_KEY"),
    region
  };
  const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
  const pattern =
    kind === "assets"
      ? new RegExp(
          `^(?:extensions/${uuid}/icons/${uuid}|developers/${uuid}/avatars/[A-Za-z0-9_-]{1,128})\\.(?:svg|png|avif)$`
        )
      : new RegExp(`^${uuid}$`);
  function target(key: string) {
    // Keys come from D1 reservations, never from caller-supplied paths.
    if (!pattern.test(key)) throw unavailable("Invalid storage object ID");
    return new URL(
      `${origin.href.replace(/\/$/, "")}/${bucket}/${kind === "packages" ? "packages/" : ""}${key}`
    );
  }
  async function request(url: URL, init: S3RequestInit) {
    try {
      return await fetch(
        await signS3Request(
          url,
          {
            ...init,
            redirect: "manual",
            // Read current origin state; public image caching belongs to the CDN.
            cache: "no-store",
            signal: AbortSignal.any([
              ...(signal ? [signal] : []),
              AbortSignal.timeout(15000)
            ])
          },
          credentials
        )
      );
    } catch {
      signal?.throwIfAborted();
      throw unavailable("Package storage request failed");
    }
  }
  return {
    async authorizeUpload(key, bytes, checksum, expiresAt) {
      if (
        kind !== "packages" ||
        !/^[a-f0-9]{64}$/.test(checksum) ||
        !Number.isSafeInteger(bytes) ||
        bytes < 1 ||
        bytes > PACKAGE_LIMITS.sourceBytes
      )
        throw unavailable("Invalid package upload reservation");
      const now = new Date();
      const expiresIn = expiresAt - Math.floor(now.getTime() / 1000);
      if (expiresIn <= 0)
        throw new PackageError(
          "UPLOAD_EXPIRED",
          "Package upload expired; reserve a new upload",
          409
        );
      const sha256Base64 = Uint8Array.fromHex(checksum).toBase64();
      const headers = {
        "Content-Type": "application/zip",
        "Cache-Control": "private, no-store",
        "x-amz-checksum-sha256": sha256Base64,
        "x-amz-meta-sha256": checksum
      };
      // The HTTP client supplies Content-Length automatically for a ZIP body.
      const url = await presignS3Put(
        target(key),
        { ...headers, "Content-Length": String(bytes) },
        credentials,
        expiresIn,
        now
      );
      return { url, headers };
    },
    async head(key) {
      const response = await request(target(key), { method: "HEAD" });
      await response.body?.cancel();
      if (response.status === 404) return null;
      const length = response.headers.get("Content-Length");
      if (!response.ok || length === null || !/^\d+$/.test(length))
        throw unavailable("Unable to verify the uploaded package");
      return {
        bytes: Number(length),
        checksum: response.headers.get("x-amz-meta-sha256")
      };
    },
    async put(key, bytes, checksum) {
      // The caller hashes the bytes. B2 verifies that digest on the signed PUT.
      if (
        bytes.byteLength > MAX_STORED_BYTES ||
        !/^[a-f0-9]{64}$/.test(checksum)
      )
        throw unavailable("Package object has an invalid checksum or size");
      const response = await request(target(key), {
        method: "PUT",
        body: bytes,
        headers: {
          "Content-Type":
            kind === "packages"
              ? "application/zip"
              : key.endsWith(".svg")
                ? "image/svg+xml"
                : key.endsWith(".avif")
                  ? "image/avif"
                  : "image/png",
          "Cache-Control":
            kind === "packages"
              ? "private, no-store"
              : "public, max-age=31536000, immutable",
          "x-amz-content-sha256": checksum,
          "x-amz-meta-sha256": checksum
        }
      });
      await response.body?.cancel();
      if (!response.ok) throw unavailable("Package upload failed");
    },
    async get(key, checksum, maxBytes = MAX_STORED_BYTES) {
      const response = await request(target(key), { method: "GET" });
      if (response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      if (
        response.status !== 200 ||
        (checksum && response.headers.get("x-amz-meta-sha256") !== checksum)
      ) {
        await response.body?.cancel();
        throw unavailable(
          "Stored package is unavailable or has a different checksum"
        );
      }
      // Verify actual bytes before returning an object. The size
      // bound also applies to responses without Content-Length (e.g. chunked).
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        bytes = await boundedBytes(
          response.body,
          Math.min(maxBytes, MAX_STORED_BYTES)
        );
      } catch {
        signal?.throwIfAborted();
        throw unavailable(
          "Stored package could not be read within its size limit"
        );
      }
      if (checksum && (await sha256(bytes)) !== checksum)
        throw unavailable("Stored package failed checksum verification");
      return bytes;
    },
    async delete(key) {
      const url = target(key);
      if (!local) {
        const head = await request(url, { method: "HEAD" });
        await head.body?.cancel();
        if (head.status === 404) return;
        const version = head.headers.get("x-amz-version-id");
        if (!head.ok || !version)
          throw unavailable("Unable to identify package version for cleanup");
        // B2 DELETE without versionId only adds a marker and keeps billable bytes.
        url.searchParams.set("versionId", version);
      }
      const response = await request(url, { method: "DELETE" });
      await response.body?.cancel();
      if (!response.ok && response.status !== 404)
        throw unavailable("Package cleanup failed");
    },
    async list(prefix) {
      // Prefixes are operator-chosen listing roots, not caller input: still
      // constrained to the two top-level trees so a bad caller cannot
      // wander the bucket.
      if (!/^(?:developers|extensions)\/[A-Za-z0-9/_-]{0,100}$/.test(prefix))
        throw unavailable("Invalid storage listing prefix");
      const listed: { key: string; lastModified: string | null }[] = [];
      let continuationToken: string | undefined;
      // Tens of keys in practice; the cap is a backstop, not a budget.
      for (let page = 0; page < 100; page++) {
        const url = new URL(
          `${origin.href.replace(/\/$/, "")}/${bucket}/${kind === "packages" ? "packages/" : ""}`
        );
        url.searchParams.set("list-type", "2");
        url.searchParams.set("prefix", prefix);
        url.searchParams.set("max-keys", "1000");
        if (continuationToken)
          url.searchParams.set("continuation-token", continuationToken);
        const response = await request(url, { method: "GET" });
        if (!response.ok) {
          await response.body?.cancel();
          throw unavailable("Package storage listing failed");
        }
        const xml = await response.text();
        for (const entry of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const body = entry[1] ?? "";
          const key = /<Key>([\s\S]*?)<\/Key>/.exec(body)?.[1];
          if (!key) continue;
          const lastModified =
            /<LastModified>([\s\S]*?)<\/LastModified>/.exec(body)?.[1] ?? null;
          listed.push({ key, lastModified });
        }
        const truncated = /<IsTruncated>(true|false)<\/IsTruncated>/.exec(
          xml
        )?.[1];
        if (truncated === "false") {
          // S3 returns keys in byte order, not by time — sort the complete
          // set so listing output is deterministic.
          listed.sort((a, b) =>
            a.lastModified === b.lastModified
              ? 0
              : a.lastModified === null
                ? 1
                : b.lastModified === null
                  ? -1
                  : a.lastModified < b.lastModified
                    ? -1
                    : 1
          );
          return listed;
        }
        if (truncated !== "true")
          throw unavailable("Invalid package storage listing response");
        continuationToken =
          /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(
            xml
          )?.[1];
        if (!continuationToken)
          throw unavailable("Invalid package storage listing response");
      }
      throw unavailable("Package storage listing exceeded page limit");
    }
  };
}
function unavailable(message: string) {
  return new PackageError("PACKAGE_UNAVAILABLE", message, 503);
}
