import { canonicalJson, contentManifest } from "../packages/manifest";
import type { ArtifactRow } from "../packages/repository";
import { latestRelease } from "../../../../lib/releases";
import type { ExtensionContent } from "../schemas/extensions";
import { ManifestSchema } from "../schemas/manifest";
import type { DatabaseError } from "../../../../lib/interfaces";

export const ARTIFACT_SELECT = `SELECT a.*, s.extension_identifier, s.profile_generation, s.version, i.source_id AS icon_source_id, i.avif_object_id, i.avif_sha256, i.png_object_id, i.png_sha256, i.svg_object_id, i.svg_sha256
  FROM package_artifacts a JOIN package_sources s ON s.id=a.source_id LEFT JOIN package_icons i ON i.source_id=s.id`;

// All submission, publisher, correction and approval writers use this check.
export async function validatePackageContent(
  db: D1Database,
  id: string,
  developerId: string | undefined,
  content: ExtensionContent,
  callerId?: string
): Promise<DatabaseError | null> {
  id = id.toLowerCase();
  if (!developerId) {
    const ref = await db
      .prepare(
        `SELECT d.id FROM extensions e JOIN developers d ON d.id=e.developer_id WHERE lower(e.identifier)=lower(?) AND (? IS NULL OR d.owner_user_id=?)`
      )
      .bind(id, callerId ?? null, callerId ?? null)
      .first<{ id: string }>();
    if (!ref) return null;
    developerId = ref.id;
  }
  const published = await db
    .prepare(
      `SELECT s.version, a.id FROM package_artifacts a JOIN package_sources s ON s.id=a.source_id WHERE s.extension_identifier=? AND a.published_at IS NOT NULL`
    )
    .bind(id)
    .all<{ version: string; id: string }>();
  const publishedVersions = new Set(
    published.results.map((row) => row.version)
  );
  const publishedIds = new Set(published.results.map((row) => row.id));
  const managed = publishedVersions.size > 0;
  const hasArtifacts = content.releases.some((r) => r.artifact_id);
  const selectedCount = content.releases.filter(
    (r) => r.is_latest === true
  ).length;
  const fail = (message: string): DatabaseError => ({
    code: "CONFLICT",
    message
  });
  if (selectedCount > 1) return fail("Select only one latest release");
  if (
    !managed &&
    !hasArtifacts &&
    !selectedCount &&
    !content.releases.some((r) => r.sha256)
  )
    return null;
  const latest = latestRelease(content.releases);
  if (
    !latest ||
    latest.tag.replace(/^v/, "") !== content.version ||
    latest.download_url !== content.download_url ||
    canonicalJson(latest.requires) !== canonicalJson(content.requires)
  )
    return fail(
      "Version, download and requirements must match the selected latest release"
    );
  if ((managed || hasArtifacts) && !latest.artifact_id)
    return fail(
      "The latest release needs a validated package; upload its ZIP first"
    );
  const artifactIds = [
    ...new Set(
      content.releases.flatMap((release) =>
        release.artifact_id ? [release.artifact_id] : []
      )
    )
  ];
  const rows = await db
    .prepare(
      `${ARTIFACT_SELECT} JOIN developers d ON d.profile_generation=s.profile_generation WHERE a.id IN (SELECT value FROM json_each(?)) AND s.extension_identifier=? AND d.id=?`
    )
    .bind(JSON.stringify(artifactIds), id, developerId)
    .all<ArtifactRow>();
  const artifacts = new Map(rows.results.map((row) => [row.id, row]));
  const versions = new Set<string>();
  for (const release of content.releases) {
    const version = release.tag.replace(/^v/, "");
    if ((managed || hasArtifacts) && versions.has(version))
      return fail("Duplicate release version");
    versions.add(version);
    if (!release.artifact_id) {
      if (release.sha256) return fail("Checksums require a validated package");
      if (publishedVersions.has(version))
        return fail("Published release ZIPs are locked; upload a new version");
      continue;
    }
    if (
      publishedVersions.has(version) &&
      !publishedIds.has(release.artifact_id)
    )
      return fail("Published release ZIPs are locked; upload a new version");
    const artifact = artifacts.get(release.artifact_id);
    if (
      !artifact ||
      artifact.version !== version ||
      artifact.download_url !== release.download_url ||
      artifact.sha256 !== release.sha256
    )
      return fail("Release does not match its package artifact");
    const manifest = ManifestSchema.parse(JSON.parse(artifact.manifest));
    if (canonicalJson(manifest.requires) !== canonicalJson(release.requires))
      return fail("Release requirements do not match its package manifest");
    if (
      release === latest &&
      (content.download_url !== artifact.download_url ||
        canonicalJson(manifest) !==
          canonicalJson(
            contentManifest(id, {
              ...content,
              description: manifest.description
            })
          ))
    )
      return fail("Overview metadata must match the latest package manifest");
  }
  return null;
}

export function packageIconProjection(
  content: ExtensionContent,
  publicAssetBase: string | null
) {
  const artifactId = latestRelease(content.releases)?.artifact_id;
  const fallback = artifactId
    ? content.download_url.replace(/\/download$/, "/icon")
    : null;
  if (!artifactId || !publicAssetBase) return { sql: "?", params: [fallback] };

  // The publication trigger marks new artifacts public after this UPDATE.
  // Match the same extension and developer as the trigger.
  return {
    sql: `COALESCE((
              SELECT ? || '/' || COALESCE(i.svg_object_id, i.png_object_id)
              FROM package_artifacts a
              JOIN package_sources s ON s.id = a.source_id
              JOIN package_icons i ON i.source_id = s.id
              JOIN developers d ON d.profile_generation = s.profile_generation
              WHERE a.id = ? AND s.extension_identifier = lower(extensions.identifier)
                AND d.id = extensions.developer_id
                AND extensions.delisted_at IS NULL
            ), ?)`,
    params: [publicAssetBase, artifactId, fallback]
  };
}
