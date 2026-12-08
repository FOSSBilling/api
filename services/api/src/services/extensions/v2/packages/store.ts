import type { PackageUploadStore } from "@fossbilling/extension-packaging/store";
import { PackageError } from "@fossbilling/extension-packaging/errors";
import type { Context } from "hono";
import { b2ObjectStore } from "@fossbilling/extension-packaging/adapters/b2";
import { getPlatform } from "../../../../lib/middleware";
import { isLocalDevelopmentUrl } from "@fossbilling/extension-packaging/urls";

export function publicPackageAssetBase(c: Context): string | null {
  const platform = getPlatform(c);
  if (!platform.getEnv("EXTENSION_ASSETS_S3_ENDPOINT")) return null;
  const base = URL.parse(platform.getEnv("EXTENSION_ASSETS_PUBLIC_URL") ?? "");
  if (
    !base ||
    (base.protocol !== "https:" &&
      !isLocalDevelopmentUrl(base, platform.getEnv("ENVIRONMENT"))) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  ) {
    return null;
  }
  return base.href.replace(/\/$/, "");
}

export function packageStore(c: Context, signal?: AbortSignal) {
  return configuredPackageStore((name) => getPlatform(c).getEnv(name), signal);
}

export function packageModeEnabled(
  mode: string | undefined,
  environment: string | undefined
): boolean {
  return (
    mode === "enabled" || (mode === "local" && environment !== "production")
  );
}

export function configuredPackageStore(
  getEnv: (name: string) => string | undefined,
  signal?: AbortSignal
): PackageUploadStore | null {
  const environment = getEnv("ENVIRONMENT");
  if (!packageModeEnabled(getEnv("EXTENSION_PACKAGES_MODE"), environment))
    return null;
  if (environment === "production") {
    const base = getEnv("EXTENSION_PACKAGES_BASE_URL");
    let url: URL;
    try {
      url = new URL(base ?? "");
    } catch {
      throw new PackageError(
        "PACKAGES_DISABLED",
        "Package download URL is not configured",
        503
      );
    }
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/extensions/v2" ||
      !getEnv("EXTENSION_PACKAGES_S3_ENDPOINT") ||
      !getEnv("EXTENSION_ASSETS_S3_ENDPOINT") ||
      !getEnv("EXTENSION_ASSETS_PUBLIC_URL")
    ) {
      throw new PackageError(
        "PACKAGES_DISABLED",
        "Production package storage, images or download URL is not configured",
        503
      );
    }
  }
  const packages = b2ObjectStore(getEnv, "packages", signal);
  const assets = b2ObjectStore(getEnv, "assets");
  const storeFor = (key: string) =>
    key.startsWith("extensions/") || key.startsWith("developers/")
      ? assets
      : packages;
  return {
    authorizeUpload: packages.authorizeUpload,
    head: packages.head,
    put: (key, bytes, checksum) => storeFor(key).put(key, bytes, checksum),
    get: (key, checksum, maxBytes) =>
      storeFor(key).get(key, checksum, maxBytes),
    delete: (key) => storeFor(key).delete(key),
    // Sweep roots live under the same top-level trees as stored keys, so
    // the same routing applies.
    list: (prefix) => storeFor(prefix).list(prefix)
  };
}
