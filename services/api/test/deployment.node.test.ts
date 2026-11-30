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
  symlinkSync(join(service, "src"), join(folder, "src"), "dir");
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
    expect(previewWorker.exports).toEqual(prodWorker.exports);
    expect(preview.PACKAGE_DISPATCHER).toEqual(production.PACKAGE_DISPATCHER);
    expect(preview.PACKAGE_IMAGES).toEqual(production.PACKAGE_IMAGES);
    expect(production.EXTENSIONS_FRONTEND).toMatchObject({
      type: "worker",
      worker: "extensions"
    });
    expect(preview.EXTENSIONS_FRONTEND).toBeUndefined();
    expect(preview.EXTENSIONS_FRONTEND_URL?.value).toBe(
      "https://staging-extensions.fossbilling.workers.dev"
    );
    expect(preview.EXTENSION_PACKAGES_MODE.value).toBe("disabled");
    expect(production.LOCAL_PACKAGES).toBeUndefined();
    expect(preview.LOCAL_ASSETS).toBeUndefined();
  });

  it.each(["production", "preview"] as const)(
    "packages the exact %s SQL",
    (target) => {
      const folder = fixture(target);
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
    for (const overrides of [
      { DB_CENTRAL_ALERTS: undefined },
      { CACHE_KV: undefined },
      { DOWNLOAD_BUCKET: undefined },
      { DB_CENTRAL_ALERTS: { ...preview.DB_CENTRAL_ALERTS, id: "invalid" } },
      { CACHE_KV: { ...preview.CACHE_KV, id: "invalid" } },
      { DOWNLOAD_BUCKET: { ...preview.DOWNLOAD_BUCKET, name: "" } },
      { DB_CENTRAL_ALERTS: preview.CACHE_KV },
      { UNKNOWN: preview.DB_EXTENSIONS }
    ]) {
      expect(() =>
        validatePreviewResources(production, { ...preview, ...overrides })
      ).toThrow();
    }
  });
});
