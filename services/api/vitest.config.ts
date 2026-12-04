import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Read migrations at config time (Node) so they can be applied inside the
// Workers runtime by test/utils/apply-migrations.ts. Top-level await (Vite
// config files are ESM) avoids fighting defineConfig's overload typing for
// an async factory function.
const extensionsMigrations = await readD1Migrations(
  path.join(import.meta.dirname, "src/services/extensions/v2/db/migrations")
);
const centralAlertsMigrations = await readD1Migrations(
  path.join(import.meta.dirname, "src/services/central-alerts/v1/db/migrations")
);

export default defineConfig({
  // Use Node-capable dependencies in the Workers runtime.
  resolve: { conditions: ["workerd", "worker", "node"] },
  plugins: [
    cloudflareTest({
      config: "./cloudflare.config.ts",
      miniflare: {
        // Add test environment variables
        bindings: {
          UPDATE_TOKEN: "test-update-token",
          ASSERTION_SIGNING_SECRET: "test-assertion-signing-secret",
          M2M_ISSUER: "https://auth.example.test",
          M2M_JWKS_URL: "https://auth.example.test/.well-known/jwks.json",
          M2M_AUDIENCE: "https://api.fossbilling.net",
          TEST_MIGRATIONS_EXTENSIONS: extensionsMigrations,
          TEST_MIGRATIONS_CENTRAL_ALERTS: centralAlertsMigrations
        },
        workers: [
          {
            // Satisfies the EXTENSIONS_FRONTEND service binding declared in
            // cloudflare.config.ts (workerd resolves it to a worker named
            // "extensions"). Tests that exercise revalidation stub
            // env.EXTENSIONS_FRONTEND directly, so this stub only needs to
            // fail loudly if anything ever calls it.
            name: "extensions",
            compatibilityDate: "2026-06-06",
            modulesRoot: "/",
            modules: [
              {
                type: "ESModule",
                path: "/extensions-stub.js",
                contents:
                  "export default { fetch: () => new Response(null, { status: 502 }) };"
              }
            ]
          }
        ]
      }
    })
  ],
  test: {
    // Match the production bundle when loading semver under the new module registry.
    deps: { optimizer: { ssr: { enabled: true, include: ["semver"] } } },

    // Deliberately NOT using `setupFiles` for migrations: importing
    // anything from "cloudflare:test" inside a setupFiles script breaks
    // vi.mock() for unrelated test files in this version of
    // @cloudflare/vitest-plugin (confirmed empirically - even an
    // unused import of createExecutionContext there made GitHub API mocks
    // in unrelated versions/v1 tests fall through to real network calls).
    // Instead, test/utils/apply-migrations.ts exports a function each test
    // file that touches DB_EXTENSIONS/DB_CENTRAL_ALERTS calls itself from
    // its own beforeAll, which works fine since the import then lives in
    // the test file's own module graph rather than a separate setupFiles one.

    // Exclude Node.js tests from Cloudflare Workers environment
    exclude: [
      "**/node_modules/**",
      "**/test/lib/adapters/node/**",
      "**/test/services/extensions/v2/migrations.test.ts",
      "**/*.node.test.ts"
    ],

    // Test timeout configuration
    testTimeout: 30000, // 30 seconds max per test
    hookTimeout: 30000, // 30 seconds max for hooks (beforeEach, afterEach)

    // Code coverage configuration
    // Note: Native V8 coverage is not supported with @cloudflare/vitest-plugin
    // Must use instrumented Istanbul coverage instead per Cloudflare documentation
    coverage: {
      provider: "istanbul",
      reporter: ["text", "json", "html"],
      thresholds: {
        statements: 80,
        branches: 75,
        functions: 80,
        lines: 80
      },
      include: ["src/**/*.ts"],
      // The node adapter is exercised by vitest.node.config.ts against
      // runtime shims rather than the Workers pool, so instrumenting it here
      // would report meaningless numbers.
      exclude: ["src/lib/adapters/node/**"]
    }
  }
});
