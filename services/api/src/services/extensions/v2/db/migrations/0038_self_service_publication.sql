-- Rebuild only the leaf revision table with foreign keys ON. Copy rowid to
-- preserve review ordering and all audit bodies, summaries and accounting.
-- Existing published extensions are accepted under the new policy.
CREATE TABLE `__new_extension_revisions` (
	`id` text PRIMARY KEY NOT NULL,
	`extension_id` text NOT NULL,
	`developer_id` text NOT NULL,
	`submitted_by` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`content` text NOT NULL,
	`content_bytes` integer DEFAULT 0 NOT NULL,
	`summary_name` text,
	`summary_version` text,
	`summary_description` text,
	`content_readable` integer DEFAULT 0 NOT NULL,
	`content_hash` text,
	`compacted_at` text,
	`reviewer_id` text,
	`review_note` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`reviewed_at` text,
	`publication_method` text,
	`published_at` text,
	`ownership_epoch` integer DEFAULT 1 NOT NULL,
	FOREIGN KEY (`extension_id`) REFERENCES `extensions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`submitted_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`reviewer_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "extension_revisions_status_check" CHECK("__new_extension_revisions"."status" IN ('pending', 'published', 'rejected')),
	CONSTRAINT "extension_revisions_publication_method_check" CHECK("__new_extension_revisions"."publication_method" IS NULL OR "__new_extension_revisions"."publication_method" IN ('moderator_review', 'moderator_correction', 'owner_update', 'machine_publish', 'legacy_unknown')),
	CONSTRAINT "extension_revisions_ownership_epoch_check" CHECK("__new_extension_revisions"."ownership_epoch" >= 1)
);
--> statement-breakpoint
INSERT INTO __new_extension_revisions (rowid, id, extension_id, developer_id, submitted_by, status, content, content_bytes, summary_name, summary_version, summary_description, content_readable, content_hash, compacted_at, reviewer_id, review_note, created_at, reviewed_at, ownership_epoch, publication_method, published_at)
SELECT rowid, "id", "extension_id", "developer_id", "submitted_by", CASE WHEN status = 'approved' THEN 'published' ELSE status END, "content", "content_bytes", "summary_name", "summary_version", "summary_description", "content_readable", "content_hash", "compacted_at", CASE WHEN status = 'approved' AND review_note LIKE '[auto publisher=%' THEN NULL ELSE reviewer_id END, "review_note", "created_at", CASE WHEN status = 'approved' AND review_note LIKE '[auto publisher=%' THEN NULL ELSE reviewed_at END, "ownership_epoch",
  CASE WHEN status = 'approved' AND review_note LIKE '[auto publisher=%' THEN 'machine_publish' WHEN status = 'approved' THEN 'legacy_unknown' ELSE NULL END,
  CASE WHEN status = 'approved' THEN COALESCE(reviewed_at, created_at) ELSE NULL END
FROM extension_revisions;
--> statement-breakpoint
DROP TABLE `extension_revisions`;--> statement-breakpoint
ALTER TABLE `__new_extension_revisions` RENAME TO `extension_revisions`;--> statement-breakpoint
CREATE INDEX idx_extension_revisions_retention ON extension_revisions (compacted_at, COALESCE(published_at, reviewed_at), id, status);--> statement-breakpoint
CREATE INDEX `idx_extension_revisions_submitted_by` ON `extension_revisions` (`submitted_by`);--> statement-breakpoint
CREATE INDEX `idx_extension_revisions_developer` ON `extension_revisions` (`developer_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_extension_revisions_pending` ON `extension_revisions` (`extension_id`) WHERE "extension_revisions"."status" = 'pending';--> statement-breakpoint
CREATE INDEX `idx_extension_revisions_extension_page` ON `extension_revisions` (`extension_id`,created_at DESC,id DESC);--> statement-breakpoint
CREATE INDEX `idx_extension_revisions_submitter_page` ON `extension_revisions` (`submitted_by`,created_at DESC,id DESC);--> statement-breakpoint
CREATE INDEX `idx_extension_revisions_queue_page` ON `extension_revisions` (`status`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_extension_revisions_reviewed` ON `extension_revisions` (`extension_id`,`reviewed_at`) WHERE "extension_revisions"."reviewed_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_extension_revisions_submitter_pending` ON `extension_revisions` (`submitted_by`) WHERE "extension_revisions"."status" = 'pending';
--> statement-breakpoint
CREATE TRIGGER resource_extension_revisions_insert AFTER INSERT ON extension_revisions BEGIN
  INSERT INTO extension_resource_usage(scope,subject,bytes,extensions,revisions)
  SELECT scope, subject, length(CAST(NEW.content AS BLOB)), 0, 1
  FROM (
    SELECT 'global' AS scope, 'all' AS subject
    UNION ALL SELECT 'account', NEW.submitted_by
    UNION ALL SELECT 'developer', NEW.developer_id
  ) WHERE true
  ON CONFLICT(scope,subject) DO UPDATE SET
    bytes=bytes+excluded.bytes,
    extensions=extensions+excluded.extensions,
    revisions=revisions+excluded.revisions;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM extension_resource_usage
    WHERE ((scope='account' AND subject=NEW.submitted_by)
        OR (scope='developer' AND subject=NEW.developer_id))
      AND (bytes>26214400 OR extensions>100 OR revisions>1000)
  ) THEN RAISE(ABORT,'extension_resource_quota') END;
END;

--> statement-breakpoint
CREATE TRIGGER resource_extension_revisions_delete AFTER DELETE ON extension_revisions BEGIN
  UPDATE extension_resource_usage
  SET bytes=bytes-(length(CAST(OLD.content AS BLOB))), revisions=revisions-1
  WHERE (scope='global' AND subject='all')
     OR (scope='account' AND subject=OLD.submitted_by)
     OR (scope='developer' AND subject=OLD.developer_id);
END;

--> statement-breakpoint
CREATE TRIGGER resource_extension_revisions_update AFTER UPDATE OF content ON extension_revisions
WHEN NEW.submitted_by=OLD.submitted_by AND NEW.developer_id=OLD.developer_id BEGIN
  UPDATE extension_resource_usage
  SET bytes = bytes + length(CAST(NEW.content AS BLOB)) - length(CAST(OLD.content AS BLOB))
  WHERE (scope='global' AND subject='all')
     OR (scope='account' AND subject=NEW.submitted_by)
     OR (scope='developer' AND subject=NEW.developer_id);
  SELECT CASE WHEN length(CAST(NEW.content AS BLOB)) > length(CAST(OLD.content AS BLOB)) AND EXISTS (
    SELECT 1 FROM extension_resource_usage
    WHERE ((scope='account' AND subject=NEW.submitted_by)
        OR (scope='developer' AND subject=NEW.developer_id))
      AND (bytes>26214400 OR extensions>100 OR revisions>1000)
  )
  THEN RAISE(ABORT,'extension_resource_quota') END;
END;

--> statement-breakpoint
CREATE TRIGGER resource_extension_revisions_identity_update AFTER UPDATE OF submitted_by,developer_id ON extension_revisions
WHEN NEW.submitted_by IS NOT OLD.submitted_by OR NEW.developer_id IS NOT OLD.developer_id BEGIN
UPDATE extension_resource_usage SET bytes=bytes+((length(CAST(OLD.content AS BLOB))) * -1), revisions=revisions+(-1)
  WHERE scope='global' AND subject='all';
UPDATE extension_resource_usage SET bytes=bytes+((length(CAST(OLD.content AS BLOB))) * -1), revisions=revisions+(-1)
  WHERE scope='account' AND subject=OLD.submitted_by;
UPDATE extension_resource_usage SET bytes=bytes+((length(CAST(OLD.content AS BLOB))) * -1), revisions=revisions+(-1)
  WHERE scope='developer' AND subject=OLD.developer_id;
INSERT INTO extension_resource_usage(scope,subject,bytes,extensions,revisions) VALUES ('global','all',(length(CAST(NEW.content AS BLOB))),0,1)
  ON CONFLICT(scope,subject) DO UPDATE SET
    bytes=bytes+excluded.bytes,extensions=extensions+excluded.extensions,revisions=revisions+excluded.revisions;
INSERT INTO extension_resource_usage(scope,subject,bytes,extensions,revisions) VALUES ('account',NEW.submitted_by,(length(CAST(NEW.content AS BLOB))),0,1)
  ON CONFLICT(scope,subject) DO UPDATE SET
    bytes=bytes+excluded.bytes,extensions=extensions+excluded.extensions,revisions=revisions+excluded.revisions;
SELECT CASE WHEN ((length(CAST(NEW.content AS BLOB))) > (length(CAST(OLD.content AS BLOB)))) AND EXISTS (SELECT 1 FROM extension_resource_usage
  WHERE scope='account' AND subject=NEW.submitted_by AND (bytes>26214400 OR extensions>100 OR revisions>1000))
  THEN RAISE(ABORT,'extension_resource_quota') END;
INSERT INTO extension_resource_usage(scope,subject,bytes,extensions,revisions) VALUES ('developer',NEW.developer_id,(length(CAST(NEW.content AS BLOB))),0,1)
  ON CONFLICT(scope,subject) DO UPDATE SET
    bytes=bytes+excluded.bytes,extensions=extensions+excluded.extensions,revisions=revisions+excluded.revisions;
SELECT CASE WHEN ((length(CAST(NEW.content AS BLOB))) > (length(CAST(OLD.content AS BLOB)))) AND EXISTS (SELECT 1 FROM extension_resource_usage
  WHERE scope='developer' AND subject=NEW.developer_id AND (bytes>26214400 OR extensions>100 OR revisions>1000))
  THEN RAISE(ABORT,'extension_resource_quota') END;
END;

--> statement-breakpoint
CREATE TRIGGER extension_revision_admission BEFORE INSERT ON extension_revisions BEGIN
  -- Cleanup scales with accepted writes; idle cleanup still runs hourly.
  DELETE FROM extension_write_events WHERE id IN (
    SELECT id FROM extension_write_events WHERE occurred_at <= unixepoch()-86400
    ORDER BY occurred_at LIMIT 50
  );
  SELECT CASE WHEN length(CAST(NEW.content AS BLOB)) > 262144

  THEN RAISE(ABORT,'extension_content_size') END;
  SELECT CASE WHEN (SELECT COUNT(*) FROM extension_write_events WHERE account_id=NEW.submitted_by AND occurred_at>unixepoch()-60)>=5
    OR (SELECT COUNT(*) FROM extension_write_events WHERE developer_id=NEW.developer_id AND occurred_at>unixepoch()-60)>=5

  THEN RAISE(ABORT,'extension_write_rate_minute') END;
  SELECT CASE WHEN (SELECT COUNT(*) FROM extension_write_events WHERE account_id=NEW.submitted_by AND occurred_at>unixepoch()-86400)>=50
    OR (SELECT COUNT(*) FROM extension_write_events WHERE developer_id=NEW.developer_id AND occurred_at>unixepoch()-86400)>=50

  THEN RAISE(ABORT,'extension_write_rate_day') END;
END;

--> statement-breakpoint
CREATE TRIGGER extension_revision_write_event AFTER INSERT ON extension_revisions BEGIN
  INSERT INTO extension_write_events(id,account_id,developer_id,occurred_at)
  VALUES (NEW.id,NEW.submitted_by,NEW.developer_id,unixepoch(NEW.created_at));
END;

--> statement-breakpoint
CREATE TRIGGER extension_revision_content_bound BEFORE UPDATE OF content ON extension_revisions
WHEN length(CAST(NEW.content AS BLOB)) > 262144 AND length(CAST(NEW.content AS BLOB)) > length(CAST(OLD.content AS BLOB))
BEGIN SELECT RAISE(ABORT,'extension_content_size'); END;

--> statement-breakpoint
CREATE TRIGGER extension_revision_identity BEFORE UPDATE OF id,extension_id,developer_id,submitted_by ON extension_revisions
WHEN NEW.id IS NOT OLD.id OR NEW.extension_id IS NOT OLD.extension_id
  OR NEW.developer_id IS NOT OLD.developer_id OR NEW.submitted_by IS NOT OLD.submitted_by
BEGIN SELECT RAISE(ABORT,'extension_resource_identity'); END;

--> statement-breakpoint
CREATE TRIGGER sync_extension_revisions_bytes_insert AFTER INSERT ON extension_revisions
WHEN NEW.content_bytes != (length(CAST(NEW.content AS BLOB))) BEGIN
  UPDATE extension_revisions SET content_bytes=(length(CAST(NEW.content AS BLOB)))
  WHERE id=NEW.id;
END;

--> statement-breakpoint
CREATE TRIGGER sync_extension_revisions_bytes_update AFTER UPDATE OF content,content_bytes ON extension_revisions
WHEN NEW.content_bytes != (length(CAST(NEW.content AS BLOB))) BEGIN
  UPDATE extension_revisions SET content_bytes=(length(CAST(NEW.content AS BLOB)))
  WHERE id=NEW.id;
END;

--> statement-breakpoint
CREATE TRIGGER sync_revision_summary_insert AFTER INSERT ON extension_revisions
WHEN NEW.compacted_at IS NULL BEGIN
  UPDATE extension_revisions SET content_readable = CASE WHEN length(CAST(NEW.content AS BLOB)) <= 262144 AND json_valid(NEW.content) THEN
      CASE WHEN json_type(NEW.content) != 'object' THEN 0
        WHEN json_type(NEW.content, '$.releases') IS NULL OR json_type(NEW.content, '$.releases') = 'null' THEN 1
        WHEN json_type(NEW.content, '$.releases') != 'array' THEN 0
        WHEN json_array_length(NEW.content, '$.releases') > 100 THEN 0
        ELSE NOT EXISTS (SELECT 1 FROM json_each(NEW.content, '$.releases') r
          WHERE CASE WHEN r.type = 'object' THEN
            json_type(r.value, '$.tag') IS NOT 'text' OR length(json_extract(r.value, '$.tag')) > 100
            ELSE 1 END)
      END ELSE 0 END,
    summary_name = CASE WHEN length(CAST(NEW.content AS BLOB)) <= 262144 AND json_valid(NEW.content)
      THEN CASE WHEN json_type(NEW.content,'$.name')='text' THEN substr(json_extract(NEW.content,'$.name'),1,120) ELSE NULL END
      ELSE NULL END,
    summary_version = CASE WHEN length(CAST(NEW.content AS BLOB)) <= 262144 AND json_valid(NEW.content)
      THEN CASE WHEN json_type(NEW.content,'$.version')='text' THEN substr(json_extract(NEW.content,'$.version'),1,100) ELSE NULL END
      ELSE NULL END,
    summary_description = CASE WHEN length(CAST(NEW.content AS BLOB)) <= 262144 AND json_valid(NEW.content)
      THEN CASE WHEN json_type(NEW.content,'$.description')='text' THEN substr(json_extract(NEW.content,'$.description'),1,4000) ELSE NULL END
      ELSE NULL END
  WHERE id=NEW.id;
END;

--> statement-breakpoint
CREATE TRIGGER sync_revision_summary_update AFTER UPDATE OF content ON extension_revisions
WHEN NEW.compacted_at IS NULL BEGIN
  UPDATE extension_revisions SET content_readable = CASE WHEN length(CAST(NEW.content AS BLOB)) <= 262144 AND json_valid(NEW.content) THEN
      CASE WHEN json_type(NEW.content) != 'object' THEN 0
        WHEN json_type(NEW.content, '$.releases') IS NULL OR json_type(NEW.content, '$.releases') = 'null' THEN 1
        WHEN json_type(NEW.content, '$.releases') != 'array' THEN 0
        WHEN json_array_length(NEW.content, '$.releases') > 100 THEN 0
        ELSE NOT EXISTS (SELECT 1 FROM json_each(NEW.content, '$.releases') r
          WHERE CASE WHEN r.type = 'object' THEN
            json_type(r.value, '$.tag') IS NOT 'text' OR length(json_extract(r.value, '$.tag')) > 100
            ELSE 1 END)
      END ELSE 0 END,
    summary_name = CASE WHEN length(CAST(NEW.content AS BLOB)) <= 262144 AND json_valid(NEW.content)
      THEN CASE WHEN json_type(NEW.content,'$.name')='text' THEN substr(json_extract(NEW.content,'$.name'),1,120) ELSE NULL END
      ELSE NULL END,
    summary_version = CASE WHEN length(CAST(NEW.content AS BLOB)) <= 262144 AND json_valid(NEW.content)
      THEN CASE WHEN json_type(NEW.content,'$.version')='text' THEN substr(json_extract(NEW.content,'$.version'),1,100) ELSE NULL END
      ELSE NULL END,
    summary_description = CASE WHEN length(CAST(NEW.content AS BLOB)) <= 262144 AND json_valid(NEW.content)
      THEN CASE WHEN json_type(NEW.content,'$.description')='text' THEN substr(json_extract(NEW.content,'$.description'),1,4000) ELSE NULL END
      ELSE NULL END
  WHERE id=NEW.id;
END;
