import { createRoute, z } from "@hono/zod-openapi";
import { requireModerator } from "../middleware";
import { getExtensionsDb } from "../../../../lib/db";
import { getPlatform } from "../../../../lib/middleware";
import { CloudflarePackageImages } from "../../../../lib/adapters/cloudflare/package-images";
import { packageStore } from "../packages/store";
import { authErrorResponses, errorResponse } from "../schemas/common";
import { errorBody } from "./errors";
import type { ExtensionsV2App } from "./app";
import {
  listAvatarsForBackfill,
  setDeveloperAvatarUrl
} from "../avatars/backfill";
import {
  isDeveloperAssetUrl,
  normalizeTrustedAvatarUrl
} from "../avatars/trust";
import { classifyAvatarUrl, freezeAvatar } from "../avatars/freeze";

// Temporary moderator-only backfill for avatar self-hosting. Mirrors the
// icon backfill shape: dry-run first, then live, then delete this route and
// redeploy clean. Only untrusted externals freeze; trusted GitHub URLs and
// already-frozen CDN URLs pass through untouched.
export function registerAvatarBackfillRoutes(app: ExtensionsV2App): void {
  const backfillRoute = createRoute({
    method: "post",
    path: "/moderation/avatars/backfill",
    tags: ["Moderation"],
    summary: "Freeze untrusted developer avatars into CDN assets (temporary)",
    security: [{ Bearer: [] }],
    middleware: [requireModerator()] as const,
    request: {
      body: {
        content: {
          "application/json": {
            schema: z.object({
              dry_run: z.boolean().default(true),
              limit: z.number().int().min(1).max(100).default(50),
              cursor: z.string().nullable().optional()
            })
          }
        }
      }
    },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              result: z.object({
                processed: z.number(),
                migrated: z.number(),
                cleared: z.number(),
                skipped: z.number(),
                failed: z.number(),
                next_cursor: z.string().nullable(),
                details: z.array(
                  z.object({
                    id: z.string(),
                    identifier: z.string(),
                    from: z.string().nullable(),
                    to: z.string().nullable(),
                    action: z.enum(["migrated", "cleared", "skipped", "failed"])
                  })
                )
              })
            })
          }
        },
        description: "Avatar backfill page result"
      },
      ...authErrorResponses(),
      500: errorResponse("Database error"),
      503: errorResponse("Storage or image processing unavailable")
    }
  });

  app.openapi(backfillRoute, async (c) => {
    const { dry_run, limit, cursor } = c.req.valid("json");
    const db = getExtensionsDb(c.env.DB_EXTENSIONS);
    const platform = getPlatform(c);
    const store = packageStore(c);
    const publicBase = platform.getEnv("EXTENSION_ASSETS_PUBLIC_URL");
    if (!store || !publicBase) {
      return c.json(
        errorBody(
          { message: "Asset storage is not configured" },
          "Asset storage is not configured"
        ),
        503
      );
    }
    const images = new CloudflarePackageImages(c.env.PACKAGE_IMAGES);

    let rows;
    try {
      rows = await listAvatarsForBackfill(db, limit, cursor ?? null);
    } catch {
      return c.json(errorBody(undefined, "Unable to list avatars"), 500);
    }

    let migrated = 0;
    let cleared = 0;
    let skipped = 0;
    let failed = 0;
    const details: {
      id: string;
      identifier: string;
      from: string | null;
      to: string | null;
      action: "migrated" | "cleared" | "skipped" | "failed";
    }[] = [];

    for (const row of rows) {
      const from = row.avatarUrl;
      // Trusted GitHub + already-frozen CDN pass through; empties skipped.
      if (!from) {
        skipped += 1;
        details.push({
          id: row.id,
          identifier: row.identifier,
          from,
          to: from,
          action: "skipped"
        });
        continue;
      }
      if (isDeveloperAssetUrl(from) || normalizeTrustedAvatarUrl(from)) {
        skipped += 1;
        details.push({
          id: row.id,
          identifier: row.identifier,
          from,
          to: from,
          action: "skipped"
        });
        continue;
      }

      const classification = classifyAvatarUrl(from);
      if (classification.status === "empty") {
        skipped += 1;
        details.push({
          id: row.id,
          identifier: row.identifier,
          from,
          to: from,
          action: "skipped"
        });
        continue;
      }

      let outcome;
      try {
        outcome = await freezeAvatar({
          source: from,
          developerId: row.id,
          store,
          images,
          publicBase
        });
      } catch {
        failed += 1;
        details.push({
          id: row.id,
          identifier: row.identifier,
          from,
          to: null,
          action: "failed"
        });
        continue;
      }

      if (outcome.status === "frozen") {
        migrated += 1;
        details.push({
          id: row.id,
          identifier: row.identifier,
          from,
          to: outcome.url,
          action: "migrated"
        });
        if (!dry_run) {
          try {
            await setDeveloperAvatarUrl(db, row.id, outcome.url);
          } catch {
            failed += 1;
            details[details.length - 1]!.action = "failed";
            details[details.length - 1]!.to = null;
          }
        }
      } else if (outcome.status === "cleared") {
        cleared += 1;
        details.push({
          id: row.id,
          identifier: row.identifier,
          from,
          to: null,
          action: "cleared"
        });
        if (!dry_run) {
          try {
            await setDeveloperAvatarUrl(db, row.id, null);
          } catch {
            failed += 1;
            details[details.length - 1]!.action = "failed";
          }
        }
      } else {
        failed += 1;
        details.push({
          id: row.id,
          identifier: row.identifier,
          from,
          to: null,
          action: "failed"
        });
      }
    }

    return c.json(
      {
        result: {
          processed: rows.length,
          migrated,
          cleared,
          skipped,
          failed,
          next_cursor: rows.length ? rows[rows.length - 1]!.id : null,
          details
        }
      },
      200
    );
  });
}
