-- GET /imports/:id/errors (apps/api) pages `WHERE import_id = $1 AND id > $cursor ORDER BY id LIMIT n`:
-- ingest does not cap rejected lines, so a bad file can leave millions of rows per import. (import_id, id)
-- makes each page an index range (keyset rule, see 005). Same prefix as the index it replaces, so
-- deleteImport (`DELETE ... WHERE import_id = $1`) stays index-served.
CREATE INDEX import_errors_import_id_idx ON import_errors (import_id, id);
DROP INDEX IF EXISTS import_errors_import_idx;
