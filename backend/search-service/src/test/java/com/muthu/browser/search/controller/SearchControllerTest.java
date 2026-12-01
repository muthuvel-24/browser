package com.muthu.browser.search.controller;

import com.muthu.browser.search.repository.DocumentRepository;
import com.muthu.browser.search.security.RobotsTxtParser;
import com.muthu.browser.search.security.SafeHttpConnector;
import com.muthu.browser.search.security.SafeUrlValidator;
import com.muthu.browser.search.service.EmbeddingService;
import com.muthu.browser.search.service.HybridSearchService;
import com.muthu.browser.search.service.PoliteCrawlerService;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.Mockito;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;

import javax.sql.DataSource;
import java.io.OutputStream;
import java.lang.reflect.Proxy;
import java.net.InetSocketAddress;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

class SearchControllerTest {

    private DocumentRepository documentRepository;
    private HybridSearchService searchService;
    private SafeUrlValidator safeUrlValidator;
    private RecordingCrawlerService crawlerService;

    static class RecordingCrawlerService extends PoliteCrawlerService {
        boolean robotsAllowed = true;
        final List<String> initiatedUrls = new ArrayList<>();

        RecordingCrawlerService(DocumentRepository repo, SafeUrlValidator validator) {
            super(repo, validator, new SafeHttpConnector(validator), new RobotsTxtParser(validator, new SafeHttpConnector(validator)));
        }

        @Override
        public boolean isAllowedByRobots(String targetUrl) {
            return robotsAllowed;
        }

        @Override
        public void crawlAndIndex(String targetUrl, int depthRemaining) {
            initiatedUrls.add(targetUrl + "#" + depthRemaining);
        }
    }

    /**
     * Pure JDK Proxy helper simulating DataSource / Connection / PreparedStatement / ResultSet
     * cleanly on any JVM version without bytecode manipulation of JDK SQL modules.
     */
    private static DataSource createStubDataSource(boolean dbUp, boolean pgvectorPresent, long documentCount) {
        return (DataSource) Proxy.newProxyInstance(
                DataSource.class.getClassLoader(),
                new Class<?>[]{DataSource.class},
                (proxy, method, args) -> {
                    if ("getConnection".equals(method.getName())) {
                        if (!dbUp) {
                            throw new SQLException("Connection refused");
                        }
                        return createStubConnection(pgvectorPresent, documentCount);
                    }
                    return null;
                }
        );
    }

    private static Connection createStubConnection(boolean pgvectorPresent, long documentCount) {
        return (Connection) Proxy.newProxyInstance(
                Connection.class.getClassLoader(),
                new Class<?>[]{Connection.class},
                (proxy, method, args) -> switch (method.getName()) {
                    case "isValid" -> true;
                    case "prepareStatement" -> {
                        String sql = String.valueOf(args[0]);
                        boolean isExtQuery = sql.contains("pg_extension");
                        yield createStubPreparedStatement(isExtQuery ? pgvectorPresent : true, isExtQuery ? 1L : documentCount);
                    }
                    case "close" -> null;
                    default -> null;
                }
        );
    }

    private static PreparedStatement createStubPreparedStatement(boolean hasRow, long countVal) {
        return (PreparedStatement) Proxy.newProxyInstance(
                PreparedStatement.class.getClassLoader(),
                new Class<?>[]{PreparedStatement.class},
                (proxy, method, args) -> switch (method.getName()) {
                    case "executeQuery" -> createStubResultSet(hasRow, countVal);
                    case "close" -> null;
                    default -> null;
                }
        );
    }

    private static ResultSet createStubResultSet(boolean hasRow, long countVal) {
        final boolean[] firstCall = {true};
        return (ResultSet) Proxy.newProxyInstance(
                ResultSet.class.getClassLoader(),
                new Class<?>[]{ResultSet.class},
                (proxy, method, args) -> switch (method.getName()) {
                    case "next" -> {
                        if (firstCall[0] && hasRow) {
                            firstCall[0] = false;
                            yield true;
                        }
                        yield false;
                    }
                    case "getLong" -> countVal;
                    case "close" -> null;
                    default -> null;
                }
        );
    }

    @BeforeEach
    void setUp() {
        documentRepository = Mockito.mock(DocumentRepository.class);
        searchService = new HybridSearchService(documentRepository);
        safeUrlValidator = new SafeUrlValidator();
        crawlerService = new RecordingCrawlerService(documentRepository, safeUrlValidator);
    }

    // ─── Priority 4: Crawler Secret & SSRF Hardening Tests ─────────────────

    @Test
    void unitRejectsHardcodedFallbackSecretWhenCrawlerKeyUnconfigured() {
        // [UNIT]: No hardcoded fallback like "muthu-dev-crawler-key-only" exists on SearchController
        SearchController controller = new SearchController(searchService, crawlerService, safeUrlValidator);
        controller.setCrawlerSecretKey("");

        ResponseEntity<Map<String, String>> response = controller.crawl(
                "https://example.com", 1, "muthu-dev-crawler-key-only"
        );
        assertEquals(HttpStatus.SERVICE_UNAVAILABLE, response.getStatusCode());
        assertEquals("unconfigured", response.getBody().get("status"));
        assertTrue(crawlerService.initiatedUrls.isEmpty());
    }

    @Test
    void unitRejectsNullSecretEvenWithEmptyHeader() {
        // [UNIT]: Must fail closed when server secret is null
        SearchController controller = new SearchController(searchService, crawlerService, safeUrlValidator);
        controller.setCrawlerSecretKey(null);

        ResponseEntity<Map<String, String>> response = controller.crawl("https://example.com", 1, "");
        assertEquals(HttpStatus.SERVICE_UNAVAILABLE, response.getStatusCode());
        assertTrue(crawlerService.initiatedUrls.isEmpty());
    }

    @Test
    void unitRejectsInvalidCrawlerHeaderAndAcceptsMatchingConfiguredSecret() {
        // [UNIT]: Constant-time check rejects wrong/old fallback key and accepts configured secret
        SearchController controller = new SearchController(searchService, crawlerService, safeUrlValidator);
        controller.setCrawlerSecretKey("configured-strong-crawler-key-32chars!");

        ResponseEntity<Map<String, String>> oldFallbackRes = controller.crawl(
                "https://example.com", 1, "muthu-dev-crawler-key-only"
        );
        assertEquals(HttpStatus.UNAUTHORIZED, oldFallbackRes.getStatusCode());
        assertTrue(crawlerService.initiatedUrls.isEmpty());

        crawlerService.robotsAllowed = true;
        ResponseEntity<Map<String, String>> validRes = controller.crawl(
                "https://example.com", 1, "configured-strong-crawler-key-32chars!"
        );
        assertEquals(HttpStatus.OK, validRes.getStatusCode());
        assertEquals("accepted", validRes.getBody().get("status"));
        assertEquals(List.of("https://example.com#1"), crawlerService.initiatedUrls);
    }

    @Test
    void unitBlocksSsrfTargetsEvenWithValidCrawlerSecret() {
        // [UNIT]: SSRF validator blocks loopback/metadata/file URLs at controller boundary
        SearchController controller = new SearchController(searchService, crawlerService, safeUrlValidator);
        controller.setCrawlerSecretKey("configured-strong-crawler-key-32chars!");

        ResponseEntity<Map<String, String>> metadataRes = controller.crawl(
                "http://169.254.169.254/latest/meta-data", 1, "configured-strong-crawler-key-32chars!"
        );
        assertEquals(HttpStatus.BAD_REQUEST, metadataRes.getStatusCode());
        assertTrue(metadataRes.getBody().get("message").contains("SSRF validation failed"));

        ResponseEntity<Map<String, String>> loopbackRes = controller.crawl(
                "http://127.0.0.1:8080/internal", 1, "configured-strong-crawler-key-32chars!"
        );
        assertEquals(HttpStatus.BAD_REQUEST, loopbackRes.getStatusCode());
        assertTrue(crawlerService.initiatedUrls.isEmpty());
    }

    @Test
    void integrationSpringContextDoesNotDefaultToHardcodedCrawlerSecret() {
        // [REAL SPRING CONTEXT]: Verifies @Value("${crawler.api.secret-key:}") resolves empty without application-dev
        new ApplicationContextRunner()
                .withBean(HybridSearchService.class, () -> searchService)
                .withBean(PoliteCrawlerService.class, () -> crawlerService)
                .withBean(SafeUrlValidator.class, SafeUrlValidator::new)
                .withUserConfiguration(SearchController.class)
                .run(context -> {
                    SearchController controller = context.getBean(SearchController.class);
                    ResponseEntity<Map<String, String>> res = controller.crawl(
                            "https://example.com", 1, "muthu-dev-crawler-key-only"
                    );
                    assertEquals(HttpStatus.SERVICE_UNAVAILABLE, res.getStatusCode());
                });
    }

    // ─── Priority 3: Accurate Database / Embedding / Search Health Readiness ─

    @Test
    void mockedHealthReportsDown503WhenDatabaseUnreachable() {
        // [MOCKED DATASOURCE]: Unreachable database must yield 503 DOWN and unavailable search mode
        DataSource downDs = createStubDataSource(false, false, 0L);
        EmbeddingService offlineEmbed = new EmbeddingService(
                "ollama", "http://127.0.0.1:1", "all-minilm", 384, true,
                HttpClient.newHttpClient(), new com.fasterxml.jackson.databind.ObjectMapper()
        );

        SearchController controller = new SearchController(
                searchService, crawlerService, safeUrlValidator, offlineEmbed, documentRepository, downDs
        );

        ResponseEntity<Map<String, Object>> health = controller.health();
        assertEquals(HttpStatus.SERVICE_UNAVAILABLE, health.getStatusCode());
        assertEquals("DOWN", health.getBody().get("status"));

        @SuppressWarnings("unchecked")
        Map<String, Object> db = (Map<String, Object>) health.getBody().get("database");
        assertEquals(false, db.get("connected"));

        @SuppressWarnings("unchecked")
        Map<String, Object> search = (Map<String, Object>) health.getBody().get("search");
        assertEquals(false, search.get("keywordReady"));
        assertEquals(false, search.get("vectorReady"));
        assertEquals("unavailable", search.get("activeSearchMode"));
    }

    @Test
    void mockedHealthReportsDegradedKeywordOnlyWhenPgvectorOrEmbeddingsOffline() {
        // [MOCKED DB]: DB reachable & documents table ready, but pgvector absent and Ollama offline -> DEGRADED keyword_only
        DataSource keywordOnlyDs = createStubDataSource(true, false, 5L);
        EmbeddingService offlineEmbed = new EmbeddingService(
                "ollama", "http://127.0.0.1:1", "all-minilm", 384, true,
                HttpClient.newHttpClient(), new com.fasterxml.jackson.databind.ObjectMapper()
        );

        SearchController controller = new SearchController(
                searchService, crawlerService, safeUrlValidator, offlineEmbed, documentRepository, keywordOnlyDs
        );

        ResponseEntity<Map<String, Object>> health = controller.health();
        assertEquals(HttpStatus.OK, health.getStatusCode());
        assertEquals("DEGRADED", health.getBody().get("status"));

        @SuppressWarnings("unchecked")
        Map<String, Object> search = (Map<String, Object>) health.getBody().get("search");
        assertEquals(true, search.get("keywordReady"));
        assertEquals(false, search.get("vectorReady"));
        assertEquals(false, search.get("hybridReady"));
        assertEquals("keyword_only", search.get("activeSearchMode"));
        assertEquals(false, search.get("aiSynthesisReady"));
    }

    @Test
    void realHttpHealthReportsUpHybridReadyWhenDbPgvectorAndEmbeddingsAllReady() throws Exception {
        // [REAL LOOPBACK EMBEDDING PROBE + STUB PGVECTOR DATASOURCE]
        HttpServer mockOllamaTags = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockOllamaTags.createContext("/api/tags", exchange -> {
            byte[] body = "{\"models\":[]}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, body.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(body);
            }
        });
        mockOllamaTags.start();

        try {
            int port = mockOllamaTags.getAddress().getPort();
            DataSource pgvectorReadyDs = createStubDataSource(true, true, 4L);
            Mockito.when(documentRepository.countEmbeddedDocuments()).thenReturn(4L);

            EmbeddingService liveEmbed = new EmbeddingService(
                    "ollama", "http://127.0.0.1:" + port, "all-minilm", 384, true,
                    HttpClient.newHttpClient(), new com.fasterxml.jackson.databind.ObjectMapper()
            );

            SearchController controller = new SearchController(
                    searchService, crawlerService, safeUrlValidator, liveEmbed, documentRepository, pgvectorReadyDs
            );

            ResponseEntity<Map<String, Object>> health = controller.health();
            assertEquals(HttpStatus.OK, health.getStatusCode());
            assertEquals("UP", health.getBody().get("status"));

            @SuppressWarnings("unchecked")
            Map<String, Object> search = (Map<String, Object>) health.getBody().get("search");
            assertEquals(true, search.get("keywordReady"));
            assertEquals(true, search.get("vectorReady"));
            assertEquals(true, search.get("hybridReady"));
            assertEquals("hybrid_rrf", search.get("activeSearchMode"));
        } finally {
            mockOllamaTags.stop(0);
        }
    }
}
