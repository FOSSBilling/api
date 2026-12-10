import { getExtensionsDb } from "../../../../lib/db";
import { createRoute } from "@hono/zod-openapi";
import {
  errorBody,
  listErrorStatus,
  listPayload,
  statusFromContentReadError
} from "./errors";
import { IdParamSchema, errorResponse } from "../schemas/common";
import {
  UnifiedExtensionListQuerySchema,
  UnifiedExtensionListResponseSchema,
  ExtensionDetailResponseSchema
} from "../schemas/extensions";
import { ExtensionsDatabase, isValidExtensionCursor } from "../db/extensions";
import { DeveloperProfilesDatabase } from "../db/developer-profiles";
import { UsersDatabase } from "../db/users";
import { getOptionalAuth, getPublisher, optionalAuth } from "../middleware";
import { ExtensionsV2App } from "./app";

export function registerPublicExtensionsRoutes(app: ExtensionsV2App): void {
  const listExtensionsRoute = createRoute({
    method: "get",
    path: "/extensions",
    tags: ["Extensions"],
    summary:
      "List extensions: published extension directory (scope=public), caller's own (scope=mine), or every extension (scope=all, moderator)",
    security: [{ Bearer: [] }],
    middleware: [optionalAuth()] as const,
    request: { query: UnifiedExtensionListQuerySchema },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: UnifiedExtensionListResponseSchema
          }
        },
        description:
          "Extensions matching the scope: extension cards for scope=public, owned rows for scope=mine, moderation rows for scope=all"
      },
      401: errorResponse("Invalid bearer token"),
      403: errorResponse(
        "Inactive account, non-moderator scope=all, or scope misuse"
      ),
      422: errorResponse("Filter or pagination query failed validation"),
      500: errorResponse("Database error")
    }
  });

  app.openapi(listExtensionsRoute, async (c) => {
    const { scope, type, developer_identifier, status, q, limit, cursor } =
      c.req.valid("query");
    const auth = getOptionalAuth(c);
    const extDb = getExtensionsDb(c.env.DB_EXTENSIONS);

    // Filter/scope combinations are rejected rather than silently ignored so
    // a caller cannot mistake one projection for another.
    if (scope !== "public" && developer_identifier !== undefined) {
      return c.json(
        {
          error: {
            message: "developer_identifier is only valid with scope=public",
            code: "VALIDATION_ERROR"
          }
        },
        422
      );
    }
    if (scope !== "all" && (status !== undefined || q !== undefined)) {
      return c.json(
        {
          error: {
            message: "status and q are only valid with scope=all",
            code: "VALIDATION_ERROR"
          }
        },
        422
      );
    }

    if (scope === "public") {
      const db = new ExtensionsDatabase(extDb);
      const { data, error } = await db.list({
        type,
        developerIdentifier: developer_identifier,
        limit,
        cursor
      });
      if (error || !data) {
        return c.json(
          errorBody(error, "Unable to load extensions"),
          listErrorStatus(error)
        );
      }
      const res = c.json(listPayload(data), 200);
      if (!auth) {
        res.headers.set(
          "Cache-Control",
          "public, max-age=60, s-maxage=300, stale-while-revalidate=600"
        );
      } else {
        res.headers.set("Vary", "Authorization");
      }
      return res;
    }

    if (!auth) {
      return c.json(
        {
          error: {
            message: "Missing bearer token",
            code: "UNAUTHORIZED"
          }
        },
        401,
        { "WWW-Authenticate": "Bearer" }
      );
    }

    const users = new UsersDatabase(extDb);
    if (scope === "mine") {
      // Both reads key off the caller id alone - resolve them together.
      // Error precedence below matches the original serial order.
      const [active, owner] = await Promise.all([
        users.isActive(auth.userId),
        new DeveloperProfilesDatabase(extDb).getOwnRef(auth.userId)
      ]);
      if (active.error) {
        return c.json(errorBody(active.error, "Unable to check account"), 500);
      }
      if (!active.data) {
        return c.json(
          {
            error: {
              message: "Active account required",
              code: "ACCOUNT_INACTIVE"
            }
          },
          403
        );
      }
      if (cursor && !isValidExtensionCursor(cursor)) {
        return c.json(
          {
            error: {
              message: "Invalid pagination cursor",
              code: "INVALID_CURSOR"
            }
          },
          422
        );
      }
      if (owner.error) {
        return c.json(errorBody(owner.error, "Unable to load developer"), 500);
      }
      if (!owner.data) {
        const res = c.json(
          listPayload({ items: [], nextCursor: null, hasMore: false }),
          200
        );
        res.headers.set("Vary", "Authorization");
        return res;
      }
      const db = new ExtensionsDatabase(extDb);
      const { data, error } = await db.listOwned({
        developerId: owner.data.id,
        type,
        limit,
        cursor
      });
      if (error || !data) {
        return c.json(
          errorBody(error, "Unable to load extensions"),
          listErrorStatus(error)
        );
      }
      const res = c.json(listPayload(data), 200);
      res.headers.set("Vary", "Authorization");
      return res;
    }

    const access = await users.moderatorAccess(auth.userId);
    if (access.error) {
      return c.json(errorBody(access.error, "Unable to check access"), 500);
    }
    if (!access.data?.active) {
      return c.json(
        {
          error: {
            message: "Active account required",
            code: "ACCOUNT_INACTIVE"
          }
        },
        403
      );
    }
    if (!access.data.moderator) {
      return c.json(
        { error: { message: "Moderator access required", code: "FORBIDDEN" } },
        403
      );
    }
    const db = new ExtensionsDatabase(extDb);
    const { data, error } = await db.listForModeration({
      status,
      type,
      q,
      limit,
      cursor
    });
    if (error || !data) {
      return c.json(
        errorBody(error, "Unable to load extensions"),
        listErrorStatus(error)
      );
    }
    const res = c.json(listPayload(data), 200);
    res.headers.set("Vary", "Authorization");
    return res;
  });

  const getExtensionRoute = createRoute({
    method: "get",
    path: "/extensions/{id}",
    tags: ["Extensions"],
    summary:
      "Get an extension: published content anonymously, full owned record for its owner, publisher or a moderator",
    security: [{ Bearer: [] }],
    middleware: [optionalAuth({ publisherRead: true })] as const,
    request: { params: IdParamSchema },
    responses: {
      200: {
        content: {
          "application/json": { schema: ExtensionDetailResponseSchema }
        },
        description:
          "Published projection for anonymous/unrelated callers, owned projection for the owner, mapped publisher or a moderator"
      },
      401: errorResponse("Invalid bearer token"),
      403: errorResponse(
        "A current publisher mapping and extensions:push scope are required"
      ),
      404: errorResponse("No extension with that id"),
      409: errorResponse("Oversized legacy content requires resubmission"),
      422: errorResponse("id param failed validation"),
      500: errorResponse("Database error")
    }
  });

  app.openapi(getExtensionRoute, async (c) => {
    const { id } = c.req.valid("param");
    const auth = getOptionalAuth(c);
    const extDb = getExtensionsDb(c.env.DB_EXTENSIONS);
    const db = new ExtensionsDatabase(extDb);
    const publisher = getPublisher(c);
    if (publisher) {
      const owned = await db.getOwned(id, publisher.clientId);
      if (owned.error && owned.error.code !== "NOT_FOUND")
        return c.json(
          errorBody(owned.error, "Extension not found"),
          statusFromContentReadError(owned.error?.code)
        );
      if (owned.data) {
        c.header("Vary", "Authorization");
        c.header("Cache-Control", "private, no-store");
        c.header(
          "ETag",
          `"${owned.data.extension.published_revision_id ?? "none"}"`
        );
        return c.json({ result: owned.data.extension }, 200);
      }
    }

    // Authorise with the light ownership probe, then fetch exactly one
    // heavy view: the owner/moderator read for privileged callers, the
    // public read for everyone else. moderatorAccess() reads active and
    // moderator from the same row, so it serves both branches and the
    // probe + check run concurrently - two serial D1 round trips would
    // otherwise head every authenticated detail read.
    if (auth) {
      const users = new UsersDatabase(extDb);
      const [ownership, access] = await Promise.all([
        db.getOwnership(id),
        users.moderatorAccess(auth.userId)
      ]);
      if (ownership.data) {
        const isOwner = ownership.data.ownerUserId === auth.userId;
        if (isOwner) {
          if (access.error) {
            return c.json(
              errorBody(access.error, "Unable to check account"),
              500
            );
          }
          if (access.data?.active) {
            const owned = await db.getOwned(id);
            // getOwned re-reports the owner from the same row it served:
            // an ownership transfer that committed between the probe and
            // this read must not hand the former owner the new owner's
            // view, so fall through to the public read if it no longer
            // matches.
            if (
              owned.error ||
              !owned.data ||
              owned.data.ownerUserId !== auth.userId
            ) {
              if (owned.error && owned.error.code !== "NOT_FOUND") {
                const status = statusFromContentReadError(owned.error.code);
                return c.json(
                  errorBody(owned.error, "Extension not found"),
                  status
                );
              }
            } else {
              const res = c.json({ result: owned.data.extension }, 200);
              res.headers.set(
                "ETag",
                `"${owned.data.extension.published_revision_id ?? "none"}"`
              );
              res.headers.set("Vary", "Authorization");
              return res;
            }
          }
        } else {
          if (access.error) {
            return c.json(
              errorBody(access.error, "Unable to check access"),
              500
            );
          }
          if (access.data?.moderator) {
            const owned = await db.getOwned(id);
            if (owned.error || !owned.data) {
              const status = statusFromContentReadError(owned.error?.code);
              return c.json(
                errorBody(owned.error, "Extension not found"),
                status
              );
            }
            const res = c.json({ result: owned.data.extension }, 200);
            res.headers.set(
              "ETag",
              `"${owned.data.extension.published_revision_id ?? "none"}"`
            );
            res.headers.set("Vary", "Authorization");
            return res;
          }
        }
      } else if (ownership.error && ownership.error.code !== "NOT_FOUND") {
        return c.json(errorBody(ownership.error, "Extension not found"), 500);
      }
    }

    const { data, error } = await db.getByIdentifier(id);
    if (error || !data) {
      const status = statusFromContentReadError(error?.code);
      return c.json(errorBody(error, "Extension not found"), status);
    }
    const res = c.json({ result: data }, 200);
    if (!auth) {
      res.headers.set(
        "Cache-Control",
        "public, max-age=60, s-maxage=300, stale-while-revalidate=600"
      );
    } else {
      res.headers.set("Vary", "Authorization");
    }
    return res;
  });
}
