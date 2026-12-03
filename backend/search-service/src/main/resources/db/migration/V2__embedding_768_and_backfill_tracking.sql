-- V2 Upgrade: Align pgvector column to 768 dimensions (nomic-embed-text),
-- preserve all existing indexed document rows cleanly, and add backfill tracking.

ALTER TABLE documents ADD COLUMN IF NOT EXISTS embedding_model VARCHAR(128);
ALTER TABLE documents ADD COLUMN IF NOT EXISTS embedding_dimensions INTEGER;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS embedding_status VARCHAR(32) NOT NULL DEFAULT 'PENDING';
ALTER TABLE documents ADD COLUMN IF NOT EXISTS embedding_error TEXT;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS embedding_updated_at TIMESTAMP;

DROP INDEX IF EXISTS idx_documents_embedding;

DO $$
DECLARE
    current_type TEXT;
BEGIN
    SELECT format_type(a.atttypid, a.atttypmod)
    INTO current_type
    FROM pg_attribute a
    JOIN pg_class c ON a.attrelid = c.oid
    JOIN pg_namespace n ON c.relnamespace = n.oid
    WHERE c.relname = 'documents'
      AND a.attname = 'embedding'
      AND NOT a.attisdropped
      AND n.nspname = current_schema();

    IF current_type IS NULL THEN
        ALTER TABLE documents ADD COLUMN embedding vector(768);
    ELSIF current_type <> 'vector(768)' THEN
        -- Clear only incompatible legacy vectors (e.g. vector(384)) without deleting document rows
        UPDATE documents
        SET embedding = NULL,
            embedding_model = NULL,
            embedding_dimensions = NULL,
            embedding_status = 'STALE',
            embedding_error = NULL,
            embedding_updated_at = CURRENT_TIMESTAMP;

        ALTER TABLE documents ALTER COLUMN embedding TYPE vector(768);
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_documents_embedding
    ON documents USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_documents_embedding_status
    ON documents (embedding_status, embedding_model, embedding_dimensions);

CREATE TABLE IF NOT EXISTS embedding_migration_state (
    id VARCHAR(64) PRIMARY KEY,
    target_model VARCHAR(128) NOT NULL,
    target_dimensions INTEGER NOT NULL,
    status VARCHAR(32) NOT NULL,
    last_processed_id VARCHAR(64),
    processed_count BIGINT NOT NULL DEFAULT 0,
    succeeded_count BIGINT NOT NULL DEFAULT 0,
    failed_count BIGINT NOT NULL DEFAULT 0,
    last_error TEXT,
    started_at TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    completed_at TIMESTAMP
);
