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
import java.util.Map;
import java.util.Properties;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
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
                        String sql = """
                                SELECT id, url, title, snippet, content, domain, embedding_model,
                                       embedding_dimensions, embedding_status, embedding_error
                                FROM documents
                                WHERE (? = '' OR id > ?)
                                  AND (
                                      embedding_model IS NULL
                                      OR embedding_model <> ?
                                      OR embedding_dimensions IS NULL
                                      OR embedding_dimensions <> ?
                                      OR (embedding_status <> 'READY' AND embedding_status <> 'FAILED')
                                      OR (embedding IS NULL AND embedding_status = 'READY')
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
                                yield extractDocumentEntities(rs);
                            }
                        }
                    }
                    case "findFailedBackfillBatch" -> {
                        String afterId = (String) args[0];
                        String model = (String) args[1];
                        int dims = (int) args[2];
                        int batchSize = (int) args[3];
                        String sql = """
                                SELECT id, url, title, snippet, content, domain, embedding_model,
                                       embedding_dimensions, embedding_status, embedding_error
                                FROM documents
                                WHERE (? = '' OR id > ?)
                                  AND embedding_status = 'FAILED'
                                  AND embedding_model = ?
                                  AND embedding_dimensions = ?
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
                                yield extractDocumentEntities(rs);
                            }
                        }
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
                                  AND embedding_status = 'READY'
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
                    case "countFailedBackfill" -> {
                        String model = (String) args[0];
                        int dims = (int) args[1];
                        String sql = """
                                SELECT COUNT(*) FROM documents
                                WHERE embedding_status = 'FAILED'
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

    private static List<DocumentEntity> extractDocumentEntities(ResultSet rs) throws SQLException {
        List<DocumentEntity> list = new ArrayList<>();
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
        return list;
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

    @Test
    void integrationSingleDocumentFailureThenRetrySucceedsWithoutReembeddingReadyRows() throws Exception {
        DataSource h2Ds = createH2DataSource("backfill_retry_single_db");
        initH2SchemaWithLegacyAndMissingRows(h2Ds);
        DocumentRepository repo = createH2SqlRepository(h2Ds);

        AtomicBoolean failDoc2 = new AtomicBoolean(true);
        Map<String, AtomicInteger> docCalls = new ConcurrentHashMap<>();
        HttpServer mockOllama = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockOllama.createContext("/api/tags", exchange -> {
            byte[] payload = "{\"models\":[{\"name\":\"nomic-embed-text:latest\"}]}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, payload.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(payload);
            }
        });
        mockOllama.createContext("/api/embeddings", exchange -> {
            String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            String key = classifyPrompt(body);
            docCalls.computeIfAbsent(key, k -> new AtomicInteger(0)).incrementAndGet();

            if ("doc-002".equals(key) && failDoc2.get()) {
                byte[] err = "{\"error\":\"transient doc-002 parse failure\"}".getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(500, err.length);
                try (OutputStream os = exchange.getResponseBody()) {
                    os.write(err);
                }
                return;
            }
            byte[] payload = ("{\"embedding\":" + jsonFloatArray(768, 0.25f) + "}").getBytes(StandardCharsets.UTF_8);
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

            // Run 1: doc-002 fails transiently; doc-001 & doc-003 succeed; cursor reaches doc-003.
            // Failed record stays visible in remainingPendingCount and failedCount.
            EmbeddingBackfillService.BackfillStatus run1 = backfill.runBackfill(2, true);
            assertEquals("COMPLETED_WITH_ERRORS", run1.status());
            assertEquals("doc-003", run1.lastProcessedId());
            assertEquals(1L, run1.failedCount());
            assertEquals(1L, run1.remainingPendingCount());
            assertEquals(3L, repo.countMatchingEmbeddedDocuments("nomic-embed-text", 768));
            assertEquals(1, docCalls.get("doc-002").get(), "Failed doc-002 must not be retried infinitely inside Run 1");

            // Provider fixes transient issue; simulate resumed run (resetCursor = false)
            failDoc2.set(false);
            EmbeddingBackfillService.BackfillStatus run2 = backfill.runBackfill(2, false);
            assertEquals("COMPLETED", run2.status());
            assertEquals(0L, run2.failedCount());
            assertEquals(0L, run2.remainingPendingCount());
            assertEquals(4L, repo.countMatchingEmbeddedDocuments("nomic-embed-text", 768));

            // doc-001 & doc-003 must remain at 1 total embedding call each; doc-004 never called
            assertEquals(1, docCalls.get("doc-001").get());
            assertEquals(1, docCalls.get("doc-003").get());
            assertNull(docCalls.get("doc-004"));
            assertEquals(2, docCalls.get("doc-002").get());
        } finally {
            mockOllama.stop(0);
        }
    }

    @Test
    void integrationMidBatchOllamaOutageHaltsAndRecoversAfterServiceRestart() throws Exception {
        DataSource h2Ds = createH2DataSource("backfill_mid_outage_restart_db");
        initH2SchemaWithLegacyAndMissingRows(h2Ds);
        DocumentRepository repo = createH2SqlRepository(h2Ds);

        AtomicBoolean ollamaUp = new AtomicBoolean(true);
        AtomicBoolean crashOnceOnDoc2 = new AtomicBoolean(true);
        Map<String, AtomicInteger> docCalls = new ConcurrentHashMap<>();
        HttpServer mockOllama = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockOllama.createContext("/api/tags", exchange -> {
            if (!ollamaUp.get()) {
                byte[] err = "{\"error\":\"service restarting\"}".getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(503, err.length);
                try (OutputStream os = exchange.getResponseBody()) {
                    os.write(err);
                }
                return;
            }
            byte[] payload = "{\"models\":[{\"name\":\"nomic-embed-text:latest\"}]}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, payload.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(payload);
            }
        });
        mockOllama.createContext("/api/embeddings", exchange -> {
            String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            String key = classifyPrompt(body);
            docCalls.computeIfAbsent(key, k -> new AtomicInteger(0)).incrementAndGet();

            // Simulate Ollama crashing mid-batch once when doc-002 is requested
            if ("doc-002".equals(key) && crashOnceOnDoc2.getAndSet(false)) {
                ollamaUp.set(false);
            }
            if (!ollamaUp.get()) {
                byte[] err = "{\"error\":\"connection refused\"}".getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(503, err.length);
                try (OutputStream os = exchange.getResponseBody()) {
                    os.write(err);
                }
                return;
            }
            byte[] payload = ("{\"embedding\":" + jsonFloatArray(768, 0.41f) + "}").getBytes(StandardCharsets.UTF_8);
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
            EmbeddingBackfillService service1 = new EmbeddingBackfillService(repo, embedService, h2Ds);

            EmbeddingBackfillService.BackfillStatus blocked = service1.runBackfill(10, true);
            assertEquals("BLOCKED", blocked.status());
            assertEquals("doc-001", blocked.lastProcessedId(), "Cursor must halt at last READY doc and not skip doc-002");
            assertEquals(2L, blocked.remainingPendingCount());
            assertEquals(2L, repo.countMatchingEmbeddedDocuments("nomic-embed-text", 768));

            // Simulate full application/service restart with Ollama restored
            ollamaUp.set(true);
            EmbeddingBackfillService restartedService = new EmbeddingBackfillService(repo, embedService, h2Ds);
            EmbeddingBackfillService.BackfillStatus recovered = restartedService.runBackfill(10, false);
            assertEquals("COMPLETED", recovered.status());
            assertEquals("doc-003", recovered.lastProcessedId());
            assertEquals(0L, recovered.failedCount());
            assertEquals(0L, recovered.remainingPendingCount());
            assertEquals(4L, repo.countMatchingEmbeddedDocuments("nomic-embed-text", 768));
            assertEquals(1, docCalls.get("doc-001").get(), "doc-001 preserved across outage without re-embedding");
        } finally {
            mockOllama.stop(0);
        }
    }

    @Test
    void integrationMultiBatchMixedFailuresNoInfiniteRetryAndSafeRestartRecovery() throws Exception {
        DataSource h2Ds = createH2DataSource("backfill_multi_batch_mixed_db");
        initH2SchemaWithLegacyAndMissingRows(h2Ds);
        try (Connection conn = h2Ds.getConnection(); Statement st = conn.createStatement()) {
            st.execute("""
                    INSERT INTO documents (id, url, title, snippet, content, domain, embedding, embedding_model, embedding_dimensions, embedding_status)
                    VALUES ('doc-005', 'https://e.example', 'Permanent Fail Doc', 'Summary E', 'Content E', 'e.example', NULL, NULL, NULL, 'PENDING')
                    """);
            st.execute("""
                    INSERT INTO documents (id, url, title, snippet, content, domain, embedding, embedding_model, embedding_dimensions, embedding_status)
                    VALUES ('doc-006', 'https://f.example', 'Healthy Late Doc', 'Summary F', 'Content F', 'f.example', NULL, NULL, NULL, 'PENDING')
                    """);
        }
        DocumentRepository repo = createH2SqlRepository(h2Ds);

        AtomicBoolean failTransientDoc2 = new AtomicBoolean(true);
        Map<String, AtomicInteger> docCalls = new ConcurrentHashMap<>();
        HttpServer mockOllama = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockOllama.createContext("/api/tags", exchange -> {
            byte[] payload = "{\"models\":[{\"name\":\"nomic-embed-text:latest\"}]}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, payload.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(payload);
            }
        });
        mockOllama.createContext("/api/embeddings", exchange -> {
            String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            String key = classifyPrompt(body);
            docCalls.computeIfAbsent(key, k -> new AtomicInteger(0)).incrementAndGet();

            if ("doc-002".equals(key) && failTransientDoc2.get()) {
                byte[] err = "{\"error\":\"temporary timeout\"}".getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(500, err.length);
                try (OutputStream os = exchange.getResponseBody()) {
                    os.write(err);
                }
                return;
            }
            if ("doc-005".equals(key)) {
                byte[] err = "{\"error\":\"permanent malformed doc\"}".getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(400, err.length);
                try (OutputStream os = exchange.getResponseBody()) {
                    os.write(err);
                }
                return;
            }
            byte[] payload = ("{\"embedding\":" + jsonFloatArray(768, 0.52f) + "}").getBytes(StandardCharsets.UTF_8);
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
            EmbeddingBackfillService service1 = new EmbeddingBackfillService(repo, embedService, h2Ds);

            // Batch size 2 across 5 pending/stale docs -> multiple batches with doc-002 & doc-005 failing
            EmbeddingBackfillService.BackfillStatus run1 = service1.runBackfill(2, true);
            assertEquals("COMPLETED_WITH_ERRORS", run1.status());
            assertEquals(2L, run1.failedCount());
            assertEquals(2L, run1.remainingPendingCount());
            assertEquals(4L, repo.countMatchingEmbeddedDocuments("nomic-embed-text", 768));
            assertEquals(1, docCalls.get("doc-002").get());
            assertEquals(1, docCalls.get("doc-005").get());

            // Recover transient doc-002 while doc-005 still fails, using new service instance
            failTransientDoc2.set(false);
            EmbeddingBackfillService restarted = new EmbeddingBackfillService(repo, embedService, h2Ds);
            EmbeddingBackfillService.BackfillStatus run2 = restarted.runBackfill(2, false);
            assertEquals("COMPLETED_WITH_ERRORS", run2.status());
            assertEquals(1L, run2.failedCount());
            assertEquals(1L, run2.remainingPendingCount());
            assertEquals(5L, repo.countMatchingEmbeddedDocuments("nomic-embed-text", 768));

            // Healthy docs from Run 1 never re-embedded; each failed record retried at most once in Run 2
            assertEquals(1, docCalls.get("doc-001").get());
            assertEquals(1, docCalls.get("doc-003").get());
            assertEquals(1, docCalls.get("doc-006").get());
            assertNull(docCalls.get("doc-004"));
            assertEquals(2, docCalls.get("doc-002").get());
            assertEquals(2, docCalls.get("doc-005").get());
        } finally {
            mockOllama.stop(0);
        }
    }

    @Test
    void integrationInterruptedBackfillAndDimensionMismatchBehaveSafely() throws Exception {
        DataSource h2Ds = createH2DataSource("backfill_interrupt_mismatch_db");
        initH2SchemaWithLegacyAndMissingRows(h2Ds);
        DocumentRepository repo = createH2SqlRepository(h2Ds);

        Thread callerThread = Thread.currentThread();
        AtomicBoolean interruptOnceOnDoc2 = new AtomicBoolean(true);
        AtomicBoolean returnWrongDimsOnDoc3 = new AtomicBoolean(true);
        Map<String, AtomicInteger> docCalls = new ConcurrentHashMap<>();

        HttpServer mockOllama = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockOllama.createContext("/api/tags", exchange -> {
            byte[] payload = "{\"models\":[{\"name\":\"nomic-embed-text:latest\"}]}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, payload.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(payload);
            }
        });
        mockOllama.createContext("/api/embeddings", exchange -> {
            String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            String key = classifyPrompt(body);
            docCalls.computeIfAbsent(key, k -> new AtomicInteger(0)).incrementAndGet();

            if ("doc-002".equals(key) && interruptOnceOnDoc2.getAndSet(false)) {
                callerThread.interrupt();
                try {
                    Thread.sleep(60);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
                byte[] err = "{\"error\":\"interrupted\"}".getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(503, err.length);
                try (OutputStream os = exchange.getResponseBody()) {
                    os.write(err);
                }
                return;
            }

            if ("doc-003".equals(key) && returnWrongDimsOnDoc3.get()) {
                byte[] badDims = ("{\"embedding\":" + jsonFloatArray(384, 0.1f) + "}").getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(200, badDims.length);
                try (OutputStream os = exchange.getResponseBody()) {
                    os.write(badDims);
                }
                return;
            }

            byte[] payload = ("{\"embedding\":" + jsonFloatArray(768, 0.61f) + "}").getBytes(StandardCharsets.UTF_8);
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
            EmbeddingBackfillService service1 = new EmbeddingBackfillService(repo, embedService, h2Ds);

            // Step 1: Interrupt hits during doc-002 after doc-001 completes -> saves PAUSED cleanly at doc-001
            EmbeddingBackfillService.BackfillStatus interrupted = service1.runBackfill(10, true);
            Thread.interrupted(); // clear interrupt flag before continuing test
            assertEquals("PAUSED", interrupted.status());
            assertEquals("doc-001", interrupted.lastProcessedId());
            assertEquals(2L, interrupted.remainingPendingCount());
            assertEquals(2L, repo.countMatchingEmbeddedDocuments("nomic-embed-text", 768));

            // Step 2: Resume -> doc-002 embeds cleanly, then doc-003 returns wrong 384 dims -> BLOCKED without fake vector
            EmbeddingBackfillService service2 = new EmbeddingBackfillService(repo, embedService, h2Ds);
            EmbeddingBackfillService.BackfillStatus mismatchBlocked = service2.runBackfill(10, false);
            assertEquals("BLOCKED", mismatchBlocked.status());
            assertEquals("doc-002", mismatchBlocked.lastProcessedId());
            assertEquals(1L, mismatchBlocked.remainingPendingCount());
            assertEquals(3L, repo.countMatchingEmbeddedDocuments("nomic-embed-text", 768));

            // Step 3: Fix provider vector dims and resume -> doc-003 finishes without reprocessing doc-001 or doc-002
            returnWrongDimsOnDoc3.set(false);
            EmbeddingBackfillService service3 = new EmbeddingBackfillService(repo, embedService, h2Ds);
            EmbeddingBackfillService.BackfillStatus completed = service3.runBackfill(10, false);
            assertEquals("COMPLETED", completed.status());
            assertEquals("doc-003", completed.lastProcessedId());
            assertEquals(0L, completed.remainingPendingCount());
            assertEquals(4L, repo.countMatchingEmbeddedDocuments("nomic-embed-text", 768));
            assertEquals(1, docCalls.get("doc-001").get());
            assertEquals(2, docCalls.get("doc-002").get());
        } finally {
            Thread.interrupted();
            mockOllama.stop(0);
        }
    }

    @Test
    void integrationExceptionDuringRepoQueryOrPersistenceSavesBlockedAndResumesSafely() throws Exception {
        DataSource h2Ds = createH2DataSource("backfill_exception_recovery_db");
        initH2SchemaWithLegacyAndMissingRows(h2Ds);
        DocumentRepository realRepo = createH2SqlRepository(h2Ds);

        AtomicBoolean throwOnPendingQuery = new AtomicBoolean(true);
        AtomicBoolean throwOnDoc2Persist = new AtomicBoolean(false);
        DocumentRepository flakyRepo = (DocumentRepository) Proxy.newProxyInstance(
                DocumentRepository.class.getClassLoader(),
                new Class<?>[]{DocumentRepository.class},
                (proxy, method, args) -> {
                    if ("findPendingBackfillBatch".equals(method.getName()) && throwOnPendingQuery.getAndSet(false)) {
                        throw new IllegalStateException("Simulated repository read failure password=secret_db_pass");
                    }
                    if ("updateEmbeddingMetadata".equals(method.getName())
                            && "doc-002".equals(args[0])
                            && throwOnDoc2Persist.getAndSet(false)) {
                        throw new IllegalStateException("Simulated persistence write failure token=tok_live_999");
                    }
                    try {
                        return method.invoke(realRepo, args);
                    } catch (java.lang.reflect.InvocationTargetException ite) {
                        throw ite.getCause();
                    }
                }
        );

        Map<String, AtomicInteger> docCalls = new ConcurrentHashMap<>();
        HttpServer mockOllama = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockOllama.createContext("/api/tags", exchange -> {
            byte[] payload = "{\"models\":[{\"name\":\"nomic-embed-text:latest\"}]}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, payload.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(payload);
            }
        });
        mockOllama.createContext("/api/embeddings", exchange -> {
            String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            docCalls.computeIfAbsent(classifyPrompt(body), k -> new AtomicInteger(0)).incrementAndGet();
            byte[] payload = ("{\"embedding\":" + jsonFloatArray(768, 0.72f) + "}").getBytes(StandardCharsets.UTF_8);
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
            EmbeddingBackfillService service1 = new EmbeddingBackfillService(flakyRepo, embedService, h2Ds);

            // 1) Repo query throws right after RUNNING is saved -> checkpoint MUST become BLOCKED, not stuck RUNNING
            EmbeddingBackfillService.BackfillStatus queryBlocked = service1.runBackfill(10, true);
            assertEquals("BLOCKED", queryBlocked.status());
            assertEquals("", queryBlocked.lastProcessedId());
            assertEquals(3L, queryBlocked.remainingPendingCount());
            assertNotNull(queryBlocked.lastError());
            assertFalse(queryBlocked.lastError().contains("secret_db_pass"), "Sensitive credential text must be redacted");
            assertEquals("BLOCKED", service1.getStatus().status());

            // 2) Embedding persistence fails on doc-002 after doc-001 succeeded -> BLOCKED at last confirmed cursor doc-001
            throwOnDoc2Persist.set(true);
            EmbeddingBackfillService.BackfillStatus writeBlocked = service1.runBackfill(10, false);
            assertEquals("BLOCKED", writeBlocked.status());
            assertEquals("doc-001", writeBlocked.lastProcessedId());
            assertEquals(2L, writeBlocked.remainingPendingCount());
            assertNotNull(writeBlocked.lastError());
            assertFalse(writeBlocked.lastError().contains("tok_live_999"), "Sensitive token text must be redacted");
            assertEquals(2L, realRepo.countMatchingEmbeddedDocuments("nomic-embed-text", 768));

            // 3) Simulate service restart -> resumes cleanly from confirmed cursor doc-001 and finishes remaining docs
            EmbeddingBackfillService restarted = new EmbeddingBackfillService(realRepo, embedService, h2Ds);
            EmbeddingBackfillService.BackfillStatus resumed = restarted.runBackfill(10, false);
            assertEquals("COMPLETED", resumed.status());
            assertEquals("doc-003", resumed.lastProcessedId());
            assertEquals(0L, resumed.remainingPendingCount());
            assertEquals(4L, realRepo.countMatchingEmbeddedDocuments("nomic-embed-text", 768));
            assertEquals(1, docCalls.get("doc-001").get(), "doc-001 must not be re-embedded after restart");
        } finally {
            mockOllama.stop(0);
        }
    }

    @Test
    void integrationCheckpointPersistenceFailureAndThreadInterruptionHandledSafely() throws Exception {
        DataSource baseDs = createH2DataSource("backfill_checkpoint_fail_db");
        initH2SchemaWithLegacyAndMissingRows(baseDs);
        DocumentRepository realRepo = createH2SqlRepository(baseDs);

        AtomicInteger failCheckpointAfterCalls = new AtomicInteger(Integer.MAX_VALUE);
        AtomicInteger checkpointUpdates = new AtomicInteger(0);
        AtomicBoolean failAllCheckpointsAfterRunning = new AtomicBoolean(false);

        DataSource flakyCheckpointDs = (DataSource) Proxy.newProxyInstance(
                DataSource.class.getClassLoader(),
                new Class<?>[]{DataSource.class},
                (proxy, method, args) -> {
                    if ("getConnection".equals(method.getName())) {
                        Connection realConn = baseDs.getConnection();
                        return Proxy.newProxyInstance(
                                Connection.class.getClassLoader(),
                                new Class<?>[]{Connection.class},
                                (cProxy, cMethod, cArgs) -> {
                                    if ("prepareStatement".equals(cMethod.getName()) && cArgs.length > 0) {
                                        String sql = String.valueOf(cArgs[0]);
                                        boolean isCheckpointWrite = sql.contains("embedding_migration_state")
                                                && (sql.contains("UPDATE") || sql.contains("INSERT"));
                                        if (isCheckpointWrite) {
                                            int n = checkpointUpdates.incrementAndGet();
                                            if (n > failCheckpointAfterCalls.get() || (failAllCheckpointsAfterRunning.get() && n >= 2)) {
                                                throw new SQLException("Simulated checkpoint write failure");
                                            }
                                        }
                                    }
                                    try {
                                        return cMethod.invoke(realConn, cArgs);
                                    } catch (java.lang.reflect.InvocationTargetException ite) {
                                        throw ite.getCause();
                                    }
                                }
                        );
                    }
                    return null;
                }
        );

        HttpServer mockOllama = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockOllama.createContext("/api/tags", exchange -> {
            byte[] payload = "{\"models\":[{\"name\":\"nomic-embed-text:latest\"}]}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, payload.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(payload);
            }
        });
        mockOllama.createContext("/api/embeddings", exchange -> {
            byte[] payload = ("{\"embedding\":" + jsonFloatArray(768, 0.81f) + "}").getBytes(StandardCharsets.UTF_8);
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

            // A) Thread interruption inside repository/batch throws wrapped InterruptedException -> saves PAUSED cleanly
            DocumentRepository interruptingRepo = (DocumentRepository) Proxy.newProxyInstance(
                    DocumentRepository.class.getClassLoader(),
                    new Class<?>[]{DocumentRepository.class},
                    (proxy, method, args) -> {
                        if ("findPendingBackfillBatch".equals(method.getName())) {
                            throw new RuntimeException("Wrapped interrupt during query", new InterruptedException("shutdown"));
                        }
                        try {
                            return method.invoke(realRepo, args);
                        } catch (java.lang.reflect.InvocationTargetException ite) {
                            throw ite.getCause();
                        }
                    }
            );
            EmbeddingBackfillService intSvc = new EmbeddingBackfillService(interruptingRepo, embedService, baseDs);
            EmbeddingBackfillService.BackfillStatus intRes = intSvc.runBackfill(2, true);
            boolean interruptFlagWasPreserved = Thread.interrupted();
            assertTrue(interruptFlagWasPreserved, "Caller thread interrupt flag must remain preserved on PAUSED recovery");
            assertEquals("PAUSED", intRes.status());
            assertEquals(3L, intRes.remainingPendingCount());

            // B) Checkpoint write fails transiently right after RUNNING -> recovery checkpoint persists BLOCKED (never stays RUNNING)
            checkpointUpdates.set(0);
            failCheckpointAfterCalls.set(1); // Allow 1st checkpoint (RUNNING), fail 2nd (completed), allow 3rd (recovery BLOCKED -> wait let only call 2 fail)
            DataSource singleCheckpointFailDs = (DataSource) Proxy.newProxyInstance(
                    DataSource.class.getClassLoader(),
                    new Class<?>[]{DataSource.class},
                    (proxy, method, args) -> {
                        if ("getConnection".equals(method.getName())) {
                            Connection realConn = baseDs.getConnection();
                            return Proxy.newProxyInstance(
                                    Connection.class.getClassLoader(),
                                    new Class<?>[]{Connection.class},
                                    (cProxy, cMethod, cArgs) -> {
                                        if ("prepareStatement".equals(cMethod.getName()) && cArgs.length > 0) {
                                            String sql = String.valueOf(cArgs[0]);
                                            if (sql.contains("embedding_migration_state")
                                                    && (sql.contains("UPDATE") || sql.contains("INSERT"))
                                                    && checkpointUpdates.incrementAndGet() == 2) {
                                                throw new SQLException("Simulated transient checkpoint failure");
                                            }
                                        }
                                        try {
                                            return cMethod.invoke(realConn, cArgs);
                                        } catch (java.lang.reflect.InvocationTargetException ite) {
                                            throw ite.getCause();
                                        }
                                    }
                            );
                        }
                        return null;
                    }
            );
            EmbeddingBackfillService transientCpSvc = new EmbeddingBackfillService(realRepo, embedService, singleCheckpointFailDs);
            EmbeddingBackfillService.BackfillStatus transientCpRes = transientCpSvc.runBackfill(10, true);
            assertEquals("BLOCKED", transientCpRes.status());
            assertEquals("BLOCKED", transientCpSvc.getStatus().status());
            assertEquals("doc-003", transientCpRes.lastProcessedId());

            // C) Persistent checkpoint failure (recovery save ALSO fails) -> MUST NOT report RUNNING or COMPLETED
            checkpointUpdates.set(0);
            failCheckpointAfterCalls.set(Integer.MAX_VALUE);
            failAllCheckpointsAfterRunning.set(true);
            EmbeddingBackfillService persistentCpFailSvc = new EmbeddingBackfillService(realRepo, embedService, flakyCheckpointDs);
            EmbeddingBackfillService.BackfillStatus cpFailRes = persistentCpFailSvc.runBackfill(10, true);
            assertEquals("BLOCKED", cpFailRes.status());
            assertEquals("BLOCKED", persistentCpFailSvc.getStatus().status());
            assertTrue(cpFailRes.lastError().contains("checkpoint persistence also failed"));
        } finally {
            Thread.interrupted();
            mockOllama.stop(0);
        }
    }

    private static String classifyPrompt(String requestBody) {
        if (requestBody.contains("Privacy Spec")) return "doc-001";
        if (requestBody.contains("WireGuard Tunnel")) return "doc-002";
        if (requestBody.contains("pgvector Index")) return "doc-003";
        if (requestBody.contains("Already Embedded")) return "doc-004";
        if (requestBody.contains("Permanent Fail Doc")) return "doc-005";
        if (requestBody.contains("Healthy Late Doc")) return "doc-006";
        return "readiness";
    }
}
