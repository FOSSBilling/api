import { sha256 } from "@fossbilling/extension-packaging/checksum";
import { boundedBytes } from "@fossbilling/extension-packaging/store";
import { PackageError } from "@fossbilling/extension-packaging/errors";
import type { PackageUploadStore } from "@fossbilling/extension-packaging/store";
import type { PackageImageProcessor } from "@fossbilling/extension-packaging/images";
import { isDeveloperAssetUrl, normalizeTrustedAvatarUrl } from "./trust";

const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const AVATAR_FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;

export type AvatarFreezeOutcome =
  | { status: "empty" }
  | { status: "trusted"; url: string }
  | { status: "cdn"; url: string }
  | { status: "frozen"; url: string }
  | { status: "cleared" }
  | { status: "failed"; reason: string };

function publicAssetUrl(publicBase: string, key: string): string {
  return `${publicBase.replace(/\/$/, "")}/${key}`;
}

// Classify without I/O. Trusted GitHub avatars normalize, frozen CDN
// assets and empties pass through, everything else needs a fetch.
export function classifyAvatarUrl(
  source: string | null | undefined
): AvatarFreezeOutcome {
  if (!source || !source.trim()) return { status: "empty" };
  const trimmed = source.trim();
  const trusted = normalizeTrustedAvatarUrl(trimmed);
  if (trusted) return { status: "trusted", url: trusted };
  if (isDeveloperAssetUrl(trimmed)) return { status: "cdn", url: trimmed };
  return { status: "failed", reason: "needs-fetch" };
}

function unavailable(message: string): PackageError {
  return new PackageError("PACKAGE_UNAVAILABLE", message, 503);
}

// Literal loopback/link-local/private hosts. DNS names can't be resolved
// here, but Workers can't reach RFC 1918 space either — this blocks the
// cases an attacker fully controls (http downgrade, credentialed or ported
// URLs, literal private IPs on any redirect hop).
function isBlockedRedirectHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "169.254.169.254"
  ) {
    return true;
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [, a, b] = v4.map(Number);
    if (
      a! === 127 ||
      a! === 10 ||
      (a! === 172 && b! >= 16 && b! <= 31) ||
      (a! === 192 && b! === 168) ||
      (a! === 169 && b! === 254) ||
      a! === 0
    ) {
      return true;
    }
  }
  return false;
}

function validateFetchUrl(href: string): URL | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    isBlockedRedirectHost(url.hostname)
  ) {
    return null;
  }
  return url;
}

// Returns bytes, null for permanent failures (clear to glyph), or throws a
// 503 PackageError for retryable ones (the caller maps those to `failed`).
async function fetchAvatarBytes(url: string): Promise<Uint8Array | null> {
  let current = validateFetchUrl(url);
  if (!current) return null;
  // One budget for the whole fetch: per-hop timeouts would let a redirect
  // chain take up to (hops + 1) x the limit.
  const timeout = AbortSignal.timeout(AVATAR_FETCH_TIMEOUT_MS);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let response: Response;
    try {
      response = await fetch(current.href, {
        redirect: "manual",
        signal: timeout
      });
    } catch (error) {
      // Timeout/abort/network: transient, safe to retry.
      if (error instanceof DOMException && error.name === "AbortError") {
        throw unavailable("Avatar fetch timed out");
      }
      throw unavailable("Avatar fetch failed");
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location || hop === MAX_REDIRECTS) return null;
      let next: URL;
      try {
        next = new URL(location, current.href);
      } catch {
        return null;
      }
      current = validateFetchUrl(next.href);
      if (!current) return null;
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      // Rate limits and upstream 5xx are transient; 404/410 and other 4xx
      // describe this URL permanently.
      if (response.status === 429 || response.status >= 500) {
        throw unavailable(`Avatar source responded ${response.status}`);
      }
      return null;
    }
    const contentType =
      response.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() ?? "";
    // SVGs pass through to the sanitizer (prepareSvg via svg-hush, same as
    // extension icons) — <img>-rendered SVGs don't execute script.
    // Non-images clear to the glyph.
    if (contentType === "text/html") {
      await response.body?.cancel();
      return null;
    }
    if (
      !contentType.startsWith("image/") &&
      !contentType.startsWith("text/xml") &&
      contentType !== "application/xml"
    ) {
      await response.body?.cancel();
      return null;
    }
    try {
      const bytes = await boundedBytes(response.body, MAX_AVATAR_BYTES);
      return bytes.length ? bytes : null;
    } catch (error) {
      // Our own 413 cap describes this URL permanently; aborts are
      // transient.
      if (
        error instanceof PackageError &&
        (error.status === 413 || error.code === "BODY_TOO_LARGE")
      ) {
        return null;
      }
      throw unavailable("Avatar body could not be read");
    }
  }
  return null;
}

// Fetch an untrusted avatar, prepare via the Images binding (raster sources
// become 256px AVIF+PNG, SVGs are sanitized via svg-hush like extension
// icons), and store under developers/<developerId>/avatars/<sha>.<ext>.
// With dryRun, sources are fetched and prepared but nothing is written —
// the returned URL is the key that would be stored. Returns the frozen URL,
// cleared when the source is unusable (glyph), or failed when processing is
// temporarily unavailable (retryable).
export async function freezeAvatar(input: {
  source: string;
  developerId: string;
  store: PackageUploadStore;
  images: PackageImageProcessor;
  publicBase: string;
  dryRun?: boolean;
}): Promise<AvatarFreezeOutcome> {
  const { source, developerId, store, images, publicBase, dryRun } = input;
  if (!validateFetchUrl(source.trim())) return { status: "cleared" };

  let bytes: Uint8Array | null;
  try {
    bytes = await fetchAvatarBytes(source.trim());
  } catch (error) {
    if (error instanceof PackageError && error.status === 503) {
      return { status: "failed", reason: "avatar-fetch-unavailable" };
    }
    return { status: "cleared" };
  }
  if (!bytes) return { status: "cleared" };

  let variants;
  try {
    variants = await images.prepare(bytes as Uint8Array<ArrayBuffer>, false);
  } catch (error) {
    // 503 from the Images binding is transient — surface as failed so the
    // caller can retry rather than blanking a working avatar.
    if (error instanceof PackageError && error.status === 503) {
      return { status: "failed", reason: "image-processing-unavailable" };
    }
    return { status: "cleared" };
  }
  const png = variants.find((variant) => variant.format === "png");
  const avif = variants.find((variant) => variant.format === "avif");
  const svg = variants.find((variant) => variant.format === "svg");
  // Sanitized SVGs store as-is (parity with extension icons); rasters
  // prefer PNG with an AVIF sibling.
  if (svg && !png) {
    const checksum = await sha256(svg.bytes);
    const key = `developers/${developerId}/avatars/${checksum}.svg`;
    if (!dryRun) {
      try {
        await store.put(key, svg.bytes, checksum);
      } catch {
        return { status: "failed", reason: "asset-store-unavailable" };
      }
    }
    return { status: "frozen", url: publicAssetUrl(publicBase, key) };
  }
  if (!png) return { status: "cleared" };

  const checksum = await sha256(png.bytes);
  const key = `developers/${developerId}/avatars/${checksum}.png`;
  if (!dryRun) {
    try {
      await store.put(key, png.bytes, checksum);
      if (avif) {
        const avifChecksum = await sha256(avif.bytes);
        await store.put(
          `developers/${developerId}/avatars/${avifChecksum}.avif`,
          avif.bytes,
          avifChecksum
        );
      }
    } catch {
      return { status: "failed", reason: "asset-store-unavailable" };
    }
  }
  return { status: "frozen", url: publicAssetUrl(publicBase, key) };
}
