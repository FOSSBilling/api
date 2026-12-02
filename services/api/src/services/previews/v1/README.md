# Previews Service

**Base Path:** `/previews/v1`

Read-only lookup of FOSSBilling core preview builds. The core repository's
GitHub Actions workflow uploads one artifact per commit on PR builds and
branch pushes. The artifact is the zip itself (`archive: false`), named
`FOSSBilling-preview-{short_sha}.zip`. Full-SHA lookups query that name.

The current `main` download comes from R2. The workflow writes `digest` and
`commit-sha` to the object's metadata so the API can report the digest of
the zip it serves.

## Endpoints

- **OpenAPI document:** `GET /previews/v1/docs/openapi.json`
- **Reference UI:** `GET /previews/v1/docs`

## Resource Model

- `GET /main` and `GET /pr/{number}` are **pointers** - they always resolve
  to whatever is current.
- `GET /commit/{sha}` with a full SHA is a **fixed point** - one commit,
  permanently addressable (until GitHub's artifact retention expires it).
  Abbreviated SHAs (7+ hex characters) are accepted only when a complete
  artifact scan finds one distinct live preview commit. Multiple commits
  return HTTP 409 (`AMBIGUOUS_COMMIT`); use the full SHA to disambiguate.
  Budget or page-cap exhaustion returns 503; GitHub rate limits return 429.
  An incomplete scan never returns a selected artifact or a 404.
- `pr/{number}`'s handler resolves the PR to its head SHA
  (`GET /pulls/{number}`) and delegates to the same resolver `commit/{sha}`
  uses - one GitHub-facing code path, not two.
- `download_url` differs in kind depending on the resource. `main`'s is the
  permanent public `download.fossbilling.org` URL, embedded directly, since
  it never expires. `pr`/`commit`'s is self-referential - it points back at
  their own `/download` sub-route rather than GitHub's actual signed URL,
  because that URL expires in ~60s and can't be baked into a response with
  any longer cache lifetime; `/download` resolves the real one live on
  each hit.
- `/main` reports `source: "r2"`. It looks up the commit's GitHub Actions
  artifact to fill `run_id`, `artifact_id`, `created_at` and `expires_at`.
  Those fields are `null` if the artifact is missing or expired, or if
  GitHub is unavailable. The R2 download and digest remain available.

## Notes

- `CACHE_KV` stores `/main` and `/pr/{number}` lookups and `not_found`
  results for 60 seconds. `unavailable` results are retried on the next request.
- Full-SHA commit lookups are cached for up to one hour, capped by the
  artifact's remaining lifetime with a safety margin. If the resulting
  TTL falls below KV's 60-second minimum, the lookup is served live. PR
  and commit download routes share their respective metadata caches.
- Abbreviated commit lookups bypass KV reads and writes, including legacy
  prefix entries: a newly built colliding commit must be detected on the
  next lookup. Concurrent prefix lookups share the in-flight scan, but its
  result is never retained. Full-SHA cache behavior is unchanged.
- `GET /pr/{number}/download` and `GET /commit/{sha}/download` always
  resolve GitHub's signed redirect URL live, never cached - it expires in
  about a minute, and Cloudflare KV's 60s minimum TTL leaves no safe margin
  to cache it without risking handing out an already-expired URL.
- GitHub App credentials are required for GitHub reads (shared with
  `versions/v1`); see [API configuration](../../../../README.md#github-app-authentication).
- `DOWNLOAD_BUCKET` (R2 binding) backs `/main` - see `cloudflare.config.ts` for the
  deployment-specific bucket.

### GitHub request budgets

Every previews GitHub request reserves a token from the singleton
`PreviewGitHubBudget` Durable Object before contacting GitHub. This includes
fallback pages, PR head lookups, live download redirects and main enrichment.
Metadata cache hits and R2 downloads spend no tokens. All locations and lookup
keys share a token bucket with a 60-call burst and a refill of 1000 calls/hour.
Each client shares a second bucket with a 12-call burst and 120 calls/hour
refill, so one client cannot spend the whole global burst. IPv4 addresses use
one allowance per address; IPv6 addresses share an allowance per /64, with
IPv4-mapped IPv6 addresses using their IPv4 allowance. Only a SHA-256 digest of
this normalized identity from Cloudflare's connecting IP is stored. Missing or
invalid addresses share one allowance. Idle client buckets expire after 30 minutes.

Each incoming request also has an eight-call ceiling shared across PR head
resolution, artifact fallback, main enrichment and live download resolution.
Exhausting this ceiling returns unavailable rather than a false not-found result.
A match beyond the ceiling requires a cheaper lookup (such as a full commit SHA)
or a later cached result; repeating a cold lookup does not resume its scan.

Abbreviated SHAs and fork-PR resolution remain supported within these budgets.
Exhaustion or budget-service failure stops before another GitHub request and
returns the existing unavailable (503) response, without negative caching an
incomplete lookup. Main enrichment remains optional. These caps bound preview
consumption, rather than guaranteeing remaining quota when other token consumers
are busy. Raising them requires reviewing the shared token's quota allocation.

`cloudflare.config.ts` declares the SQLite-backed `PreviewGitHubBudget` Worker
export. Each Preview gets its own loopback namespace.
