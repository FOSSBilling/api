import { validatePackageContent } from "./packages";
import { MAX_CONTENT_BYTES } from "../resource-limits";
import { and, asc, desc, eq, gt, lt, or, sql, SQL } from "drizzle-orm";
import { DatabaseError, DatabaseResult } from "../../../../lib/interfaces";
import { ExtensionsDb } from "../../../../lib/db";
import { extensionRevisions, developers, extensions, users } from "./schema";
import {
  databaseError,
  contentAdmissionError,
  inactiveActorError,
  moderatorActorError
} from "./errors";
import { toD1Statement } from "./batch";
import { publishRevisionStatement } from "./publication";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { createCursorCodec } from "./cursor";
import {
  MAX_PENDING_REVISIONS_PER_USER,
  parseContent,
  LegacyContentError,
  oversizedContent
} from "./extensions";
import {
  ExtensionContent,
  ExtensionContentSchema
} from "../schemas/extensions";
import {
  ExtensionRevision,
  ExtensionRevisionSummary,
  RevisionStatus
} from "../schemas/revisions";

export interface RevisionPage {
  items: ExtensionRevisionSummary[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface RevisionWriteOutcome {
  extensionId: string;
  extensionIdentifier: string;
  revisionId: string;
  status: Exclude<RevisionStatus, "rejected">;
}

interface StoredRevision extends ExtensionRevision {
  ownershipEpoch: number;
}

type RevisionCursor = {
  createdAt: string;
  id: string;
};

const revisionCursor = createCursorCodec<RevisionCursor>(
  (parsed): parsed is RevisionCursor =>
    typeof parsed.createdAt === "string" && typeof parsed.id === "string"
);

interface RevisionRow {
  id: string;
  extensionId: string;
  extensionIdentifier: string;
  developerId: string;
  submittedBy: string;
  status: string;
  content: string | null;
  contentBytes: number;
  contentReadable: number;
  name: string | null;
  version: string | null;
  description: string | null;
  contentHash: string | null;
  compactedAt: string | null;
  reviewerId: string | null;
  reviewNote: string | null;
  createdAt: string;
  reviewedAt: string | null;
  publishedAt: string | null;
  publicationMethod: string | null;
  ownershipEpoch: number;
}

function parseRevisionRow(row: RevisionRow): StoredRevision {
  const revision = {
    ...parseSummaryRow(row),
    content: row.compactedAt ? null : parseContent(row.content)
  } as StoredRevision;
  Object.defineProperty(revision, "ownershipEpoch", {
    value: Number(row.ownershipEpoch ?? 1),
    enumerable: false
  });
  return revision;
}

const REVISION_COLUMNS = {
  id: extensionRevisions.id,
  extensionId: extensionRevisions.extensionId,
  extensionIdentifier: sql<string>`(SELECT identifier FROM extensions WHERE id=${extensionRevisions.extensionId})`,
  developerId: extensionRevisions.developerId,
  submittedBy: extensionRevisions.submittedBy,
  status: extensionRevisions.status,
  content: sql<
    string | null
  >`CASE WHEN length(CAST(${extensionRevisions.content} AS BLOB)) <= ${MAX_CONTENT_BYTES} THEN ${extensionRevisions.content} ELSE NULL END`,
  name: extensionRevisions.summaryName,
  version: extensionRevisions.summaryVersion,
  description: extensionRevisions.summaryDescription,
  contentBytes: extensionRevisions.contentBytes,
  contentReadable: extensionRevisions.contentReadable,
  contentHash: extensionRevisions.contentHash,
  compactedAt: extensionRevisions.compactedAt,
  reviewerId: extensionRevisions.reviewerId,
  reviewNote: sql<
    string | null
  >`substr(${extensionRevisions.reviewNote}, 1, 2000)`,
  createdAt: extensionRevisions.createdAt,
  reviewedAt: extensionRevisions.reviewedAt,
  publishedAt: extensionRevisions.publishedAt,
  publicationMethod: extensionRevisions.publicationMethod,
  ownershipEpoch: extensionRevisions.ownershipEpoch
};

const { content: _content, ...SUMMARY_COLUMNS } = REVISION_COLUMNS;
type SummaryRow = Omit<RevisionRow, "content">;
function parseSummaryRow(row: SummaryRow): ExtensionRevisionSummary {
  return {
    id: row.id,
    extension_id: row.extensionId,
    extension_identifier: row.extensionIdentifier,
    developer_id: row.developerId,
    submitted_by: row.submittedBy,
    status: row.status as RevisionStatus,
    reviewer_id: row.reviewerId,
    review_note: row.reviewNote,
    created_at: row.createdAt,
    reviewed_at: row.reviewedAt,
    published_at: row.publishedAt,
    publication_method:
      row.publicationMethod as ExtensionRevision["publication_method"],
    name: row.name,
    version: row.version,
    description: row.description,
    content_bytes: row.contentBytes,
    content_available:
      !row.compactedAt &&
      row.contentBytes <= MAX_CONTENT_BYTES &&
      Boolean(row.contentReadable),
    content_hash: row.contentHash,
    compacted_at: row.compactedAt
  };
}

export class ExtensionRevisionsDatabase {
  constructor(
    private db: ExtensionsDb,
    private publicAssetBase: string | null = null
  ) {}

  // Publication eligibility is decided inside the insert, never from an
  // earlier read. The following projection update is in the same D1 batch.
  async write(input: {
    extensionId: string;
    callerId: string;
    content: ExtensionContent;
    expectedPublishedRevisionId: string | null;
  }): Promise<DatabaseResult<RevisionWriteOutcome>> {
    return this.writeRevision(input);
  }

  async writeAsPublisher(input: {
    extensionId: string;
    clientId: string;
    submittedBy: string;
    developerId: string;
    canPublish: boolean;
    content: ExtensionContent;
    expectedPublishedRevisionId: string | null;
  }): Promise<DatabaseResult<RevisionWriteOutcome>> {
    return this.writeRevision({
      ...input,
      callerId: input.submittedBy,
      publisher: input
    });
  }

  private async writeRevision(input: {
    extensionId: string;
    callerId: string;
    content: ExtensionContent;
    expectedPublishedRevisionId: string | null;
    publisher?: { clientId: string; developerId: string; canPublish: boolean };
    replacesRevisionId?: string;
  }): Promise<DatabaseResult<RevisionWriteOutcome>> {
    const id = crypto.randomUUID();
    const publisher = input.publisher;
    const canPublish = !publisher || publisher.canPublish;
    const publicationMethod = publisher ? "machine_publish" : "owner_update";
    const identityGuard = publisher
      ? sql`d.id = ${publisher.developerId}
          AND EXISTS (SELECT 1 FROM users o WHERE o.id = d.owner_user_id AND o.deleted_at IS NULL)
          AND EXISTS (
            SELECT 1 FROM m2m_publisher_clients m
            WHERE m.client_id = ${publisher.clientId} AND m.developer_id = d.id
              AND m.revoked_at IS NULL AND m.ownership_epoch = d.ownership_epoch
              AND (${!publisher.canPublish} OR m.can_publish = 1)
          )`
      : sql`d.owner_user_id = ${input.callerId}`;
    const replacing = input.replacesRevisionId !== undefined;
    // Check the pending budget before deletion as well: a no-op insert would
    // otherwise commit the deletion when an initial proposal changes submitter.
    const replaceClaim = replacing
      ? toD1Statement(this.db.$client, {
          sql: `DELETE FROM extension_revisions
            WHERE id = ? AND status = 'pending'
              AND EXISTS (
                SELECT 1 FROM extensions e
                JOIN developers d ON d.id = e.developer_id
                JOIN users u ON u.id = d.owner_user_id
                WHERE LOWER(e.identifier) = LOWER(?) AND e.id = extension_revisions.extension_id
                  AND d.id = extension_revisions.developer_id
                  AND d.ownership_epoch = extension_revisions.ownership_epoch
                  AND d.owner_user_id = ? AND u.deleted_at IS NULL
                  AND e.published_revision_id IS ?
                  AND (e.published_at IS NOT NULL OR (
                    SELECT COUNT(*) FROM extension_revisions r
                    WHERE r.submitted_by = ? AND r.status = 'pending'
                      AND r.id != extension_revisions.id
                  ) < ?)
              )`,
          params: [
            input.replacesRevisionId,
            input.extensionId,
            input.callerId,
            input.expectedPublishedRevisionId,
            input.callerId,
            MAX_PENDING_REVISIONS_PER_USER
          ]
        })
      : null;
    // Raw SQL is needed for INSERT ... SELECT and the transaction's changes()
    // gate. Keep every authorization predicate on the insert itself.
    const query = sql`INSERT INTO extension_revisions
      (id, extension_id, developer_id, submitted_by, status, content, ownership_epoch,
       publication_method, published_at)
      SELECT ${id}, e.id, d.id, ${input.callerId},
        CASE WHEN e.published_at IS NOT NULL AND ${canPublish} THEN 'published' ELSE 'pending' END,
        ${JSON.stringify(input.content)}, d.ownership_epoch,
        CASE WHEN e.published_at IS NOT NULL AND ${canPublish} THEN ${publicationMethod} ELSE NULL END,
        CASE WHEN e.published_at IS NOT NULL AND ${canPublish} THEN CURRENT_TIMESTAMP ELSE NULL END
      FROM extensions e JOIN developers d ON d.id = e.developer_id
      WHERE LOWER(e.identifier) = LOWER(${input.extensionId}) AND ${identityGuard}
        AND e.published_revision_id IS ${input.expectedPublishedRevisionId}
        ${replacing ? sql`AND changes() = 1` : sql``}
        AND EXISTS (SELECT 1 FROM users u WHERE u.id = ${input.callerId} AND u.deleted_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM extension_revisions r WHERE r.extension_id = e.id AND r.status = 'pending')
        AND ((e.published_at IS NOT NULL AND ${canPublish}) OR (
          SELECT COUNT(*) FROM extension_revisions WHERE submitted_by = ${input.callerId} AND status = 'pending'
        ) < ${MAX_PENDING_REVISIONS_PER_USER})
      RETURNING extension_id, (SELECT identifier FROM extensions WHERE id=extension_id) AS identifier, status`;
    try {
      const packageError = await validatePackageContent(
        this.db.$client,
        input.extensionId,
        publisher?.developerId,
        input.content,
        publisher ? undefined : input.callerId
      );
      if (packageError) return { data: null, error: packageError };
      const statement = new SQLiteSyncDialect().sqlToQuery(query);
      const results = await this.db.$client.batch([
        ...(replaceClaim ? [replaceClaim] : []),
        toD1Statement(this.db.$client, statement),
        publishRevisionStatement(
          this.db,
          input.content,
          id,
          this.publicAssetBase
        )
      ]);
      const inserted = results[replaceClaim ? 1 : 0];
      if (!inserted?.meta?.changes) {
        const error = publisher
          ? await this.publisherWriteBlockedError({
              ...publisher,
              extensionId: input.extensionId,
              submittedBy: input.callerId,
              expectedPublishedRevisionId: input.expectedPublishedRevisionId
            })
          : await this.ownerWriteBlockedError(input);
        return {
          data: null,
          error:
            replacing && error.code === "CONFLICT"
              ? {
                  code: "CONFLICT",
                  message:
                    "The pending submission changed, was reviewed, or the pending-revision limit was reached. Reload before editing again."
                }
              : error
        };
      }
      const row = inserted.results[0] as {
        extension_id: string;
        identifier: string;
        status: "pending" | "published";
      };
      return {
        data: {
          revisionId: id,
          extensionId: row.extension_id,
          extensionIdentifier: row.identifier,
          status: row.status
        },
        error: null
      };
    } catch (error) {
      return contentAdmissionError("writeRevision", error);
    }
  }

  // Reuse the publication policy after atomically claiming the exact pending
  // revision. A stale ID cannot publish, and failed admission restores the draft.
  async replacePending(input: {
    extensionId: string;
    revisionId: string;
    callerId: string;
    content: ExtensionContent;
    expectedPublishedRevisionId: string | null;
  }): Promise<DatabaseResult<RevisionWriteOutcome>> {
    const { revisionId, ...write } = input;
    return this.writeRevision({ ...write, replacesRevisionId: revisionId });
  }

  // Distinguishes the three ways the guard above can reject a write, so the
  // route can map them to 404/403/409 rather than one opaque conflict.
  private async ownerWriteBlockedError(input: {
    extensionId: string;
    callerId: string;
    expectedPublishedRevisionId: string | null;
  }): Promise<DatabaseError> {
    const inactive = await inactiveActorError(this.db, input.callerId);
    if (inactive) return inactive;

    const [existing] = await this.db
      .select({
        ownerUserId: developers.ownerUserId,
        publishedRevisionId: extensions.publishedRevisionId
      })
      .from(extensions)
      .innerJoin(developers, eq(extensions.developerId, developers.id))
      .where(
        sql`LOWER(${extensions.identifier}) = LOWER(${input.extensionId})`
      );

    if (!existing) {
      return {
        message: `Cannot find extension by id: ${input.extensionId}`,
        code: "NOT_FOUND"
      };
    }
    if (existing.ownerUserId !== input.callerId) {
      return {
        message: "You do not own this extension",
        code: "FORBIDDEN"
      };
    }

    if (existing.publishedRevisionId !== input.expectedPublishedRevisionId) {
      return {
        code: "PRECONDITION_FAILED",
        message:
          "Published content changed. Reload and rebuild the update before retrying."
      };
    }

    const [pending] = await this.db
      .select({ one: sql`1` })
      .from(extensionRevisions)
      .where(
        and(
          sql`${extensionRevisions.extensionId} = (SELECT id FROM extensions WHERE lower(identifier)=lower(${input.extensionId}))`,
          eq(extensionRevisions.status, "pending")
        )
      );
    if (pending) {
      return {
        message: "An edit to this extension is already awaiting review",
        code: "CONFLICT"
      };
    }

    return {
      message: "The pending-revision limit was reached",
      code: "CONFLICT"
    };
  }

  private async publisherWriteBlockedError(input: {
    extensionId: string;
    clientId: string;
    submittedBy: string;
    developerId: string;
    canPublish?: boolean;
    expectedPublishedRevisionId: string | null;
  }): Promise<DatabaseError> {
    const inactive = await inactiveActorError(this.db, input.submittedBy);
    if (inactive) return inactive;

    const [owner] = await this.db
      .select({ ownerUserId: developers.ownerUserId })
      .from(developers)
      .where(eq(developers.id, input.developerId));
    if (owner?.ownerUserId) {
      const inactive = await inactiveActorError(this.db, owner.ownerUserId);
      if (inactive) return inactive;
    }

    const [mapping] = await this.db
      .select({ one: sql`1` })
      .from(sql`m2m_publisher_clients`)
      .where(
        sql`client_id = ${input.clientId}
            AND revoked_at IS NULL
            AND developer_id = ${input.developerId}
            AND (${!input.canPublish} OR can_publish = 1)`
      );
    if (!mapping) {
      return {
        message: "Publisher client is not registered for this developer",
        code: "FORBIDDEN"
      };
    }

    const [stale] = await this.db
      .select({ one: sql`1` })
      .from(sql`m2m_publisher_clients m, developers d`)
      .where(
        sql`m.client_id = ${input.clientId}
            AND m.revoked_at IS NULL
            AND d.id = m.developer_id
            AND d.id = ${input.developerId}
            AND m.ownership_epoch != d.ownership_epoch`
      );
    if (stale) {
      return {
        message:
          "Publisher binding is stale after an ownership change; ask a moderator to re-register it",
        code: "FORBIDDEN"
      };
    }

    const [existing] = await this.db
      .select({
        developerId: extensions.developerId,
        publishedRevisionId: extensions.publishedRevisionId
      })
      .from(extensions)
      .where(
        sql`LOWER(${extensions.identifier}) = LOWER(${input.extensionId})`
      );

    if (!existing) {
      return {
        message: `Cannot find extension by id: ${input.extensionId}`,
        code: "NOT_FOUND"
      };
    }

    if (existing.developerId !== input.developerId) {
      return {
        message: "Publisher client does not own this extension",
        code: "FORBIDDEN"
      };
    }

    if (existing.publishedRevisionId !== input.expectedPublishedRevisionId) {
      return {
        code: "PRECONDITION_FAILED",
        message:
          "Published content changed. Reload and rebuild the update before retrying."
      };
    }

    const [pending] = await this.db
      .select({ one: sql`1` })
      .from(extensionRevisions)
      .where(
        and(
          sql`${extensionRevisions.extensionId} = (SELECT id FROM extensions WHERE lower(identifier)=lower(${input.extensionId}))`,
          eq(extensionRevisions.status, "pending")
        )
      );
    if (pending) {
      return {
        message: "An edit to this extension is already awaiting review",
        code: "CONFLICT"
      };
    }

    return {
      message: "The pending-revision limit was reached",
      code: "CONFLICT"
    };
  }

  // listScoped below pages through the same keyset in opposite directions:
  // newest-first for an owner reading an extension's history, oldest-first
  // for moderators working a queue front to back. Only the base predicate
  // and the direction differ, so the cursor handling, the tie-break on id,
  // the limit + 1 probe and the next-cursor tail live here once.
  private async page(
    context: string,
    baseCondition: SQL,
    direction: "asc" | "desc",
    limit: number,
    cursor?: string,
    readerId?: string,
    extensionId?: string
  ): Promise<DatabaseResult<RevisionPage>> {
    const decoded = cursor ? revisionCursor.decode(cursor) : null;
    if (cursor && !decoded) {
      return {
        data: null,
        error: { message: "Invalid pagination cursor", code: "INVALID_CURSOR" }
      };
    }

    const [beyond, order] =
      direction === "desc" ? [lt, desc] : ([gt, asc] as const);

    let rows: SummaryRow[];
    try {
      const conditions = [baseCondition];
      if (readerId)
        conditions.push(sql`EXISTS (
        SELECT 1 FROM users u WHERE u.id=${readerId} AND u.deleted_at IS NULL
          AND (u.is_moderator=1 OR (${extensionId ?? null} IS NOT NULL AND EXISTS (
            SELECT 1 FROM extensions e JOIN developers d ON d.id=e.developer_id
            WHERE lower(e.identifier)=lower(${extensionId ?? null}) AND d.owner_user_id=${readerId}
          )))
      )`);
      if (decoded) {
        const { createdAt, id: cursorId } = decoded;
        conditions.push(
          or(
            beyond(extensionRevisions.createdAt, createdAt),
            and(
              eq(extensionRevisions.createdAt, createdAt),
              beyond(extensionRevisions.id, cursorId)
            )
          )!
        );
      }
      rows = await this.db
        .select(SUMMARY_COLUMNS)
        .from(extensionRevisions)
        .where(and(...conditions))
        .orderBy(
          order(extensionRevisions.createdAt),
          order(extensionRevisions.id)
        )
        .limit(limit + 1);
    } catch (error) {
      return databaseError(context, error);
    }

    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map(parseSummaryRow);
    const last = items.at(-1);
    return {
      data: {
        items,
        hasMore,
        nextCursor:
          hasMore && last
            ? revisionCursor.encode({ createdAt: last.created_at, id: last.id })
            : null
      },
      error: null
    };
  }

  // Unified reader for the merged GET /revisions. extensionId set:
  // per-extension history (caller already authorised as owner-or-moderator),
  // default newest first. Unset: global queue (moderator only), default oldest
  // first. An explicit sort overrides either default; status optionally
  // narrows both modes.
  async listScoped(filters: {
    extensionId?: string;
    readerId?: string;
    status?: RevisionStatus;
    sort?: "newest" | "oldest";
    limit?: number;
    cursor?: string;
  }): Promise<DatabaseResult<RevisionPage>> {
    const limit = filters.limit ?? 50;
    const direction =
      filters.sort === "newest"
        ? "desc"
        : filters.sort === "oldest"
          ? "asc"
          : filters.extensionId
            ? "desc"
            : "asc";
    const conditions: SQL[] = [];
    if (filters.extensionId) {
      conditions.push(
        sql`${extensionRevisions.extensionId} = (SELECT id FROM extensions WHERE lower(identifier)=lower(${filters.extensionId}))`
      );
    }
    if (filters.status) {
      conditions.push(eq(extensionRevisions.status, filters.status));
    }
    const base: SQL =
      conditions.length > 1
        ? and(...conditions)!
        : (conditions[0] ?? sql`1 = 1`);
    return this.page(
      "listScoped",
      base,
      direction,
      limit,
      filters.cursor,
      filters.readerId,
      filters.extensionId
    );
  }

  // Queue totals for the admin tabs: one GROUP BY rather than a COUNT per
  // status, so the revision queue's three badges cost a single query.
  // Unknown statuses are ignored rather than surfaced — the status column
  // is constrained at write time, so anything else would be corruption, not
  // a fourth queue.
  async countByStatus(): Promise<
    DatabaseResult<{ pending: number; published: number; rejected: number }>
  > {
    let rows: Array<{ status: string; total: number }>;
    try {
      rows = await this.db
        .select({
          status: extensionRevisions.status,
          total: sql<number>`COUNT(*)`
        })
        .from(extensionRevisions)
        .groupBy(extensionRevisions.status);
    } catch (error) {
      return databaseError("countByStatus", error);
    }
    const totals = { pending: 0, published: 0, rejected: 0 };
    for (const row of rows) {
      if (
        row.status === "pending" ||
        row.status === "published" ||
        row.status === "rejected"
      ) {
        totals[row.status] = row.total;
      }
    }
    return { data: totals, error: null };
  }

  async getById(
    extensionId: string,
    id: string,
    readerId?: string
  ): Promise<DatabaseResult<StoredRevision>> {
    let row: RevisionRow | undefined;
    try {
      [row] = await this.db
        .select(REVISION_COLUMNS)
        .from(extensionRevisions)
        .where(
          and(
            eq(extensionRevisions.id, id),
            sql`${extensionRevisions.extensionId} = (SELECT id FROM extensions WHERE lower(identifier)=lower(${extensionId}))`,
            readerId
              ? sql`EXISTS (
              SELECT 1 FROM users u WHERE u.id=${readerId} AND u.deleted_at IS NULL
                AND (u.is_moderator=1 OR EXISTS (
                  SELECT 1 FROM extensions e JOIN developers d ON d.id=e.developer_id
                  WHERE e.id=extension_revisions.extension_id AND d.owner_user_id=${readerId}
                ))
            )`
              : undefined
          )
        );
    } catch (error) {
      return databaseError("getById", error);
    }

    if (!row) return revisionNotFound(id);
    if (!row.compactedAt && !row.contentReadable) return oversizedContent();
    if (row.contentBytes > MAX_CONTENT_BYTES)
      return {
        data: null,
        error: {
          code: "CONTENT_UNAVAILABLE",
          message:
            "Legacy revision exceeds the content limit; resubmit or export it administratively"
        }
      };
    try {
      return { data: parseRevisionRow(row), error: null };
    } catch (error) {
      if (error instanceof LegacyContentError) return oversizedContent();
      return databaseError("getById", error);
    }
  }

  // Notes what happened to an id-scoped write that didn't affect any rows:
  // either it never existed, or someone else already moved it off 'pending'.
  private async explainNoOpTransition(
    extensionId: string,
    id: string,
    reviewerId: string
  ): Promise<DatabaseResult<never>> {
    const actorError = await moderatorActorError(this.db, reviewerId);
    if (actorError) return { data: null, error: actorError };

    const existing = await this.getById(extensionId, id);
    if (existing.error || !existing.data) {
      return {
        data: null,
        error: existing.error ?? revisionNotFound(id).error
      };
    }
    return {
      data: null,
      error: { message: "Revision is not pending", code: "CONFLICT" }
    };
  }

  // The `AND status = 'pending'` guard makes this a single atomic
  // check-and-set: if two moderators race, only one's update affects a row.
  async reject(
    extensionId: string,
    id: string,
    reviewerId: string,
    reviewNote: string
  ): Promise<DatabaseResult<{ id: string; status: "rejected" }>> {
    let result;
    try {
      result = await this.db
        .update(extensionRevisions)
        .set({
          status: "rejected",
          reviewerId,
          reviewNote,
          reviewedAt: sql`CURRENT_TIMESTAMP`
        })
        .where(
          and(
            eq(extensionRevisions.id, id),
            sql`${extensionRevisions.extensionId} = (SELECT id FROM extensions WHERE lower(identifier)=lower(${extensionId}))`,
            eq(extensionRevisions.status, "pending"),
            sql`EXISTS (
              SELECT 1 FROM ${users}
              WHERE ${users.id} = ${reviewerId} AND ${users.deletedAt} IS NULL
                AND ${users.isModerator} = 1
            )`
          )
        );
    } catch (error) {
      return databaseError("reject", error);
    }

    if (!result.meta?.changes) {
      return this.explainNoOpTransition(extensionId, id, reviewerId);
    }

    return { data: { id, status: "rejected" }, error: null };
  }

  // Approving publishes the revision's content into the extension row. Unlike
  // the pre-0021 flow this touches nothing else: the developer profile is not
  // rewritten, and the extension's id and author are not up for review because
  // a revision cannot propose them.
  //
  // approveAsPublisher shares the pre-checks and the publish statement; the
  // two differ only in who may flip the claim (an active moderator vs. an
  // active can_publish publisher mapping) and in the epoch claim: a publisher
  // submits under its synthetic user, so ownership is asserted by epoch match
  // rather than by owner_user_id = submitted_by.
  private async prepareApproval(
    extensionId: string,
    id: string
  ): Promise<
    | { ok: false; error: DatabaseError }
    | {
        ok: true;
        revision: StoredRevision & { extension_id: string };
        content: ExtensionContent;
      }
  > {
    const existing = await this.getById(extensionId, id);
    if (existing.error || !existing.data) {
      return {
        ok: false,
        error: existing.error ?? revisionNotFound(id).error
      };
    }
    const revision = existing.data as StoredRevision & {
      extension_id: string;
    };

    if (revision.status !== "pending") {
      return {
        ok: false,
        error: { message: "Revision is not pending", code: "CONFLICT" }
      };
    }

    // The stored content is deliberately validated again here rather than
    // trusted from submission time. A revision can predate the current content
    // rules - migration 0021 carries legacy submissions through verbatim - and
    // publishing is the one boundary where the public extension listing's stricter
    // contract has to hold. This is the same reason the pre-0021 code
    // re-checked reserved ids at approval.
    const parsed = ExtensionContentSchema.safeParse(revision.content);
    if (!parsed.success) {
      return {
        ok: false,
        error: {
          message:
            "This revision predates the current content requirements and cannot be published as-is; ask the developer to resubmit it",
          code: "CONFLICT"
        }
      };
    }
    try {
      const packageError = await validatePackageContent(
        this.db.$client,
        revision.extension_identifier,
        revision.developer_id,
        parsed.data
      );
      if (packageError) return { ok: false, error: packageError };
    } catch (error) {
      return {
        ok: false,
        error: databaseError("preparePackageApproval", error).error!
      };
    }
    return { ok: true, revision, content: parsed.data };
  }

  // The claim statement's epoch predicate is ownership-change protection,
  // not an owner check: transfers bump the epoch, so a stale proposal fails
  // it whatever `submitted_by` says. That matters because publisher clients
  // submit under their synthetic m2m:<client_id> user, which never equals
  // owner_user_id - matching on owner would make their submissions
  // unapprovable by anyone.

  async approve(
    extensionId: string,
    id: string,
    reviewerId: string,
    reviewNote?: string
  ): Promise<DatabaseResult<{ id: string; status: "published" }>> {
    const prepared = await this.prepareApproval(extensionId, id);
    if (!prepared.ok) {
      return { data: null, error: prepared.error };
    }
    const { revision, content } = prepared;

    let results;
    try {
      const claimStmt = toD1Statement(this.db.$client, {
        sql: `UPDATE extension_revisions
              SET status = 'published', reviewer_id = ?, review_note = ?, reviewed_at = CURRENT_TIMESTAMP,
                  publication_method = 'moderator_review', published_at = CURRENT_TIMESTAMP
              WHERE id = ? AND extension_id = ? AND status = 'pending'
                AND EXISTS (
                  SELECT 1 FROM extensions e
                  JOIN developers d ON d.id = e.developer_id
                  WHERE e.id = extension_revisions.extension_id
                    AND d.id = extension_revisions.developer_id
                    AND d.ownership_epoch = extension_revisions.ownership_epoch
                )
                AND EXISTS (
                  SELECT 1 FROM users u
                  WHERE u.id = ? AND u.deleted_at IS NULL AND u.is_moderator = 1
                )`,
        params: [
          reviewerId,
          reviewNote ?? null,
          id,
          revision.extension_id,
          reviewerId
        ]
      });

      const publishStmt = publishRevisionStatement(
        this.db,
        content,
        id,
        this.publicAssetBase
      );

      results = await this.db.$client.batch([claimStmt, publishStmt]);
    } catch (error) {
      return databaseError("approve", error);
    }

    if (!results[0]?.meta?.changes) {
      const actorError = await moderatorActorError(this.db, reviewerId);
      return {
        data: null,
        error: actorError ?? {
          message:
            "Revision is not pending, or ownership changed since it was proposed",
          code: "CONFLICT"
        }
      };
    }

    return { data: { id, status: "published" }, error: null };
  }
}

function revisionNotFound(id: string): DatabaseResult<never> {
  return {
    data: null,
    error: { message: `Cannot find revision by id: ${id}`, code: "NOT_FOUND" }
  };
}
