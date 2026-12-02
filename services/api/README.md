# FOSSBilling API Worker

This service is an npm workspace. Run `npm ci` from the [repository root](../../README.md).
The commands below run from `services/api` unless stated otherwise.

This is the API service that acts as the central hub for FOSSBilling instances. It serves version checks, system-wide alerts, the extensions directory, preview builds, and release stats.

The HTTP layer uses [Hono](https://hono.dev) and deploys to Cloudflare Workers. Shared packaging code and several platform capabilities use provider-neutral interfaces; database and specialised storage integrations still use Cloudflare bindings.

## What it does

The worker exposes five services:

- **Versions** (`/versions/v1`)
  The source of truth for FOSSBilling updates. It fetches release data from GitHub, caches it for performance, and helps instances decide if they need to update.

- **Central Alerts** (`/central-alerts/v1`)
  Allows the project to push critical notifications to all FOSSBilling installations—useful for security hotfixes or major announcements.

- **Extensions** (`/extensions/v1`, `/extensions/v2`)
  Owns the complete Extensions domain and its `DB_EXTENSIONS` schema. `v2` is authoritative. `v1` is deprecated; its badge URLs retire on **5 February 2027** ([migration and retirement policy](src/services/extensions/v1/README.md)). The separate Extensions site keeps OIDC/session state but accesses this domain through the
  generated HTTPS API client; it must not bind or migrate `DB_EXTENSIONS`.
  See [`src/services/extensions/v2/README.md`](src/services/extensions/v2/README.md).

- **Previews** (`/previews/v1`)
  Resolves FOSSBilling preview builds — the current main preview and per-PR/per-commit builds produced by FOSSBilling/FOSSBilling's GitHub Actions workflows. Read-only; GitHub Actions and R2 are the sources of truth, not this service.
  See [`src/services/previews/v1/README.md`](src/services/previews/v1/README.md).

- **Stats** (`/stats/v1`)
  Aggregates release data through the versions service's shared releases cache into charts and JSON; a cold cache can trigger a GitHub fetch through that shared path.
  See [`src/services/stats/v1/README.md`](src/services/stats/v1/README.md).

## Architecture

Feature modules live under `src/services/`. Smaller services are flat; larger ones,
such as `extensions/v2`, split into `routes/`, `db/`, `schemas/` and `github/`.

`src/lib/context.ts` exposes caches, environment values, service requests,
rate-limit checks and background-task scheduling. Cloudflare adapters translate
bindings into these capabilities. The Worker entry point supplies the request's
`waitUntil` callback; another host can supply its own task scheduling. Application
helpers use ordinary `Request`/`Response` values rather than Cloudflare `Fetcher`s.

Database code uses Drizzle's D1 driver and some features access R2 or Durable Objects
directly. Moving the API to another host would still require replacing those
integrations. The Node adapters currently provide caches and environment access,
not a complete alternative API runtime.

The API's Durable Object schedules and runs package jobs. It uses the shared ZIP
processor with B2 storage and the Worker's `PACKAGE_IMAGES` binding. The shared
processor accepts storage and image adapters for use in other runtimes.

## APIs

Each service documents its own endpoints and behaviour:

| Service        | Base path                          | Docs                                                                                   |
| -------------- | ---------------------------------- | -------------------------------------------------------------------------------------- |
| Versions       | `/versions/v1`                     | [`src/services/versions/v1/README.md`](src/services/versions/v1/README.md)             |
| Central Alerts | `/central-alerts/v1`               | [`src/services/central-alerts/v1/README.md`](src/services/central-alerts/v1/README.md) |
| Stats          | `/stats/v1`                        | [`src/services/stats/v1/README.md`](src/services/stats/v1/README.md)                   |
| Extensions     | `/extensions/v1`, `/extensions/v2` | [`src/services/extensions/v2/README.md`](src/services/extensions/v2/README.md)         |
| Previews       | `/previews/v1`                     | [`src/services/previews/v1/README.md`](src/services/previews/v1/README.md)             |

Extensions v2 and Previews v1 also publish a live OpenAPI document (`/extensions/v2/docs/openapi.json`, `/previews/v1/docs/openapi.json`) and a reference UI (`/extensions/v2/docs`, `/previews/v1/docs`).

## Configuration

If you're running this yourself, you'll need a few things set up.

### Storage

We use [Cloudflare D1](https://developers.cloudflare.com/d1/) and [KV](https://developers.cloudflare.com/kv/).

- **D1 Database** (`DB_CENTRAL_ALERTS`): Stores the alert messages.
- **D1 Database** (`DB_EXTENSIONS`): Stores the complete Extensions domain.
  Migrations are owned by extensions v2 and applied only from this repository — see [its README](src/services/extensions/v2/README.md#database) for the migration and adoption procedure.
- **KV Namespace** (`CACHE_KV`): Caches GitHub API responses so we don't hit rate limits.
- **KV Namespace** (`AUTH_KV`): Stores the `UPDATE_TOKEN` value for `/versions/v1/update`.
- **R2 Bucket** (`DOWNLOAD_BUCKET`): Shared by versions, previews, and stats for release/preview zips — see [`src/services/previews/v1/README.md`](src/services/previews/v1/README.md) and `cloudflare.config.ts` for the bucket used by each deployment.
- **Durable Object** (`PreviewGitHubBudget`): Token bucket limiting previews GitHub calls. Policy lives in `src/services/previews/v1/budget.ts`.
- **Rate limiters** (`EXTENSION_WRITE_RATE_LIMITER`, `PROFILE_CREATION_RATE_LIMITER`): Edge pacing for extension writes and profile creation. Durable quotas are enforced in D1; see [extensions v2 README](src/services/extensions/v2/README.md#limits-and-budgets).
- **Service binding** (`EXTENSIONS_FRONTEND`): Production-only private binding to the Extensions site Worker, used to purge cached extension pages after mutations. Previews use HTTP instead (see `EXTENSIONS_FRONTEND_URL` below).
- **Cron** (`0 * * * *`): Hourly extension resource maintenance. See [extensions v2 README](src/services/extensions/v2/README.md#revisions-and-retention).

### Environment Variables

Production B2 endpoints, bucket names, and other plaintext deployment settings
are defined in `cloudflare.config.ts`. Store B2 credentials and production email
settings as Cloudflare Workers secrets under **Settings > Variables and Secrets**.
Production deploys preserve existing Worker secrets, including the MXroute
server and username when that provider is configured.

For local development, put operational values and credentials in the ignored
`.dev.vars` file. Document variable names and placeholders, not production values.
Package storage configuration is listed in [PACKAGING.md](src/services/extensions/v2/PACKAGING.md).

- `GITHUB_APP_CLIENT_ID`: Client ID of the FOSSBilling Integrations GitHub App.
- `GITHUB_APP_INSTALLATION_ID`: Its installation ID in the FOSSBilling organization.
- `GITHUB_APP_PRIVATE_KEY`: GitHub's downloaded App private key (PEM), stored as a secret.
- `ASSERTION_SIGNING_SECRET`: Shared HMAC secret used to verify the short-lived bearer assertions minted by the Extensions site. Configure the same value in both Workers; it is never sent to clients.
- `ASSERTION_SIGNING_SECRET_PREVIOUS`: Optional previous HMAC secret accepted during a signing-key rotation.
- `EXTENSIONS_REVALIDATE_SECRET`: Bearer token used for the Extensions site's `POST /api/revalidate`, sent through the `EXTENSIONS_FRONTEND` service binding in production or over HTTP in Previews. Configure the same value in the API and its target directory deployment; it is never sent to browser clients.
- `EXTENSIONS_FRONTEND_URL`: Directory origin used for HTTP cache invalidation when there is no `EXTENSIONS_FRONTEND` service binding. Previews use the staging directory origin from `cloudflare.config.ts`. Set this in `.dev.vars` to reach a local Extensions Worker.
- `EXTENSIONS_EMAIL_PROVIDER`: Production secret managed in the Worker dashboard. Local development and Previews skip sending. Use `mxroute` or `resend` to send moderator notification emails in production, or unset/`disabled` to skip sending.
- `EXTENSIONS_EMAIL_FROM`: Sender address for notification emails (default `noreply@fossbilling.org`).
- `EXTENSIONS_EMAIL_REPLY_TO`: Optional Reply-To address for a monitored inbox. Omit when unset (no Reply-To header is sent) — notification emails do not invite replies.
- `EXTENSIONS_EMAIL_SERVER`, `EXTENSIONS_EMAIL_USERNAME`: Mail server and login used by the MXroute adapter. Required for `mxroute`; unused by `resend`.
- `EXTENSIONS_EMAIL_PASSWORD`: Secret containing the mailbox password for `mxroute` or API key for `resend`.
- `EXTENSIONS_RETENTION_MODE`: `dry-run` (report only) or `compact` (prune old revision bodies). See [extensions v2 README](src/services/extensions/v2/README.md#revisions-and-retention).
- `M2M_ISSUER`, `M2M_JWKS_URL`, `M2M_AUDIENCE`: Issuer, JWKS endpoint, and expected audience for machine-to-machine access tokens minted by the central auth service (`FOSSBilling/auth`). Production values live in `cloudflare.config.ts`; preview environments need them pointed at the issuing preview. See [extensions v2 README](src/services/extensions/v2/README.md#machine-publishing).

The extension-specific settings apply to extensions v2; Versions, Previews and
Stats also use the GitHub App credentials. For the assertion format and the rotation procedure, see [its README](src/services/extensions/v2/README.md#authentication).

### GitHub App authentication

Install **FOSSBilling Integrations** on `FOSSBilling/FOSSBilling` with **Contents**,
**Actions** and **Pull requests** permissions set to **Read-only**. Set the three
`GITHUB_APP_*` runtime values above, using GitHub's downloaded PEM without conversion.
Use separate keys: `api-dev.private-key` for local development,
`api-preview.private-key` for Previews Base, and `api-production.private-key` for
production. All use the same App client and installation IDs.

Octokit manages short-lived installation tokens, restricted to that repository and
those read permissions.

## Development

### Local Setup

After `npm ci`, run `npm exec -- cf workers types` before opening the service in
an editor or running `tsc` directly. It generates Worker types from `cloudflare.config.ts`
into `.cloudflare/types/`. `npm run typecheck` generates the types automatically.

1. Copy `.dev.vars.example` to `.dev.vars`. The example includes the loopback
   storage settings for `cf dev` and placeholders for local authentication.

   If you already have a `.dev.vars` file, replace its package and asset storage
   settings with the local values from the example. Keep your authentication
   credentials. Local machine publishing requires all three `M2M_*` values.
   Use the example values for the central auth service, or set the issuer, JWKS
   URL, and audience for your local setup.

2. Apply migrations to the local D1 databases:

   ```bash
   npm run db:migrate:all:local
   ```

3. (Optional) Store an update token in KV for `/versions/v1/update`:

   ```bash
   npx cf kv keys put UPDATE_TOKEN --local \
     --namespace-id 2750aba268824ff28fc8171cc75f4215 --body "dev-secret"
   ```

4. Spin up the dev server:

   ```bash
   npm run dev
   ```

You can now hit endpoints at `http://127.0.0.1:8787`.

### Testing

We use Vitest. Unit tests run under the Workers pool; Node adapter tests use a separate config.

```bash
npm run test:workers  # workers pool
npm test              # workers + node adapters
```

```bash
npm run typecheck
npm run lint --prefix ../..
```

### Deployment

[CI/CD](../../.github/workflows/ci.yml) uses the pinned shared Cloudflare workflow
from [FOSSBilling/.workflows](https://github.com/FOSSBilling/.workflows), matching
`fossbilling.org`'s Preview URLs, deployment summaries and PR comment history.

Validation and artifact builds run on branch pushes and PRs. A push can deploy only
after workspace validation, the build and D1 migrations succeed. `main` targets
production; other branches target Previews using the resource bindings in
`cloudflare.config.ts` when `isPreview` is true. The configured PR jobs, including forks,
run validation and build checks without forwarding deployment credentials or
applying remote migrations.

Each artifact contains a Worker bundle, its Cloudflare Build Output configuration,
and SQL migrations. Deploy jobs use the prebuilt artifact. Migration jobs read
the D1 UUIDs from that same artifact, check them against `cloudflare.config.ts`,
and apply the packaged SQL. Preview and staging migrations serialize access to the
shared staging databases.

#### Deployment setup

1. Set `CLOUDFLARE_API_TOKEN` as a repository secret and `CLOUDFLARE_ACCOUNT_ID`
   as a repository variable. Configure GitHub `production` and `preview`
   environments, and restrict `production` to `main`.

   Like `fossbilling.org`, this setup trusts repository maintainers with branch
   push access to use the deployment credential. Repository secrets are available
   to workflows those maintainers can modify; environment restrictions and the
   workflow's `main` condition select deployment targets but do not protect a
   repository secret from branch workflows. Fork PR runs do not receive the
   deployment token.

   The token needs `Individual Workers Editor` for `api`,
   `Workers Routes Write` for its zone, and `D1 Read` and `D1 Write` for migrations.
   Also grant `Workers Content Read-Only` at the Workers product scope in the
   FOSSBilling account. The Cloudflare CLI's deployment configuration check
   reads account-level Custom Domain metadata, which does not support per-Worker
   roles. This grants read access to Worker source and configuration across the
   account.
   See [Cloudflare's Workers permissions](https://developers.cloudflare.com/workers/authorization/workers/).
   The Worker edit permission covers both production and Previews. Separate staging data
   and runtime secrets isolate test state, not the deployment credential's authority.

   If branch writers must not have production deployment authority, use protected
   environment secrets with trusted deployment approval instead. That is a
   different access policy, not a requirement of this trusted-maintainer setup.

2. Configure staging D1 databases, KV namespaces and a download bucket in
   the Preview branch of `cloudflare.config.ts`. The checked-in identifiers point to the shared staging
   resources. These identifiers are not credentials.

   The build rejects production resources, duplicate staging IDs, missing bindings
   and malformed identifiers. Previews share staging D1/KV/R2 data. Both targets apply the same D1 migration directories, listed
   in `cloudflare.config.ts`.

3. Configure Preview runtime secrets in the API Worker's **Previews Base** settings.
   Use separate assertion-signing and revalidation secrets, matching both with
   the directory's named `staging` Preview. Set all three `GITHUB_APP_*` values,
   selecting the preview private key (see [GitHub App authentication](#github-app-authentication)). Set M2M issuer,
   JWKS and audience variables there when using a separate test issuer. Production
   secrets are managed on the Worker.
4. Configure required checks for the validation/build jobs, then disable the
   API's Cloudflare Workers Builds Git integration to avoid duplicate deployments.

The workflow compiles the branch's Preview settings into the artifact. Each Preview
receives isolated Durable Object state; the data bindings above are shared staging
resources. The directory's named `staging` Preview at
`https://staging-extensions.fossbilling.workers.dev` uses HTTP API transport.
Preview API cache invalidations also use HTTP (`EXTENSIONS_FRONTEND_URL`),
because service bindings cannot target named Previews; production retains its
private frontend service binding. Previews are available at
`<preview-name>.api.fossbilling.foo` once the parent Worker deployment provisions
the custom domain. The API keeps its `workers.dev` Preview URLs enabled during
the Extensions staging cutover.

The API's fixed `staging` Preview at `https://staging.api.fossbilling.foo` is
refreshed on pushes to `main`, after validation and the artifact build. Its job
verifies that the artifact is for the current `main` commit, applies staging
migrations, and deploys the named API Preview. It checks the public extensions
endpoint and sends `GET /previews/v1/pr/{number}` for a fresh, nonexistent PR.
The lookup must return HTTP `404` with `error.code` set to `NOT_FOUND`. For a
`503`, check the response for budget, GitHub App authentication, or upstream
GitHub errors.
Here `staging` is a named Preview, not a Git branch; its source is `main`.
Register the directory's staging OAuth callback with the dedicated preview client
before testing sign-in.

The Preview API uses a Durable Object alarm for package jobs. Each Preview has
its own dispatcher and job scope in the shared staging database. Package routes
default to `EXTENSION_PACKAGES_MODE=disabled` in the Preview configuration.
Preview notification email is disabled.
See [packaging setup](src/services/extensions/v2/PACKAGING.md)
and [Cloudflare's Preview resource behaviour](https://developers.cloudflare.com/workers/previews/resources/).

The branch-push CI workflow posts Preview deployment results on matching PRs.
The [Cloudflare Events workflow](../../.github/workflows/cloudflare-events.yml) syncs
existing results when same-repository PRs targeting `main` are opened, reopened or
updated. It deletes branch Previews when their Git branches are deleted. The fixed
`staging` name is reserved for the staging job.

#### Local deployment commands

From the repository root, `npm run build:api` builds the production artifact into
`services/api/.cloudflare/output/` without remote writes. To deploy a Preview
manually, authenticate with `cf auth login`, then run from the repository root:

```bash
npm run db:migrate:all:preview --workspace @fossbilling/api
npm run cf-preview --workspace @fossbilling/api -- --preview-name my-preview
```

To deploy an existing Preview artifact, build it with
`npm run build:preview --workspace @fossbilling/api` first and pass `--prebuilt`
alongside `--preview-name`. CI prepares and migrates the matching artifact
automatically. `npm run cf-deploy` applies remote production migrations and
deploys the API and its Durable Objects with `cf deploy`.
