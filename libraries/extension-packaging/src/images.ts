export interface IconVariant {
  format: "avif" | "png" | "svg";
  bytes: Uint8Array<ArrayBuffer>;
}
export interface PackageImageProcessor {
  prepare(
    icon: Uint8Array<ArrayBuffer>,
    isSvg: boolean,
    // Raster output formats. SVG input always returns the sanitized SVG.
    // Callers that serve only one format (avatars: PNG) pass just that to
    // skip transforms whose output would be discarded — and whose failure
    // would otherwise fail the whole preparation.
    options?: { formats?: ("avif" | "png")[] }
  ): Promise<IconVariant[]>;
}
