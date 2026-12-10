import type { ExtensionsDb } from "../../../../lib/db";
import type { ExtensionContent } from "../schemas/extensions";
import { packageIconProjection } from "./packages";
import { manifestMetadata } from "../schemas/manifest";
import { toD1Statement } from "./batch";

// Must immediately follow the guarded revision insert/transition in one D1
// batch. A pending insert never changes current content. Delisting is an
// independent moderator decision and is deliberately not written here.
export function publishRevisionStatement(
  db: ExtensionsDb,
  content: ExtensionContent,
  revisionId: string,
  publicAssetBase: string | null = null
): D1PreparedStatement {
  const icon = packageIconProjection(content, publicAssetBase);
  return toD1Statement(db.$client, {
    sql: `UPDATE extensions
          SET type = ?, name = ?, description = ?, releases = ?, website = ?,
              license = ?, icon_url = ${icon.sql}, readme = ?, source = ?, version = ?,
              download_url = ?, manifest = ?,
              published_at = COALESCE(published_at, CURRENT_TIMESTAMP),
              published_revision_id = ?, updated_at = CURRENT_TIMESTAMP
          WHERE changes() = 1 AND id = (
            SELECT extension_id FROM extension_revisions
            WHERE id = ? AND status = 'published'
          )`,
    params: [
      content.type,
      content.name,
      content.description,
      JSON.stringify(content.releases),
      content.homepage_url ?? "",
      JSON.stringify(content.license),
      ...icon.params,
      content.readme,
      JSON.stringify(content.source),
      content.version,
      content.download_url,
      JSON.stringify(manifestMetadata(content)),
      revisionId,
      revisionId
    ]
  });
}
