import { join } from "node:path";
import { migrationDirectories } from "../cloudflare.config.ts";
import { runCf } from "./cf.ts";
import {
  deploymentEnv,
  readDeploymentResources,
  validatePreviewResources
} from "./prepare-deployment.ts";

const [, , target, ...options] = process.argv;
if (target !== "local" && target !== "production" && target !== "preview") {
  throw new Error("Choose a D1 migration target: local, production or preview");
}
const prebuilt = options.includes("--prebuilt");
const selected = options.filter((option) => option !== "--prebuilt");
const bindings = Object.keys(
  migrationDirectories
) as (keyof typeof migrationDirectories)[];
const databases = bindings.filter(
  (binding) => selected.length === 0 || selected.includes(binding)
);
if (
  (selected.length && databases.length !== selected.length) ||
  (target === "local" && prebuilt)
) {
  throw new Error("Invalid D1 migration arguments");
}

const deployment = target === "preview" ? "preview" : "production";
const productionEnv = deploymentEnv("production");
let env = productionEnv;
if (target !== "local") {
  const previewEnv = deploymentEnv("preview");
  validatePreviewResources(productionEnv, previewEnv);
  if (target === "preview") env = previewEnv;
}
const resources = prebuilt
  ? readDeploymentResources(process.cwd(), deployment)
  : undefined;
for (const name of databases) {
  const binding = resources ? resources.get(name) : env[name];
  if (binding?.type !== "d1" || !binding.id) {
    throw new Error(`Missing D1 binding ${name} for ${target}`);
  }
  const directory = prebuilt
    ? join(".cloudflare/output/migrations", name)
    : migrationDirectories[name];
  runCf([
    "d1",
    "migrations",
    "apply",
    binding.id,
    "--dir",
    directory,
    ...(target === "local" ? ["--local"] : [])
  ]);
}
