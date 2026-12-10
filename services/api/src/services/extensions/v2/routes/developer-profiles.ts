import { githubClientProvider } from "../../../../lib/github-app";
import {
  getOptionalAuth,
  optionalAuth,
  requireActiveAuth,
  requireModerator
} from "../middleware";
import { getExtensionsDb } from "../../../../lib/db";
import { getPlatform } from "../../../../lib/middleware";
import { getAuth } from "../../../../lib/auth/index";
import { createRoute, z } from "@hono/zod-openapi";
import {
  errorBody,
  listErrorStatus,
  listPayload,
  statusFromErrorCode,
  statusFromGithubErrorCode
} from "./errors";
import {
  ActiveAccountRequiredResponse,
  IdParamSchema,
  ModeratorForbiddenResponse,
  PaginationSchema,
  authErrorResponses,
  errorResponse
} from "../schemas/common";
import {
  DeveloperDetailResponseSchema,
  DeveloperListQuerySchema,
  DeveloperProfileSchema,
  DeveloperInputSchema,
  OwnedDeveloperProfileSchema,
  ReverifyQuerySchema,
  toPublicDeveloper
} from "../schemas/developers";
import { DeveloperProfilesDatabase } from "../db/developer-profiles";
import { revalidateExtensions } from "../revalidate";
import { CloudflarePackageImages } from "../../../../lib/adapters/cloudflare/package-images";
import { packageStore } from "../packages/store";
import { developerAssetKey, normalizeTrustedAvatarUrl } from "../avatars/trust";
import { freezeAvatar, needsAvatarFreeze } from "../avatars/freeze";
import { UsersDatabase } from "../db/users";
import { ExtensionsV2App } from "./app";
import type { PackageUploadStore } from "@fossbilling/extension-packaging/store";
import type { PackageImageProcessor } from "@fossbilling/extension-packaging/images";
import type { PlatformContext } from "../../../../lib/context";
import type { Context } from "hono";

// Storage + Images backing for avatar freezes. Null when unconfigured (the
// external URL stays until a retry or the backfill) or misconfigured (same;
// never fail a profile save over asset plumbing).
function avatarFreezeDeps(
  c: Context<{ Bindings: CloudflareBindings }>,
  platform: PlatformContext
): {
  store: PackageUploadStore;
  images: PackageImageProcessor;
  publicBase: string;
} | null {
  try {
    const store = packageStore(c);
    const publicBase = platform.getEnv("EXTENSION_ASSETS_PUBLIC_URL");
    const imagesBinding = (c.env as { PACKAGE_IMAGES?: ImagesBinding })
      .PACKAGE_IMAGES;
    if (!store || !publicBase || !imagesBinding) return null;
    return {
      store,
      images: new CloudflarePackageImages(imagesBinding),
      publicBase
    };
  } catch {
    return null;
  }
}

export function registerDeveloperProfileRoutes(app: ExtensionsV2App): void {
  const listDevelopersRoute = createRoute({
    method: "get",
    path: "/developers",
    tags: ["Developers"],
    summary:
      "List developer profiles: every profile (scope=all) or awaiting review (scope=unapproved)",
    security: [{ Bearer: [] }],
    middleware: [requireModerator()] as const,
    request: { query: DeveloperListQuerySchema },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              result: z.array(DeveloperProfileSchema),
              pagination: PaginationSchema
            })
          }
        },
        description: "Developer profiles matching the scope filter"
      },
      ...authErrorResponses(ModeratorForbiddenResponse),
      422: errorResponse(
        "scope, status, limit, or cursor query failed validation"
      ),
      500: errorResponse("Database error")
    }
  });

  app.openapi(listDevelopersRoute, async (c) => {
    const { scope, status, limit, cursor } = c.req.valid("query");
    if (scope !== undefined && status !== undefined && scope !== status) {
      return c.json(
        {
          error: {
            message: "scope and status must agree",
            code: "VALIDATION_ERROR"
          }
        },
        422
      );
    }
    const effective = scope ?? status ?? "all";
    const db = new DeveloperProfilesDatabase(
      getExtensionsDb(c.env.DB_EXTENSIONS)
    );
    const { data, error } = await db.listScoped({
      scope: effective,
      limit,
      cursor
    });
    if (error || !data) {
      return c.json(
        errorBody(error, "Unable to load developers"),
        listErrorStatus(error)
      );
    }
    return c.json(listPayload(data), 200);
  });

  const getOwnDeveloperRoute = createRoute({
    method: "get",
    path: "/developers/me",
    tags: ["Developers"],
    summary: "Get the caller's own developer profile",
    security: [{ Bearer: [] }],
    middleware: [requireActiveAuth()] as const,
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({ result: OwnedDeveloperProfileSchema.nullable() })
          }
        },
        description: "The caller's profile, or null when none exists"
      },
      ...authErrorResponses(),
      500: errorResponse("Database error")
    }
  });

  app.openapi(getOwnDeveloperRoute, async (c) => {
    const auth = getAuth(c);
    const db = new DeveloperProfilesDatabase(
      getExtensionsDb(c.env.DB_EXTENSIONS)
    );
    const { data, error } = await db.getOwn(auth.userId);
    if (error || data === null) {
      if (error) {
        return c.json(
          {
            error: {
              message: error.message,
              code: error.code ?? "DATABASE_ERROR"
            }
          },
          500
        );
      }
      return c.json({ result: null }, 200);
    }
    return c.json({ result: data }, 200);
  });

  const upsertOwnDeveloperRoute = createRoute({
    method: "put",
    path: "/developers/me",
    tags: ["Developers"],
    summary: "Create or update the caller's own developer profile",
    security: [{ Bearer: [] }],
    middleware: [requireActiveAuth()] as const,
    request: {
      body: {
        content: { "application/json": { schema: DeveloperInputSchema } }
      }
    },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({ result: DeveloperProfileSchema })
          }
        },
        description:
          "Developer profile created or updated and usable immediately"
      },
      ...authErrorResponses(),
      403: {
        ...ActiveAccountRequiredResponse,
        description:
          "The account is inactive, or this id matches a real GitHub organization or username that isn't linked to the caller's account"
      },
      409: errorResponse(
        "Developer id already taken by someone else, or id was changed on an existing profile"
      ),
      429: errorResponse(
        "The account exhausted its profile creation or daily write allowance, or GitHub verification is temporarily rate limited"
      ),
      503: errorResponse("GitHub verification is temporarily unavailable"),
      422: errorResponse(
        "Payload failed validation, or the GitHub account type is unsupported"
      ),
      500: errorResponse("Database error")
    }
  });

  app.openapi(upsertOwnDeveloperRoute, async (c) => {
    const auth = getAuth(c);
    const rawBody = c.req.valid("json");
    const platform = getPlatform(c);
    const db = new DeveloperProfilesDatabase(
      getExtensionsDb(c.env.DB_EXTENSIONS)
    );
    // Trusted provider avatars normalize before the write so the stored URL
    // is canonical (s=128).
    const trustedNormalized = rawBody.avatar_url
      ? normalizeTrustedAvatarUrl(rawBody.avatar_url)
      : undefined;
    let body = rawBody;
    if (trustedNormalized && trustedNormalized !== rawBody.avatar_url) {
      body = { ...rawBody, avatar_url: trustedNormalized };
    }
    // Retry idempotency for updates: freeze-before-write when the caller
    // already owns a profile, so a retried external URL resolves to the
    // frozen CDN URL upsertOwn already stores. The upsert then sees no
    // change (replay path: no budget spent, no approval cleared) instead of
    // treating every retry as a fresh avatar edit. Creations have no id yet
    // and keep the post-write freeze below. Gated on the write budget so
    // requests the upsert will reject never pay for a fetch + transform.
    //
    // The pre-write ref doubles as the orphan baseline: a successful write
    // that replaces a frozen custom deletes the old CDN key below. Fetched
    // unconditionally — profile saves are rare human actions, and every
    // avatar transition (external, trusted, cleared, or omitted-then-nulled
    // by the upsert) can orphan the previous frozen key.
    const ownRefBefore = await db.getOwnRef(auth.userId);
    const previousAvatar = ownRefBefore?.data?.avatarUrl ?? undefined;
    // Own-prefix CDN avatars pass through; foreign CDN keys are re-frozen
    // into this profile's prefix instead of adopted, so frozen keys stay
    // exclusive to one profile and exact-key cleanup stays safe.
    // Creations have no id yet, so every non-trusted URL freezes (the
    // post-write freeze below stores it under the new id).
    let avatarNeedsFreeze = needsAvatarFreeze(
      rawBody.avatar_url,
      ownRefBefore?.data?.id ?? null
    );
    if (avatarNeedsFreeze && rawBody.avatar_url) {
      try {
        const deps = avatarFreezeDeps(c, platform);
        const ownRef = ownRefBefore;
        const budgeted = ownRef?.data
          ? await db.writeBudgetAvailable(auth.userId)
          : false;
        if (deps && ownRef?.data && budgeted) {
          const pre = await freezeAvatar({
            source: rawBody.avatar_url,
            developerId: ownRef.data.id,
            ...deps
          });
          if (pre.status === "frozen") {
            body = { ...body, avatar_url: pre.url };
            avatarNeedsFreeze = false;
          } else if (pre.status === "cleared") {
            body = { ...body, avatar_url: undefined };
            avatarNeedsFreeze = false;
          }
          // `failed` keeps the external URL: upsert proceeds, and the
          // post-write freeze below retries it with the new row.
          // Pre-freeze objects orphaned by a rejected upsert are
          // content-addressed and tiny — acceptable, same as reservations.
        }
      } catch {
        // Best-effort only: fall through to the upsert with the original URL.
      }
    }
    const { data, error, changed } = await db.upsertOwn(
      auth.userId,
      body,
      githubClientProvider(platform),
      // Keep this as a callback so upsertOwn can run its cheap
      // existing-profile/id checks first; updates and known-taken ids must not
      // spend creation allowance.
      () =>
        platform.checkRateLimit("PROFILE_CREATION_RATE_LIMITER", auth.userId)
    );
    if (error || !data) {
      const status =
        error?.code === "GITHUB_MISMATCH" || error?.code === "ACCOUNT_INACTIVE"
          ? 403
          : error?.code === "PROFILE_CREATION_RATE_LIMITED" ||
              error?.code === "PROFILE_MUTATION_RATE_LIMITED"
            ? 429
            : error?.code === "CONFLICT" || error?.code === "DEVELOPER_ID_TAKEN"
              ? 409
              : statusFromGithubErrorCode(error?.code, 500);
      const response = c.json(
        errorBody(error, "Unable to save developer profile"),
        status
      );
      if (error?.code === "PROFILE_CREATION_RATE_LIMITED") {
        response.headers.set("Retry-After", "60");
      }
      if (error?.code === "PROFILE_MUTATION_RATE_LIMITED") {
        response.headers.set("Retry-After", "86400");
      }
      return response;
    }
    // Profile edits apply immediately (no moderation staging) and change
    // publicly visible fields (developer name/URL), so purge here too.
    if (changed) revalidateExtensions(c);
    // Best-effort post-write freeze (creation path, or a pre-freeze that hit
    // a transient failure): the profile save already succeeded, so a freeze
    // failure must never fail the request — the external URL stays until a
    // retry or the backfill picks it up. Untrusted externals swapped here
    // keep the user's intent visible to approval logic in upsertOwn above;
    // the swap itself is a same-image CDN move via compare-and-set. The
    // owner predicate re-pins the profile to this caller: an accepted
    // transfer/claim landing between the upsert and this write makes it a
    // no-op instead of mutating someone else's profile.
    if (avatarNeedsFreeze) {
      try {
        const deps = avatarFreezeDeps(c, platform);
        const ref = deps ? await db.getOwnRef(auth.userId) : null;
        const stillOwned =
          ref?.data && ref.data.id === data.id ? ref.data : null;
        if (deps && rawBody.avatar_url && stillOwned) {
          const outcome = await freezeAvatar({
            source: rawBody.avatar_url,
            developerId: data.id,
            ...deps
          });
          if (outcome.status === "frozen" || outcome.status === "cleared") {
            const nextUrl = outcome.status === "frozen" ? outcome.url : null;
            if (
              (await db.setAvatarUrl({
                developerId: data.id,
                avatarUrl: nextUrl,
                expectedCurrent: rawBody.avatar_url,
                actorUserId: auth.userId,
                owner: {
                  ownerUserId: auth.userId,
                  ownershipEpoch: stillOwned.ownershipEpoch
                }
              })) === "written"
            ) {
              data.avatar_url = nextUrl ?? undefined;
              revalidateExtensions(c);
            }
          }
        }
      } catch {
        // Intentionally swallowed: see above.
      }
    }
    // Orphan cleanup: the write replaced the previous avatar, so a frozen
    // custom that is no longer referenced is deleted from B2. Best-effort
    // and exact-key only — frozen keys are exclusive to one profile (foreign
    // keys are re-frozen, never adopted), and asset plumbing must never fail
    // the request. AVIF siblings (pre-cleanup freezes wrote one alongside
    // the PNG) carry a different checksum and cannot be derived from the PNG
    // URL, so they are intentionally left alone: tiny, content-addressed,
    // and never referenced.
    if (previousAvatar && previousAvatar !== (data.avatar_url ?? undefined)) {
      const oldKey = developerAssetKey(previousAvatar);
      if (oldKey) {
        try {
          // Re-read before deleting: a concurrent save may have restored
          // this key after the pre-write snapshot — only delete while it
          // stays unreferenced. Storage-only client: cleanup must not depend
          // on image processing being available.
          const current = (await db.getOwnRef(auth.userId))?.data?.avatarUrl;
          if (current !== previousAvatar) {
            await packageStore(c)?.delete(oldKey);
          }
        } catch {
          // Intentionally swallowed: see above.
        }
      }
    }
    return c.json({ result: data }, 200);
  });

  const deleteOwnDeveloperRoute = createRoute({
    method: "delete",
    path: "/developers/me",
    tags: ["Developers"],
    summary: "Permanently delete the caller's own developer profile",
    security: [{ Bearer: [] }],
    middleware: [requireActiveAuth()] as const,
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              result: z.object({ id: z.string(), deleted: z.literal(true) })
            })
          }
        },
        description: "Profile deleted"
      },
      ...authErrorResponses(),
      404: errorResponse("Caller has no developer profile"),
      409: errorResponse(
        "Profile still has extensions attached, published or not"
      ),
      500: errorResponse("Database error")
    }
  });

  app.openapi(deleteOwnDeveloperRoute, async (c) => {
    const auth = getAuth(c);
    const db = new DeveloperProfilesDatabase(
      getExtensionsDb(c.env.DB_EXTENSIONS)
    );
    // Orphan baseline: a frozen custom is deleted from B2 after the row is
    // gone. The profile has no extensions attached (the delete guards on
    // that), so nothing else can reference this key.
    const before = await db.getOwn(auth.userId);
    const previousAvatar = before?.data?.avatar_url ?? undefined;
    const { data, error } = await db.deleteOwn(auth.userId);
    if (error || !data) {
      return c.json(
        errorBody(error, "Unable to delete developer profile"),
        error?.code === "ACCOUNT_INACTIVE"
          ? 403
          : statusFromErrorCode(error?.code)
      );
    }
    // Deleting is possible for approved profiles with no attached
    // extensions, which are still public content — purge for consistency
    // (it is a no-op today while no cached route carries 'developers', but
    // keeps this endpoint correct if that ever changes).
    revalidateExtensions(c);
    const oldKey = previousAvatar
      ? developerAssetKey(previousAvatar)
      : undefined;
    if (oldKey) {
      try {
        await packageStore(c)?.delete(oldKey);
      } catch {
        // Best-effort: the row is already gone; a failed delete leaves a
        // tiny content-addressed orphan rather than failing the request.
      }
    }
    return c.json({ result: data }, 200);
  });

  const reverifyOwnDeveloperRoute = createRoute({
    method: "post",
    path: "/developers/me/reverify",
    tags: ["Developers"],
    summary:
      "Re-check the caller's linked GitHub identity against their own developer profile",
    security: [{ Bearer: [] }],
    middleware: [requireActiveAuth()] as const,
    request: { query: ReverifyQuerySchema },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({ result: DeveloperProfileSchema })
          }
        },
        description: "Verification re-checked (result may be verified or not)"
      },
      ...authErrorResponses(),
      404: errorResponse("Caller has no developer profile"),
      409: errorResponse("Developer ownership changed while re-verifying"),
      429: errorResponse(
        "check_url was used again too soon, or GitHub verification is rate limited"
      ),
      503: errorResponse("GitHub verification is temporarily unavailable"),
      422: errorResponse("The GitHub account type is unsupported"),
      500: errorResponse("Database error")
    }
  });

  app.openapi(reverifyOwnDeveloperRoute, async (c) => {
    const auth = getAuth(c);
    const { check_url } = c.req.valid("query");
    const platform = getPlatform(c);
    const db = new DeveloperProfilesDatabase(
      getExtensionsDb(c.env.DB_EXTENSIONS)
    );
    const { data, error } = await db.reverifyOwn(
      auth.userId,
      check_url,
      githubClientProvider(platform)
    );
    if (error || !data) {
      const status =
        error?.code === "ACCOUNT_INACTIVE"
          ? 403
          : statusFromGithubErrorCode(
              error?.code,
              statusFromErrorCode(error?.code)
            );
      return c.json(
        errorBody(error, "Unable to re-verify developer profile"),
        status
      );
    }
    return c.json({ result: data }, 200);
  });

  // This parameter route must be registered after static GET /developers/*
  // routes (claims, me). "unapproved" stays reserved but is no longer a live
  // route, having merged into GET /developers?status=.
  const getDeveloperRoute = createRoute({
    method: "get",
    path: "/developers/{id}",
    tags: ["Developers"],
    summary:
      "Get a developer profile: public view anonymously, full view for the owner or a moderator",
    security: [{ Bearer: [] }],
    middleware: [optionalAuth()] as const,
    request: { params: IdParamSchema },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: DeveloperDetailResponseSchema
          }
        },
        description:
          "Public profile for anonymous callers, owned/full profile for the owner or a moderator"
      },
      401: errorResponse("Invalid bearer token"),
      404: errorResponse("No developer with that id"),
      422: errorResponse("id param failed validation"),
      500: errorResponse("Database error")
    }
  });

  app.openapi(getDeveloperRoute, async (c) => {
    const { id } = c.req.valid("param");
    const auth = getOptionalAuth(c);
    const extDb = getExtensionsDb(c.env.DB_EXTENSIONS);
    const db = new DeveloperProfilesDatabase(extDb);
    let isModerator = false;
    if (auth) {
      const users = new UsersDatabase(extDb);
      const [own, access] = await Promise.all([
        db.getOwn(auth.userId),
        users.moderatorAccess(auth.userId)
      ]);
      if (own.error) {
        return c.json(errorBody(own.error, "Unable to load developer"), 500);
      }
      const ownedProfile =
        own.data?.identifier.toLowerCase() === id.toLowerCase()
          ? own.data
          : null;
      if (access.error) {
        return c.json(
          errorBody(
            access.error,
            ownedProfile ? "Unable to check account" : "Unable to check access"
          ),
          500
        );
      }
      // The owned view includes private fields and pending transfer state.
      if (ownedProfile && access.data?.active) {
        const res = c.json({ result: ownedProfile }, 200);
        res.headers.set("Vary", "Authorization");
        return res;
      }
      isModerator = access.data?.moderator ?? false;
    }
    const { data, error } = await db.getByIdentifier(id);
    if (error || !data) {
      const status = statusFromErrorCode(error?.code, false);
      return c.json(errorBody(error, "Developer not found"), status);
    }
    const res = c.json(
      { result: isModerator ? data : toPublicDeveloper(data) },
      200
    );
    if (auth) res.headers.set("Vary", "Authorization");
    else
      res.headers.set(
        "Cache-Control",
        "public, max-age=60, s-maxage=300, stale-while-revalidate=600"
      );
    return res;
  });
}
