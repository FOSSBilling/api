# Previews v1

Base path `/previews/v1`. Use `/docs` for the API reference and
`/docs/openapi.json` for the OpenAPI document.

## Endpoints

| GET path        | Result                                                              |
| --------------- | ------------------------------------------------------------------- |
| `/main`         | Current core preview in R2, with optional GitHub artifact metadata  |
| `/pr/{number}`  | Preview artifact for the PR's current head commit                   |
| `/commit/{sha}` | Preview artifact for a specific commit, subject to GitHub retention |

Each route also has a `/download` suffix that redirects to its ZIP. The main
preview uses a public R2-backed URL. PR and commit download routes resolve a
fresh signed GitHub URL, which expires after about a minute.

A full commit SHA can look up the exact artifact name. A prefix of at least
seven hexadecimal characters requires a complete scan for a unique live
commit. Ambiguous prefixes return `409 AMBIGUOUS_COMMIT`. An incomplete scan
returns an error, typically `503` for a budget or page cap and `429` for a GitHub
rate limit.

## Cache and storage

`CACHE_KV` caches main and PR metadata and completed not-found lookups for
60 seconds. Full-SHA results can be cached for up to an hour, with a safety
margin before the artifact expires. Prefix lookups share in-flight work and
are resolved again on subsequent requests. Signed redirects and unavailable
results are excluded from caching.

`DOWNLOAD_BUCKET` stores the main preview ZIP. The API reads its `digest` and
`commit-sha` object metadata. GitHub enrichment is optional for `/main`, and
the R2 download remains available when GitHub fails.

### GitHub request budgets

`PreviewGitHubBudget` limits actual GitHub calls, including signed redirect
resolution and main enrichment. Each Preview has its own Durable Object.

| Limit           | Burst or maximum | Refill     |
| --------------- | ---------------- | ---------- |
| Global          | 60 calls         | 1,000/hour |
| Per client      | 12 calls         | 120/hour   |
| Per API request | 8 GitHub calls   | None       |

A client is one IPv4 address or one IPv6 /64. Invalid or missing IPs share a
bucket. The budget stores hashed client identifiers and expires idle buckets
after 30 minutes. Use a full SHA when a prefix scan exhausts its budget. See
[GitHub App setup](../../../../README.md#github-app-authentication) for credentials.
