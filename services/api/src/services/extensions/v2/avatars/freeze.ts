import { sha256 } from "@fossbilling/extension-packaging/checksum";
import { boundedBytes } from "@fossbilling/extension-packaging/store";
import { PackageError } from "@fossbilling/extension-packaging/errors";
import type { PackageUploadStore } from "@fossbilling/extension-packaging/store";
import type { PackageImageProcessor } from "@fossbilling/extension-packaging/images";
import { isDeveloperAssetUrl, normalizeTrustedAvatarUrl } from "./trust";

const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const AVATAR_FETCH_TIMEOUT_MS = 15_000;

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

async function fetchAvatarBytes(url: string): Promise<Uint8Array | null> {
  let response: Response;
  try {
    response = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(AVATAR_FETCH_TIMEOUT_MS)
    });
  } catch {
    return null;
  }
  if (!response.ok || !response.body) return null;
  const contentType =
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ??
    "";
  // SVGs pass through to the sanitizer (prepareSvg via svg-hush, same as
  // extension icons) — <img>-rendered SVGs don't execute script. Non-images
  // clear to the glyph.
  if (contentType === "text/html") return null;
  if (
    !contentType.startsWith("image/") &&
    !contentType.startsWith("text/xml") &&
    contentType !== "application/xml"
  )
    return null;
  try {
    const bytes = await boundedBytes(response.body, MAX_AVATAR_BYTES);
    return bytes.length ? bytes : null;
  } catch {
    return null;
  }
}

// Fetch an untrusted avatar, prepare via the Images binding (raster sources
// become 256px AVIF+PNG, SVGs are sanitized via svg-hush like extension
// icons), and store under developers/<developerId>/avatars/<sha>.<ext>.
// Returns the frozen URL, cleared when the source is unusable (glyph), or
// failed when processing is temporarily unavailable (retryable).
export async function freezeAvatar(input: {
  source: string;
  developerId: string;
  store: PackageUploadStore;
  images: PackageImageProcessor;
  publicBase: string;
}): Promise<AvatarFreezeOutcome> {
  const { source, developerId, store, images, publicBase } = input;
  let parsed: URL;
  try {
    parsed = new URL(source.trim());
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.port
    ) {
      return { status: "cleared" };
    }
  } catch {
    return { status: "cleared" };
  }

  const bytes = await fetchAvatarBytes(parsed.href);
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
    try {
      await store.put(key, svg.bytes, checksum);
    } catch {
      return { status: "failed", reason: "asset-store-unavailable" };
    }
    return { status: "frozen", url: publicAssetUrl(publicBase, key) };
  }
  if (!png) return { status: "cleared" };

  const checksum = await sha256(png.bytes);
  const key = `developers/${developerId}/avatars/${checksum}.png`;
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
  return { status: "frozen", url: publicAssetUrl(publicBase, key) };
}
