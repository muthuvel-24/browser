-- Reference Schema (canonical runtime migrations live under db/migration/)
-- Enable pgvector extension
CREATE EXTENSION IF NOT EXISTS vector;

-- Documents table storing crawled web pages and 768-dimension nomic-embed-text vectors
CREATE TABLE IF NOT EXISTS documents (
    id VARCHAR(64) PRIMARY KEY,
    url TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    snippet TEXT,
    content TEXT,
    domain VARCHAR(255) NOT NULL,
    embedding vector(768),
    embedding_model VARCHAR(128),
    embedding_dimensions INTEGER,
    embedding_status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
    embedding_error TEXT,
    embedding_updated_at TIMESTAMP,
    indexed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Full-text search tsvector index for keyword/BM25 retrieval
CREATE INDEX IF NOT EXISTS idx_documents_fts ON documents USING gin(to_tsvector('english', title || ' ' || content));

-- HNSW vector cosine similarity index for 768-dim vectors
CREATE INDEX IF NOT EXISTS idx_documents_embedding ON documents USING hnsw (embedding vector_cosine_ops);

-- Resumable embedding backfill checkpoint state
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
