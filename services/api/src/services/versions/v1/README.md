# Versions v1

Base path `/versions/v1`. Serves release and update metadata from GitHub.

## Endpoints

| GET path                     | `result` on success                                    |
| ---------------------------- | ------------------------------------------------------ |
| `/`                          | Release objects keyed by version                       |
| `/latest` or `/{version}`    | Newest release by SemVer, or the requested release     |
| `/build_changelog/{current}` | Combined changelog for newer releases, newest first    |
| `/count`                     | Number of available releases                           |
| `/update`                    | Confirmation that fresh release data was written to KV |

Successful public reads return `result`, `error_code: 0`, `message: null` and
`stale`. A release object has the following fields.

```json
{
  "version": "0.8.9",
  "released_on": "2026-10-23T18:03:20Z",
  "minimum_php_version": "8.3",
  "download_url": "https://download.fossbilling.org/releases/0.8.9/FOSSBilling-0.8.9.zip",
  "size_bytes": 30614584,
  "is_prerelease": false,
  "github_release_id": 402664697,
  "changelog": "## 0.8.9",
  "digest": "sha256:f0b1ac0b59b119c3ccccebd4318a5a6e8e5fcb962dec55b272d42372c9e3dbd4"
}
```

The example shortens the changelog. The digest comes from R2 metadata for
mirrored downloads and from the GitHub asset for GitHub downloads. A missing
digest is `null`.

## Caching and downloads

Release data is stored in `CACHE_KV` for 24 hours. Successful public responses
are edge-cached for five minutes and may stay visible for that window after
`/update`. The public cache is shared across authorization header values.
Error responses use `Cache-Control: no-store`.

`/`, `/latest` and `/{version}` send `Vary: User-Agent`. When a mirror exists,
FOSSBilling clients at 0.8.7 or later receive the R2 URL and its digest. Other
clients receive the GitHub asset URL. The edge cache groups clients by these
two behaviours. Releases before 0.8.0 are served from GitHub.

## Refresh and errors

`GET /update` requires a bearer token stored as `UPDATE_TOKEN` in `AUTH_KV`.
It returns `500` when a refresh cannot write usable fresh data. A successful
write with incomplete upstream data can include a warning.

Public reads can return `stale: true` when refresh fails and previous release
data is available. If GitHub fails and no cached data can be served, public
reads return `503`. Otherwise, an invalid changelog version returns `400` and
a missing release returns `404`. Errors include `result: null`, `error_code`
and `message`. GitHub errors can also include `details.http_status` and
`details.error_code`.

For uncached reads and refreshes, see the [GitHub App setup](../../../../README.md#github-app-authentication).
