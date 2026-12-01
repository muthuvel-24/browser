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
     * PostgreSQL pgvector cosine similarity retrieval using HNSW index (`<=>` cosine distance).
     * Cosine similarity = 1.0 - cosine_distance. Only returns documents with persisted embeddings.
     */
    @Query(value = """
        SELECT d.id, d.url, d.title, d.snippet, d.content, d.domain, d.indexed_at,
               (1.0 - (d.embedding <=> CAST(:queryEmbedding AS vector))) as cosine_similarity
        FROM documents d
        WHERE d.embedding IS NOT NULL
        ORDER BY d.embedding <=> CAST(:queryEmbedding AS vector) ASC
        LIMIT :limit
        """, nativeQuery = true)
    List<Object[]> searchVector(@Param("queryEmbedding") String queryEmbedding, @Param("limit") int limit);

    /**
     * Persists a dense vector embedding into the pgvector column for an indexed document.
     */
    @Modifying
    @Transactional
    @Query(value = "UPDATE documents SET embedding = CAST(:embeddingVector AS vector) WHERE id = :id", nativeQuery = true)
    void updateEmbedding(@Param("id") String id, @Param("embeddingVector") String embeddingVector);

    /**
     * Counts how many indexed documents currently carry a stored pgvector embedding.
     */
    @Query(value = "SELECT COUNT(*) FROM documents WHERE embedding IS NOT NULL", nativeQuery = true)
    long countEmbeddedDocuments();
}
