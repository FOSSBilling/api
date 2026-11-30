import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import config, { migrationDirectories } from "../cloudflare.config.ts";
import { runCf } from "./cf.ts";

const resourceSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("d1"), id: z.uuid().toLowerCase() }),
  z.object({ type: z.literal("kv"), id: z.string().regex(/^[a-f0-9]{32}$/) }),
  z.object({ type: z.literal("r2"), name: z.string().min(1) })
]);
type Resource = z.infer<typeof resourceSchema>;

const buildContextSchema = z.object({
  buildContext: z.object({ mode: z.string(), isPreview: z.boolean() })
});
const buildWorkerSchema = z.object({ env: z.record(z.string(), z.unknown()) });
export type DeployTarget = "production" | "preview";

function dataResources(env: Record<string, unknown>) {
  const resources = new Map<string, Resource>();
  for (const [name, binding] of Object.entries(env)) {
    const type = (binding as { type?: unknown } | undefined)?.type;
    if (type === "d1" || type === "kv" || type === "r2") {
      resources.set(name, resourceSchema.parse(binding));
    }
  }
  return resources;
}

export function validatePreviewResources(
  productionEnv: Record<string, unknown>,
  previewEnv: Record<string, unknown>
) {
  const production = dataResources(productionEnv);
  const preview = dataResources(previewEnv);
  for (const [name, binding] of production) {
    if (binding.type === "d1" && !Object.hasOwn(migrationDirectories, name)) {
      throw new Error(`Missing migrations directory for ${name}`);
    }
  }
  for (const binding of Object.keys(migrationDirectories)) {
    if (production.get(binding)?.type !== "d1") {
      throw new Error(`Missing production D1 binding ${binding}`);
    }
  }
  if (
    preview.size !== production.size ||
    [...production].some(
      ([name, binding]) => preview.get(name)?.type !== binding.type
    )
  ) {
    throw new Error(
      "Preview D1, KV and R2 bindings must match production binding names and types"
    );
  }

  const resourceId = (binding: Resource) =>
    binding.type === "r2" ? binding.name : binding.id;
  const taken = new Set([...production.values()].map(resourceId));
  for (const binding of preview.values()) {
    const id = resourceId(binding);
    if (taken.has(id)) {
      throw new Error(
        "Preview resources must use distinct non-production resources"
      );
    }
    taken.add(id);
  }
}

export function deploymentEnv(target: DeployTarget) {
  return config({ isPreview: target === "preview", mode: target }).worker.env;
}

export function readDeploymentResources(root: string, target: DeployTarget) {
  const output = join(root, ".cloudflare/output/v1");
  const { buildContext } = buildContextSchema.parse(
    JSON.parse(readFileSync(join(output, "config.json"), "utf8"))
  );
  const isPreview = target === "preview";
  if (buildContext.mode !== target || buildContext.isPreview !== isPreview) {
    throw new Error(`Build Output does not target ${target}`);
  }

  const { env } = buildWorkerSchema.parse(
    JSON.parse(
      readFileSync(join(output, "workers/default/worker.config.json"), "utf8")
    )
  );
  const resources = dataResources(env);
  if (!isDeepStrictEqual(resources, dataResources(deploymentEnv(target)))) {
    throw new Error(
      `Build Output resource bindings do not match ${target} configuration`
    );
  }
  return resources;
}

export function prepareDeployment(root: string, target: DeployTarget) {
  readDeploymentResources(root, target);
  const output = join(root, ".cloudflare/output/migrations");
  rmSync(output, { recursive: true, force: true });
  for (const [binding, directory] of Object.entries(migrationDirectories)) {
    const source = join(root, directory);
    const files = readdirSync(source, { withFileTypes: true }).filter(
      (entry) => entry.isFile() && entry.name.endsWith(".sql")
    );
    if (files.length === 0) throw new Error(`No SQL migrations for ${binding}`);
    const destination = join(output, binding);
    mkdirSync(destination, { recursive: true });
    for (const { name } of files) {
      copyFileSync(join(source, name), join(destination, name));
    }
  }
}

if (import.meta.main) {
  const target = process.argv[2] ?? "production";
  if (target !== "production" && target !== "preview") {
    throw new Error(`Unknown deployment target: ${target}`);
  }
  validatePreviewResources(
    deploymentEnv("production"),
    deploymentEnv("preview")
  );
  runCf(["build", "--mode", target], {
    ...process.env,
    CLOUDFLARE_PREVIEW_BUILD: String(target === "preview")
  });
  prepareDeployment(process.cwd(), target);
}
