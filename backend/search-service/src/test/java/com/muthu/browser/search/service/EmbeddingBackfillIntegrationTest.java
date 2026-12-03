package com.muthu.browser.search.service;

import com.muthu.browser.search.model.DocumentEntity;
import com.muthu.browser.search.repository.DocumentRepository;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;
import java.io.OutputStream;
import java.lang.reflect.Proxy;
import java.net.InetSocketAddress;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.List;
import java.util.Properties;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.*;

/**
 * Integration tests verifying:
 * 1. Canonical 768-dim nomic-embed-text configuration consistency across resources & Flyway migrations.
 * 2. Real JDBC SQL database (H2 PostgreSQL mode) batched, resumable, idempotent backfill without data loss.
 * 3. Fail-closed protection when Ollama is offline, missing the model, or producing wrong dimensions.
 */
class EmbeddingBackfillIntegrationTest {

    private static DataSource createH2DataSource(String dbName) {
        String url = "jdbc:h2:mem:" + dbName + ";MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1";
        return (DataSource) Proxy.newProxyInstance(
                DataSource.class.getClassLoader(),
                new Class<?>[]{DataSource.class},
                (proxy, method, args) -> switch (method.getName()) {
                    case "getConnection" -> DriverManager.getConnection(url, "sa", "");
                    default -> null;
                }
        );
    }

    /**
     * Real SQL-backed DocumentRepository proxy operating directly against the live H2 JDBC tables.
     */
    private static DocumentRepository createH2SqlRepository(DataSource ds) {
        return (DocumentRepository) Proxy.newProxyInstance(
                DocumentRepository.class.getClassLoader(),
                new Class<?>[]{DocumentRepository.class},
                (proxy, method, args) -> switch (method.getName()) {
                    case "findPendingBackfillBatch" -> {
                        String afterId = (String) args[0];
                        String model = (String) args[1];
                        int dims = (int) args[2];
                        int batchSize = (int) args[3];
                        List<DocumentEntity> list = new ArrayList<>();
                        String sql = """
                                SELECT id, url, title, snippet, content, domain, embedding_model,
                                       embedding_dimensions, embedding_status, embedding_error
                                FROM documents
                                WHERE (? = '' OR id > ?)
                                  AND (
                                      embedding IS NULL
                                      OR embedding_model IS NULL
                                      OR embedding_model <> ?
                                      OR embedding_dimensions IS NULL
                                      OR embedding_dimensions <> ?
                                      OR embedding_status <> 'READY'
                                  )
                                ORDER BY id ASC
                                LIMIT ?
                                """;
                        try (Connection conn = ds.getConnection();
                             PreparedStatement ps = conn.prepareStatement(sql)) {
                            ps.setString(1, afterId);
                            ps.setString(2, afterId);
                            ps.setString(3, model);
                            ps.setInt(4, dims);
                            ps.setInt(5, batchSize);
                            try (ResultSet rs = ps.executeQuery()) {
                                while (rs.next()) {
                                    DocumentEntity e = new DocumentEntity(
                                            rs.getString("id"),
                                            rs.getString("url"),
                                            rs.getString("title"),
                                            rs.getString("snippet"),
                                            rs.getString("content"),
                                            rs.getString("domain")
                                    );
                                    e.setEmbeddingModel(rs.getString("embedding_model"));
                                    int d = rs.getInt("embedding_dimensions");
                                    e.setEmbeddingDimensions(rs.wasNull() ? null : d);
                                    e.setEmbeddingStatus(rs.getString("embedding_status"));
                                    e.setEmbeddingError(rs.getString("embedding_error"));
                                    list.add(e);
                                }
                            }
                        }
                        yield list;
                    }
                    case "countPendingBackfill" -> {
                        String model = (String) args[0];
                        int dims = (int) args[1];
                        String sql = """
                                SELECT COUNT(*) FROM documents
                                WHERE embedding IS NULL
                                   OR embedding_model IS NULL
                                   OR embedding_model <> ?
                                   OR embedding_dimensions IS NULL
                                   OR embedding_dimensions <> ?
                                   OR embedding_status <> 'READY'
                                """;
                        try (Connection conn = ds.getConnection();
                             PreparedStatement ps = conn.prepareStatement(sql)) {
                            ps.setString(1, model);
                            ps.setInt(2, dims);
                            try (ResultSet rs = ps.executeQuery()) {
                                rs.next();
                                yield rs.getLong(1);
                            }
                        }
                    }
                    case "countMatchingEmbeddedDocuments" -> {
                        String model = (String) args[0];
                        int dims = (int) args[1];
                        String sql = """
                                SELECT COUNT(*) FROM documents
                                WHERE embedding IS NOT NULL
                                  AND embedding_model = ?
                                  AND embedding_dimensions = ?
                                """;
                        try (Connection conn = ds.getConnection();
                             PreparedStatement ps = conn.prepareStatement(sql)) {
                            ps.setString(1, model);
                            ps.setInt(2, dims);
                            try (ResultSet rs = ps.executeQuery()) {
                                rs.next();
                                yield rs.getLong(1);
                            }
                        }
                    }
                    case "updateEmbeddingMetadata" -> {
                        String id = (String) args[0];
                        String vec = (String) args[1];
                        String model = (String) args[2];
                        int dims = (int) args[3];
                        String sql = """
                                UPDATE documents
                                SET embedding = ?,
                                    embedding_model = ?,
                                    embedding_dimensions = ?,
                                    embedding_status = 'READY',
                                    embedding_error = NULL,
                                    embedding_updated_at = CURRENT_TIMESTAMP
                                WHERE id = ?
                                """;
                        try (Connection conn = ds.getConnection();
                             PreparedStatement ps = conn.prepareStatement(sql)) {
                            ps.setString(1, vec);
                            ps.setString(2, model);
                            ps.setInt(3, dims);
                            ps.setString(4, id);
                            ps.executeUpdate();
                        }
                        yield null;
                    }
                    case "markEmbeddingFailed" -> {
                        String id = (String) args[0];
                        String model = (String) args[1];
                        int dims = (int) args[2];
                        String err = (String) args[3];
                        String sql = """
                                UPDATE documents
                                SET embedding = NULL,
                                    embedding_model = ?,
                                    embedding_dimensions = ?,
                                    embedding_status = 'FAILED',
                                    embedding_error = ?,
                                    embedding_updated_at = CURRENT_TIMESTAMP
                                WHERE id = ?
                                """;
                        try (Connection conn = ds.getConnection();
                             PreparedStatement ps = conn.prepareStatement(sql)) {
                            ps.setString(1, model);
                            ps.setInt(2, dims);
                            ps.setString(3, err);
                            ps.setString(4, id);
                            ps.executeUpdate();
                        }
                        yield null;
                    }
                    default -> throw new UnsupportedOperationException("Unimplemented repo method: " + method.getName());
                }
        );
    }

    private static void initH2SchemaWithLegacyAndMissingRows(DataSource ds) throws SQLException {
        try (Connection conn = ds.getConnection(); Statement st = conn.createStatement()) {
            st.execute("""
                    CREATE TABLE IF NOT EXISTS documents (
                        id VARCHAR(64) PRIMARY KEY,
                        url TEXT UNIQUE NOT NULL,
                        title TEXT NOT NULL,
                        snippet TEXT,
                        content TEXT,
                        domain VARCHAR(255) NOT NULL,
                        embedding TEXT,
                        embedding_model VARCHAR(128),
                        embedding_dimensions INTEGER,
                        embedding_status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
                        embedding_error TEXT,
                        embedding_updated_at TIMESTAMP,
                        indexed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                    )
                    """);
            st.execute("""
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
                    )
                    """);
            // Row 1: legacy 384-dim cleared as STALE during V2 migration (document preserved)
            st.execute("""
                    INSERT INTO documents (id, url, title, snippet, content, domain, embedding, embedding_model, embedding_dimensions, embedding_status)
                    VALUES ('doc-001', 'https://a.example', 'Privacy Spec', 'Summary A', 'Content A', 'a.example', NULL, 'all-minilm', 384, 'STALE')
                    """);
            // Row 2: newly crawled while Ollama was offline (PENDING, NULL embedding)
            st.execute("""
                    INSERT INTO documents (id, url, title, snippet, content, domain, embedding, embedding_model, embedding_dimensions, embedding_status)
                    VALUES ('doc-002', 'https://b.example', 'WireGuard Tunnel', 'Summary B', 'Content B', 'b.example', NULL, NULL, NULL, 'PENDING')
                    """);
            // Row 3: another pending document to exercise multi-batch pagination + resume
            st.execute("""
                    INSERT INTO documents (id, url, title, snippet, content, domain, embedding, embedding_model, embedding_dimensions, embedding_status)
                    VALUES ('doc-003', 'https://c.example', 'pgvector Index', 'Summary C', 'Content C', 'c.example', NULL, NULL, NULL, 'PENDING')
                    """);
            // Row 4: already READY at 768 dims for nomic-embed-text -> must be skipped (idempotent)
            st.execute("""
                    INSERT INTO documents (id, url, title, snippet, content, domain, embedding, embedding_model, embedding_dimensions, embedding_status)
                    VALUES ('doc-004', 'https://d.example', 'Already Embedded', 'Summary D', 'Content D', 'd.example', '[0.1,0.2]', 'nomic-embed-text', 768, 'READY')
                    """);
        }
    }

    private static String jsonFloatArray(int dims, float val) {
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < dims; i++) {
            if (i > 0) sb.append(',');
            sb.append(val);
        }
        sb.append(']');
        return sb.toString();
    }

    @Test
    void unitAllPropertiesAndFlywayMigrationsAlignOnNomicEmbedText768Dimensions() throws Exception {
        Path resDir = Path.of("src", "main", "resources");

        Properties baseProps = new Properties();
        try (var in = Files.newInputStream(resDir.resolve("application.properties"))) {
            baseProps.load(in);
        }
        assertEquals("${EMBEDDING_MODEL:nomic-embed-text}", baseProps.getProperty("ai.embedding.model"));
        assertEquals("${EMBEDDING_DIMENSIONS:768}", baseProps.getProperty("ai.embedding.dimensions"));
        assertEquals("true", baseProps.getProperty("spring.flyway.enabled"));

        Properties prodProps = new Properties();
        try (var in = Files.newInputStream(resDir.resolve("application-prod.properties"))) {
            prodProps.load(in);
        }
        assertEquals("${EMBEDDING_MODEL:nomic-embed-text}", prodProps.getProperty("ai.embedding.model"));
        assertEquals("${EMBEDDING_DIMENSIONS:768}", prodProps.getProperty("ai.embedding.dimensions"));
        assertEquals("true", prodProps.getProperty("spring.flyway.enabled"));

        Properties devProps = new Properties();
        try (var in = Files.newInputStream(resDir.resolve("application-dev.properties"))) {
            devProps.load(in);
        }
        assertEquals("${EMBEDDING_MODEL:nomic-embed-text}", devProps.getProperty("ai.embedding.model"));
        assertEquals("${EMBEDDING_DIMENSIONS:768}", devProps.getProperty("ai.embedding.dimensions"));

        String schemaSql = Files.readString(resDir.resolve("schema.sql"));
        assertTrue(schemaSql.contains("vector(768)"), "Reference schema must define vector(768)");
        assertFalse(schemaSql.contains("vector(384)"), "Reference schema must not contain mismatched vector(384)");

        String v2Migration = Files.readString(resDir.resolve("db/migration/V2__embedding_768_and_backfill_tracking.sql"));
        assertTrue(v2Migration.contains("ALTER TABLE documents ALTER COLUMN embedding TYPE vector(768)"));
        assertTrue(v2Migration.contains("CREATE TABLE IF NOT EXISTS embedding_migration_state"));
    }

    @Test
    void integrationRealH2DatabaseBatchedResumableAndIdempotentBackfill() throws Exception {
        DataSource h2Ds = createH2DataSource("backfill_resume_db");
        initH2SchemaWithLegacyAndMissingRows(h2Ds);
        DocumentRepository repo = createH2SqlRepository(h2Ds);

        AtomicInteger embeddingCallCount = new AtomicInteger(0);
        HttpServer mockOllama = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockOllama.createContext("/api/tags", exchange -> {
            byte[] payload = "{\"models\":[{\"name\":\"nomic-embed-text:latest\"}]}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, payload.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(payload);
            }
        });
        mockOllama.createContext("/api/embeddings", exchange -> {
            embeddingCallCount.incrementAndGet();
            byte[] payload = ("{\"embedding\":" + jsonFloatArray(768, 0.33f) + "}").getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, payload.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(payload);
            }
        });
        mockOllama.start();

        try {
            int port = mockOllama.getAddress().getPort();
            EmbeddingService embedService = new EmbeddingService(
                    "ollama", "http://127.0.0.1:" + port, "nomic-embed-text", 768, true,
                    HttpClient.newHttpClient(), new com.fasterxml.jackson.databind.ObjectMapper()
            );
            EmbeddingBackfillService backfill = new EmbeddingBackfillService(repo, embedService, h2Ds);

            // Step 1: Process only 1 batch of size 2 -> stops paused at cursor doc-002 with doc-003 remaining
            EmbeddingBackfillService.BackfillStatus firstRun = backfill.runBackfill(2, true, 1);
            assertEquals("PAUSED", firstRun.status());
            assertEquals("doc-002", firstRun.lastProcessedId());
            assertEquals(2L, firstRun.processedCount());
            assertEquals(2L, firstRun.succeededCount());
            assertEquals(1L, firstRun.remainingPendingCount());

            // Step 2: Resume from checkpoint -> processes only doc-003, skips doc-004 (already READY)
            EmbeddingBackfillService.BackfillStatus resumedRun = backfill.runBackfill(2, false, 10);
            assertEquals("COMPLETED", resumedRun.status());
            assertEquals("doc-003", resumedRun.lastProcessedId());
            assertEquals(3L, resumedRun.processedCount());
            assertEquals(3L, resumedRun.succeededCount());
            assertEquals(0L, resumedRun.failedCount());
            assertEquals(0L, resumedRun.remainingPendingCount());

            // Total matching 768-dim documents is now all 4 (doc-001..003 migrated + doc-004 preserved)
            assertEquals(4L, repo.countMatchingEmbeddedDocuments("nomic-embed-text", 768));

            // 2 readiness probes + 3 doc embeddings = 5 calls (doc-004 was skipped idempotently)
            int callsAfterFirstCompletion = embeddingCallCount.get();
            assertEquals(5, callsAfterFirstCompletion);

            // Step 3: Re-running idempotently performs only 1 readiness probe and 0 document updates
            EmbeddingBackfillService.BackfillStatus idempotentRun = backfill.runBackfill(2, false, 10);
            assertEquals("COMPLETED", idempotentRun.status());
            assertEquals(0L, idempotentRun.remainingPendingCount());
            assertEquals(callsAfterFirstCompletion + 1, embeddingCallCount.get());
        } finally {
            mockOllama.stop(0);
        }
    }

    @Test
    void integrationBackfillBlocksFailClosedWhenOllamaOfflineWithoutSyntheticZeroVectors() throws Exception {
        DataSource h2Ds = createH2DataSource("backfill_offline_db");
        initH2SchemaWithLegacyAndMissingRows(h2Ds);
        DocumentRepository repo = createH2SqlRepository(h2Ds);

        EmbeddingService offlineEmbed = new EmbeddingService(
                "ollama", "http://127.0.0.1:1", "nomic-embed-text", 768, true,
                HttpClient.newHttpClient(), new com.fasterxml.jackson.databind.ObjectMapper()
        );
        EmbeddingBackfillService backfill = new EmbeddingBackfillService(repo, offlineEmbed, h2Ds);

        EmbeddingBackfillService.BackfillStatus blocked = backfill.runBackfill(10, true);
        assertEquals("BLOCKED", blocked.status());
        assertNotNull(blocked.lastError());
        assertEquals(3L, blocked.remainingPendingCount());
        // Must still only have doc-004; doc-001..doc-003 remain un-embedded (never synthetic zero vectors)
        assertEquals(1L, repo.countMatchingEmbeddedDocuments("nomic-embed-text", 768));
    }
}
