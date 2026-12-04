import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { createServer, type ViteDevServer } from "vite";
import { b2ObjectStore } from "@fossbilling/extension-packaging/adapters/b2";
import { sha256 } from "@fossbilling/extension-packaging/checksum";
import config from "../cloudflare.config";

let server: ViteDevServer;
let port: number;
const fixture = mkdtempSync(join(tmpdir(), "api-local-storage-"));
const example = new URL("../.dev.vars.example", import.meta.url);
beforeAll(async () => {
  copyFileSync(example, join(fixture, ".dev.vars"));
  vi.stubEnv("CLOUDFLARE_DEV_REGISTRY_PATH", join(fixture, "registry"));
  server = await createServer({
    configFile: false,
    mode: "development",
    envDir: fixture,
    publicDir: false,
    plugins: [cloudflare({ persistState: false, inspectorPort: false })],
    server: { host: "127.0.0.1", port: 0, ws: false }
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === "string")
    throw new Error("Missing local API port");
  port = address.port;
}, 30000);
afterAll(async () => {
  await server?.close();
  vi.unstubAllEnvs();
  rmSync(fixture, { recursive: true, force: true });
});

it("uses the configured local storage defaults in the Worker", async () => {
  const response = await fetch(
    `http://127.0.0.1:${port}/extensions/v2/packaging-jobs/${crypto.randomUUID()}`
  );
  // A missing or invalid storage binding returns 503 before authentication.
  expect(response.status).toBe(401);
});

it("shares local S3 objects between clients, serves icons and removes objects on cleanup", async () => {
  const local = config({ isPreview: false, mode: "development" }).worker.env;
  const env: NodeJS.ProcessEnv = {};
  for (const [name, binding] of Object.entries(local)) {
    if (binding.type === "text") env[name] = binding.value;
  }
  for (const name of [
    "EXTENSION_PACKAGES_S3_ENDPOINT",
    "EXTENSION_ASSETS_S3_ENDPOINT",
    "EXTENSION_ASSETS_PUBLIC_URL"
  ]) {
    const url = new URL(env[name] ?? "");
    url.port = String(port);
    env[name] = url.href;
  }
  const getEnv = (name: string) => env[name];
  const writer = b2ObjectStore(getEnv, "packages");
  const reader = b2ObjectStore(getEnv, "packages");
  const id = crypto.randomUUID();
  const zip = new Uint8Array(new TextEncoder().encode("synthetic ZIP bytes"));
  const checksum = await sha256(zip);
  await writer.put(id, zip, checksum);
  expect(await reader.get(id, checksum)).toEqual(zip);

  const assets = b2ObjectStore(getEnv, "assets");
  const key = `extensions/${crypto.randomUUID()}/icons/${id}.svg`;
  const icon = new Uint8Array(
    new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')
  );
  await assets.put(key, icon, await sha256(icon));
  const publicUrl = `${env.EXTENSION_ASSETS_PUBLIC_URL}/${key}`;
  const response = await fetch(publicUrl);
  expect(response.headers.get("Content-Type")).toBe("image/svg+xml");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(icon);

  await writer.delete(id);
  await assets.delete(key);
  expect(await reader.get(id)).toBeNull();
  expect(await assets.get(key)).toBeNull();
  expect((await fetch(publicUrl)).status).toBe(404);
});
