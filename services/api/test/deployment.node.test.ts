import { afterEach, describe, expect, it } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import config, { migrationDirectories } from "../cloudflare.config";
import {
  deploymentEnv,
  prepareDeployment,
  validatePreviewResources,
  type DeployTarget
} from "../scripts/prepare-deployment";

const service = fileURLToPath(new URL("../", import.meta.url));
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

function fixture(target: DeployTarget, env = deploymentEnv(target)) {
  const folder = mkdtempSync(join(tmpdir(), "api-deployment-"));
  folders.push(folder);
  const out = join(folder, ".cloudflare/output/v1");
  mkdirSync(join(out, "workers/default"), { recursive: true });
  writeFileSync(
    join(out, "config.json"),
    JSON.stringify({
      buildContext: { mode: target, isPreview: target === "preview" }
    })
  );
  writeFileSync(
    join(out, "workers/default/worker.config.json"),
    JSON.stringify({ env })
  );
  return folder;
}

const production = deploymentEnv("production");
const preview = deploymentEnv("preview");

describe("API deployment artifact", () => {
  it("uses separate production and Preview bindings", () => {
    expect(() => validatePreviewResources(production, preview)).not.toThrow();
    const prodWorker = config({ isPreview: false, mode: "production" }).worker;
    const previewWorker = config({ isPreview: true, mode: "preview" }).worker;
    expect(prodWorker.triggers).toContainEqual({
      type: "scheduled",
      schedule: "0 * * * *"
    });
    expect(previewWorker.triggers).toEqual([]);
    expect(previewWorker.exports).toEqual({
      PreviewGitHubBudget: { type: "durable-object", storage: "sqlite" },
      PreviewPackageDispatcher: { type: "durable-object", storage: "sqlite" }
    });
    expect(prodWorker.exports).toEqual(previewWorker.exports);
    expect(production).not.toHaveProperty("PREVIEW_GITHUB_BUDGET");
    expect(production).not.toHaveProperty("PACKAGE_DISPATCHER");
    expect(preview).not.toHaveProperty("PREVIEW_GITHUB_BUDGET");
    expect(preview).not.toHaveProperty("PACKAGE_DISPATCHER");
    expect(preview.PACKAGE_IMAGES).toEqual(production.PACKAGE_IMAGES);
    expect(production).toMatchObject({
      EXTENSIONS_FRONTEND: { type: "worker", worker: "extensions" }
    });
    expect(preview).not.toHaveProperty("EXTENSIONS_FRONTEND");
    expect(production).not.toHaveProperty("EXTENSIONS_FRONTEND_URL");
    expect(preview).toMatchObject({
      EXTENSIONS_FRONTEND_URL: {
        type: "text",
        value: "https://staging-extensions.fossbilling.workers.dev"
      }
    });
    expect(preview.EXTENSION_PACKAGES_MODE.value).toBe("disabled");
    expect(production).not.toHaveProperty("LOCAL_PACKAGES");
    expect(preview).not.toHaveProperty("LOCAL_ASSETS");
  });

  it("keeps production email settings optional and disables Preview email", () => {
    expect(production).not.toHaveProperty("EXTENSIONS_EMAIL_PROVIDER");
    expect(production).not.toHaveProperty("EXTENSIONS_EMAIL_PASSWORD");
    expect(preview).toHaveProperty(
      "EXTENSIONS_EMAIL_PROVIDER.value",
      "disabled"
    );
  });

  it("declares integration overrides as local-only secrets", () => {
    const local = config({ isPreview: false, mode: "development" }).worker.env;
    for (const name of ["M2M_ISSUER", "M2M_JWKS_URL", "M2M_AUDIENCE"]) {
      expect(local).toHaveProperty([name, "type"], "secret");
      expect(production).toHaveProperty([name, "type"], "text");
      expect(preview).not.toHaveProperty(name);
    }
    expect(local).toHaveProperty("EXTENSIONS_FRONTEND_URL.type", "secret");
  });

  it.each(["production", "preview"] as const)(
    "packages the exact %s SQL",
    (target) => {
      const folder = fixture(target);
      symlinkSync(join(service, "src"), join(folder, "src"), "dir");
      prepareDeployment(folder, target);
      for (const [binding, dir] of Object.entries(migrationDirectories)) {
        const source = join(service, dir);
        const packaged = join(folder, ".cloudflare/output/migrations", binding);
        const sql = readdirSync(source)
          .filter((name) => name.endsWith(".sql"))
          .sort();
        expect(readdirSync(packaged).sort()).toEqual(sql);
        for (const name of sql) {
          expect(readFileSync(join(packaged, name))).toEqual(
            readFileSync(join(source, name))
          );
        }
      }
    }
  );

  it("replaces stale packaged SQL when rebuilding the same artifact", () => {
    const folder = fixture("preview");
    const oldMigration = "0000_initial.sql";
    for (const dir of Object.values(migrationDirectories)) {
      const source = join(folder, dir);
      mkdirSync(source, { recursive: true });
      writeFileSync(join(source, oldMigration), "SELECT 1;");
    }
    prepareDeployment(folder, "preview");
    const packaged = join(
      folder,
      ".cloudflare/output/migrations/DB_EXTENSIONS"
    );
    expect(readdirSync(packaged)).toEqual([oldMigration]);

    const source = join(folder, migrationDirectories.DB_EXTENSIONS);
    const replacement = "0000_replacement.sql";
    rmSync(join(source, oldMigration));
    writeFileSync(join(source, replacement), "SELECT 2;");
    prepareDeployment(folder, "preview");

    expect(readdirSync(packaged)).toEqual([replacement]);
    expect(readFileSync(join(packaged, replacement), "utf8")).toBe("SELECT 2;");
  });

  it("rejects an additional D1 binding without a migration directory", () => {
    expect(() =>
      validatePreviewResources(
        {
          ...production,
          DB_EXTRA: { type: "d1", id: "2f937462-e4d8-4ed4-ab3f-3c7a510541de" }
        },
        {
          ...preview,
          DB_EXTRA: { type: "d1", id: "c93ffde5-c86d-4e99-aaa6-70e53f558c7e" }
        }
      )
    ).toThrow("Missing migrations directory for DB_EXTRA");
  });

  it("rejects an artifact with the other mode or unexpected resources", () => {
    expect(() => prepareDeployment(fixture("production"), "preview")).toThrow(
      "Build Output does not target preview"
    );
    const wrong = fixture("preview", {
      ...preview,
      DB_EXTENSIONS: production.DB_EXTENSIONS
    });
    expect(() => prepareDeployment(wrong, "preview")).toThrow(
      "Build Output resource bindings do not match preview configuration"
    );
  });

  it("rejects production and duplicate staging resources", () => {
    for (const overrides of [
      { DB_CENTRAL_ALERTS: production.DB_CENTRAL_ALERTS },
      {
        DB_CENTRAL_ALERTS: {
          ...preview.DB_CENTRAL_ALERTS,
          id: production.DB_CENTRAL_ALERTS.id?.toUpperCase()
        }
      },
      { DB_CENTRAL_ALERTS: preview.DB_EXTENSIONS },
      { AUTH_KV: production.AUTH_KV },
      { AUTH_KV: preview.CACHE_KV },
      { DOWNLOAD_BUCKET: production.DOWNLOAD_BUCKET }
    ]) {
      expect(() =>
        validatePreviewResources(production, { ...preview, ...overrides })
      ).toThrow("Preview resources must use distinct non-production resources");
    }
  });

  it("rejects missing, malformed and unexpected Preview bindings", () => {
    const bindingMismatch =
      "Preview D1, KV and R2 bindings must match production binding names and types";
    for (const [overrides, message] of [
      [{ DB_CENTRAL_ALERTS: undefined }, bindingMismatch],
      [{ CACHE_KV: undefined }, bindingMismatch],
      [{ DOWNLOAD_BUCKET: undefined }, bindingMismatch],
      [
        { DB_CENTRAL_ALERTS: { ...preview.DB_CENTRAL_ALERTS, id: "invalid" } },
        "Invalid UUID"
      ],
      [
        { CACHE_KV: { ...preview.CACHE_KV, id: "invalid" } },
        "Invalid string: must match pattern"
      ],
      [
        { DOWNLOAD_BUCKET: { ...preview.DOWNLOAD_BUCKET, name: "" } },
        "expected string to have >=1 characters"
      ],
      [{ DB_CENTRAL_ALERTS: preview.CACHE_KV }, bindingMismatch],
      [{ UNKNOWN: preview.DB_EXTENSIONS }, bindingMismatch]
    ] as const) {
      expect(() =>
        validatePreviewResources(production, { ...preview, ...overrides })
      ).toThrow(message);
    }
  });
});
