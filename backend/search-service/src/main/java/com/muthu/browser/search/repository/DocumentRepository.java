package com.muthu.browser.search.repository;

import com.muthu.browser.search.model.DocumentEntity;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

import java.util.List;
import java.util.Optional;

@Repository
public interface DocumentRepository extends JpaRepository<DocumentEntity, String> {

    Optional<DocumentEntity> findByUrl(String url);

    /**
     * PostgreSQL Full-Text Keyword Search with ts_rank ranking.
     */
    @Query(value = """
        SELECT id, url, title, snippet, content, domain, indexed_at,
               ts_rank(to_tsvector('english', title || ' ' || content), plainto_tsquery('english', :query)) as rank
        FROM documents
        WHERE to_tsvector('english', title || ' ' || content) @@ plainto_tsquery('english', :query)
        ORDER BY rank DESC
        LIMIT :limit
        """, nativeQuery = true)
    List<Object[]> searchKeyword(@Param("query") String query, @Param("limit") int limit);

    /**
     * PostgreSQL pgvector cosine similarity retrieval using HNSW index (`<=>` cosine distance),
     * filtered strictly to documents whose persisted embedding matches the configured model and dimension.
     */
    @Query(value = """
        SELECT d.id, d.url, d.title, d.snippet, d.content, d.domain, d.indexed_at,
               (1.0 - (d.embedding <=> CAST(:queryEmbedding AS vector))) as cosine_similarity
        FROM documents d
        WHERE d.embedding IS NOT NULL
          AND d.embedding_model = :model
          AND d.embedding_dimensions = :dimensions
        ORDER BY d.embedding <=> CAST(:queryEmbedding AS vector) ASC
        LIMIT :limit
        """, nativeQuery = true)
    List<Object[]> searchVector(
            @Param("queryEmbedding") String queryEmbedding,
            @Param("model") String model,
            @Param("dimensions") int dimensions,
            @Param("limit") int limit);

    /**
     * Persists a dense vector embedding and its active model/dimension provenance atomically.
     */
    @Modifying
    @Transactional
    @Query(value = """
        UPDATE documents
        SET embedding = CAST(:embeddingVector AS vector),
            embedding_model = :model,
            embedding_dimensions = :dimensions,
            embedding_status = 'READY',
            embedding_error = NULL,
            embedding_updated_at = CURRENT_TIMESTAMP
        WHERE id = :id
        """, nativeQuery = true)
    void updateEmbeddingMetadata(
            @Param("id") String id,
            @Param("embeddingVector") String embeddingVector,
            @Param("model") String model,
            @Param("dimensions") int dimensions);

    @Modifying
    @Transactional
    @Query(value = """
        UPDATE documents
        SET embedding = NULL,
            embedding_model = :model,
            embedding_dimensions = :dimensions,
            embedding_status = 'FAILED',
            embedding_error = :error,
            embedding_updated_at = CURRENT_TIMESTAMP
        WHERE id = :id
        """, nativeQuery = true)
    void markEmbeddingFailed(
            @Param("id") String id,
            @Param("model") String model,
            @Param("dimensions") int dimensions,
            @Param("error") String error);

    /**
     * Counts indexed documents carrying a valid embedding matching the active model and dimension.
     */
    @Query(value = """
        SELECT COUNT(*) FROM documents
        WHERE embedding IS NOT NULL
          AND embedding_model = :model
          AND embedding_dimensions = :dimensions
          AND embedding_status = 'READY'
        """, nativeQuery = true)
    long countMatchingEmbeddedDocuments(@Param("model") String model, @Param("dimensions") int dimensions);

    /**
     * Legacy aggregate counter for embedded documents.
     */
    @Query(value = "SELECT COUNT(*) FROM documents WHERE embedding IS NOT NULL", nativeQuery = true)
    long countEmbeddedDocuments();

    /**
     * Cursor-paged batch of first-pass pending, stale, or model-mismatched documents
     * (excludes rows already recorded as FAILED for the exact target model/dimensions; those are retried via findFailedBackfillBatch).
     */
    @Query(value = """
        SELECT * FROM documents d
        WHERE (:afterId = '' OR d.id > :afterId)
          AND (
              d.embedding_model IS NULL
              OR d.embedding_model <> :model
              OR d.embedding_dimensions IS NULL
              OR d.embedding_dimensions <> :dimensions
              OR (d.embedding_status <> 'READY' AND d.embedding_status <> 'FAILED')
              OR (d.embedding IS NULL AND d.embedding_status = 'READY')
          )
        ORDER BY d.id ASC
        LIMIT :batchSize
        """, nativeQuery = true)
    List<DocumentEntity> findPendingBackfillBatch(
            @Param("afterId") String afterId,
            @Param("model") String model,
            @Param("dimensions") int dimensions,
            @Param("batchSize") int batchSize);

    /**
     * Cursor-paged batch of FAILED records eligible for retry under the active model and dimensions.
     */
    @Query(value = """
        SELECT * FROM documents d
        WHERE (:afterId = '' OR d.id > :afterId)
          AND d.embedding_status = 'FAILED'
          AND d.embedding_model = :model
          AND d.embedding_dimensions = :dimensions
        ORDER BY d.id ASC
        LIMIT :batchSize
        """, nativeQuery = true)
    List<DocumentEntity> findFailedBackfillBatch(
            @Param("afterId") String afterId,
            @Param("model") String model,
            @Param("dimensions") int dimensions,
            @Param("batchSize") int batchSize);

    /**
     * Counts all incomplete documents (both unattempted/stale AND FAILED) for active model/dimensions.
     */
    @Query(value = """
        SELECT COUNT(*) FROM documents d
        WHERE d.embedding IS NULL
           OR d.embedding_model IS NULL
           OR d.embedding_model <> :model
           OR d.embedding_dimensions IS NULL
           OR d.embedding_dimensions <> :dimensions
           OR d.embedding_status <> 'READY'
        """, nativeQuery = true)
    long countPendingBackfill(@Param("model") String model, @Param("dimensions") int dimensions);

    /**
     * Counts documents currently in FAILED status for the target model and dimensions.
     */
    @Query(value = """
        SELECT COUNT(*) FROM documents d
        WHERE d.embedding_status = 'FAILED'
          AND d.embedding_model = :model
          AND d.embedding_dimensions = :dimensions
        """, nativeQuery = true)
    long countFailedBackfill(@Param("model") String model, @Param("dimensions") int dimensions);
}
