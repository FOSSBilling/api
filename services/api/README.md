# FOSSBilling API Worker

The API runs on Cloudflare Workers with [Hono](https://hono.dev). Use the
[repository quickstart](../../README.md#local-development) to install dependencies
and start local development. Run the commands on this page from `services/api`.

## APIs

| Service                                                    | Base path            | Purpose                                                         |
| ---------------------------------------------------------- | -------------------- | --------------------------------------------------------------- |
| [Versions](src/services/versions/v1/README.md)             | `/versions/v1`       | Release and update metadata                                     |
| [Central Alerts](src/services/central-alerts/v1/README.md) | `/central-alerts/v1` | Notices for specific FOSSBilling versions                       |
| [Extensions v2](src/services/extensions/v2/README.md)      | `/extensions/v2`     | Extension publishing, moderation and browsing                   |
| [Extensions v1](src/services/extensions/v1/README.md)      | `/extensions/v1`     | Deprecated extension API. Badge URLs retire on 5 February 2027. |
| [Previews](src/services/previews/v1/README.md)             | `/previews/v1`       | FOSSBilling core preview build lookups                          |
| [Stats](src/services/stats/v1/README.md)                   | `/stats/v1`          | Release charts and JSON                                         |

Extensions v2 and Previews v1 serve the OpenAPI document at `/docs/openapi.json`
and the reference UI at `/docs`, relative to their base paths.

## Architecture

[`src/app/index.ts`](src/app/index.ts) routes requests to `src/services/`.
Cloudflare adapters in `src/lib/adapters/cloudflare/` supply platform bindings.
The API's Durable Object runs package jobs using the shared ZIP processor, B2
storage and the `PACKAGE_IMAGES` binding. See [service layout](AGENTS.md#service-layout)
and [package storage](src/services/extensions/v2/PACKAGING.md).

## Configuration

[`cloudflare.config.ts`](cloudflare.config.ts) is the source for bindings,
resource IDs and the Workers compatibility date. The two D1 databases store
central alerts and extension data. `CACHE_KV` holds shared caches, `AUTH_KV`
holds the versions update token, and `DOWNLOAD_BUCKET` backs mirrored releases
and the current core preview.

Store production credentials in the Worker's **Settings > Variables and
Secrets**. Use [Previews Base](#deployment-setup) for Preview credentials and
[`.dev.vars.example`](.dev.vars.example) for local setup.

### Environment variables

- `ASSERTION_SIGNING_SECRET` must match the Extensions site's secret. For
  `ASSERTION_SIGNING_SECRET_PREVIOUS`, follow the [rotation steps](src/services/extensions/v2/README.md#rotating-the-shared-secret).
- `EXTENSIONS_REVALIDATE_SECRET` is optional and must match the Extensions
  site's value to purge cached pages after writes. Production calls the private
  `EXTENSIONS_FRONTEND` binding. Previews and local development use
  `EXTENSIONS_FRONTEND_URL` over HTTP.
- `M2M_ISSUER`, `M2M_JWKS_URL` and `M2M_AUDIENCE` identify the issuer for
  [machine publishing](src/services/extensions/v2/README.md#machine-publishing).
  Production values are in `cloudflare.config.ts`.
- `EXTENSIONS_EMAIL_PROVIDER` enables production notifications with `mxroute`
  or `resend`. Set `EXTENSIONS_EMAIL_PASSWORD` to the mailbox password or API
  key. MXroute also needs `EXTENSIONS_EMAIL_SERVER` and
  `EXTENSIONS_EMAIL_USERNAME`. `EXTENSIONS_EMAIL_FROM` defaults to
  `noreply@fossbilling.org` and `EXTENSIONS_EMAIL_REPLY_TO` is optional.
- `EXTENSIONS_RETENTION_MODE` controls
  [revision compaction](src/services/extensions/v2/README.md#revisions-and-retention).
  The hourly maintenance job defaults to `dry-run`.

### GitHub App authentication

Install **FOSSBilling Integrations** on `FOSSBilling/FOSSBilling` with read-only
**Contents**, **Actions** and **Pull requests** access. Set
`GITHUB_APP_CLIENT_ID`, `GITHUB_APP_INSTALLATION_ID` and
`GITHUB_APP_PRIVATE_KEY` for Versions, Previews, Stats and Extensions v2.
Extensions v2 uses the App for GitHub ownership lookups and package imports.
Use GitHub's downloaded PEM and a separate key for local development,
Previews Base and production. All three use the same App client and
installation IDs.

## Development

### Local setup

Follow the [repository quickstart](../../README.md#local-development). Fill in
`.dev.vars` for the features you use. Local package storage uses R2, and local
machine publishers need all three `M2M_*` values. The root `npm run typecheck`
also regenerates `.cloudflare/types/`.

To test `/versions/v1/update`, put a development token in local `AUTH_KV`. Use
the `AUTH_KV` ID from the production resource map in `cloudflare.config.ts`
because local development simulates that map.

```sh
npm exec -- cf kv keys put UPDATE_TOKEN --local \
  --namespace-id 2750aba268824ff28fc8171cc75f4215 --body "dev-secret"
```

### Testing

`npm run test:workers` runs the Workers tests and `npm run test:node` runs the
Node adapter tests. Run the [full project checks](../../README.md#checks) from
the repository root.

## Deployment

[CI/CD](../../.github/workflows/ci.yml) validates PRs and builds artifacts.
Pushes to `main` deploy production and refresh the named `staging` Preview.
Branch pushes other than `main` and the reserved `staging` branch deploy their
own Previews. CI applies the SQL packaged with each artifact before deployment
and serializes migrations for the shared staging databases. PR runs validate
and build without deployment credentials.
[Cloudflare Events](../../.github/workflows/cloudflare-events.yml) syncs branch
Preview results to matching PRs and cleans up deleted branches.

### Deployment setup

1. Configure the repository secret `CLOUDFLARE_API_TOKEN` and repository
   variable `CLOUDFLARE_ACCOUNT_ID`. Set up GitHub's `production` and `preview`
   environments and restrict `production` to `main`. Branch maintainers can
   modify workflows that use repository secrets, so give branch write access
   only to maintainers trusted with this deployment token.
2. Grant the token `Individual Workers Editor` for `api`, `Workers Routes Write`
   for its zone, and `D1 Read` and `D1 Write` for migrations. Also grant
   `Workers Content Read-Only` at the Workers product scope because the CLI
   reads account-level Custom Domain metadata. The token can deploy both
   production and Previews. [Cloudflare Workers permissions](https://developers.cloudflare.com/workers/authorization/workers/)
3. Configure Preview secrets under **Previews Base**, including the preview
   GitHub App key and separate assertion and revalidation secrets that match
   the staging Extensions site. Previews send cache invalidation over HTTPS to
   `https://staging.extensions.fossbilling.foo/api/revalidate`. Update existing
   Previews separately when rotating secrets. Configure the `M2M_*` values for
   any test issuer.
4. Require the validation and build checks in GitHub and disable the Workers
   Builds Git integration to avoid duplicate deployments.

The named `staging` Preview and branch Previews share the staging D1, KV and R2
bindings in `cloudflare.config.ts`. Each Preview has its own Durable Object
state. Extension package routes and notification email default to disabled in
Previews. [Cloudflare Preview isolation](https://developers.cloudflare.com/workers/previews/resources/)

Use [the staging Workers URL](https://staging-api.fossbilling.workers.dev) for
Worker subrequests. Browser access also works through
[the staging custom hostname](https://staging.api.fossbilling.foo). Staging CI
checks the public extensions endpoint and expects a fresh lookup for a
nonexistent PR to return `404 NOT_FOUND`.

### Local deployment commands

Run `npm run build:api` from the repository root to produce
`services/api/.cloudflare/output/`. For a manual Preview deploy, authenticate
with `cf auth login` and run these commands from `services/api`.

```sh
npm run db:migrate:all:preview
npm run cf-preview -- --preview-name my-preview
```

To reuse an artifact, run `npm run build:preview` and pass `--prebuilt` to
`cf-preview`. The root `npm run cf-deploy` applies remote D1 migrations and
deploys production.
