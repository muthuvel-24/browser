package com.muthu.browser.search.service;

import com.muthu.browser.search.model.DocumentEntity;
import com.muthu.browser.search.repository.DocumentRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

import javax.sql.DataSource;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Resumable, batched, idempotent vector backfill coordinator for existing `documents` rows.
 *
 * Guarantees:
 * 1. Fails closed when the configured embedding provider/model/dimensions are not ready.
 * 2. Processes cursor-paginated batches (`id > last_processed_id`) so interrupted jobs resume cleanly.
 * 3. Persists progress checkpoints (`last_processed_id`, `processed_count`, `succeeded_count`, `failed_count`,
 *    `status`) in `embedding_migration_state`.
 * 4. Never fabricates synthetic zero vectors when an embedding request fails.
 */
@Service
public class EmbeddingBackfillService {

    private static final Logger log = LoggerFactory.getLogger(EmbeddingBackfillService.class);
    public static final String MIGRATION_JOB_ID = "active-embedding-migration";
    public static final int DEFAULT_BATCH_SIZE = 25;

    private final DocumentRepository documentRepository;
    private final EmbeddingService embeddingService;
    private final DataSource dataSource;
    private final AtomicBoolean running = new AtomicBoolean(false);

    public record BackfillStatus(
            String status,
            String targetModel,
            int targetDimensions,
            String lastProcessedId,
            long processedCount,
            long succeededCount,
            long failedCount,
            long remainingPendingCount,
            String lastError,
            Instant updatedAt
    ) {
        public Map<String, Object> toMap() {
            Map<String, Object> map = new LinkedHashMap<>();
            map.put("status", status);
            map.put("targetModel", targetModel);
            map.put("targetDimensions", targetDimensions);
            map.put("lastProcessedId", lastProcessedId);
            map.put("processedCount", processedCount);
            map.put("succeededCount", succeededCount);
            map.put("failedCount", failedCount);
            map.put("remainingPendingCount", remainingPendingCount);
            if (lastError != null) map.put("lastError", lastError);
            if (updatedAt != null) map.put("updatedAt", updatedAt.toString());
            return map;
        }
    }

    @Autowired
    public EmbeddingBackfillService(
            DocumentRepository documentRepository,
            EmbeddingService embeddingService,
            @Autowired(required = false) DataSource dataSource) {
        this.documentRepository = documentRepository;
        this.embeddingService = embeddingService;
        this.dataSource = dataSource;
    }

    /**
     * Runs batched resumable backfill synchronously and returns final checkpoint state.
     */
    public BackfillStatus runBackfill(int batchSize, boolean resetCursor) {
        return runBackfill(batchSize, resetCursor, Integer.MAX_VALUE);
    }

    /**
     * Bounded-batch variant (also supports deterministic resume/interruption testing with maxBatches).
     */
    public BackfillStatus runBackfill(int requestedBatchSize, boolean resetCursor, int maxBatches) {
        if (!running.compareAndSet(false, true)) {
            return getStatus();
        }
        try {
            String targetModel = embeddingService.getModel();
            int targetDims = embeddingService.getExpectedDimensions();

            EmbeddingService.EmbeddingReadiness readiness = embeddingService.checkReadiness();
            if (!readiness.isReady()) {
                BackfillStatus current = loadCheckpoint(targetModel, targetDims);
                String err = "Backfill aborted: " + readiness.statusDetail();
                saveCheckpoint("BLOCKED", targetModel, targetDims,
                        resetCursor ? null : current.lastProcessedId(),
                        resetCursor ? 0 : current.processedCount(),
                        resetCursor ? 0 : current.succeededCount(),
                        resetCursor ? 0 : current.failedCount(),
                        err, false);
                return getStatus();
            }

            BackfillStatus existing = loadCheckpoint(targetModel, targetDims);
            boolean modelChanged = !targetModel.equals(existing.targetModel())
                    || targetDims != existing.targetDimensions();

            String cursorId = (resetCursor || modelChanged) ? "" : nonNull(existing.lastProcessedId());
            long processed = (resetCursor || modelChanged) ? 0L : existing.processedCount();
            long succeeded = (resetCursor || modelChanged) ? 0L : existing.succeededCount();
            long failed = (resetCursor || modelChanged) ? 0L : existing.failedCount();
            String lastError = null;

            int safeBatchSize = Math.max(1, Math.min(requestedBatchSize > 0 ? requestedBatchSize : DEFAULT_BATCH_SIZE, 200));
            saveCheckpoint("RUNNING", targetModel, targetDims, cursorId, processed, succeeded, failed, null, false);

            int batchesExecuted = 0;
            boolean pausedEarly = false;

            while (batchesExecuted < maxBatches) {
                if (Thread.currentThread().isInterrupted()) {
                    pausedEarly = true;
                    lastError = "Backfill interrupted cleanly at cursor '" + cursorId + "'";
                    break;
                }

                List<DocumentEntity> batch = documentRepository.findPendingBackfillBatch(
                        cursorId, targetModel, targetDims, safeBatchSize);
                if (batch == null || batch.isEmpty()) {
                    break;
                }

                batchesExecuted++;
                for (DocumentEntity doc : batch) {
                    if (Thread.currentThread().isInterrupted()) {
                        pausedEarly = true;
                        lastError = "Backfill interrupted during batch at cursor '" + cursorId + "'";
                        break;
                    }

                    cursorId = doc.getId();
                    processed++;

                    String inputText = buildEmbedText(doc);
                    if (inputText.isBlank()) {
                        failed++;
                        lastError = "Document " + doc.getId() + " has no indexable text";
                        documentRepository.markEmbeddingFailed(doc.getId(), targetModel, targetDims, lastError);
                        continue;
                    }

                    EmbeddingService.EmbeddingProbeOutcome outcome = embeddingService.probeEmbedding(inputText);
                    if (outcome.vector().isPresent()) {
                        String vectorLiteral = EmbeddingService.toPgVectorLiteral(outcome.vector().get());
                        documentRepository.updateEmbeddingMetadata(doc.getId(), vectorLiteral, targetModel, targetDims);
                        succeeded++;
                    } else {
                        failed++;
                        lastError = outcome.errorDetail() != null
                                ? outcome.errorDetail()
                                : "Embedding generation failed";
                        documentRepository.markEmbeddingFailed(doc.getId(), targetModel, targetDims, lastError);
                    }
                }

                saveCheckpoint(pausedEarly ? "PAUSED" : "RUNNING",
                        targetModel, targetDims, cursorId, processed, succeeded, failed, lastError, false);

                if (pausedEarly) {
                    break;
                }
            }

            long remaining = documentRepository.countPendingBackfill(targetModel, targetDims);
            String finalState;
            if (pausedEarly || (batchesExecuted >= maxBatches && remaining > 0)) {
                finalState = "PAUSED";
            } else if (remaining == 0 && failed == 0) {
                finalState = "COMPLETED";
            } else if (remaining == 0) {
                finalState = "COMPLETED_WITH_ERRORS";
            } else {
                finalState = "PARTIAL";
            }

            saveCheckpoint(finalState, targetModel, targetDims, cursorId, processed, succeeded, failed,
                    lastError, "COMPLETED".equals(finalState) || "COMPLETED_WITH_ERRORS".equals(finalState));
            return getStatus();
        } catch (Exception e) {
            log.error("Embedding backfill terminated unexpectedly: {}", e.getMessage(), e);
            return getStatus();
        } finally {
            running.set(false);
        }
    }

    public BackfillStatus getStatus() {
        String targetModel = embeddingService != null ? embeddingService.getModel() : "nomic-embed-text";
        int targetDims = embeddingService != null ? embeddingService.getExpectedDimensions() : EmbeddingService.CANONICAL_EMBEDDING_DIMENSIONS;
        BackfillStatus cp = loadCheckpoint(targetModel, targetDims);
        long pending = 0;
        try {
            if (documentRepository != null) {
                pending = documentRepository.countPendingBackfill(targetModel, targetDims);
            }
        } catch (Exception ignored) {
            pending = -1;
        }
        return new BackfillStatus(
                cp.status(),
                cp.targetModel(),
                cp.targetDimensions(),
                cp.lastProcessedId(),
                cp.processedCount(),
                cp.succeededCount(),
                cp.failedCount(),
                pending,
                cp.lastError(),
                cp.updatedAt()
        );
    }

    /**
     * Inspects PostgreSQL `documents.embedding` column vector dimensionality when available.
     * Returns null on non-PostgreSQL connections (e.g. H2).
     */
    public Integer querySchemaVectorDimensions() {
        if (dataSource == null) return null;
        final String sql = """
                SELECT format_type(a.atttypid, a.atttypmod) AS vec_type
                FROM pg_attribute a
                JOIN pg_class c ON a.attrelid = c.oid
                JOIN pg_namespace n ON c.relnamespace = n.oid
                WHERE c.relname = 'documents'
                  AND a.attname = 'embedding'
                  AND NOT a.attisdropped
                  AND n.nspname = current_schema()
                """;
        try (Connection conn = dataSource.getConnection();
             PreparedStatement ps = conn.prepareStatement(sql);
             ResultSet rs = ps.executeQuery()) {
            if (rs.next()) {
                String typeName = rs.getString(1);
                if (typeName != null && typeName.startsWith("vector(") && typeName.endsWith(")")) {
                    return Integer.parseInt(typeName.substring(7, typeName.length() - 1));
                }
            }
        } catch (Exception ignored) {
            // Non-PostgreSQL DB (or unit mock) does not expose pg_attribute
        }
        return null;
    }

    private String buildEmbedText(DocumentEntity doc) {
        String title = doc.getTitle() != null ? doc.getTitle().trim() : "";
        String content = doc.getContent() != null ? doc.getContent().trim() : "";
        if (title.isEmpty()) return content;
        if (content.isEmpty()) return title;
        return title + "\n" + content;
    }

    private BackfillStatus loadCheckpoint(String defaultModel, int defaultDims) {
        if (dataSource == null) {
            return new BackfillStatus("IDLE", defaultModel, defaultDims, "", 0, 0, 0, 0, null, Instant.now());
        }
        final String sql = """
                SELECT status, target_model, target_dimensions, last_processed_id,
                       processed_count, succeeded_count, failed_count, last_error, updated_at
                FROM embedding_migration_state
                WHERE id = ?
                """;
        try (Connection conn = dataSource.getConnection();
             PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, MIGRATION_JOB_ID);
            try (ResultSet rs = ps.executeQuery()) {
                if (rs.next()) {
                    Timestamp ts = rs.getTimestamp("updated_at");
                    return new BackfillStatus(
                            rs.getString("status"),
                            rs.getString("target_model"),
                            rs.getInt("target_dimensions"),
                            rs.getString("last_processed_id"),
                            rs.getLong("processed_count"),
                            rs.getLong("succeeded_count"),
                            rs.getLong("failed_count"),
                            0,
                            rs.getString("last_error"),
                            ts != null ? ts.toInstant() : Instant.now()
                    );
                }
            }
        } catch (Exception ignored) {
            // Table may not exist yet in unit-mock contexts
        }
        return new BackfillStatus("IDLE", defaultModel, defaultDims, "", 0, 0, 0, 0, null, Instant.now());
    }

    private void saveCheckpoint(
            String status,
            String targetModel,
            int targetDimensions,
            String lastProcessedId,
            long processedCount,
            long succeededCount,
            long failedCount,
            String lastError,
            boolean completed) {
        if (dataSource == null) return;
        Instant now = Instant.now();
        Timestamp nowTs = Timestamp.from(now);
        final String updateSql = """
                UPDATE embedding_migration_state
                SET status = ?,
                    target_model = ?,
                    target_dimensions = ?,
                    last_processed_id = ?,
                    processed_count = ?,
                    succeeded_count = ?,
                    failed_count = ?,
                    last_error = ?,
                    updated_at = ?,
                    completed_at = ?
                WHERE id = ?
                """;
        final String insertSql = """
                INSERT INTO embedding_migration_state (
                    id, status, target_model, target_dimensions, last_processed_id,
                    processed_count, succeeded_count, failed_count, last_error,
                    started_at, updated_at, completed_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """;
        try (Connection conn = dataSource.getConnection()) {
            try (PreparedStatement up = conn.prepareStatement(updateSql)) {
                up.setString(1, status);
                up.setString(2, targetModel);
                up.setInt(3, targetDimensions);
                up.setString(4, lastProcessedId);
                up.setLong(5, processedCount);
                up.setLong(6, succeededCount);
                up.setLong(7, failedCount);
                up.setString(8, lastError);
                up.setTimestamp(9, nowTs);
                up.setTimestamp(10, completed ? nowTs : null);
                up.setString(11, MIGRATION_JOB_ID);
                int rows = up.executeUpdate();
                if (rows > 0) return;
            }
            try (PreparedStatement ins = conn.prepareStatement(insertSql)) {
                ins.setString(1, MIGRATION_JOB_ID);
                ins.setString(2, status);
                ins.setString(3, targetModel);
                ins.setInt(4, targetDimensions);
                ins.setString(5, lastProcessedId);
                ins.setLong(6, processedCount);
                ins.setLong(7, succeededCount);
                ins.setLong(8, failedCount);
                ins.setString(9, lastError);
                ins.setTimestamp(10, nowTs);
                ins.setTimestamp(11, nowTs);
                ins.setTimestamp(12, completed ? nowTs : null);
                ins.executeUpdate();
            }
        } catch (SQLException e) {
            log.debug("Checkpoint persistence skipped ({}): {}", MIGRATION_JOB_ID, e.getMessage());
        }
    }

    private static String nonNull(String s) {
        return s == null ? "" : s;
    }
}
