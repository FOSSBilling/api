import type { StoredObject } from "@fossbilling/extension-packaging/store";
import { developerAssetKey } from "./trust";

// Pure orphan decision for the one-shot avatar sweep: a stored key is an
// orphan when no profile references it AND it is older than the age gate.
// Keys without a reported LastModified are never orphans — without a
// timestamp there is no safe way to exclude the pre-freeze race (a key
// written seconds ago for an upsert that has not landed yet).
export function findAvatarOrphans(
  stored: StoredObject[],
  referencedAvatarUrls: (string | null | undefined)[],
  nowMs: number,
  olderThanMs: number
): string[] {
  const referenced = new Set<string>();
  for (const url of referencedAvatarUrls) {
    if (!url) continue;
    const key = developerAssetKey(url);
    if (key) referenced.add(key);
  }
  const orphans: string[] = [];
  for (const { key, lastModified } of stored) {
    if (referenced.has(key)) continue;
    if (!lastModified) continue;
    const modifiedMs = Date.parse(lastModified);
    if (!Number.isFinite(modifiedMs)) continue;
    if (nowMs - modifiedMs >= olderThanMs) orphans.push(key);
  }
  return orphans;
}
