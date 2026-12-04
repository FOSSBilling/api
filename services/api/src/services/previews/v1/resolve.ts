import { singleFlight } from "../../../lib/cache";
import type { PlatformContext } from "../../../lib/context";
import { cachedLookup, DEFAULT_CACHE_TTL_SECONDS } from "./cache";
import {
  findPreviewArtifactByCommitSha,
  resolvePullRequestHeadSha,
  type GithubLookupResult
} from "./github/artifacts";
import type { PreviewGitHub } from "./github/request";
import type { ArtifactPreview } from "./schemas/previews";

export type PreviewLookupResult = GithubLookupResult<ArtifactPreview>;

const COMMIT_CACHE_TTL_SECONDS = 3600;
const WRITE_SAFETY_MARGIN_SECONDS = 5;

function ttlForArtifact(artifact: ArtifactPreview): number {
  const remainingSeconds = Math.floor(
    (new Date(artifact.expires_at).getTime() - Date.now()) / 1000
  );
  if (Number.isNaN(remainingSeconds)) return COMMIT_CACHE_TTL_SECONDS;

  // Leave time for the KV write to land before the artifact expires.
  return Math.min(
    COMMIT_CACHE_TTL_SECONDS,
    remainingSeconds - WRITE_SAFETY_MARGIN_SECONDS
  );
}

export function lookupCommitPreview(
  github: PreviewGitHub,
  sha: string,
  platform: PlatformContext
): Promise<PreviewLookupResult> {
  const cacheSha = sha.toLowerCase();
  const resolve = () => resolveArtifactPreview(github, sha);

  // A prefix can become ambiguous as new builds arrive. Coalesce only
  // concurrent lookups, and check uniqueness again on the next request.
  if (sha.length < 40) {
    return singleFlight(`previews:prefix:${cacheSha}`, resolve);
  }

  return cachedLookup(
    platform.getCache("CACHE_KV"),
    `preview:commit:${cacheSha}`,
    resolve,
    ttlForArtifact,
    platform.waitUntil
  );
}

export function lookupPrPreview(
  github: PreviewGitHub,
  prNumber: number,
  platform: PlatformContext
): Promise<PreviewLookupResult> {
  return cachedLookup(
    platform.getCache("CACHE_KV"),
    `preview:pr:${prNumber}`,
    async () => {
      const head = await resolvePullRequestHeadSha(github, prNumber);
      if (head.status !== "found") return head;

      // Overlay the PR number after reading the shared commit entry.
      const commit = await lookupCommitPreview(github, head.data, platform);
      if (commit.status !== "found") return commit;
      return { status: "found", data: { ...commit.data, pr_number: prNumber } };
    },
    (artifact) => Math.min(DEFAULT_CACHE_TTL_SECONDS, ttlForArtifact(artifact)),
    platform.waitUntil
  );
}

async function resolveArtifactPreview(
  github: PreviewGitHub,
  sha: string
): Promise<PreviewLookupResult> {
  const found = await findPreviewArtifactByCommitSha(github, sha);
  if (found.status !== "found") return found;

  const { data } = found;
  const preview: ArtifactPreview = {
    commit_sha: data.commitSha,
    short_sha: data.commitSha.slice(0, 7),
    pr_number: null,
    run_id: data.runId,
    artifact_id: data.artifactId,
    digest: data.digest,
    size_bytes: data.sizeBytes,
    created_at: data.createdAt,
    expires_at: data.expiresAt,
    download_url: `/previews/v1/commit/${data.commitSha}/download`,
    source: "actions_artifact"
  };
  return { status: "found", data: preview };
}
