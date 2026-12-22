-- E7-R14 (PR-8.P10): document_revisions, an append-only archive of the detail rows an edit replaces.
-- Today only a production run edit writes it (services/documentRevisions.ts): the old material,
-- cost, process, downtime and machine rows are copied here as JSON before they are deleted.
--   document_type  'ProductionRun'
--   document_id    the document's id (no foreign key: the archive outlives the document)
--   revision_no    1, 2, ... per document, in the order of the edits
--   rows           the archived rows, JSON
--   created_by     the user whose edit replaced them (no foreign key, like document_id)
-- New table, no data. Re-runnable: IF NOT EXISTS, CREATE OR REPLACE, DROP TRIGGER IF EXISTS.
--
-- Append-only: UPDATE and DELETE are refused unless the transaction ran
-- SELECT set_config('entaris.audit_purge', 'on', true) first (test cleanup, the old dummy-data
-- delete). Row-level only, with no TRUNCATE trigger (unlike audit_trail): "Hapus data uji coba"
-- and the data reset empty the table with TRUNCATE (services/demoData/wipe.ts) without the GUC.

CREATE TABLE IF NOT EXISTS "document_revisions" (
    "id" TEXT NOT NULL,
    "document_type" TEXT NOT NULL,
    "document_id" TEXT NOT NULL,
    "revision_no" INTEGER NOT NULL,
    "rows" JSONB NOT NULL,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "document_revisions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "document_revisions_revision_no_check" CHECK ("revision_no" >= 1)
);

CREATE UNIQUE INDEX IF NOT EXISTS "document_revisions_document_type_document_id_revision_no_key"
    ON "document_revisions"("document_type", "document_id", "revision_no");

CREATE OR REPLACE FUNCTION entaris_document_revisions_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('entaris.audit_purge', true) = 'on' THEN
    IF TG_OP = 'UPDATE' THEN RETURN NEW; END IF;
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'document_revisions is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege',
          HINT = 'Archived revisions are never changed or deleted. Test cleanup sets entaris.audit_purge for its own transaction.';
END;
$$;

DROP TRIGGER IF EXISTS document_revisions_append_only_row ON document_revisions;
CREATE TRIGGER document_revisions_append_only_row
  BEFORE UPDATE OR DELETE ON document_revisions
  FOR EACH ROW EXECUTE FUNCTION entaris_document_revisions_append_only();
