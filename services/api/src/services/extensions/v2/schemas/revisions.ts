import { z } from "@hono/zod-openapi";
import { cursorPaginationFields } from "./common";
import { StoredExtensionContentSchema } from "./extensions";

export const RevisionStatusSchema = z.enum([
  "pending",
  "published",
  "rejected"
]);

export type RevisionStatus = z.infer<typeof RevisionStatusSchema>;

const RevisionWriteResultSchema = z.object({
  identifier: z.string(),
  revision_id: z.string()
});

export const PendingRevisionWriteResponseSchema = z
  .object({
    result: RevisionWriteResultSchema.extend({ status: z.literal("pending") })
  })
  .openapi("PendingRevisionWriteResponse");

export const PublishedRevisionWriteResponseSchema = z
  .object({
    result: RevisionWriteResultSchema.extend({ status: z.literal("published") })
  })
  .openapi("PublishedRevisionWriteResponse");

// A strong If-Match token names the published revision observed by the caller.
// "none" is the explicit token for an extension with no published revision.
export const RevisionWriteHeadersSchema = z.object({
  "if-match": z
    .string()
    .regex(
      /^"(?:none|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"$/
    )
    .openapi({
      param: { name: "if-match", in: "header" },
      description:
        'Required strong publication token: quoted published_revision_id, or "none" when null.'
    })
});

// A proposed version of one extension's content. No developer fields: that is
// fixed by the extension, and developer edits go through PUT /developers/me.
export const ExtensionRevisionSchema = z
  .object({
    id: z.string(),
    extension_id: z.uuidv7(),
    extension_identifier: z.string(),
    developer_id: z.string(),
    submitted_by: z.string(),
    status: RevisionStatusSchema,
    content: z.union([StoredExtensionContentSchema, z.null()]),
    name: z.string().max(120).nullable(),
    version: z.string().max(100).nullable(),
    description: z.string().max(4000).nullable(),
    content_bytes: z.number().int().nonnegative(),
    content_available: z.boolean(),
    content_hash: z.string().nullable(),
    compacted_at: z.string().nullable(),
    reviewer_id: z.string().nullable(),
    review_note: z.string().nullable(),
    created_at: z.string(),
    reviewed_at: z.string().nullable(),
    published_at: z.string().nullable(),
    publication_method: z
      .enum([
        "moderator_review",
        "moderator_correction",
        "owner_update",
        "machine_publish",
        "legacy_unknown"
      ])
      .nullable()
  })
  .openapi("ExtensionRevision");

export const ExtensionRevisionSummarySchema = ExtensionRevisionSchema.omit({
  content: true
}).openapi("ExtensionRevisionSummary");
export type ExtensionRevisionSummary = z.infer<
  typeof ExtensionRevisionSummarySchema
>;

export type ExtensionRevision = z.infer<typeof ExtensionRevisionSchema>;

export const RevisionIdParamSchema = z.object({
  id: z.string().openapi({
    param: { name: "id", in: "path" },
    example: "acme-gateway"
  }),
  revisionId: z.string().openapi({
    param: { name: "revisionId", in: "path" },
    example: "b6e2c9c4-3f1a-4e9b-9c3a-2e4b1a2f9d10"
  })
});

export const RevisionQueueQuerySchema = z.object({
  status: RevisionStatusSchema.optional().openapi({
    param: { name: "status", in: "query" }
  }),
  ...cursorPaginationFields,
  // Deliberate restatement of just the cursor field: unlike /extensions and
  // the moderator list, this route's cursor param has never carried an
  // OpenAPI description, and the generated document is kept byte-level
  // stable. Validation stays in lockstep with the shared fragment (zod
  // strings, min 1 so `?cursor=` is rejected rather than treated as "no
  // cursor"); only the param metadata differs.
  cursor: z
    .string()
    .min(1)
    .max(1000)
    .optional()
    .openapi({
      param: { name: "cursor", in: "query" }
    })
});

// History query for GET /extensions/{id}/revisions: newest-first pages of
// one extension's revisions. A pick, not a restatement, so pagination bounds
// cannot drift from the queue's.
export const RevisionHistoryQuerySchema = RevisionQueueQuerySchema.pick({
  limit: true,
  cursor: true
});
