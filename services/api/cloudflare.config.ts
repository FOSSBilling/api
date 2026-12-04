import { bindings, defineConfig, exports, triggers } from "cf/config";

export const migrationDirectories = {
  DB_CENTRAL_ALERTS: "src/services/central-alerts/v1/db/migrations",
  DB_EXTENSIONS: "src/services/extensions/v2/db/migrations"
};

const b2Endpoint = "https://s3.eu-central-003.backblazeb2.com";
const localApiOrigin = "http://127.0.0.1:8787";
const localR2Url = `${localApiOrigin}/cdn-cgi/local/r2`;
const localPackagesBucket = "extension-packages-local";
const localAssetsBucket = "extension-assets-local";
const localS3Credentials = {
  accessKeyId: "local-access-key",
  secretAccessKey: "local-secret-key"
};
const localS3 = { experimentalS3Credentials: localS3Credentials };

const environmentBindings = {
  development: {
    EXTENSION_PACKAGES_MODE: bindings.text("local"),
    // The Vite plugin reads declared bindings from .dev.vars.
    EXTENSIONS_FRONTEND_URL: bindings.secret(),
    EXTENSIONS_REVALIDATE_SECRET: bindings.secret(),
    M2M_ISSUER: bindings.secret(),
    M2M_JWKS_URL: bindings.secret(),
    M2M_AUDIENCE: bindings.secret(),
    EXTENSION_PACKAGES_BASE_URL: bindings.text(
      `${localApiOrigin}/extensions/v2`
    ),
    EXTENSION_PACKAGES_S3_ENDPOINT: bindings.text(`${localR2Url}/s3/`),
    EXTENSION_PACKAGES_S3_BUCKET: bindings.text(localPackagesBucket),
    EXTENSION_PACKAGES_S3_ACCESS_KEY_ID: bindings.text(
      localS3Credentials.accessKeyId
    ),
    EXTENSION_PACKAGES_S3_SECRET_ACCESS_KEY: bindings.text(
      localS3Credentials.secretAccessKey
    ),
    EXTENSION_ASSETS_PUBLIC_URL: bindings.text(
      `${localR2Url}/public/${localAssetsBucket}`
    ),
    EXTENSION_ASSETS_S3_ENDPOINT: bindings.text(`${localR2Url}/s3/`),
    EXTENSION_ASSETS_S3_BUCKET: bindings.text(localAssetsBucket),
    EXTENSION_ASSETS_S3_ACCESS_KEY_ID: bindings.text(
      localS3Credentials.accessKeyId
    ),
    EXTENSION_ASSETS_S3_SECRET_ACCESS_KEY: bindings.text(
      localS3Credentials.secretAccessKey
    ),
    LOCAL_PACKAGES: bindings.r2({
      name: localPackagesBucket,
      dev: localS3
    }),
    LOCAL_ASSETS: bindings.r2({
      name: localAssetsBucket,
      dev: localS3
    })
  },
  preview: {
    EXTENSION_PACKAGES_MODE: bindings.text("disabled"),
    EXTENSIONS_EMAIL_PROVIDER: bindings.text("disabled"),
    EXTENSIONS_FRONTEND_URL: bindings.text(
      "https://staging-extensions.fossbilling.workers.dev"
    )
  },
  production: {
    EXTENSION_PACKAGES_MODE: bindings.text("enabled"),
    EXTENSIONS_FRONTEND: bindings.worker({ worker: "extensions" }),
    M2M_ISSUER: bindings.text("https://auth.fossbilling.net"),
    M2M_JWKS_URL: bindings.text(
      "https://auth.fossbilling.net/.well-known/jwks.json"
    ),
    M2M_AUDIENCE: bindings.text("https://api.fossbilling.net"),
    EXTENSION_PACKAGES_BASE_URL: bindings.text(
      "https://api.fossbilling.net/extensions/v2"
    ),
    EXTENSION_PACKAGES_S3_ENDPOINT: bindings.text(b2Endpoint),
    EXTENSION_PACKAGES_S3_BUCKET: bindings.text("fb-extensions-packages"),
    EXTENSION_PACKAGES_S3_PREFIX: bindings.text("production"),
    EXTENSION_ASSETS_PUBLIC_URL: bindings.text(
      "https://extensions-assets.fossbilling.net"
    ),
    EXTENSION_ASSETS_S3_ENDPOINT: bindings.text(b2Endpoint),
    EXTENSION_ASSETS_S3_BUCKET: bindings.text("fb-extensions-assets")
  }
};

const extensionWriteLimit = { limit: 60, period: 60 } as const;
const profileCreationLimit = { limit: 3, period: 60 } as const;

const resourceBindings = {
  production: {
    DB_CENTRAL_ALERTS: bindings.d1({
      id: "3a47f7fd-5eda-4754-9594-9de809ad7823"
    }),
    DB_EXTENSIONS: bindings.d1({ id: "b99e8d34-4856-4f92-837d-5413869d3d83" }),
    AUTH_KV: bindings.kv({ id: "2750aba268824ff28fc8171cc75f4215" }),
    CACHE_KV: bindings.kv({ id: "0771957093ae481b9cd974ffa83f8263" }),
    DOWNLOAD_BUCKET: bindings.r2({ name: "fossbilling-download" }),
    EXTENSION_WRITE_RATE_LIMITER: bindings.rateLimit({
      namespace: "1002",
      simple: extensionWriteLimit
    }),
    PROFILE_CREATION_RATE_LIMITER: bindings.rateLimit({
      namespace: "1001",
      simple: profileCreationLimit
    })
  },
  preview: {
    DB_CENTRAL_ALERTS: bindings.d1({
      id: "2a01de94-a555-4602-9f3f-61c1985752db"
    }),
    DB_EXTENSIONS: bindings.d1({ id: "951c630e-49ed-47d2-9eea-ae2aa2293be5" }),
    AUTH_KV: bindings.kv({ id: "5fd5ebd911844bbdae98c1b0006520f1" }),
    CACHE_KV: bindings.kv({ id: "7b0abe2477b54b5eae6ba15beb23b75c" }),
    DOWNLOAD_BUCKET: bindings.r2({ name: "api-preview-downloads" }),
    EXTENSION_WRITE_RATE_LIMITER: bindings.rateLimit({
      namespace: "2002",
      simple: extensionWriteLimit
    }),
    PROFILE_CREATION_RATE_LIMITER: bindings.rateLimit({
      namespace: "2001",
      simple: profileCreationLimit
    })
  }
};

export default defineConfig(({ isPreview, mode }) => {
  const environment = isPreview
    ? "preview"
    : mode === "development"
      ? "development"
      : "production";

  return {
    worker: {
      name: "api",
      compatibilityDate: "2026-11-24",
      entrypoint: "src/app/index.ts",
      workersDev: false,
      previewUrls: true,
      placement: { mode: "smart" },
      observability: {
        enabled: true,
        redactQueryString: true,
        logs: { enabled: true, headSamplingRate: 1, invocationLogs: true },
        traces: { enabled: true, headSamplingRate: isPreview ? 1 : 0.05 },
        issues: { enabled: true }
      },
      domains: [
        "api.fossbilling.net",
        {
          hostname: "api.fossbilling.foo",
          production: false,
          previews: true
        }
      ],
      // Preview uploads from Build Output do not support triggers.
      triggers: isPreview
        ? []
        : [triggers.scheduled({ schedule: "0 * * * *" })],
      env: {
        ENVIRONMENT: bindings.text(environment),
        EXTENSIONS_RETENTION_MODE: bindings.text("dry-run"),
        ...environmentBindings[environment],
        GITHUB_APP_CLIENT_ID: bindings.secret(),
        GITHUB_APP_INSTALLATION_ID: bindings.secret(),
        GITHUB_APP_PRIVATE_KEY: bindings.secret(),
        ASSERTION_SIGNING_SECRET: bindings.secret(),
        // Local development uses the production settings for local simulation.
        ...resourceBindings[isPreview ? "preview" : "production"],
        PACKAGE_IMAGES: bindings.images({})
      },
      // cf reconciles these classes with the deployed exports and migration tag.
      exports: {
        PreviewGitHubBudget: exports.durableObject({ storage: "sqlite" }),
        PreviewPackageDispatcher: exports.durableObject({ storage: "sqlite" })
      }
    }
  };
});
