import { createRoute, z } from "@hono/zod-openapi";
import { getAuth } from "../../../../lib/auth/index";
import { requireModerator } from "../middleware";
import { getExtensionsDb } from "../../../../lib/db";
import { packageStore } from "../packages/store";
import { authErrorResponses, errorResponse } from "../schemas/common";
import { errorBody } from "./errors";
import type { ExtensionsV2App } from "./app";
import { DeveloperProfilesDatabase } from "../db/developer-profiles";
import { developerAssetKey } from "../avatars/trust";
import { findAvatarOrphans } from "../avatars/sweep";

// TEMPORARY moderator-only one-shot orphan sweep for avatar self-hosting.
// Run dry-run, then live, then delete this route (and its driver and tests)
// and redeploy clean — same lifecycle as the icon/avatar backfills.
// On-write deletes (replace, profile delete) cover everything going
// forward; this only reclaims history: replaced avatars, deleted profiles,
// and the AVIF siblings early freezes wrote alongside the PNG.
export function registerAvatarSweepRoutes(app: ExtensionsV2App): void {
  const sweepRoute = createRoute({
    method: "post",
    path: "/moderation/avatars/sweep",
    tags: ["Moderation"],
    summary: "Delete unreferenced frozen avatars from B2 (temporary)",
    security: [{ Bearer: [] }],
    middleware: [requireModerator()] as const,
    request: {
      body: {
        content: {
          "application/json": {
            schema: z.object({
              dry_run: z.boolean().default(true),
              older_than_days: z.number().int().min(1).max(30).default(7)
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
                dry_run: z.boolean(),
                listed: z.number(),
                referenced: z.number(),
                orphans: z.array(z.string()),
                deleted: z.array(z.string()),
                failed: z.array(z.string())
              })
            })
          }
        },
        description: "Avatar sweep result"
      },
      ...authErrorResponses(),
      500: errorResponse("Database error"),
      503: errorResponse("Asset storage is not configured")
    }
  });

  app.openapi(sweepRoute, async (c) => {
    const { dry_run, older_than_days } = c.req.valid("json");
    getAuth(c);
    const extDb = getExtensionsDb(c.env.DB_EXTENSIONS);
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
    if (!store) {
      return c.json(
        errorBody(
          { message: "Asset storage is not configured" },
          "Asset storage is not configured"
        ),
        503
      );
    }
    const db = new DeveloperProfilesDatabase(extDb);
    const { data: avatarUrls, error } = await db.listAvatarUrls();
    if (error || !avatarUrls) {
      return c.json(errorBody(error, "Unable to list stored avatars"), 500);
    }
    let stored;
    try {
      stored = await store.list("developers/");
    } catch {
      return c.json(
        errorBody(
          { message: "Asset storage listing failed" },
          "Asset storage listing failed"
        ),
        503
      );
    }
    const referencedKeys = new Set(
      avatarUrls.flatMap((url) => {
        const key = developerAssetKey(url);
        return key ? [key] : [];
      })
    );
    // Stored keys that are live-referenced. Listed minus referenced minus
    // orphans is the young-unreferenced buffer the age gate protects.
    const referenced = stored.filter(({ key }) =>
      referencedKeys.has(key)
    ).length;
    const orphans = findAvatarOrphans(
      stored,
      avatarUrls,
      Date.now(),
      older_than_days * 86400_000
    );
    const deleted: string[] = [];
    const failed: string[] = [];
    if (!dry_run) {
      // Re-read references immediately before deleting: a profile may have
      // adopted an orphan key in the seconds since the listing. Writes now
      // re-freeze foreign keys instead of adopting them, so this is
      // defense-in-depth for keys shared before that guard existed.
      const { data: freshUrls, error: freshError } = await db.listAvatarUrls();
      if (freshError || !freshUrls) {
        return c.json(
          errorBody(freshError, "Unable to re-check stored avatars"),
          500
        );
      }
      const fresh = new Set(
        findAvatarOrphans(
          stored,
          freshUrls,
          Date.now(),
          older_than_days * 86400_000
        )
      );
      const targets = orphans.filter((key) => fresh.has(key));
      for (const key of targets) {
        try {
          await store.delete(key);
          deleted.push(key);
        } catch {
          failed.push(key);
        }
      }
    }
    return c.json(
      {
        result: {
          dry_run,
          listed: stored.length,
          referenced,
          orphans,
          deleted,
          failed
        }
      },
      200
    );
  });
}
