import {
  paceContentAccount,
  requireModerator,
  requirePublicationPrecondition
} from "../middleware";
import { getExtensionsDb } from "../../../../lib/db";
import { getAuth } from "../../../../lib/auth/index";
import { createRoute, z } from "@hono/zod-openapi";
import {
  errorBody,
  listErrorStatus,
  listPayload,
  setContentRetryAfter,
  statusFromRevisionWriteError,
  statusFromWriteErrorCode
} from "./errors";
import {
  authErrorResponses,
  CursorPaginationQuerySchema,
  DelistReasonSchema,
  IdParamSchema,
  ModeratorForbiddenResponse,
  NotifiedSchema,
  NotifyQuerySchema,
  PaginationSchema,
  ReviewNoteOptionalSchema,
  ReviewNoteRequiredSchema,
  errorResponse
} from "../schemas/common";
import {
  DeveloperApprovalSchema,
  DeveloperHistoryEntrySchema
} from "../schemas/developers";
import {
  RevisionIdParamSchema,
  RevisionWriteHeadersSchema
} from "../schemas/revisions";
import { ExtensionUpdateSchema } from "../schemas/extensions";
import { DeveloperProfilesDatabase } from "../db/developer-profiles";
import { ExtensionsDatabase } from "../db/extensions";
import { ExtensionRevisionsDatabase } from "../db/revisions";
import { publicPackageAssetBase } from "../packages/store";
import { notifyAuthor } from "./notify";
import { revalidateExtensions } from "../revalidate";
import { ExtensionsV2App } from "./app";

export function registerModerationRoutes(app: ExtensionsV2App): void {
  // Reviews are addressed through the extension they belong to. The revision
  // id alone would be enough to find the row, but scoping the path to the
  // extension means a moderator acting from a queue entry cannot approve a
  // revision of a different extension than the one they were looking at.
  const approveRoute = createRoute({
    method: "post",
    path: "/extensions/{id}/revisions/{revisionId}/approve",
    tags: ["Moderation"],
    summary: "Approve a pending revision and publish it",
    security: [{ Bearer: [] }],
    middleware: [requireModerator()] as const,
    request: {
      params: RevisionIdParamSchema,
      query: NotifyQuerySchema,
      body: {
        content: { "application/json": { schema: ReviewNoteOptionalSchema } }
      }
    },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              result: z.object({
                id: z.string(),
                status: z.literal("published"),
                notified: NotifiedSchema
              })
            })
          }
        },
        description:
          "Revision approved and published as the extension's live content"
      },
      ...authErrorResponses(
        errorResponse(
          "The account is inactive or is not a moderator; machine clients cannot approve revisions"
        )
      ),
      404: errorResponse("No such revision on that extension"),
      409: errorResponse(
        "Revision is not pending, or ownership has changed since it was proposed"
      ),
      422: errorResponse(
        "Path params, review_note body, or notify query failed validation"
      ),
      500: errorResponse("Database error")
    }
  });

  app.openapi(approveRoute, async (c) => {
    const auth = getAuth(c);
    const { id, revisionId } = c.req.valid("param");
    const { review_note } = c.req.valid("json");
    const query = c.req.valid("query");
    const extDb = getExtensionsDb(c.env.DB_EXTENSIONS);
    const db = new ExtensionRevisionsDatabase(extDb, publicPackageAssetBase(c));
    const { data, error } = await db.approve(
      id,
      revisionId,
      auth.userId,
      review_note
    );
    if (error || !data) {
      const status = statusFromWriteErrorCode(error?.code);
      return c.json(errorBody(error, "Unable to approve revision"), status);
    }
    const notified = await notifyAuthor(c, extDb, query, {
      kind: "revision-approved",
      extensionId: id,
      // Optional and untrimmed by its schema: a whitespace-only note would
      // otherwise reach the author as a meaningless "Moderator note:".
      reason: review_note?.trim() || undefined
    });
    return c.json({ result: { ...data, notified } }, 200);
  });

  const rejectRoute = createRoute({
    method: "post",
    path: "/extensions/{id}/revisions/{revisionId}/reject",
    tags: ["Moderation"],
    summary: "Reject a pending revision",
    security: [{ Bearer: [] }],
    middleware: [requireModerator()] as const,
    request: {
      params: RevisionIdParamSchema,
      query: NotifyQuerySchema,
      body: {
        content: { "application/json": { schema: ReviewNoteRequiredSchema } }
      }
    },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              result: z.object({
                id: z.string(),
                status: z.literal("rejected"),
                notified: NotifiedSchema
              })
            })
          }
        },
        description:
          "Revision rejected. The extension's published content is unchanged."
      },
      ...authErrorResponses(ModeratorForbiddenResponse),
      404: errorResponse("No such revision on that extension"),
      409: errorResponse("Revision is not pending"),
      422: errorResponse("review_note body or notify query failed validation"),
      500: errorResponse("Database error")
    }
  });

  app.openapi(rejectRoute, async (c) => {
    const auth = getAuth(c);
    const { id, revisionId } = c.req.valid("param");
    const { review_note } = c.req.valid("json");
    const query = c.req.valid("query");
    const extDb = getExtensionsDb(c.env.DB_EXTENSIONS);
    const db = new ExtensionRevisionsDatabase(extDb);
    const { data, error } = await db.reject(
      id,
      revisionId,
      auth.userId,
      review_note
    );
    if (error || !data) {
      const status = statusFromWriteErrorCode(error?.code);
      return c.json(errorBody(error, "Unable to reject revision"), status);
    }
    const notified = await notifyAuthor(c, extDb, query, {
      kind: "revision-rejected",
      extensionId: id,
      reason: review_note
    });
    return c.json({ result: { ...data, notified } }, 200);
  });

  // Distinct from reject: reject leaves a pending edit unpublished, delist
  // pulls an already-published extension out of the extension directory entirely. See
  // ExtensionsDatabase.delist() for why content and history are kept rather
  // than cleared.
  const delistRoute = createRoute({
    method: "post",
    path: "/extensions/{id}/delist",
    tags: ["Moderation"],
    summary: "Remove a published extension from the public extension listing",
    security: [{ Bearer: [] }],
    middleware: [requireModerator()] as const,
    request: {
      params: IdParamSchema,
      query: NotifyQuerySchema,
      body: {
        content: { "application/json": { schema: DelistReasonSchema } }
      }
    },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              result: z.object({
                id: z.uuidv7(),
                identifier: z.string(),
                status: z.literal("delisted"),
                notified: NotifiedSchema
              })
            })
          }
        },
        description:
          "Extension removed from the public extension listing. Its content and " +
          "history are kept, and its owner can still see and edit it."
      },
      ...authErrorResponses(ModeratorForbiddenResponse),
      404: errorResponse("No such extension"),
      409: errorResponse("Extension is not published, or is already delisted"),
      422: errorResponse(
        "Path params, reason body, or notify query failed validation"
      ),
      500: errorResponse("Database error")
    }
  });

  app.openapi(delistRoute, async (c) => {
    const auth = getAuth(c);
    const { id } = c.req.valid("param");
    const { reason } = c.req.valid("json");
    const query = c.req.valid("query");
    const extDb = getExtensionsDb(c.env.DB_EXTENSIONS);
    const db = new ExtensionsDatabase(extDb);
    const { data, error } = await db.delist(id, auth.userId, reason);
    if (error || !data) {
      const status = statusFromWriteErrorCode(error?.code);
      return c.json(errorBody(error, "Unable to delist extension"), status);
    }
    const notified = await notifyAuthor(c, extDb, query, {
      kind: "extension-delisted",
      extensionId: id,
      reason
    });
    return c.json(
      {
        result: {
          id: data.id,
          identifier: data.identifier,
          status: "delisted" as const,
          notified
        }
      },
      200
    );
  });

  const relistRoute = createRoute({
    method: "post",
    path: "/extensions/{id}/relist",
    tags: ["Moderation"],
    summary: "Restore a delisted extension to the public extension listing",
    security: [{ Bearer: [] }],
    middleware: [requireModerator()] as const,
    request: {
      params: IdParamSchema,
      query: NotifyQuerySchema,
      body: {
        content: { "application/json": { schema: ReviewNoteOptionalSchema } }
      }
    },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              result: z.object({
                id: z.uuidv7(),
                identifier: z.string(),
                status: z.literal("relisted"),
                notified: NotifiedSchema
              })
            })
          }
        },
        description:
          "Extension restored to the public extension listing. Content and history unchanged."
      },
      ...authErrorResponses(ModeratorForbiddenResponse),
      404: errorResponse("No such extension"),
      409: errorResponse("Extension is not delisted, or was never published"),
      422: errorResponse(
        "Path params, review_note body, or notify query failed validation"
      ),
      500: errorResponse("Database error")
    }
  });

  app.openapi(relistRoute, async (c) => {
    const auth = getAuth(c);
    const { id } = c.req.valid("param");
    const { review_note } = c.req.valid("json");
    const query = c.req.valid("query");
    const extDb = getExtensionsDb(c.env.DB_EXTENSIONS);
    const db = new ExtensionsDatabase(extDb);
    const { data, error } = await db.relist(id, auth.userId);
    if (error || !data) {
      const status = statusFromWriteErrorCode(error?.code);
      return c.json(errorBody(error, "Unable to relist extension"), status);
    }
    const notified = await notifyAuthor(c, extDb, query, {
      kind: "extension-relisted",
      extensionId: id,
      reason: review_note?.trim() || undefined
    });
    return c.json(
      {
        result: {
          id: data.id,
          identifier: data.identifier,
          status: "relisted" as const,
          notified
        }
      },
      200
    );
  });

  // Moderator correction of live content (api#251): unlike approve, which
  // only publishes what an author proposed, this inserts an already-published
  // revision row and publishes it at once. No ?notify query and no mail
  // path - the correction is recorded in history, and the author is not
  // emailed.
  const correctRoute = createRoute({
    method: "post",
    path: "/extensions/{id}/moderator-correct",
    tags: ["Moderation"],
    summary: "Correct a published extension's live content as a moderator",
    security: [{ Bearer: [] }],
    middleware: [
      requireModerator(),
      requirePublicationPrecondition(),
      paceContentAccount()
    ] as const,
    request: {
      params: IdParamSchema,
      headers: RevisionWriteHeadersSchema,
      body: {
        content: {
          "application/json": {
            schema: z
              .union([
                ExtensionUpdateSchema.extend({
                  correction_note: z.string().trim().min(1).max(2000)
                }).strict(),
                z
                  .strictObject({
                    readme: z.string().min(1).max(100_000),
                    correction_note: z.string().trim().min(1).max(2000)
                  })
                  .openapi("LegacyReadmeCorrection")
              ])
              .openapi("ModeratorCorrect")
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
                id: z.uuidv7(),
                identifier: z.string(),
                revision_id: z.string(),
                status: z.literal("published")
              })
            })
          }
        },
        description:
          "Content corrected and published. Recorded as a published moderator correction; no author email is sent."
      },
      ...authErrorResponses(ModeratorForbiddenResponse),
      404: errorResponse("No such extension"),
      412: errorResponse(
        "Published content changed; reload and rebuild the correction"
      ),
      428: errorResponse("If-Match publication token required"),
      409: errorResponse(
        "The extension is not eligible for this correction or already has a pending edit"
      ),
      400: errorResponse("Unable to read request body"),
      413: errorResponse("Raw request exceeds 512 KiB"),
      429: errorResponse(
        "Extension write allowance exhausted; see Retry-After"
      ),
      503: errorResponse("Write admission unavailable"),
      422: errorResponse(
        "Path params, content, or correction_note failed validation"
      ),
      500: errorResponse("Database error")
    }
  });

  app.openapi(correctRoute, async (c) => {
    const auth = getAuth(c);
    const { id } = c.req.valid("param");
    const match = c.req.valid("header")["if-match"];
    const expectedPublishedRevisionId =
      match === '"none"' ? null : match.slice(1, -1);
    const { correction_note, ...content } = c.req.valid("json");
    const extDb = getExtensionsDb(c.env.DB_EXTENSIONS);
    const db = new ExtensionsDatabase(extDb, publicPackageAssetBase(c));
    const { data, error } = await db.moderatorCorrect(
      id,
      auth.userId,
      content,
      correction_note,
      expectedPublishedRevisionId
    );
    if (error || !data) {
      setContentRetryAfter(c, error?.code);
      const status = statusFromRevisionWriteError(error?.code);
      return c.json(errorBody(error, "Unable to correct extension"), status);
    }
    revalidateExtensions(c);
    return c.json(
      {
        result: {
          id: data.id,
          identifier: data.identifier,
          revision_id: data.revisionId,
          status: "published" as const
        }
      },
      200
    );
  });

  const approveDeveloperRoute = createRoute({
    method: "post",
    path: "/developers/{id}/approve",
    tags: ["Moderation"],
    summary: "Mark a developer profile as reviewed/approved",
    security: [{ Bearer: [] }],
    middleware: [requireModerator()] as const,
    request: {
      params: IdParamSchema,
      query: NotifyQuerySchema,
      body: {
        content: { "application/json": { schema: DeveloperApprovalSchema } }
      }
    },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              result: z.object({
                id: z.uuidv7(),
                identifier: z.string(),
                approved: z.literal(true),
                notified: NotifiedSchema
              })
            })
          }
        },
        description: "Developer profile marked approved"
      },
      ...authErrorResponses(ModeratorForbiddenResponse),
      404: errorResponse("No developer with that id"),
      409: errorResponse("Profile changed after the reviewed revision"),
      422: errorResponse(
        "id param, approval body, or notify query failed validation"
      ),
      500: errorResponse("Database error")
    }
  });

  app.openapi(approveDeveloperRoute, async (c) => {
    const auth = getAuth(c);
    const { id } = c.req.valid("param");
    const { expected_revision, expected_generation } = c.req.valid("json");
    const query = c.req.valid("query");
    const extDb = getExtensionsDb(c.env.DB_EXTENSIONS);
    const db = new DeveloperProfilesDatabase(extDb);
    const { data, error } = await db.approve(
      id,
      expected_revision,
      expected_generation,
      auth.userId
    );
    if (error || !data) {
      const status = statusFromWriteErrorCode(error?.code);
      return c.json(errorBody(error, "Unable to approve developer"), status);
    }
    const notified = await notifyAuthor(c, extDb, query, {
      kind: "developer-approved",
      developerId: data.id
    });
    return c.json({ result: { ...data, notified } }, 200);
  });

  const developerHistoryRoute = createRoute({
    method: "get",
    path: "/developers/{id}/history",
    tags: ["Moderation"],
    summary: "List the write history of a developer profile",
    security: [{ Bearer: [] }],
    middleware: [requireModerator()] as const,
    request: {
      params: z.object({
        id: z
          .uuidv7()
          .toLowerCase()
          .openapi({ description: "Internal developer UUID" })
      }),
      query: CursorPaginationQuerySchema
    },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              result: z.array(DeveloperHistoryEntrySchema),
              pagination: PaginationSchema
            })
          }
        },
        description: "Snapshots of the profile, newest first"
      },
      ...authErrorResponses(ModeratorForbiddenResponse),
      422: errorResponse("id param, limit, or cursor query failed validation"),
      500: errorResponse("Database error")
    }
  });

  app.openapi(developerHistoryRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { limit, cursor } = c.req.valid("query");
    const db = new DeveloperProfilesDatabase(
      getExtensionsDb(c.env.DB_EXTENSIONS)
    );
    const { data, error } = await db.listHistory(id, { limit, cursor });
    if (error || !data) {
      return c.json(
        errorBody(error, "Unable to load developer history"),
        listErrorStatus(error)
      );
    }
    return c.json(listPayload(data), 200);
  });

  // Queue totals behind the admin tabs. Two small aggregate queries rather
  // than per-status COUNTs, and deliberately separate from the list
  // endpoints so pagination contracts stay untouched.
  const countsRoute = createRoute({
    method: "get",
    path: "/moderation/counts",
    tags: ["Moderation"],
    summary: "Queue totals for the admin tabs",
    security: [{ Bearer: [] }],
    middleware: [requireModerator()] as const,
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              result: z.object({
                revisions: z.object({
                  pending: z.number(),
                  published: z.number(),
                  rejected: z.number()
                }),
                extensions: z.object({
                  all: z.number(),
                  published: z.number(),
                  delisted: z.number(),
                  unpublished: z.number()
                })
              })
            })
          }
        },
        description: "Pending/decided totals per queue"
      },
      ...authErrorResponses(ModeratorForbiddenResponse),
      500: errorResponse("Database error")
    }
  });

  app.openapi(countsRoute, async (c) => {
    const extDb = getExtensionsDb(c.env.DB_EXTENSIONS);
    const [revisions, extensionCounts] = await Promise.all([
      new ExtensionRevisionsDatabase(extDb).countByStatus(),
      new ExtensionsDatabase(extDb).countForModeration()
    ]);
    const error = revisions.error ?? extensionCounts.error;
    if (error || !revisions.data || !extensionCounts.data) {
      return c.json(errorBody(error, "Unable to load moderation counts"), 500);
    }
    const res = c.json(
      {
        result: { revisions: revisions.data, extensions: extensionCounts.data }
      },
      200
    );
    res.headers.set("Vary", "Authorization");
    return res;
  });
}
