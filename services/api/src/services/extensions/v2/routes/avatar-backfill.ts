import { createRoute, z } from "@hono/zod-openapi";
import { getAuth } from "../../../../lib/auth/index";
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
    const auth = getAuth(c);
    const extDb = getExtensionsDb(c.env.DB_EXTENSIONS);
    const platform = getPlatform(c);
    let store;
    try {
      store = packageStore(c);
    } catch {
      return c.json(
        errorBody(
          { message: "Asset storage is not configured" },
          "Asset storage is not configured"
        ),
        503
      );
    }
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

    let rows: { id: string; identifier: string; avatarUrl: string | null }[];
    let hasMore: boolean;
    try {
      ({ rows, hasMore } = await listAvatarsForBackfill(
        extDb,
        limit,
        cursor ?? null
      ));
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
    const push = (
      row: { id: string; identifier: string },
      from: string | null,
      to: string | null,
      action: "migrated" | "cleared" | "skipped" | "failed"
    ) => {
      if (action === "migrated") migrated += 1;
      else if (action === "cleared") cleared += 1;
      else if (action === "skipped") skipped += 1;
      else failed += 1;
      details.push({
        id: row.id,
        identifier: row.identifier,
        from,
        to,
        action
      });
    };

    for (const row of rows) {
      const from = row.avatarUrl;
      // Trusted GitHub + already-frozen CDN pass through; empties skipped.
      if (!from) {
        push(row, from, from, "skipped");
        continue;
      }
      if (isDeveloperAssetUrl(from) || normalizeTrustedAvatarUrl(from)) {
        push(row, from, from, "skipped");
        continue;
      }

      const classification = classifyAvatarUrl(from);
      if (classification.status === "empty") {
        push(row, from, from, "skipped");
        continue;
      }

      let outcome;
      try {
        // Dry runs inspect and prepare sources but create no CDN objects.
        outcome = await freezeAvatar({
          source: from,
          developerId: row.id,
          store,
          images,
          publicBase,
          dryRun: dry_run
        });
      } catch {
        push(row, from, null, "failed");
        continue;
      }

      if (outcome.status === "frozen") {
        if (dry_run) {
          push(row, from, outcome.url, "migrated");
          continue;
        }
        try {
          // Stale freezes (a newer avatar saved concurrently) are no-ops
          // that report `to: null` to match the database; a demoted
          // moderator aborts the run instead of writing row-by-row.
          const written = await setDeveloperAvatarUrl(extDb, {
            developerId: row.id,
            avatarUrl: outcome.url,
            expectedCurrent: from,
            actorUserId: auth.userId,
            requireModerator: true
          });
          if (written === "denied") {
            return c.json(
              {
                error: {
                  message: "Moderator access required",
                  code: "FORBIDDEN"
                }
              },
              403
            );
          }
          push(
            row,
            from,
            written === "written" ? outcome.url : null,
            written === "written" ? "migrated" : "skipped"
          );
        } catch {
          push(row, from, null, "failed");
        }
      } else if (outcome.status === "cleared") {
        if (dry_run) {
          push(row, from, null, "cleared");
          continue;
        }
        try {
          const written = await setDeveloperAvatarUrl(extDb, {
            developerId: row.id,
            avatarUrl: null,
            expectedCurrent: from,
            actorUserId: auth.userId,
            requireModerator: true
          });
          if (written === "denied") {
            return c.json(
              {
                error: {
                  message: "Moderator access required",
                  code: "FORBIDDEN"
                }
              },
              403
            );
          }
          push(row, from, null, written === "written" ? "cleared" : "skipped");
        } catch {
          push(row, from, null, "failed");
        }
      } else {
        push(row, from, null, "failed");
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
          next_cursor: hasMore ? rows[rows.length - 1]!.id : null,
          details
        }
      },
      200
    );
  });
}
