import { v7 as uuidv7 } from "uuid";
import { validatePackageContent } from "./packages";
import { MAX_CONTENT_BYTES } from "../resource-limits";
import { and, asc, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { DatabaseError, DatabaseResult } from "../../../../lib/interfaces";
import { ExtensionsDb } from "../../../../lib/db";
import { sortReleasesDescending } from "../../../../lib/releases";
import { parseJSON } from "../../../../lib/json";
import { extensions, extensionRevisions, developers, users } from "./schema";
import {
  databaseError,
  contentAdmissionError,
  inactiveActorError,
  moderatorActorError
} from "./errors";
import { toD1Statement } from "./batch";
import { publishRevisionStatement } from "./publication";
import { developerIsApproved } from "./developer-approval";
import { createCursorCodec } from "./cursor";
import {
  Extension,
  ExtensionContent,
  ExtensionContentSchema,
  ExtensionListItem,
  License,
  OwnedExtension,
  OwnedExtensionListItem,
  StoredExtensionContent,
  Release,
  Repository
} from "../schemas/extensions";
import { Manifest, ManifestRequirementsSchema } from "../schemas/manifest";
import { PublicDeveloper } from "../schemas/developers";

export const MAX_PENDING_REVISIONS_PER_USER = 10;

// Joined with an inner join everywhere below: developer_id is NOT NULL with a
// foreign key D1 enforces, and migration 0021 fails the deploy rather than
// carry a dangling one through its rebuild.
const DEVELOPER_COLUMNS = {
  developerId: developers.id,
  developerIdentifier: developers.identifier,
  developerType: developers.type,
  developerName: developers.name,
  developerUrl: developers.url,
  developerAvatarUrl: developers.avatarUrl,
  developerApprovedAt: developers.approvedAt,
  developerApprovedRevision: developers.approvedRevision,
  developerContentRevision: developers.contentRevision,
  developerOwnerUserId: developers.ownerUserId
};

const publishedBytes = extensions.publishedBytes;
// Cards project small fields independently of the full body's size. In
// particular an oversized legacy README must not turn a published row into
// an apparent draft. JSON fields are projected rather than discarded.
const CONTENT_COLUMNS = {
  type: sql<string | null>`substr(${extensions.type}, 1, 100)`,
  name: sql<string | null>`substr(${extensions.name}, 1, 120)`,
  description: sql<string | null>`substr(${extensions.description}, 1, 4000)`,
  releases: extensions.releases,
  website: sql<
    string | null
  >`CASE WHEN length(${extensions.website}) <= 2048 THEN ${extensions.website} ELSE NULL END`,
  license: sql<
    string | null
  >`json_quote(substr(json_extract(${extensions.license}, '$'), 1, 1000))`,
  manifest: sql<
    string | null
  >`CASE WHEN length(CAST(${extensions.manifest} AS BLOB)) <= ${MAX_CONTENT_BYTES} AND json_valid(${extensions.manifest}) THEN
    json_object('manifest_version', 1, 'author', json_patch(
      json_object('name', substr(json_extract(${extensions.manifest}, '$.author.name'), 1, 200)),
      CASE WHEN json_type(${extensions.manifest}, '$.author.url') = 'text' AND length(json_extract(${extensions.manifest}, '$.author.url')) <= 2048
        THEN json_object('url', json_extract(${extensions.manifest}, '$.author.url')) ELSE '{}' END))
    ELSE NULL END`,
  iconUrl: sql<
    string | null
  >`CASE WHEN length(${extensions.iconUrl}) <= 2048 THEN ${extensions.iconUrl} ELSE NULL END`,
  readme: extensions.readme,
  source: sql<
    string | null
  >`CASE WHEN length(CAST(${extensions.source} AS BLOB)) <= ${MAX_CONTENT_BYTES} AND json_valid(${extensions.source}) THEN
    json_object('type', CASE WHEN json_extract(${extensions.source}, '$.type') IN ('github', 'gitlab', 'custom')
      THEN json_extract(${extensions.source}, '$.type') ELSE 'custom' END,
      'repo', substr(json_extract(${extensions.source}, '$.repo'), 1, 500))
    ELSE '{"type":"custom","repo":"Unavailable"}' END`,
  version: sql<string | null>`substr(${extensions.version}, 1, 100)`,
  downloadUrl: sql<
    string | null
  >`CASE WHEN length(${extensions.downloadUrl}) <= 2048 THEN ${extensions.downloadUrl} ELSE NULL END`
};

// Detail preserves stored fields; the overall size guard prevents oversized reads.
const DETAIL_CONTENT_COLUMNS = {
  manifest: sql<
    string | null
  >`CASE WHEN ${publishedBytes} <= ${MAX_CONTENT_BYTES} THEN ${extensions.manifest} ELSE NULL END`,
  type: sql<
    string | null
  >`CASE WHEN ${publishedBytes} <= ${MAX_CONTENT_BYTES} THEN ${extensions.type} ELSE NULL END`,
  name: sql<
    string | null
  >`CASE WHEN ${publishedBytes} <= ${MAX_CONTENT_BYTES} THEN ${extensions.name} ELSE NULL END`,
  description: sql<
    string | null
  >`CASE WHEN ${publishedBytes} <= ${MAX_CONTENT_BYTES} THEN ${extensions.description} ELSE NULL END`,
  releases: sql<
    string | null
  >`CASE WHEN ${publishedBytes} <= ${MAX_CONTENT_BYTES} THEN ${extensions.releases} ELSE NULL END`,
  website: sql<
    string | null
  >`CASE WHEN ${publishedBytes} <= ${MAX_CONTENT_BYTES} THEN ${extensions.website} ELSE NULL END`,
  license: sql<
    string | null
  >`CASE WHEN ${publishedBytes} <= ${MAX_CONTENT_BYTES} THEN ${extensions.license} ELSE NULL END`,
  iconUrl: sql<
    string | null
  >`CASE WHEN ${publishedBytes} <= ${MAX_CONTENT_BYTES} THEN ${extensions.iconUrl} ELSE NULL END`,
  readme: sql<
    string | null
  >`CASE WHEN ${publishedBytes} <= ${MAX_CONTENT_BYTES} THEN ${extensions.readme} ELSE NULL END`,
  source: sql<
    string | null
  >`CASE WHEN ${publishedBytes} <= ${MAX_CONTENT_BYTES} THEN ${extensions.source} ELSE NULL END`,
  version: sql<
    string | null
  >`CASE WHEN ${publishedBytes} <= ${MAX_CONTENT_BYTES} THEN ${extensions.version} ELSE NULL END`,
  downloadUrl: sql<
    string | null
  >`CASE WHEN ${publishedBytes} <= ${MAX_CONTENT_BYTES} THEN ${extensions.downloadUrl} ELSE NULL END`
};

const {
  readme: _readme,
  releases: _releases,
  ...CARD_CONTENT_COLUMNS
} = CONTENT_COLUMNS;

const EXTENSION_COLUMNS = {
  id: extensions.id,
  identifier: extensions.identifier,
  ...DETAIL_CONTENT_COLUMNS,
  publishedBytes,
  ...DEVELOPER_COLUMNS
};

const EXTENSION_LIST_COLUMNS = {
  id: extensions.id,
  identifier: extensions.identifier,
  ...CARD_CONTENT_COLUMNS,
  // The published manifest already matches the version the card displays.
  fossbillingRequirement: sql<string | null>`CASE
    WHEN length(CAST(${extensions.manifest} AS BLOB)) <= ${MAX_CONTENT_BYTES}
      AND json_valid(${extensions.manifest})
    THEN CASE
      WHEN json_type(${extensions.manifest}, '$.requires.fossbilling') = 'text'
        AND length(json_extract(${extensions.manifest}, '$.requires.fossbilling')) <= 1000
      THEN json_extract(${extensions.manifest}, '$.requires.fossbilling')
    END END`,
  publishedBytes,
  ...DEVELOPER_COLUMNS
};

// The owner view joins extension_revisions twice: once for the unreviewed
// edit (at most one - idx_extension_revisions_pending), once for the most
// recent decision. "Most recently reviewed" is not expressible as a join
// predicate, so that side matches on a correlated subquery instead.
//
// The tie-break is rowid, not id. reviewed_at comes from CURRENT_TIMESTAMP and
// is only second-granular, so two reviews can share one, and id is a random
// UUID that would then pick a winner at random. rowid is assigned in insert
// order, and revisions on one extension are strictly serialised - only one may
// be pending at a time - so insert order is review order.
const PENDING = alias(extensionRevisions, "pending");
const REVIEWED = alias(extensionRevisions, "reviewed");

const PENDING_JOIN = and(
  eq(PENDING.extensionId, extensions.id),
  eq(PENDING.status, "pending")
)!;

const REVIEWED_JOIN = eq(
  REVIEWED.id,
  sql`(
    SELECT r.id FROM ${extensionRevisions} r
    WHERE r.extension_id = ${extensions.id}
      AND r.reviewed_at IS NOT NULL
    ORDER BY r.reviewed_at DESC, r.rowid DESC
    LIMIT 1
  )`
);

const REVIEW_COLUMNS = {
  pendingId: PENDING.id,
  pendingCreatedAt: PENDING.createdAt,
  reviewedId: REVIEWED.id,
  reviewedStatus: sql<
    "approved" | "rejected"
  >`CASE WHEN ${REVIEWED.status} = 'published' THEN 'approved' ELSE 'rejected' END`,
  reviewedNote: sql<string | null>`substr(${REVIEWED.reviewNote}, 1, 2000)`,
  reviewedAt: REVIEWED.reviewedAt
};

// Return the pending title without transferring the full revision content.
const OWNED_LIST_COLUMNS = {
  id: extensions.id,
  identifier: extensions.identifier,
  publishedAt: extensions.publishedAt,
  publishedRevisionId: extensions.publishedRevisionId,
  delistedAt: extensions.delistedAt,
  delistReason: sql<string | null>`substr(${extensions.delistReason}, 1, 2000)`,
  createdAt: extensions.createdAt,
  updatedAt: extensions.updatedAt,
  ...CARD_CONTENT_COLUMNS,
  ...DEVELOPER_COLUMNS,
  ...REVIEW_COLUMNS,
  pendingName: sql<string | null>`CASE
    WHEN length(CAST(${PENDING.content} AS BLOB)) <= ${MAX_CONTENT_BYTES}
      AND json_valid(${PENDING.content})
    THEN CASE WHEN json_type(${PENDING.content}, '$.name') = 'text'
      THEN substr(json_extract(${PENDING.content}, '$.name'), 1, 120)
    END END`
};

const OWNED_COLUMNS = {
  ...OWNED_LIST_COLUMNS,
  ...DETAIL_CONTENT_COLUMNS,
  pendingContent: sql<
    string | null
  >`CASE WHEN length(CAST(${PENDING.content} AS BLOB)) <= ${MAX_CONTENT_BYTES} THEN ${PENDING.content} ELSE NULL END`,
  pendingBytes: sql<number>`COALESCE(length(CAST(${PENDING.content} AS BLOB)),0)`,
  publishedBytes
};

// Repeated rather than factored out: drizzle's builder types are keyed on the
// selection, so a generic wrapper over it loses the join methods.
const ownedListQuery = (db: ExtensionsDb) =>
  db
    .select(OWNED_LIST_COLUMNS)
    .from(extensions)
    .innerJoin(developers, eq(extensions.developerId, developers.id))
    .leftJoin(PENDING, PENDING_JOIN)
    .leftJoin(REVIEWED, REVIEWED_JOIN);

const ownedQuery = (db: ExtensionsDb) =>
  db
    .select(OWNED_COLUMNS)
    .from(extensions)
    .innerJoin(developers, eq(extensions.developerId, developers.id))
    .leftJoin(PENDING, PENDING_JOIN)
    .leftJoin(REVIEWED, REVIEWED_JOIN);

// Taken from the queries rather than restated, so a column added to either
// select map cannot drift from what the parsers below expect.
type OwnedListRow = Awaited<ReturnType<typeof ownedListQuery>>[number];
type OwnedRow = Awaited<ReturnType<typeof ownedQuery>>[number];

interface DeveloperRow {
  developerId: string;
  developerIdentifier: string;
  developerType: string;
  developerName: string;
  developerUrl: string | null;
  developerAvatarUrl: string | null;
  developerApprovedAt: string | null;
  developerApprovedRevision: number | null;
  developerContentRevision: number;
  developerOwnerUserId: string | null;
}

// The content columns are nullable in the table (an extension exists before
// it is published) but every query that produces this row filters on
// published_at IS NOT NULL, and extensions_published_content_check makes that
// filter sufficient: a published row cannot be missing any of them. That
// constraint is what makes the non-null types here sound.
interface PublishedRow extends DeveloperRow {
  manifest: string | null;
  id: string;
  identifier: string;
  type: string;
  name: string;
  description: string;
  releases: string;
  website: string;
  license: string;
  iconUrl: string | null;
  readme: string;
  source: string;
  version: string;
  downloadUrl: string;
  publishedBytes: number;
}

type PublishedListRow = Omit<
  PublishedRow,
  "readme" | "releases" | "website" | "downloadUrl"
> & {
  website: string | null;
  downloadUrl: string | null;
  fossbillingRequirement: string | null;
};

export interface ExtensionListFilters {
  type?: string;
  developerIdentifier?: string;
  limit?: number;
  cursor?: string;
}

export interface ExtensionListPage {
  items: ExtensionListItem[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface OwnedExtensionListPage {
  items: OwnedExtensionListItem[];
  nextCursor: string | null;
  hasMore: boolean;
}

type ExtensionCursor = {
  identifier: string;
  id: string;
};

// Public identifiers order the directory; the UUID breaks ties.
const extensionCursor = createCursorCodec<ExtensionCursor>(
  (parsed): parsed is ExtensionCursor =>
    typeof parsed.id === "string" &&
    typeof parsed.identifier === "string" &&
    parsed.identifier === parsed.identifier.toLowerCase()
);

export interface CreateExtensionInput {
  identifier: string;
  developerId: string;
  ownershipEpoch: number;
  submittedBy: string;
  content: ExtensionContent;
}

// Publisher variant of CreateExtensionInput: the ownership epoch is read
// from the developers row inside the insert rather than carried in (the
// route's mapping lookup is only advisory; the insert re-derives it), and
// submittedBy is the client's synthetic users row.
export interface CreateExtensionAsPublisherInput {
  identifier: string;
  clientId: string;
  developerId: string;
  submittedBy: string;
  content: ExtensionContent;
}

export class ExtensionsDatabase {
  constructor(
    private db: ExtensionsDb,
    private publicAssetBase: string | null = null
  ) {}

  async list(
    filters: ExtensionListFilters = {}
  ): Promise<DatabaseResult<ExtensionListPage>> {
    const limit = filters.limit ?? 50;
    const conditions = [
      isNotNull(extensions.publishedAt),
      sql`${extensions.publishedBytes} <= ${MAX_CONTENT_BYTES}`,
      isNull(extensions.delistedAt)
    ];
    if (filters.type) conditions.push(eq(extensions.type, filters.type));
    if (filters.developerIdentifier)
      conditions.push(
        sql`lower(${developers.identifier}) = lower(${filters.developerIdentifier})`
      );

    if (filters.cursor) {
      const cursor = extensionCursor.decode(filters.cursor);
      if (!cursor) return invalidCursor();
      conditions.push(keysetAfter(cursor));
    }

    let rows: PublishedListRow[];
    try {
      rows = (await this.db
        .select(EXTENSION_LIST_COLUMNS)
        .from(extensions)
        .innerJoin(developers, eq(extensions.developerId, developers.id))
        .where(and(...conditions))
        .orderBy(asc(sql`LOWER(${extensions.identifier})`), asc(extensions.id))
        .limit(limit + 1)) as PublishedListRow[];
    } catch (error) {
      return databaseError("list", error);
    }

    const { pageRows, hasMore, nextCursor } = keysetPage(rows, limit);
    return {
      data: {
        items: pageRows.map((row) => parseListRow(row)),
        hasMore,
        nextCursor
      },
      error: null
    };
  }

  async getByIdentifier(id: string): Promise<DatabaseResult<Extension>> {
    let rows: PublishedRow[];
    try {
      rows = (await this.db
        .select(EXTENSION_COLUMNS)
        .from(extensions)
        .innerJoin(developers, eq(extensions.developerId, developers.id))
        .where(
          and(
            sql`LOWER(${extensions.identifier}) = LOWER(${id})`,
            isNotNull(extensions.publishedAt),
            isNull(extensions.delistedAt)
          )
        )) as PublishedRow[];
    } catch (error) {
      return databaseError("getById", error);
    }

    const row = rows[0];
    if (!row) return notFound(id);
    if (row.publishedBytes > MAX_CONTENT_BYTES) return oversizedContent();
    try {
      return { data: parseRow(row), error: null };
    } catch (error) {
      if (error instanceof LegacyContentError) return oversizedContent();
      return databaseError("getById", error);
    }
  }

  async listOwned(filters: {
    developerId: string;
    type?: string;
    limit?: number;
    cursor?: string;
  }): Promise<DatabaseResult<OwnedExtensionListPage>> {
    const limit = filters.limit ?? 50;
    const conditions = [eq(extensions.developerId, filters.developerId)];
    // extensions.type is NULL until a first approval, so filtering the column
    // alone would hide every draft and every rejected extension from their own
    // owner. Fall back to the type the unreviewed edit proposes, then to the
    // last reviewed one, which between them cover both unpublished states.
    if (filters.type) {
      conditions.push(
        sql`COALESCE(
          ${extensions.type},
          json_extract(${PENDING.content}, '$.type'),
          json_extract(${REVIEWED.content}, '$.type')
        ) = ${filters.type}`
      );
    }
    if (filters.cursor) {
      const cursor = extensionCursor.decode(filters.cursor);
      if (!cursor) return invalidCursor();
      conditions.push(keysetAfter(cursor));
    }

    let rows: OwnedListRow[];
    try {
      rows = await ownedListQuery(this.db)
        .where(and(...conditions))
        .orderBy(asc(sql`LOWER(${extensions.identifier})`), asc(extensions.id))
        .limit(limit + 1);
    } catch (error) {
      return databaseError("listOwned", error);
    }

    const { pageRows, hasMore, nextCursor } = keysetPage(rows, limit);
    return {
      data: {
        items: pageRows.map(parseOwnedListRow),
        hasMore,
        nextCursor
      },
      error: null
    };
  }

  // The moderator equivalent of listOwned(): every extension regardless of
  // who owns it, filterable by the same published/delisted/unpublished states
  // rather than scoped to one developerId. Shares ownedListQuery and its
  // parser so a moderator's list can never disagree with an owner's about
  // what one row means.
  async listForModeration(
    filters: {
      status?: "published" | "delisted" | "unpublished";
      type?: string;
      q?: string;
      limit?: number;
      cursor?: string;
    } = {}
  ): Promise<DatabaseResult<OwnedExtensionListPage>> {
    const limit = filters.limit ?? 50;
    const conditions = [];
    if (filters.status === "published") {
      conditions.push(
        isNotNull(extensions.publishedAt),
        isNull(extensions.delistedAt)
      );
    } else if (filters.status === "delisted") {
      conditions.push(isNotNull(extensions.delistedAt));
    } else if (filters.status === "unpublished") {
      conditions.push(isNull(extensions.publishedAt));
    }
    if (filters.q) {
      // LOWER() on both sides rather than lowercasing the term in JS first:
      // JS's toLowerCase() is Unicode-aware, but SQLite's LOWER() only folds
      // ASCII, so pre-folding just the term could desync from what LOWER(id)
      // produces for a non-ASCII id.
      const pattern = `%${escapeLikePattern(filters.q)}%`;
      conditions.push(
        sql`LOWER(${extensions.identifier}) LIKE LOWER(${pattern}) ESCAPE '\\'`
      );
    }
    if (filters.type) {
      conditions.push(
        sql`COALESCE(
          ${extensions.type},
          json_extract(${PENDING.content}, '$.type'),
          json_extract(${REVIEWED.content}, '$.type')
        ) = ${filters.type}`
      );
    }
    if (filters.cursor) {
      const cursor = extensionCursor.decode(filters.cursor);
      if (!cursor) return invalidCursor();
      conditions.push(keysetAfter(cursor));
    }

    let rows: OwnedListRow[];
    try {
      const query = ownedListQuery(this.db);
      rows = await (conditions.length ? query.where(and(...conditions)) : query)
        .orderBy(asc(sql`LOWER(${extensions.identifier})`), asc(extensions.id))
        .limit(limit + 1);
    } catch (error) {
      return databaseError("listForModeration", error);
    }

    const { pageRows, hasMore, nextCursor } = keysetPage(rows, limit);
    return {
      data: {
        items: pageRows.map(parseOwnedListRow),
        hasMore,
        nextCursor
      },
      error: null
    };
  }

  // Extension directory totals for the admin tabs, using the same published /
  // delisted / unpublished predicates as listForModeration so the badges
  // can never disagree with what each tab lists. One conditional-SUM
  // query rather than four COUNTs.
  async countForModeration(): Promise<
    DatabaseResult<{
      all: number;
      published: number;
      delisted: number;
      unpublished: number;
    }>
  > {
    let rows: Array<{
      all: number;
      published: number;
      delisted: number;
      unpublished: number;
    }>;
    try {
      rows = await this.db
        .select({
          all: sql<number>`COUNT(*)`,
          published: sql<number>`COALESCE(SUM(CASE WHEN ${extensions.publishedAt} IS NOT NULL AND ${extensions.delistedAt} IS NULL THEN 1 ELSE 0 END), 0)`,
          delisted: sql<number>`COALESCE(SUM(CASE WHEN ${extensions.delistedAt} IS NOT NULL THEN 1 ELSE 0 END), 0)`,
          unpublished: sql<number>`COALESCE(SUM(CASE WHEN ${extensions.publishedAt} IS NULL THEN 1 ELSE 0 END), 0)`
        })
        .from(extensions);
    } catch (error) {
      return databaseError("countForModeration", error);
    }
    return {
      data: rows[0] ?? { all: 0, published: 0, delisted: 0, unpublished: 0 },
      error: null
    };
  }

  // Check ownership for detail and revision reads without loading the full
  // owner view, including its revision joins and pending content.
  async getOwnership(
    id: string
  ): Promise<DatabaseResult<{ ownerUserId: string | null }>> {
    try {
      const rows = await this.db
        .select({
          ownerUserId: developers.ownerUserId
        })
        .from(extensions)
        .innerJoin(developers, eq(extensions.developerId, developers.id))
        .where(sql`LOWER(${extensions.identifier}) = LOWER(${id})`);

      const row = rows[0];
      if (!row) return notFound(id);
      return {
        data: row,
        error: null
      };
    } catch (error) {
      return databaseError("getOwnership", error);
    }
  }

  // Returns the owner view plus the two ids a route needs to authorise the
  // caller, so a detail read is one query rather than a fetch-then-check.
  async getOwned(
    id: string,
    publisherClientId?: string
  ): Promise<
    DatabaseResult<{ extension: OwnedExtension; ownerUserId: string | null }>
  > {
    let rows: OwnedRow[];
    try {
      rows = await ownedQuery(this.db).where(
        and(
          sql`LOWER(${extensions.identifier}) = LOWER(${id})`,
          publisherClientId === undefined
            ? undefined
            : sql`EXISTS (
          SELECT 1 FROM m2m_publisher_clients m
          JOIN users owner ON owner.id = ${developers.ownerUserId}
          JOIN users actor ON actor.id = 'm2m:' || m.client_id
          WHERE m.client_id = ${publisherClientId} AND m.revoked_at IS NULL
            AND m.developer_id = ${developers.id}
            AND m.ownership_epoch = ${developers.ownershipEpoch}
            AND owner.deleted_at IS NULL AND actor.deleted_at IS NULL
        )`
        )
      );
    } catch (error) {
      return databaseError("getOwned", error);
    }

    const row = rows[0];
    if (!row) return notFound(id);
    if (
      row.publishedBytes > MAX_CONTENT_BYTES ||
      row.pendingBytes > MAX_CONTENT_BYTES
    )
      return oversizedContent();
    try {
      return {
        data: {
          extension: parseOwnedRow(row),
          ownerUserId: row.developerOwnerUserId
        },
        error: null
      };
    } catch (error) {
      if (error instanceof LegacyContentError) return oversizedContent();
      return databaseError("getOwned", error);
    }
  }

  // Creates the first pending revision, reusing a package draft when present.
  // The batch gates the revision insert on changes() = 1, so a conflicting
  // identifier or failed ownership guard cannot create a revision. A package
  // draft is reused only when it has never been submitted.
  async create(
    input: CreateExtensionInput
  ): Promise<
    DatabaseResult<{ id: string; identifier: string; revisionId: string }>
  > {
    const revisionId = crypto.randomUUID();
    const extensionId = uuidv7();

    let results;
    try {
      const packageError = await validatePackageContent(
        this.db.$client,
        input.identifier,
        input.developerId,
        input.content
      );
      if (packageError) return { data: null, error: packageError };
      const extensionStmt = toD1Statement(this.db.$client, {
        sql: `INSERT INTO extensions (id, identifier, developer_id, created_by, created_at, updated_at)
              SELECT ?, ?, d.id, d.owner_user_id, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
              FROM developers d
              WHERE d.id = ? AND d.owner_user_id = ? AND d.ownership_epoch = ?
                AND EXISTS (
                  SELECT 1 FROM users u WHERE u.id = ? AND u.deleted_at IS NULL
                )
                AND (
                  SELECT COUNT(*) FROM extension_revisions
                  WHERE submitted_by = ? AND status = 'pending'
                ) < ?
              ON CONFLICT (lower(identifier)) DO UPDATE SET updated_at=CURRENT_TIMESTAMP
              WHERE extensions.developer_id=excluded.developer_id
                AND extensions.published_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM extension_revisions r WHERE r.extension_id=extensions.id)
              RETURNING id`,
        params: [
          extensionId,
          input.identifier,
          input.developerId,
          input.submittedBy,
          input.ownershipEpoch,
          input.submittedBy,
          input.submittedBy,
          MAX_PENDING_REVISIONS_PER_USER
        ]
      });

      const revisionStmt = toD1Statement(this.db.$client, {
        sql: `INSERT INTO extension_revisions
                (id, extension_id, developer_id, submitted_by, status, content, ownership_epoch)
              SELECT ?, e.id, ?, ?, 'pending', ?, ? FROM extensions e
              WHERE lower(e.identifier)=lower(?) AND changes() = 1`,
        params: [
          revisionId,
          input.developerId,
          input.submittedBy,
          JSON.stringify(input.content),
          input.ownershipEpoch,
          input.identifier
        ]
      });

      results = await this.db.$client.batch<{ id: string }>([
        extensionStmt,
        revisionStmt
      ]);
    } catch (error) {
      return contentAdmissionError("create", error);
    }

    if (!results[0]?.meta?.changes) {
      try {
        return { data: null, error: await this.createBlockedError(input) };
      } catch (error) {
        return contentAdmissionError("create", error);
      }
    }

    return {
      data: {
        id: results[0].results[0].id,
        identifier: input.identifier,
        revisionId
      },
      error: null
    };
  }

  // The insert affected no rows: either ON CONFLICT DO NOTHING swallowed an id
  // collision, or the WHERE guard rejected the caller. Only the first has a
  // specific message, so look for the row that would have caused it.
  private async createBlockedError(
    input: CreateExtensionInput
  ): Promise<DatabaseError> {
    const inactive = await inactiveActorError(this.db, input.submittedBy);
    if (inactive) return inactive;

    const [taken] = await this.db
      .select({ one: sql`1` })
      .from(extensions)
      .where(sql`LOWER(${extensions.identifier}) = LOWER(${input.identifier})`);
    if (taken) {
      return {
        message: "An extension with this id already exists",
        code: "CONFLICT"
      };
    }
    return {
      message:
        "Extension could not be created because ownership changed or the pending-revision limit was reached",
      code: "CONFLICT"
    };
  }

  // Creates an extension for a registered publisher client. Mirrors create()
  // but the ownership guard checks the client's active mapping instead of
  // owner_user_id = submitted_by (the client submits under its synthetic
  // users row); the mapped developer's human owner must still be active.
  async createAsPublisher(
    input: CreateExtensionAsPublisherInput
  ): Promise<
    DatabaseResult<{ id: string; identifier: string; revisionId: string }>
  > {
    const revisionId = crypto.randomUUID();
    const extensionId = uuidv7();

    let results;
    try {
      const packageError = await validatePackageContent(
        this.db.$client,
        input.identifier,
        input.developerId,
        input.content
      );
      if (packageError) return { data: null, error: packageError };
      const extensionStmt = toD1Statement(this.db.$client, {
        sql: `INSERT INTO extensions (id, identifier, developer_id, created_by, created_at, updated_at)
              SELECT ?, ?, d.id, d.owner_user_id, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
              FROM developers d
              WHERE d.id = ?
                AND EXISTS (
                  SELECT 1 FROM users u WHERE u.id = d.owner_user_id AND u.deleted_at IS NULL
                )
                AND EXISTS (
                  SELECT 1 FROM m2m_publisher_clients m
                  WHERE m.client_id = ? AND m.revoked_at IS NULL AND m.developer_id = d.id
                    AND m.ownership_epoch = d.ownership_epoch
                )
                AND (
                  SELECT COUNT(*) FROM extension_revisions
                  WHERE submitted_by = ? AND status = 'pending'
                ) < ?
              ON CONFLICT (lower(identifier)) DO UPDATE SET updated_at=CURRENT_TIMESTAMP
              WHERE extensions.developer_id=excluded.developer_id
                AND extensions.published_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM extension_revisions r WHERE r.extension_id=extensions.id)
              RETURNING id`,
        params: [
          extensionId,
          input.identifier,
          input.developerId,
          input.clientId,
          input.submittedBy,
          MAX_PENDING_REVISIONS_PER_USER
        ]
      });

      const revisionStmt = toD1Statement(this.db.$client, {
        sql: `INSERT INTO extension_revisions
                (id, extension_id, developer_id, submitted_by, status, content, ownership_epoch)
              SELECT ?, e.id, d.id, ?, 'pending', ?, d.ownership_epoch
              FROM developers d JOIN extensions e ON e.developer_id=d.id
              WHERE d.id = ? AND lower(e.identifier)=lower(?)
                AND changes() = 1`,
        params: [
          revisionId,
          input.submittedBy,
          JSON.stringify(input.content),
          input.developerId,
          input.identifier
        ]
      });

      results = await this.db.$client.batch<{ id: string }>([
        extensionStmt,
        revisionStmt
      ]);
    } catch (error) {
      return contentAdmissionError("createAsPublisher", error);
    }

    if (!results[0]?.meta?.changes) {
      try {
        return {
          data: null,
          error: await this.createAsPublisherBlockedError(input)
        };
      } catch (error) {
        return contentAdmissionError("createAsPublisher", error);
      }
    }

    return {
      data: {
        id: results[0].results[0].id,
        identifier: input.identifier,
        revisionId
      },
      error: null
    };
  }

  private async createAsPublisherBlockedError(
    input: CreateExtensionAsPublisherInput
  ): Promise<DatabaseError> {
    const inactive = await inactiveActorError(this.db, input.submittedBy);
    if (inactive) return inactive;

    // The insert's guard requires the mapped developer's human owner to be
    // active; diagnose against the owner rather than the synthetic user,
    // which never deactivates.
    const [developer] = await this.db
      .select({ ownerUserId: developers.ownerUserId })
      .from(developers)
      .where(eq(developers.id, input.developerId));
    if (developer?.ownerUserId) {
      const ownerInactive = await inactiveActorError(
        this.db,
        developer.ownerUserId
      );
      if (ownerInactive) return ownerInactive;
    }

    const [mapping] = await this.db
      .select({ one: sql`1` })
      .from(sql`m2m_publisher_clients`)
      .where(
        sql`client_id = ${input.clientId}
            AND revoked_at IS NULL
            AND developer_id = ${input.developerId}`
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

    const [taken] = await this.db
      .select({ one: sql`1` })
      .from(extensions)
      .where(sql`LOWER(${extensions.identifier}) = LOWER(${input.identifier})`);
    if (taken) {
      return {
        message: "An extension with this id already exists",
        code: "CONFLICT"
      };
    }
    return {
      message:
        "Extension could not be created because ownership changed or the pending-revision limit was reached",
      code: "CONFLICT"
    };
  }

  // Withdrawing is only offered while an extension has never been published:
  // once it is in the extension directory, consumers pin its id and removing it is a
  // moderator's decision, not the owner's.
  async withdraw(
    id: string,
    ownerUserId: string
  ): Promise<DatabaseResult<{ id: string; identifier: string }>> {
    let result;
    try {
      result = await this.db.all<{ id: string; identifier: string }>(sql`
        DELETE FROM ${extensions}
        WHERE LOWER(identifier) = LOWER(${id})
          AND published_at IS NULL
          AND developer_id IN (
            SELECT d.id FROM ${developers} d WHERE d.owner_user_id = ${ownerUserId}
          )
          AND EXISTS (
            SELECT 1 FROM ${users} u
            WHERE u.id = ${ownerUserId} AND u.deleted_at IS NULL
          )
        RETURNING id,identifier
      `);
    } catch (error) {
      return databaseError("withdraw", error);
    }

    if (!result[0]) {
      return this.withdrawBlockedError(id, ownerUserId);
    }

    return { data: result[0], error: null };
  }

  // Separates the four ways the delete can affect no rows, so the route can
  // answer 404/403/409 rather than one opaque failure. The active-account
  // check is repeated inside the statement above rather than trusted from
  // requireActiveAuth(), which can only reject before the write; a deletion
  // landing in between would otherwise still take effect.
  private async withdrawBlockedError(
    id: string,
    ownerUserId: string
  ): Promise<DatabaseResult<never>> {
    const inactive = await inactiveActorError(this.db, ownerUserId);
    if (inactive) return { data: null, error: inactive };

    const [existing] = await this.db
      .select({
        publishedAt: extensions.publishedAt,
        ownerUserId: developers.ownerUserId
      })
      .from(extensions)
      .innerJoin(developers, eq(extensions.developerId, developers.id))
      .where(sql`LOWER(${extensions.identifier}) = LOWER(${id})`);
    if (!existing) return notFound(id);
    if (existing.publishedAt) {
      return {
        data: null,
        error: {
          message: "A published extension cannot be withdrawn",
          code: "CONFLICT"
        }
      };
    }
    if (existing.ownerUserId !== ownerUserId) {
      return {
        data: null,
        error: { message: "You do not own this extension", code: "FORBIDDEN" }
      };
    }
    return {
      data: null,
      error: {
        message: "Extension could not be withdrawn",
        code: "CONFLICT"
      }
    };
  }

  // Keep the published content and history so moderators can relist it later.
  delist(id: string, moderatorId: string, reason: string) {
    return this.updateDelisting(id, moderatorId, reason);
  }

  relist(id: string, moderatorId: string) {
    return this.updateDelisting(id, moderatorId, null);
  }

  private async updateDelisting(
    id: string,
    moderatorId: string,
    reason: string | null
  ): Promise<DatabaseResult<{ id: string; identifier: string }>> {
    const delisting = reason !== null;
    const operation = delisting ? "delist" : "relist";
    const now = sql`CURRENT_TIMESTAMP`;
    let rows;
    try {
      // Keep the current state and moderator checks in the same write.
      rows = await this.db
        .update(extensions)
        .set({
          delistedAt: delisting ? now : null,
          delistReason: reason,
          updatedAt: now
        })
        .where(
          and(
            sql`LOWER(${extensions.identifier}) = LOWER(${id})`,
            isNotNull(extensions.publishedAt),
            delisting
              ? isNull(extensions.delistedAt)
              : isNotNull(extensions.delistedAt),
            sql`EXISTS (
              SELECT 1 FROM ${users}
              WHERE ${users.id} = ${moderatorId} AND ${users.deletedAt} IS NULL
                AND ${users.isModerator} = 1
            )`
          )
        )
        .returning({ id: extensions.id, identifier: extensions.identifier });
    } catch (error) {
      return databaseError(operation, error);
    }

    const [row] = rows;
    if (!row) return this.delistingBlockedError(id, moderatorId, operation);
    return { data: row, error: null };
  }

  private async delistingBlockedError(
    id: string,
    moderatorId: string,
    operation: "delist" | "relist"
  ): Promise<DatabaseResult<never>> {
    const actorError = await moderatorActorError(this.db, moderatorId);
    if (actorError) return { data: null, error: actorError };

    let existing:
      { publishedAt: string | null; delistedAt: string | null } | undefined;
    try {
      [existing] = await this.db
        .select({
          publishedAt: extensions.publishedAt,
          delistedAt: extensions.delistedAt
        })
        .from(extensions)
        .where(sql`LOWER(${extensions.identifier}) = LOWER(${id})`);
    } catch (error) {
      return databaseError(operation, error);
    }
    if (!existing) return notFound(id);

    const delisting = operation === "delist";
    const state = delisting ? "delisted" : "relisted";
    let message = `Extension could not be ${state}`;
    if (!existing.publishedAt) {
      message = `Only a published extension can be ${state}`;
    } else if (delisting && existing.delistedAt) {
      message = "This extension is already delisted";
    } else if (!delisting && !existing.delistedAt) {
      message = "This extension is not delisted";
    }
    return { data: null, error: { message, code: "CONFLICT" } };
  }

  // Moderator correction of live extension content (api#251): a truncated
  // readme or broken link the owner should not have to resubmit to fix. One
  // D1 batch() like approve(): the first statement inserts an
  // already-published revision row (submitted_by and reviewer both the
  // moderator, ownership_epoch carried from the owner row), the second
  // publishes it gated on `changes() = 1`. published_at is left untouched
  // and ownership never written; guards on published, listed, no pending
  // revision, and active moderator.
  async moderatorCorrect(
    id: string,
    moderatorId: string,
    content: ExtensionContent | Pick<ExtensionContent, "readme">,
    correctionNote: string,
    expectedPublishedRevisionId: string | null
  ): Promise<
    DatabaseResult<{ id: string; identifier: string; revisionId: string }>
  > {
    const parsed =
      "releases" in content ? ExtensionContentSchema.safeParse(content) : null;
    if (parsed && !parsed.success) {
      return {
        data: null,
        error: {
          message: "Extension content failed validation",
          code: "CONFLICT"
        }
      };
    }
    const valid = parsed?.data;
    let snapshot: StoredExtensionContent;
    if (valid) {
      snapshot = valid;
    } else {
      const current = await this.getOwned(id);
      if (current.error || !current.data)
        return { data: null, error: current.error };
      const {
        published,
        published_revision_id: currentRevisionId,
        pending_revision: pending,
        delisted
      } = current.data.extension;
      if (
        !published ||
        pending ||
        delisted ||
        currentRevisionId !== expectedPublishedRevisionId
      )
        return this.moderatorCorrectBlockedError(
          id,
          moderatorId,
          expectedPublishedRevisionId
        );
      if (published.releases.some((release) => release.artifact_id))
        return {
          data: null,
          error: {
            code: "CONFLICT",
            message:
              "README-only corrections are for legacy listings without managed releases"
          }
        };
      snapshot = { ...published, readme: content.readme };
    }
    const revisionContent = JSON.stringify(snapshot);
    if (
      !valid &&
      new TextEncoder().encode(revisionContent).byteLength > MAX_CONTENT_BYTES
    )
      return {
        data: null,
        error: {
          code: "CONFLICT",
          message: "The corrected listing exceeds 256 KiB"
        }
      };
    const revisionId = crypto.randomUUID();

    let results;
    try {
      if (valid) {
        const packageError = await validatePackageContent(
          this.db.$client,
          id,
          undefined,
          valid
        );
        if (packageError) return { data: null, error: packageError };
      }
      const correctStmt = toD1Statement(this.db.$client, {
        sql: `INSERT INTO extension_revisions
                (id, extension_id, developer_id, submitted_by, status, content,
                 reviewer_id, review_note, reviewed_at, ownership_epoch, publication_method, published_at)
              SELECT ?, e.id, e.developer_id, ?, 'published', ?, ?, ?, CURRENT_TIMESTAMP, d.ownership_epoch, 'moderator_correction', CURRENT_TIMESTAMP
              FROM extensions e
              JOIN developers d ON d.id = e.developer_id
              WHERE LOWER(e.identifier) = LOWER(?)
                AND e.published_revision_id IS ?
                AND e.published_at IS NOT NULL
                AND e.delisted_at IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM extension_revisions r
                  WHERE r.extension_id = e.id AND r.status = 'pending'
                )
                AND EXISTS (
                  SELECT 1 FROM users u
                  WHERE u.id = ? AND u.deleted_at IS NULL AND u.is_moderator = 1
                )
              RETURNING extension_id, (SELECT identifier FROM extensions WHERE id=extension_id) AS identifier`,
        params: [
          revisionId,
          moderatorId,
          revisionContent,
          moderatorId,
          correctionNote,
          id,
          expectedPublishedRevisionId,
          moderatorId
        ]
      });

      const publishStmt = valid
        ? publishRevisionStatement(
            this.db,
            valid,
            revisionId,
            this.publicAssetBase
          )
        : toD1Statement(this.db.$client, {
            // Preserve the original projection, including legacy icons and
            // fields that would change if we republished a normalized snapshot.
            sql: `UPDATE extensions
                  SET readme = ?, published_revision_id = ?, updated_at = CURRENT_TIMESTAMP
                  WHERE changes() = 1 AND id = (
                    SELECT extension_id FROM extension_revisions
                    WHERE id = ? AND status = 'published'
                  )`,
            params: [content.readme, revisionId, revisionId]
          });

      results = await this.db.$client.batch<{
        extension_id: string;
        identifier: string;
      }>([correctStmt, publishStmt]);
    } catch (error) {
      return contentAdmissionError("moderatorCorrect", error);
    }

    const corrected = results[0].results[0];
    if (!corrected) {
      return this.moderatorCorrectBlockedError(
        id,
        moderatorId,
        expectedPublishedRevisionId
      );
    }

    return {
      data: {
        id: corrected.extension_id,
        identifier: corrected.identifier,
        revisionId
      },
      error: null
    };
  }

  // Separates the ways moderatorCorrect()'s guard can affect no rows, so the
  // route can answer 403/404/409 rather than one opaque failure. Mirrors
  // relistBlockedError's actor check first: a moderator deactivated or
  // demoted after requireModerator() ran fails the write and must be told so.
  private async moderatorCorrectBlockedError(
    id: string,
    moderatorId: string,
    expectedPublishedRevisionId: string | null
  ): Promise<DatabaseResult<never>> {
    const actorError = await moderatorActorError(this.db, moderatorId);
    if (actorError) return { data: null, error: actorError };

    let existing:
      | {
          publishedAt: string | null;
          delistedAt: string | null;
          publishedRevisionId: string | null;
        }
      | undefined;
    try {
      [existing] = await this.db
        .select({
          publishedRevisionId: extensions.publishedRevisionId,
          publishedAt: extensions.publishedAt,
          delistedAt: extensions.delistedAt
        })
        .from(extensions)
        .where(sql`LOWER(${extensions.identifier}) = LOWER(${id})`);
    } catch (error) {
      return databaseError("moderatorCorrect", error);
    }
    if (!existing) return notFound(id);
    if (existing.publishedRevisionId !== expectedPublishedRevisionId) {
      return {
        data: null,
        error: {
          code: "PRECONDITION_FAILED",
          message:
            "Published content changed. Reload and rebuild the correction before retrying."
        }
      };
    }
    if (!existing.publishedAt) {
      return {
        data: null,
        error: {
          message: "Only a published extension can be corrected",
          code: "CONFLICT"
        }
      };
    }
    if (existing.delistedAt) {
      return {
        data: null,
        error: {
          message: "A delisted extension cannot be corrected; relist it first",
          code: "CONFLICT"
        }
      };
    }

    try {
      const [pending] = await this.db
        .select({ one: sql`1` })
        .from(extensionRevisions)
        .where(
          and(
            sql`${extensionRevisions.extensionId} = (SELECT id FROM extensions WHERE lower(identifier)=lower(${id}))`,
            eq(extensionRevisions.status, "pending")
          )
        );
      if (pending) {
        return {
          data: null,
          error: {
            message:
              "An edit to this extension is already awaiting review; approve or reject it first",
            code: "CONFLICT"
          }
        };
      }
    } catch (error) {
      return databaseError("moderatorCorrect", error);
    }
    return {
      data: null,
      error: { message: "Extension could not be corrected", code: "CONFLICT" }
    };
  }
}

// Escapes SQLite LIKE metacharacters in a caller-supplied search term so a
// literal "%" or "_" in it is matched literally rather than as a wildcard.
function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function invalidCursor(): DatabaseResult<never> {
  return {
    data: null,
    error: { message: "Invalid pagination cursor", code: "INVALID_CURSOR" }
  };
}

function notFound(id: string): DatabaseResult<never> {
  return {
    data: null,
    error: { message: `Cannot find extension by id: ${id}`, code: "NOT_FOUND" }
  };
}

function keysetAfter(cursor: ExtensionCursor) {
  return or(
    sql`LOWER(${extensions.identifier}) > ${cursor.identifier}`,
    and(
      sql`LOWER(${extensions.identifier}) = ${cursor.identifier}`,
      sql`${extensions.id} > ${cursor.id}`
    )
  )!;
}

export function isValidExtensionCursor(value: string): boolean {
  return extensionCursor.decode(value) !== null;
}

function parseDeveloper(row: DeveloperRow): PublicDeveloper {
  return {
    id: row.developerId,
    identifier: row.developerIdentifier,
    type: row.developerType as "user" | "organization",
    name: row.developerName,
    URL: row.developerUrl ?? undefined,
    avatar_url: row.developerAvatarUrl ?? undefined,
    approved: developerIsApproved({
      approvedAt: row.developerApprovedAt,
      approvedRevision: row.developerApprovedRevision,
      contentRevision: row.developerContentRevision
    }),
    unclaimed: row.developerOwnerUserId === null
  };
}

// Keep URLs on list cards within the response size bound.
function cardUrl(url: string | null): string | null {
  return url && url.length <= 2048 ? url : null;
}

function cardSource(stored: string | null): Repository {
  const source = parseJSON<Repository>(stored ?? "", {
    type: "custom",
    repo: "Unavailable"
  });
  source.repo =
    typeof source.repo === "string" && source.repo
      ? source.repo.slice(0, 500)
      : "Unavailable";
  return source;
}

// The field subset both the public extension listing rows and the owner listing rows
// project, in their nullable table form.
interface ListContentFields {
  manifest: string | null;
  type: string | null;
  name: string | null;
  description: string | null;
  website: string | null;
  license: string | null;
  iconUrl: string | null;
  source: string | null;
  version: string | null;
  downloadUrl: string | null;
}

// The card/detail content projection shared by parseListRow (public
// extension directory) and the owned listing's published payload. Shaping in one place
// keeps the two payload producers from drifting; the non-null assertions are
// sound because every caller only reaches here for rows whose published_at
// is set, where extensions_published_content_check guarantees presence.
//
// The card=true JS-side slices restate the truncation CONTENT_COLUMNS
// already performs in SQL. They are belt-and-braces for legacy rows written
// before that truncation existed - not dead code, and not to be "simplified"
// away without an audit of pre-migration rows.
function listContent(
  row: ListContentFields,
  card: true
): Omit<ExtensionListItem, "id" | "identifier" | "developer">;
function listContent(
  row: ListContentFields,
  card: false
): Omit<ExtensionContent, "readme" | "releases">;
function listContent(
  row: ListContentFields,
  card: boolean
):
  | Omit<ExtensionListItem, "id" | "identifier" | "developer">
  | Omit<ExtensionContent, "readme" | "releases"> {
  const metadata = parseManifestMetadata(row.manifest);
  return {
    ...metadata,
    requires: card ? undefined : metadata.requires,
    author: card
      ? { ...metadata.author, name: metadata.author.name.slice(0, 200) }
      : metadata.author,
    type: row.type as ExtensionContent["type"],
    name: card ? (row.name as string).slice(0, 120) : (row.name as string),
    description: card
      ? (row.description as string).slice(0, 4000)
      : (row.description as string),
    homepage_url: (card ? cardUrl(row.website) : row.website) || undefined,
    license: card
      ? (JSON.parse(row.license as string) as License).slice(0, 1000)
      : (JSON.parse(row.license as string) as License),
    icon_url: (card ? cardUrl(row.iconUrl) : row.iconUrl) ?? undefined,
    source: card
      ? cardSource(row.source)
      : parseJSON<Repository>(row.source as string, {
          type: "custom",
          repo: ""
        }),
    version: card
      ? (row.version as string).slice(0, 100)
      : (row.version as string),
    download_url: card ? cardUrl(row.downloadUrl) : row.downloadUrl
  };
}

// Shared keyset-pagination tail: each listing over-fetches one row to detect
// hasMore, then encodes the next cursor from the final returned row.
function keysetPage<T extends { id: string; identifier: string }>(
  rows: T[],
  limit: number
): { pageRows: T[]; hasMore: boolean; nextCursor: string | null } {
  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const last = pageRows.at(-1);
  return {
    pageRows,
    hasMore,
    nextCursor:
      hasMore && last
        ? extensionCursor.encode({
            identifier: last.identifier.toLowerCase(),
            id: last.id
          })
        : null
  };
}

function parseListRow(row: PublishedListRow): ExtensionListItem {
  return {
    id: row.id,
    identifier: row.identifier,
    ...listContent(row, true),
    developer: parseDeveloper(row),
    fossbilling_requirement:
      ManifestRequirementsSchema.shape.fossbilling.safeParse(
        row.fossbillingRequirement
      ).data
  };
}

// The detail view is the list projection plus the two large fields the
// extension directory query deliberately omits.
function parseRow(row: PublishedRow): Extension {
  return {
    id: row.id,
    identifier: row.identifier,
    developer: parseDeveloper(row),
    ...listContent(row, false),
    homepage_url: row.website || undefined,
    download_url: row.downloadUrl,
    readme: row.readme,
    releases: boundedReleases(JSON.parse(row.releases))
  };
}

function parseOwnedListRow(row: OwnedListRow): OwnedExtensionListItem {
  return {
    id: row.id,
    identifier: row.identifier,
    developer: parseDeveloper(row),
    published: row.publishedAt ? listContent(row, true) : null,
    published_revision_id: row.publishedRevisionId,
    pending_revision:
      row.pendingId && row.pendingCreatedAt
        ? {
            id: row.pendingId,
            created_at: row.pendingCreatedAt,
            name: row.pendingName || undefined
          }
        : null,
    last_review: row.reviewedId
      ? {
          revision_id: row.reviewedId,
          status: row.reviewedStatus as "approved" | "rejected",
          review_note: row.reviewedNote,
          reviewed_at: row.reviewedAt
        }
      : null,
    // delistReason is only ever null alongside delistedAt - delist() sets
    // both in the same statement - so the cast below just states that.
    delisted: row.delistedAt
      ? { reason: row.delistReason as string, at: row.delistedAt }
      : null,
    created_at: row.createdAt,
    updated_at: row.updatedAt
  };
}

function parseOwnedRow(row: OwnedRow): OwnedExtension {
  const summary = parseOwnedListRow(row);
  return {
    ...summary,
    published: row.publishedAt
      ? {
          ...listContent(row, false),
          homepage_url: row.website || undefined,
          download_url: row.downloadUrl as string,
          readme: row.readme as string,
          releases: boundedReleases(JSON.parse(row.releases as string))
        }
      : null,
    pending_revision: summary.pending_revision
      ? {
          ...summary.pending_revision,
          content: parseContent(row.pendingContent)
        }
      : null
  };
}

// Migrated revisions can hold content that predates the current schema (see
// migration 0021), so releases is defaulted rather than assumed.
export function parseContent(stored: string | null): StoredExtensionContent {
  const content = parseJSON<StoredExtensionContent>(stored ?? "", {});
  return {
    ...content,
    releases: boundedReleases(content.releases ?? [])
  };
}

export class LegacyContentError extends Error {}

// Legacy bodies bypassed today's schema. Bound the collection and tag work
// before semver sorting, while retaining support for partial historical content.
function boundedReleases(value: unknown): Release[] {
  if (
    !Array.isArray(value) ||
    value.length > 100 ||
    value.some(
      (release) =>
        !release ||
        typeof release !== "object" ||
        typeof release.tag !== "string" ||
        Array.from(release.tag).length > 100
    )
  )
    throw new LegacyContentError(
      "Legacy release collection exceeds safe read bounds"
    );
  return sortReleasesDescending(value as Release[]);
}

export function oversizedContent(): DatabaseResult<never> {
  return {
    data: null,
    error: {
      code: "CONTENT_UNAVAILABLE",
      message:
        "Legacy content exceeds safe read bounds; resubmit or export it administratively"
    }
  };
}

function parseManifestMetadata(
  stored: string | null
): Pick<Manifest, "manifest_version" | "author" | "requires"> {
  return JSON.parse(stored as string);
}
