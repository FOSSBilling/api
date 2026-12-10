// Mirror of the directory's trusted-avatar table (extensions repo:
// src/lib/trusted-avatar.ts). Keep the two in sync: trusted = render
// direct, everything else freezes to CDN. Host AND path must match —
// raw.githubusercontent.com serves arbitrary repo bytes and is never
// trusted.
interface TrustedAvatarSource {
  host: string;
  pathPattern: RegExp;
  normalize: (url: URL) => string | undefined;
}

function normalizeGithubAvatar(url: URL): string | undefined {
  const userId = url.pathname.match(/^\/u\/(\d+)\/?$/)?.[1];
  if (!userId) return undefined;
  // `v` is GitHub's own short cache-buster (today a single digit). Bound it
  // so a hostile query can't inflate the stored URL past the 2,048-char
  // input limit; anything else drops `v` and keeps the stable identity URL.
  const version = url.searchParams.get("v");
  const safeVersion =
    version && /^[\w-]{1,16}$/.test(version)
      ? `?s=128&v=${encodeURIComponent(version)}`
      : "?s=128";
  return `https://avatars.githubusercontent.com/u/${userId}${safeVersion}`;
}

export const TRUSTED_AVATAR_SOURCES: TrustedAvatarSource[] = [
  {
    host: "avatars.githubusercontent.com",
    pathPattern: /^\/u\/\d+\/?$/,
    normalize: normalizeGithubAvatar
  }
];

const UUID_PATH =
  "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const DEVELOPER_AVATAR_PATH = new RegExp(
  `^/developers/${UUID_PATH}/avatars/[A-Za-z0-9_-]+\\.(png|avif|svg)$`
);

export function isDeveloperAssetUrl(source: string): boolean {
  try {
    const url = new URL(source);
    return (
      url.origin === "https://extensions-assets.fossbilling.net" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      DEVELOPER_AVATAR_PATH.test(url.pathname)
    );
  } catch {
    return false;
  }
}

function parseHttpsUrl(source: string): URL | undefined {
  try {
    const url = new URL(source.trim());
    if (url.protocol !== "https:" || url.username || url.password || url.port) {
      return undefined;
    }
    return url;
  } catch {
    return undefined;
  }
}

export function normalizeTrustedAvatarUrl(
  source: string | null | undefined
): string | undefined {
  if (!source) return undefined;
  const url = parseHttpsUrl(source);
  if (!url) return undefined;
  const host = url.hostname.toLowerCase();
  for (const entry of TRUSTED_AVATAR_SOURCES) {
    if (host !== entry.host) continue;
    if (!entry.pathPattern.test(url.pathname)) return undefined;
    return entry.normalize(url);
  }
  return undefined;
}

export function isTrustedAvatarUrl(source: string | null | undefined): boolean {
  return normalizeTrustedAvatarUrl(source) !== undefined;
}

// Storage key for a frozen avatar URL (e.g. `developers/<id>/avatars/<sha>.png`),
// or undefined when the source is not a frozen developer asset. Used by
// delete-on-replace and profile-delete cleanup to remove the exact
// unreferenced object — never guess sibling keys (AVIF variants carry a
// different checksum and cannot be derived from the PNG URL).
export function developerAssetKey(source: string): string | undefined {
  try {
    const url = new URL(source);
    if (!isDeveloperAssetUrl(source)) return undefined;
    return url.pathname.replace(/^\//, "");
  } catch {
    return undefined;
  }
}

// Own-prefix check: frozen keys live under the profile they were frozen
// for, so a stored CDN avatar must belong to the writing profile. Foreign
// keys are re-frozen into the writer's own prefix instead of adopted —
// sharing keys across profiles would break exact-key orphan cleanup.
export function isOwnDeveloperAssetUrl(
  source: string,
  developerId: string
): boolean {
  const key = developerAssetKey(source);
  return !!key && key.startsWith(`developers/${developerId}/avatars/`);
}
