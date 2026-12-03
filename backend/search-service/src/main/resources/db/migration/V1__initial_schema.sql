-- V1 Baseline Schema for Muthu Search Service
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS documents (
    id VARCHAR(64) PRIMARY KEY,
    url TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    snippet TEXT,
    content TEXT,
    domain VARCHAR(255) NOT NULL,
    embedding vector(768),
    indexed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_documents_fts
    ON documents USING gin(to_tsvector('english', title || ' ' || content));
