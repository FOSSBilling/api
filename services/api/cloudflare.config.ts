import { bindings, defineConfig, exports, triggers } from "cf/config";

export const migrationDirectories = {
  DB_CENTRAL_ALERTS: "src/services/central-alerts/v1/db/migrations",
  DB_EXTENSIONS: "src/services/extensions/v2/db/migrations"
};

const b2Endpoint = "https://s3.eu-central-003.backblazeb2.com";
const localS3 = {
  experimentalS3Credentials: {
    accessKeyId: "local-access-key",
    secretAccessKey: "local-secret-key"
  }
};

export default defineConfig(({ isPreview, mode }) => {
  const isLocal = !isPreview && mode === "development";
  const packageStorage = isLocal
    ? {
        // The Vite plugin reads declared bindings from .dev.vars.
        EXTENSION_PACKAGES_BASE_URL: bindings.secret(),
        EXTENSION_PACKAGES_S3_ENDPOINT: bindings.secret(),
        EXTENSION_PACKAGES_S3_BUCKET: bindings.secret(),
        EXTENSION_PACKAGES_S3_ACCESS_KEY_ID: bindings.secret(),
        EXTENSION_PACKAGES_S3_SECRET_ACCESS_KEY: bindings.secret(),
        EXTENSION_ASSETS_PUBLIC_URL: bindings.secret(),
        EXTENSION_ASSETS_S3_ENDPOINT: bindings.secret(),
        EXTENSION_ASSETS_S3_BUCKET: bindings.secret(),
        EXTENSION_ASSETS_S3_ACCESS_KEY_ID: bindings.secret(),
        EXTENSION_ASSETS_S3_SECRET_ACCESS_KEY: bindings.secret(),
        LOCAL_PACKAGES: bindings.r2({
          name: "extension-packages-local",
          dev: localS3
        }),
        LOCAL_ASSETS: bindings.r2({
          name: "extension-assets-local",
          dev: localS3
        })
      }
    : isPreview
      ? {}
      : {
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
          EXTENSION_ASSETS_S3_BUCKET: bindings.text("fb-extensions-assets"),
          EXTENSION_PACKAGER_URL: bindings.text(
            "https://fb-api-packager.netlify.app/.netlify/functions/extension-packager"
          )
        };

  return {
    worker: {
      name: "api",
      compatibilityDate: "2026-10-01",
      entrypoint: "src/app/index.ts",
      workersDev: false,
      previewUrls: true,
      placement: { mode: "smart" },
      observability: {
        ...(isPreview && { enabled: true }),
        logs: { enabled: true },
        traces: { enabled: true },
        issues: { enabled: true }
      },
      domains: ["api.fossbilling.net"],
      // Preview uploads from Build Output do not support triggers.
      triggers: isPreview
        ? []
        : [triggers.scheduled({ schedule: "0 * * * *" })],
      env: {
        ENVIRONMENT: bindings.text(
          isLocal ? "development" : isPreview ? "preview" : "production"
        ),
        EXTENSIONS_RETENTION_MODE: bindings.text("dry-run"),
        EXTENSION_PACKAGES_MODE: bindings.text(
          isLocal ? "local" : isPreview ? "disabled" : "enabled"
        ),
        EXTENSIONS_FRONTEND_URL: isLocal
          ? bindings.secret()
          : isPreview
            ? bindings.text(
                "https://staging-extensions.fossbilling.workers.dev"
              )
            : undefined,
        EXTENSIONS_EMAIL_PROVIDER: isPreview
          ? bindings.text("disabled")
          : undefined,
        M2M_ISSUER: isLocal
          ? bindings.secret()
          : isPreview
            ? undefined
            : bindings.text("https://auth.fossbilling.net"),
        M2M_JWKS_URL: isLocal
          ? bindings.secret()
          : isPreview
            ? undefined
            : bindings.text(
                "https://auth.fossbilling.net/.well-known/jwks.json"
              ),
        M2M_AUDIENCE: isLocal
          ? bindings.secret()
          : isPreview
            ? undefined
            : bindings.text("https://api.fossbilling.net"),
        GITHUB_APP_CLIENT_ID: bindings.secret(),
        GITHUB_APP_INSTALLATION_ID: bindings.secret(),
        GITHUB_APP_PRIVATE_KEY: bindings.secret(),
        ASSERTION_SIGNING_SECRET: bindings.secret(),
        EXTENSIONS_REVALIDATE_SECRET: bindings.secret(),
        DB_CENTRAL_ALERTS: bindings.d1({
          id: isPreview
            ? "2a01de94-a555-4602-9f3f-61c1985752db"
            : "3a47f7fd-5eda-4754-9594-9de809ad7823"
        }),
        DB_EXTENSIONS: bindings.d1({
          id: isPreview
            ? "951c630e-49ed-47d2-9eea-ae2aa2293be5"
            : "b99e8d34-4856-4f92-837d-5413869d3d83"
        }),
        AUTH_KV: bindings.kv({
          id: isPreview
            ? "5fd5ebd911844bbdae98c1b0006520f1"
            : "2750aba268824ff28fc8171cc75f4215"
        }),
        CACHE_KV: bindings.kv({
          id: isPreview
            ? "7b0abe2477b54b5eae6ba15beb23b75c"
            : "0771957093ae481b9cd974ffa83f8263"
        }),
        DOWNLOAD_BUCKET: bindings.r2({
          name: isPreview ? "api-preview-downloads" : "fossbilling-download"
        }),
        EXTENSIONS_FRONTEND:
          isPreview || isLocal
            ? undefined
            : bindings.worker({ worker: "extensions" }),
        PREVIEW_GITHUB_BUDGET: bindings.durableObject({
          worker: "api",
          exportName: "PreviewGitHubBudget"
        }),
        PACKAGE_DISPATCHER: bindings.durableObject({
          worker: "api",
          exportName: "PreviewPackageDispatcher"
        }),
        PACKAGE_IMAGES: bindings.images({}),
        EXTENSION_WRITE_RATE_LIMITER: bindings.rateLimit({
          namespace: isPreview ? "2002" : "1002",
          simple: { limit: 60, period: 60 }
        }),
        PROFILE_CREATION_RATE_LIMITER: bindings.rateLimit({
          namespace: isPreview ? "2001" : "1001",
          simple: { limit: 3, period: 60 }
        }),
        ...packageStorage
      },
      // cf reconciles these classes with the deployed exports and migration tag.
      exports: {
        PreviewGitHubBudget: exports.durableObject({ storage: "sqlite" }),
        PreviewPackageDispatcher: exports.durableObject({ storage: "sqlite" })
      }
    }
  };
});
