import "@hono/zod-openapi";
import {
  ManifestSchema as PackageManifestSchema,
  ManifestRequirementsSchema as PackageRequirementsSchema,
  type Manifest
} from "@fossbilling/extension-packaging/manifest";

// The package creates its schemas before Hono adds OpenAPI methods to Zod.
export const ManifestRequirementsSchema =
  PackageRequirementsSchema.clone().openapi("ManifestRequirements");
export const ManifestSchema = PackageManifestSchema.safeExtend({
  requires: ManifestRequirementsSchema
}).openapi("Manifest");
export type { Manifest };

export function manifestMetadata(
  content: Pick<Manifest, "manifest_version" | "author" | "requires">
) {
  return {
    manifest_version: content.manifest_version,
    author: content.author,
    requires: content.requires
  };
}
