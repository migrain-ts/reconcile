-- API upload (apps/api): the client's file name is kept as metadata only. The stored file has a
-- server-generated name (imports.file_path); original_name is never used to build a path.
ALTER TABLE imports ADD COLUMN original_name text;
