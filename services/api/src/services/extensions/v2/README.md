# Extensions v2

**Base Path:** `/extensions/v2`

Self-service extension publishing, developer-profile ownership, moderation, and browsing published extensions.

Only the API Worker binds and migrates `DB_EXTENSIONS`. The Extensions site manages its own OIDC sessions and accesses extension data through the generated HTTPS client.

## Endpoints

- **OpenAPI document:** `GET /extensions/v2/docs/openapi.json`
- **Reference UI:** `GET /extensions/v2/docs`

## Directory Identity

Extensions and developers have a generated UUIDv7 `id`, a globally unique public `identifier` and an editable display `name`. Creation requests supply `identifier`. Database relationships and machine publisher bindings use UUIDs.

Public extension and developer URLs use identifiers. The moderator-only `/developers/{id}/history` route takes the developer UUID so audit records remain accessible after profile deletion.

The package manifest's `id` is the public extension identifier. Staged package sources store it as `extension_identifier` because a package can be prepared before its listing exists.

## Manifest contract

New v2 writes use the [FOSSBilling manifest v1 fields](https://github.com/FOSSBilling/modules/blob/main/manifest.schema.json): `manifest_version: 1`, `type: "module"` (replacing `mod`; standalone `hook` entries require manual reclassification), `author: {name, url?}`, a string `license`, optional `homepage_url` (replacing `website`), and `requires: {fossbilling, php, modules?}`. IDs allow lowercase letters, digits, underscores, and hyphens, up to 64 characters. Names are limited to 100 characters, descriptions to 500, and versions use SemVer without a `v` prefix.

Icons are discovered by convention: include one of `icon.svg`, `icon.png`, `icon.webp`, or `icon.avif` at the package root. The manifest and publishing input have no icon field. Public responses may include a computed `icon_url` for display; it is not editable. Directory packages without an icon return a generic fallback.

API publishing fields `readme`, `source`, `download_url`, and `releases` remain alongside the manifest metadata. Each release carries its own `requires` object instead of `min_fossbilling_version`. Constraints are retained verbatim, including Composer ranges and module dependencies; package CI remains responsible for semantic constraint/license validation. The API adds size bounds to metadata (author names: 200 characters; license and requirement strings: 1,000; URLs: 2,048).

`requires.fossbilling` is mandatory. `requires.php` is an optional additional restriction: when omitted, FOSSBilling’s PHP requirements apply; when supplied, both the core and extension constraints must be satisfied.

`author` is package attribution. `developer` identifies the authenticated owner and remains controlled by the API; an author field never grants ownership.

The v1 adapter exposes legacy field names and derives a minimum SemVer version
from each release's FOSSBilling requirement. A release with no representable
minimum needs manual correction. The API and Extensions site share
`extensions` and `developers` cache tags.

## Lifecycle

An extension exists from `POST /extensions`, not from approval. There is no separate submission record.

- `POST /extensions` creates the record and reserves its public identifier. It stays out of public listings until its first revision is approved.
- `PUT /extensions/{id}` publishes owner updates immediately after initial acceptance (`200`, `status: published`). Never-published extensions and machines without both publication permissions create pending proposals (`202`, `status: pending`). At most one pending proposal per extension; resolve it or replace that exact proposal before a new write.
- `PUT /extensions/{id}/revisions/{revisionId}` lets the active owner replace that pending revision; see [Editing a pending submission](#editing-a-pending-submission).
- `DELETE /extensions/{id}` withdraws an unpublished extension and releases its public identifier. Published extensions cannot be withdrawn by owners.
- `POST /extensions/{id}/revisions/{revisionId}/approve` publishes. `reject` leaves published content untouched.
- `POST /extensions/{id}/delist` (moderator-only) hides a published extension for cause without deleting content or history. `POST /extensions/{id}/relist` restores it. Both accept `?notify=false`.
- `POST /extensions/{id}/moderator-correct` (moderator-only) fixes live extension content corruption without waiting for the author. Legacy listings without managed releases accept just `readme` and `correction_note` to update the README while preserving the rest of the published listing. The existing full correction payload remains available. Both forms write a published revision with `publication_method: moderator_correction`, leave `published_at` and ownership untouched, and require a published, listed extension with no pending revision (409 otherwise). There is no `?notify` option or author email.

An edit can change the display `name`, but cannot change the public `identifier` or move the extension to another developer. A user owns at most one developer profile, so no request body names one.

### Editing a pending submission

`PUT /extensions/{id}/revisions/{revisionId}` replaces pending content using the same body as `PUT /extensions/{id}`. Only an active human owner can call it, including for publisher-created submissions. The replacement records that owner as `submitted_by` and counts toward their pending-revision and write limits.

The replacement has a new `revision_id` and the canonical `identifier`. It publishes immediately for an accepted extension (`200`, `status: published`); a never-published extension stays pending (`202`, `status: pending`). The supplied revision must still be pending at the current ownership epoch. A stale or reviewed revision returns `409`; a changed publication token returns `412`.

Deletion and insertion run in one transaction: a failed write keeps the original pending revision. The new ID prevents stale edits or moderator decisions from applying to the replacement. Decided history remains intact; accepted owner replacements update published content in the same transaction.

### Publication preconditions

Both content `PUT` routes and `POST /extensions/{id}/moderator-correct` require `If-Match` from the same owned detail read used to construct the update. Use the quoted `published_revision_id`, or `"none"` when that field is null. Owned detail also returns this value as `ETag`. The API checks it atomically with the revision write and publication. Missing headers return `428`, malformed tokens `422`, and changed published content `412 PRECONDITION_FAILED`, with no write. On `412`, reload and merge the content before rebuilding the request; never retry a stale payload with a new token.

`published_at` on an extension remains its first acceptance time. Updates preserve delisting, ownership, package/version locks, write limits and revision history. Immediate publications do not send moderator decision emails.

## Reads

`GET /extensions/{id}` and `GET /developers/{id}` are role-aware: anonymous callers get the published projection; owners and moderators get the full object. For anonymous extension reads, 404 hides drafts and delisted rows. Registered publishers with `extensions:push` get the owned projection only for their mapped developer, including hidden content; these responses are private and uncached.

`GET /extensions?scope=` selects the projection:

- `public` (default, anonymous allowed): published extension cards.
- `mine`: caller's own extensions.
- `all` (moderator only): every extension, filterable by `status` (`published`, `delisted`, `unpublished`) and `q` (case-insensitive id substring).

Owner and moderator lists include the submitted title as `pending_revision.name` when the stored revision is readable and within the content size limit. Use the extension identifier when the title is unavailable. Detail reads also include the full revision content.

Owner/moderator extension reads return four independent fields, not a derived status:

| `published` | `pending_revision` | `last_review` | Meaning                             |
| ----------- | ------------------ | ------------- | ----------------------------------- |
| `null`      | set                | `null`        | Awaiting first review               |
| `null`      | set                | rejected      | Rejected, already resubmitted       |
| `null`      | `null`             | rejected      | Rejected; edit and resubmit         |
| set         | `null`             | either        | Accepted; last review is historical |
| set         | `null`             | `null`        | Live, adopted from pre-v2 directory |
| set         | set                | either        | Live, edit awaiting review          |

`delisted` is orthogonal to all three: it hides the row from public reads without touching them. Adopted rows have no revisions; a live extension with no review history is normal.

`GET /extensions/{id}/revisions` lists one extension's history (owner/moderator, newest first). `GET /revisions` is the global review queue (moderator only, `?status=` defaults to `pending`, oldest first). `GET /developers?scope=` (`all` default, `unapproved` for the queue; `?status=` stays as a deprecated alias and 422s when it disagrees with `?scope=`) and `GET /developers/claims?scope=` (`mine`, `pending`) follow the same pattern. `PATCH /users/me` returns the full account projection, like `GET /users/me`.

`GET /users/me/github` returns the active caller's linked GitHub login and their last stored organization snapshot if it is still fresh. The organization list is null when there is no linked login or the snapshot is unavailable or expired.

Anonymous detail reads are cacheable (`Cache-Control: public`); detail reads that vary by caller send `Vary: Authorization`.

## Pagination

All v2 lists use opaque keyset cursors: `?limit=` (1–100, default 50) with `?cursor=` from the previous page's `pagination.next_cursor`. Envelope is always `pagination: {next_cursor, has_more}`. An invalid cursor returns `INVALID_CURSOR` (422); restart from the first page. List items omit `readme`, `releases`, and `requires`; fetch `GET /extensions/{id}` for detail.

## Authentication

The Extensions site issues HS256 bearer assertions valid for at most 60 seconds.
Account assertions use issuer `fossbilling-extensions`, audience
`fossbilling-api/extensions-v2`, purpose `user-authentication` and protocol version
`1`. The Worker verifies them with its
[shared signing secret](../../../../README.md#environment-variables).

`PUT /users/me/identity` accepts purpose `identity-sync` with `body_sha256` set to
the lowercase hex SHA-256 of the exact UTF-8 request bytes. Missing or invalid
credentials return `401`. An account assertion or a mismatched body hash on this
route returns `403`. Payload schema errors return `422`.

GitHub organization evidence requires a future RFC 3339 expiry with `Z` or a
numeric UTC offset, seconds `00` to `59` and up to nine fractional digits.
The API discards invalid or expired evidence and stores accepted expiries in
UTC at millisecond precision, capped at one hour.

### Rotating the shared secret

`ASSERTION_SIGNING_SECRET_PREVIOUS` is accepted only as a temporary rotation window:

1. Set the API's `ASSERTION_SIGNING_SECRET_PREVIOUS` to the current value.
2. Replace the API's active `ASSERTION_SIGNING_SECRET`.
3. Replace the Extensions site's active secret.
4. After at least 65 seconds, verify traffic and remove the previous secret.

## Machine publishing

Machine clients authenticate with the central auth service's `client_credentials`
grant and `resource=https://api.fossbilling.net`. The API verifies each RFC 9068
JWT (`typ: at+jwt`, EdDSA) locally against the issuer's JWKS. Issuer-side
revocation takes effect when the token expires, within 10 minutes.
[Worker configuration](../../../../README.md#environment-variables)

`extensions:push` permits owned extension detail reads, `POST /extensions`, `PUT /extensions/{id}` and package preparation. Immediate updates to accepted extensions additionally require **both** token scope `extensions:publish` and local binding `can_publish: true`. Without either publication permission, writes remain pending. First publication always requires a moderator, even with both grants. Machine tokens cannot approve/reject revisions, replace pending revisions, delist/relist or use account and ownership routes. Other public reads retain their anonymous projection.

Bindings are tied to the developer's ownership epoch. Transfers make them stale; a moderator must re-register the client. Each content read/write rechecks the mapping, active owner and epoch. Publication also rechecks `can_publish` atomically.
A moderator registers a client with `PUT /m2m/clients/{client_id}` (`developer_id`, `can_publish`) and lists bindings with `GET /m2m/clients`. Deleting the binding with `DELETE /m2m/clients/{client_id}` blocks the client's next write. Each binding has an internal `m2m:<client_id>` user for revision attribution.

Machine publications use `publication_method: machine_publish`, with no reviewer or review timestamp. Write limits apply per client and per developer.

Provisioning spans both repos: create the client and its scopes/resource link in the auth service (see its operations README), then register the mapping here.

## Directory cards

Public `GET /extensions` cards include `fossbilling_requirement` when the listed version declares a FOSSBilling constraint. The value preserves the full declared range. PHP and module requirements are available on the detail endpoint.

## Public badges

`GET /extensions/v2/extensions/{id}/badges/{type}` returns a public SVG. Types are `version` (latest release tag), `fossbilling` (that release's full `requires.fossbilling` string), and `license` (package license). Requirements are displayed unchanged, including upper bounds, exclusions, and compound ranges.

For example: `/extensions/v2/extensions/branding/badges/fossbilling?color=green`. The optional `color` accepts badge-maker colors, up to 100 characters; unrecognized values use the library's default color. Badges are cached for five minutes in browsers and one hour at the CDN, matching v1.

Missing, unpublished, and delisted extensions return 404. Unsupported badge types or color lengths outside 1–100 return 422; unusable stored badge fields return 409 for manual correction. With no releases, version and requirement badges show `unknown`; license badges still work.

Legacy v1 badge URLs are temporarily rewritten to these endpoints by Cloudflare until 5 February 2027. The old minimum-version URL now displays the full requirement. Use v2 URLs for new embeds; see [v1 retirement](../v1/README.md).

## Ownership verification

For organization developer IDs, GitHub membership auto-verifies only against a valid, unexpired membership snapshot. A fresh snapshot without the org is a confirmed mismatch. Missing, malformed, or expired evidence is inconclusive: the profile stays unapproved and claims stay pending for manual review. `github_org_verified` absent or `null` is a review signal, not proof.

## Notification emails

Revision approve/reject, delist/relist, developer approve, and claim approve/reject email the affected author unless the moderator passes `?notify=false`. Bot decisions use the same path, marked with an `[auto policy=…]` `review_note` prefix.

Recipients: developer `contact_email`, falling back to the owning account's email; claim decisions go to the claimant's account email. Sending is best-effort via `waitUntil` and never fails the write; the result carries `notified: boolean`. See `email/` for the provider abstraction (`mxroute`, `resend`, `disabled`) and the [Worker configuration](../../../../README.md#environment-variables) for `EXTENSIONS_EMAIL_*`.

## Limits and budgets

Content writes (`POST /extensions`, `PUT /extensions/{id}`, moderator-correct) count the raw request stream before JSON parsing. Raw limit is **512 KiB** (`413 BODY_TOO_LARGE`); normalized JSON content limit is **256 KiB**. New slug ids are at most 64 characters.

`EXTENSION_WRITE_RATE_LIMITER` paces IP and account attempts at 60/minute, including validation failures. It is approximate edge pacing, not the durable quota. Missing pacing fails closed (`503 ADMISSION_UNAVAILABLE`).

Migration `0026_resource_bounds.sql` enforces accepted-write and retained-resource limits inside the write transaction:

| Resource                              | Account | Developer |
| ------------------------------------- | ------- | --------- |
| Accepted revisions per rolling minute | 5       | 5         |
| Accepted revisions per rolling day    | 50      | 50        |
| Retained content bytes                | 25 MiB  | 25 MiB    |
| Extension records                     | 100     | 100       |
| Revision metadata records             | 1,000   | 1,000     |

Minute/day exhaustion returns `429` (`WRITE_RATE_MINUTE` / `WRITE_RATE_DAY`, `Retry-After` 60 / 86400). Retained quota exhaustion returns `409 RESOURCE_QUOTA`. Withdrawing an unpublished extension releases stored bytes and record counts, not accepted-write allowance. Pending budget: ten revisions per submitter, one per extension. See `resource-limits.ts` for the mirrored policy values.

Claim verification is budgeted before contacting GitHub: 3 attempts per account and per developer id per 60 seconds, plus 300 aggregate attempts per hour (migration `0024`). Exhaustion returns `429 RATE_LIMITED`. Mismatches and upstream failures do not refund attempts.

`PUT /developers/me` allows 20 successful writes per account per rolling 24 hours (migration `0025`). Exhaustion returns `429 PROFILE_MUTATION_RATE_LIMITED` with `Retry-After: 86400`. Identical submissions preserve approval and skip the write.

Profile approval binds to the reviewed revision: owner/moderator reads include `profile_generation` and `content_revision`; `POST /developers/{id}/approve` requires both as `expected_generation` / `expected_revision` (migration `0027`). Changed profiles return 409; missing/invalid tokens return 422. Every meaningful edit clears manual approval.

## Revisions and retention

Revision status is `pending`, `published` or `rejected`. Published revisions carry `published_at` and `publication_method` (`moderator_review`, `moderator_correction`, `owner_update`, `machine_publish`, or `legacy_unknown`). `reviewer_id`, `reviewed_at` and `review_note` describe moderator decisions separately. `last_review` remains the latest actual moderation outcome (`approved` or `rejected`), even after a later self-service publication; it is not the current extension status.

`GET /revisions` and `GET /extensions/{id}/revisions` return summaries (`name`, `version`, `description`, decision metadata, `content_bytes`, `content_available`, `content_hash`, `compacted_at`), never content bodies. Fetch `GET /extensions/{id}/revisions/{revisionId}` for full content (owner/moderator). A compacted revision returns `content: null` with its hash and timestamp. Oversized legacy bodies return `409 CONTENT_UNAVAILABLE`; their summaries report `content_available: false`.

Scheduled maintenance runs hourly, handling at most 20 bodies and 500 expired ledger rows per run. Retention defaults to `dry-run` (report only); only `EXTENSIONS_RETENTION_MODE=compact` compacts decided bodies older than 180 days (using publication time, or review time for rejections) to `{}`. Pending bodies and the published revision are always protected. Inventory totals are logged after each run. `db/resource-inventory.sql` is a manual read-only reconciliation query.

## Database

Uses D1 binding `DB_EXTENSIONS`, shared with v1 (read-only there). This service owns the schema. Apply migrations only from this repository with `npm run db:migrate:extensions-v2:local` / `:remote`.

- `0038`: adopts self-service publication for all existing published extensions, maps historical `approved` revisions to `published`, preserves bodies/rowids/accounting/triggers, and adds separate publication metadata. Known machine auto-approvals retain their note but no longer appear as moderator reviews; other historical publications use `legacy_unknown`. Apply this migration and deploy the API before deploying the matching site and publisher. Both callers require the new owned projection and conditional PUT contract.
- `0020`: guard check; fails if an adopted developer id shadows a static route (`me`/`claims`/`unapproved`).
- `0021`: rebuilds `extensions`, replaces `extension_submissions` with `extension_revisions`. Ordering is load-bearing (never drop a table with children); covered by `migrations.test.ts`. Refuses unmigratable data with named checks:

| Failure                                       | Meaning                                                 |
| --------------------------------------------- | ------------------------------------------------------- |
| `extension_ids_must_not_differ_only_by_case`  | Two ids collide under `idx_extensions_id_nocase`        |
| `extension_references_must_resolve`           | An extension names a developer id with no developer row |
| `submissions_must_name_an_existing_developer` | A submission names a developer id with no developer row |
| `submission_target_ids_must_not_be_reserved`  | A submission targets a reserved static-route id         |

Reconcile and re-run; the migration touches nothing before these checks.

### Importing legacy manifest data

Before applying [migration 0029](db/migrations/0029_align_manifest.sql) to an
existing dataset, run the read-only [manifest preflight](db/manifest-preflight.sql).
Correct reported extension IDs and release indexes using the original package
metadata. For collections already over quota, place reviewed, ID-scoped SQL
corrections at `MANUAL_MANIFEST_CORRECTIONS` in the migration. It applies
corrections and validates them atomically, rolling back on
`manifest_data_requires_manual_correction`.

After migration, run [resource inventory reconciliation](db/resource-inventory.sql)
before reopening writes. Deploy the matching API alongside the schema change,
and update generated clients and publishers for the manifest v1 contract.
Historical revisions keep their audit bodies. Legacy pending revisions need
resubmission under the new contract before approval.

## Code layout

See the [API service layout](../../../../AGENTS.md#service-layout).

## Directory-built packages

See [PACKAGING.md](./PACKAGING.md) for upload and build behavior, local testing,
and production storage setup.
