# Validated extension packages

Authors upload ready-to-install distribution ZIPs, with any compilation already
complete. The API validates each archive and reads its root manifest, then
publishes the original ZIP through the extension publication policy. New extensions require moderator approval; accepted extensions permit self-service updates. It never runs uploaded code
or package build scripts. ZIPs use the private B2 bucket; prepared icons use
the public asset bucket, including icons for pending submissions. Automated tests
use the B2 adapter with mocked S3 responses.
Package routes are disabled by default in Previews. Local development uses its
own package mode and storage.

## Local development and testing

Run `npm run dev` from the repository root. The API and its package dispatcher
run in the same `cf dev` session. Apply local migrations with
`npm run db:migrate:all:local --workspace @fossbilling/api`. The API reads
local authentication settings from `services/api/.dev.vars`.
Use `services/api/.dev.vars.example` to set up the file.

`services/api/cloudflare.config.ts` configures both local buckets. The Cloudflare
Vite plugin serves them through its [local R2 S3 API](https://developers.cloudflare.com/r2/local-development/).
Objects persist under `services/api/.cloudflare/state`. The API uses the same S3
adapter for local and B2 storage. Local storage is unversioned. B2 cleanup
requires an explicit version ID. HTTP storage and asset URLs are accepted
only on loopback addresses with `ENVIRONMENT=development`.

Deployed environments use separate private B2 package buckets:

| Environment | Private package bucket           |
| ----------- | -------------------------------- |
| Production  | `fb-extensions-packages`         |
| Preview     | `fb-extensions-packages-preview` |

Branch Previews share the Preview bucket. Configure their package and asset B2
settings and bucket-restricted keys in **Previews Base** and on existing Previews
individually. Preview builds disable packaging by default. For a dedicated test
Preview, temporarily edit the Preview settings in
`services/api/cloudflare.config.ts`. Set `EXTENSION_PACKAGES_MODE` to `"enabled"`
and add `EXTENSION_PACKAGES_BASE_URL` and `EXTENSION_ASSETS_PUBLIC_URL` as
`bindings.text(...)` values. Use the named Preview's `/extensions/v2` URL and
its asset base URL, respectively.
Run the commands below from the repository root, then discard the temporary edit.

```sh
npm run db:migrate:all:preview --workspace @fossbilling/api
npm run cf-preview --workspace @fossbilling/api -- --preview-name test-packaging
```

From the repository root, `npm test` covers the API routes, Durable Object
dispatcher and D1 repository using mocked S3 responses. A separate local test
exercises the Cloudflare Vite plugin's local R2 S3 endpoint.

## API and review

The OpenAPI reference is available at `/extensions/v2/docs`.

- `POST /extensions/v2/package-uploads` accepts the ZIP byte count, a hex SHA-256,
  and a `target`. Use `{}` for a first submission, `{ id }` for a new release
  of an existing extension, or `{ id, version }` to replace a pending release.
  A version requires an extension ID. The embedded manifest must match any
  supplied target fields. A **200** response contains a reservation or a
  packaging job.
  - `{ "result": { "kind": "upload", "id": "...", "url": "...", "headers": { ... } } }`
    reserves storage quota and provides a five-minute PUT URL. An identical retry
    reuses the active reservation and its expiry.
  - `{ "result": { "kind": "job", "job": { ... } } }` returns an existing packaging
    job. Poll it using `result.job.id`.

  Send the raw ZIP to `result.url` with `result.headers` when an upload is needed.
  The HTTP client supplies `Content-Length` for the fixed-size body.

- `POST /extensions/v2/packages` accepts JSON `{ upload_id }` to confirm a
  direct upload. The API checks its length and checksum metadata before queuing
  validation. To import a public GitHub Release ZIP instead, send
  `{ github_url, target }` to the same endpoint. Use the attached asset URL for
  a specific release tag. The API uses a metadata-only token from its GitHub App
  installation to resolve the public asset ID, size and SHA-256. It supplies a
  short-lived token to the processor for the download request to `api.github.com`.
  The processor follows GitHub's CDN redirect without credentials and verifies
  the ZIP before storing the unchanged bytes. Assets without a GitHub SHA-256
  can use direct upload.
  Both requests return **202** with the job and private status URL in `Location`.
  An active owning developer profile is required. Machine publishers need
  `extensions:push` and an active mapped developer binding.
- `GET /extensions/v2/packaging-jobs/{jobId}` returns `queued`, `processing`, `ready`
  or `failed`. Ready jobs include the artifact; failed jobs include an actionable
  error. Reads require the current owning developer/publisher or a moderator,
  and are never publicly cached. Identical requests reuse queued/completed work.
- `GET /extensions/v2/packages/{packageId}` returns the artifact metadata.
  `/download` serves its ZIP and `/icon` serves its prepared display image.
  Before publication, only the authorized owner, mapped publisher and moderators have access. Delisting
  removes public access.
- `POST /extensions/v2/packages/cleanup` lets moderators reclaim unreferenced
  object reservations older than one day.

Releases carry `artifact_id`, `sha256`, the download URL and manifest requirements.
Submission and publication validate these against the stored artifact. The selected
latest release also supplies the overview's version, download, requirements and
manifest-backed metadata. The directory description defaults to the manifest
description and can be edited independently. Release dates, changelogs, the
README and the source repository link can also be edited without a ZIP upload.

Only one release can have `is_latest: true`. The directory checks “Set as Latest
Release” for every new release, including prereleases. When no release is
selected, the directory uses the newest stable release and falls back to a
prerelease if none is stable. The selection is stored outside the manifest.

## Background processing and provider boundaries

D1 stores the expected target, captured owner/profile generation/ownership epoch,
upload reference and processing result. The job rechecks account ownership and
machine-publisher revocation before processing and before linking the artifact.
The validated manifest is recorded with the artifact.

A Durable Object alarm dispatches jobs in production, locally and in Cloudflare
Previews. Environments with a dedicated D1 database use the default job scope.
Each Preview assigns a stable scope to its jobs in the shared staging D1 database.
The scope also applies to status reads and request deduplication. Before inserting
a job, the API arms recovery, then requests an immediate wakeup once the job is
saved. The alarm processes one job at a time and schedules the next job, retry,
or expired lease. A 20-minute lease protects against duplicate processing.
Temporary failures retry after a minute, with at most three attempts. Invalid
archives and revoked ownership fail immediately. When packaging is enabled, the
hourly maintenance trigger also wakes the dispatcher to recover pending jobs
and jobs whose processing leases have expired.

`processPackagingJob` takes a `PackagingJobRepository` and a preparation callback.
Package preparation takes a `PackageRepository`, `PackageStore` and
`PackageProcessor`. Cloudflare scheduling and binding adapters live under
`src/lib/adapters/cloudflare/`. The `@fossbilling/extension-packaging` workspace
contains ZIP validation, checksum verification, GitHub asset downloads and storage.
The Durable Object uses these routines through the package preparation adapter.
The shared processor takes a storage adapter and an image processor, so another
runtime can reuse it with its own platform bindings.

Jobs interrupted or undelivered for a day are marked expired once no active lease
remains. Terminal jobs are retained for seven days, with at most 256 jobs per owning
account. Cleanup never deletes uploads referenced by active jobs, and reclaims unreferenced staging uploads after one day. Published artifacts
remain immutable and are not removed with job history.

The directory polls private job status and retains a release-job reference across
reloads. The publisher waits for completion before submitting a revision; failed
or timed-out jobs stop publication, and a retry reuses existing work.

## Storage and publication

The package processor checks the uploaded SHA-256 and performs bounded archive validation.
It stores the same bytes under a key reserved for the service, so a still-valid
upload URL cannot change a reviewed artifact. The staging upload is eligible for
cleanup after one day. Identical uploads share one retained ZIP within the same
developer profile generation, extension ID and version. Before processing,
storage quota reserves up to 5 MiB for the validated ZIP and 4 MiB for each
possible icon. The per-account allowance is 256 objects / 512 MiB,
including temporary reservations and prepared images.

A pending submission can reference a different validated artifact for the same
version. Replacing the pending revision invalidates the previous review. The
first publication locks the ZIP for that extension and version in the publication
transaction. Changed files subsequently require a new version. Published
artifacts retain their URLs and checksums.

The archive must contain a root `manifest.json` (UTF-8 without a byte order
mark, up to 256 KiB) and at least one other file. Use the integer `1` for
`manifest_version` and well-formed Unicode in all strings. Limits are 5 MiB
uploaded, 500 entries, and 16 MiB decompressed.
Paths may have up to 1,024 characters and 32 components. The validator checks
CRCs and actual decompressed sizes and rejects encrypted entries, special file
types, unsafe paths, name collisions and corrupt archives. These structural and
integrity checks do not scan for malware. A future scanner can run in the
package processor before the validated bytes are stored.

## Icons

Include at most one root `icon.svg`, `icon.png`, `icon.webp`, or `icon.avif`.
There is no manifest icon field; packages without an icon use the generic icon.
Packaging prepares display images once and stores them in the configured public asset bucket.
Prepared variants stay in memory until they are written to their final asset keys.
The original icon stays unchanged in the ZIP. A new extension receives its permanent
UUIDv7 draft identity after package validation, before the first icon is stored.
The first review submission reuses that draft identity.

The processor uses the pinned `@zeropress/svg-hush` sanitizer for SVG. The ZIP expansion
limit and the sanitizer bound SVG input and output. The `PACKAGE_IMAGES` binding
produces AVIF and PNG variants within 256 × 256 pixels, preserving proportions and
transparency without enlarging small images. Raster inputs are limited to
16,777,216 pixels. Include image transformations in Cloudflare quota estimates.
Requests prefer SVG when present,
otherwise AVIF when explicitly accepted, with PNG fallback. They read stored
images directly and never reopen a ZIP.

All prepared icons, including pending ones, use
`extensions/<extension UUID>/icons/<asset UUID>.<format>` in the public asset bucket.
One asset UUID identifies all format variants; directory-only edits reuse them.
UUID paths are unlisted, not access control: anyone given the direct URL can read
the image before publication. ZIPs and package metadata remain private until published.
The API preview route still checks ownership and returns private cache headers,
`nosniff`, and a sandboxed Content Security Policy.

Icons are uploaded during packaging, with immutable public cache headers. An asset
upload failure fails the job; it never switches to another storage backend.
Publication updates the listing to the existing CDN URL and performs no image copy.
The revision ID is checked before changing the listing URL to avoid overwriting a
newer publication.

## Private B2 package storage

Configure the deployed API with its environment's bucket and
bucket-restricted key:

```dotenv
EXTENSION_PACKAGES_S3_ENDPOINT="https://s3.<region>.backblazeb2.com"
EXTENSION_PACKAGES_S3_BUCKET="fb-extensions-packages"
EXTENSION_PACKAGES_S3_ACCESS_KEY_ID="your-keyID"
EXTENSION_PACKAGES_S3_SECRET_ACCESS_KEY="your-applicationKey"
```

The B2 adapter derives its signing region from the standard
`https://s3.<region>.backblazeb2.com` endpoint for both packages and assets.
Local R2 uses `auto` internally; no separate region settings are needed.

Keep the bucket private. The API key needs read, write and delete-file permissions.
Preview uses its own bucket and credentials. An incomplete S3 configuration or
upstream failure returns 503 rather than silently switching storage backends.

Configure [bucket CORS](https://www.backblaze.com/docs/cloud-storage-cross-origin-resource-sharing-rules)
to allow `PUT` from the directory's origin and these request headers:
`Content-Type`, `Cache-Control`, `x-amz-checksum-sha256`, and `x-amz-meta-sha256`.
Use the production directory origin on the production bucket and the directory
Preview origins that need uploads on the preview bucket. Loopback development
origins are handled by the local R2 endpoint. Configure package buckets to keep
only the latest version of each object so repeated PUTs do not retain old versions.

Uploads and validated ZIPs use `packages/<object-id>` inside the environment's private
bucket. A source upload URL is scoped to that key, PUT, a byte count, and its
SHA-256. Treat the URL as a temporary credential. B2 verifies
`x-amz-checksum-sha256` on the signed PUT. The API confirms size and metadata
via HEAD before the package processor independently verifies the stored bytes. Reads are
bounded to 17 MiB and downloads still go through the permission-checked API.
Images use the separate public asset bucket and its CDN hostname, including
before publication.

Cleanup identifies the stored B2 version and deletes it explicitly. Deleting only
by name would leave billable versions behind. Failed deletion retains the D1
reservation for retry.

## B2 assets and Cloudflare

Configure these on the deployed API; local development uses its local asset bucket:

```dotenv
EXTENSION_ASSETS_S3_ENDPOINT="https://s3.<region>.backblazeb2.com"
EXTENSION_ASSETS_S3_BUCKET="fb-extensions-assets"
EXTENSION_ASSETS_S3_ACCESS_KEY_ID="your-keyID"
EXTENSION_ASSETS_S3_SECRET_ACCESS_KEY="your-applicationKey"
EXTENSION_ASSETS_PUBLIC_URL="https://extensions-assets.fossbilling.net"
```

Restrict the asset key to this bucket with read, write and delete-file permissions.
Pending API previews read these stored objects; cleanup deletes abandoned versions.
Tests mock S3 responses without accessing a real bucket. Public object keys use
`extensions/<extension UUID>/icons/<asset UUID>.<format>`, for example:

```text
https://extensions-assets.fossbilling.net/extensions/019a0000-0000-7000-8000-000000000001/icons/11111111-1111-4111-8111-111111111111.svg
```

The parent is the extension record's UUID, not its public identifier. The icon
record allocates an immutable asset UUID when its display images are prepared.
All format variants share that identity, and directory-only edits reuse the same image URL.
A different source gets a new asset UUID. Uploads set
`Cache-Control: public, max-age=31536000, immutable` and retain each file's SHA-256
in object metadata for verification.
Package source records retain the prepared image keys, so retries and metadata
corrections reuse existing images. Directory pages use direct CDN images with AVIF/PNG `<picture>` fallback,
bypassing the directory image transformer.

The bucket is public. The hostname-scoped Cloudflare response-header rule
`extension_assets_security_headers` adds these headers, including on cached
responses:

```text
Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:
X-Content-Type-Options: nosniff
```

Prepared assets enter this bucket during packaging, before publication. Delisting
stops access through the API, but does not revoke direct image URLs or cached copies.
Keep B2 daily caps and alerts configured for download and transaction charges.

## Production configuration

[services/api/cloudflare.config.ts](../../../../cloudflare.config.ts) declares
bindings, public URLs, B2 endpoints and bucket names, and
`EXTENSION_PACKAGES_MODE=enabled` for production.

| Runtime variables                                                | Purpose                         |
| ---------------------------------------------------------------- | ------------------------------- |
| `EXTENSION_PACKAGES_S3_ENDPOINT`, `EXTENSION_PACKAGES_S3_BUCKET` | Private ZIP storage connection  |
| `EXTENSION_ASSETS_S3_ENDPOINT`, `EXTENSION_ASSETS_S3_BUCKET`     | Public image storage connection |

Store production B2 credentials as Worker secrets.

### Before enabling production

Merging the enablement change triggers the production deployment. Complete these
checks before merging.

1. Confirm the production Worker has the B2 endpoints, bucket names and public
   URLs for production. Supply `EXTENSION_PACKAGES_S3_ACCESS_KEY_ID` and
   `EXTENSION_PACKAGES_S3_SECRET_ACCESS_KEY` as Worker secrets for
   the private package bucket. Supply separate `EXTENSION_ASSETS_S3_ACCESS_KEY_ID`
   and `EXTENSION_ASSETS_S3_SECRET_ACCESS_KEY` for the public asset bucket.
2. Confirm the scoped asset CDN security headers and B2 caps and alerts.
3. In a packaging-enabled Preview, measure admission requests and Durable Object
   alarms separately with near-limit ZIPs and SVG and raster icons. Check CPU,
   processing time, retries, memory failures and storage or image errors.
4. Verify the production upload preflight against the configured S3 endpoint and
   private bucket. Expect HTTP 200, the production directory origin, `PUT`, and
   all four requested headers in the CORS response.

   ```sh
   curl --silent --show-error --max-time 15 --request OPTIONS --dump-header - --output /dev/null \
     --header 'Origin: https://extensions.fossbilling.org' \
     --header 'Access-Control-Request-Method: PUT' \
     --header 'Access-Control-Request-Headers: content-type,cache-control,x-amz-checksum-sha256,x-amz-meta-sha256' \
     "${EXTENSION_PACKAGES_S3_ENDPOINT}/${EXTENSION_PACKAGES_S3_BUCKET}/packages/cors-preflight"
   ```

CI applies the package and job migrations before deploying the Worker.
After migration `0036_validate_uploaded_zips`, unfinished jobs from the retired
manifest rebuild flow fail with `UPLOAD_NOT_FOUND` when processed. Upload a ZIP
through the new flow if the release is still pending. Existing published ZIPs
retain their URLs and checksums.

### After enabling production

Run a controlled smoke test through direct upload, GitHub import, review, and
download. Verify the downloaded SHA-256 and check recorded CPU, job retries and
storage errors before switching the modules publisher to managed packages.

Production requires an HTTPS download URL with the `/extensions/v2` base path,
complete credentials for its private package and public asset buckets, and an HTTPS
public asset URL. An incomplete configuration returns 503. Private package objects
use `packages/<object UUID>` in the selected bucket.
Public image objects use the UUID-based layout described above.

The disabled mode blocks package reads as well as writes. Once managed releases
are published, disabling it also stops their API downloads and private previews;
it is not an upload-only pause switch. Prepared CDN images remain accessible independently, even for pending packages.
