package com.muthu.browser.search.controller;

import com.muthu.browser.search.dto.SearchResponseDto;
import com.muthu.browser.search.repository.DocumentRepository;
import com.muthu.browser.search.security.SafeUrlValidator;
import com.muthu.browser.search.service.EmbeddingService;
import com.muthu.browser.search.service.HybridSearchService;
import com.muthu.browser.search.service.PoliteCrawlerService;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import javax.sql.DataSource;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.util.LinkedHashMap;
import java.util.Map;

@RestController
@RequestMapping("/api/v1")
@CrossOrigin(origins = {
        "http://localhost:3000", "http://127.0.0.1:3000",
        "http://localhost:5173", "http://127.0.0.1:5173",
        "http://localhost:5174", "http://127.0.0.1:5174"
})
public class SearchController {

    private final HybridSearchService searchService;
    private final PoliteCrawlerService crawlerService;
    private final SafeUrlValidator safeUrlValidator;
    private final EmbeddingService embeddingService;
    private final DocumentRepository documentRepository;
    private final DataSource dataSource;

    @Value("${crawler.api.secret-key:}")
    private String crawlerSecretKey;

    @Autowired
    public SearchController(HybridSearchService searchService,
                            PoliteCrawlerService crawlerService,
                            SafeUrlValidator safeUrlValidator,
                            @Autowired(required = false) EmbeddingService embeddingService,
                            @Autowired(required = false) DocumentRepository documentRepository,
                            @Autowired(required = false) DataSource dataSource) {
        this.searchService = searchService;
        this.crawlerService = crawlerService;
        this.safeUrlValidator = safeUrlValidator;
        this.embeddingService = embeddingService;
        this.documentRepository = documentRepository;
        this.dataSource = dataSource;
    }

    public SearchController(HybridSearchService searchService,
                            PoliteCrawlerService crawlerService,
                            SafeUrlValidator safeUrlValidator) {
        this(searchService, crawlerService, safeUrlValidator, null, null, null);
    }

    public void setCrawlerSecretKey(String crawlerSecretKey) {
        this.crawlerSecretKey = crawlerSecretKey;
    }

    @GetMapping("/search")
    public ResponseEntity<SearchResponseDto> search(@RequestParam("q") String query) {
        if (query == null || query.isBlank()) {
            return ResponseEntity.ok(new SearchResponseDto(
                    "",
                    new SearchResponseDto.AiAnswerDto("Please provide a search query.", java.util.List.of(), false, false),
                    java.util.List.of(),
                    java.util.List.of(),
                    java.util.List.of(),
                    "empty",
                    "none",
                    false,
                    false
            ));
        }

        // Bounded input length protection against DoS
        String sanitizedQuery = query.length() > 500 ? query.substring(0, 500).trim() : query.trim();
        SearchResponseDto result = searchService.search(sanitizedQuery);
        return ResponseEntity.ok(result);
    }

    @PostMapping("/crawl")
    public ResponseEntity<Map<String, String>> crawl(@RequestParam("url") String url,
                                                     @RequestParam(value = "depth", defaultValue = "1") int depth,
                                                     @RequestHeader(value = "X-Crawler-Key", required = false) String apiKey) {
        // Fail closed if server crawler secret is missing/unconfigured (never use a hardcoded secret)
        if (crawlerSecretKey == null || crawlerSecretKey.isBlank()) {
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE)
                    .body(Map.of("status", "unconfigured", "message", "Crawler API secret is not configured"));
        }

        // Constant-time authorization check for crawler trigger endpoint
        if (apiKey == null || apiKey.isBlank() || !MessageDigest.isEqual(
                apiKey.getBytes(StandardCharsets.UTF_8),
                crawlerSecretKey.getBytes(StandardCharsets.UTF_8))) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body(Map.of("status", "forbidden", "message", "Invalid or missing X-Crawler-Key header"));
        }

        if (depth < 0 || depth > 3) {
            return ResponseEntity.badRequest()
                    .body(Map.of("status", "rejected", "message", "Depth must be between 0 and 3"));
        }

        // Validate URL upfront against SSRF without leaking internal error/network details
        try {
            safeUrlValidator.validateAndResolve(url);
        } catch (SecurityException e) {
            return ResponseEntity.badRequest()
                    .body(Map.of("status", "rejected", "message", "SSRF validation failed: Destination host or IP address is restricted"));
        }

        if (!crawlerService.isAllowedByRobots(url)) {
            return ResponseEntity.badRequest()
                    .body(Map.of("status", "rejected", "message", "URL disallowed by robots.txt"));
        }

        crawlerService.crawlAndIndex(url, depth);
        return ResponseEntity.ok(Map.of("status", "accepted", "message", "Polite crawl job initiated for " + url));
    }

    @GetMapping("/health")
    public ResponseEntity<Map<String, Object>> health() {
        boolean dbConnected = false;
        boolean schemaReady = false;
        boolean pgvectorPresent = false;
        long totalDocs = 0;
        long embeddedDocs = 0;
        String dbError = null;

        if (dataSource != null) {
            try (Connection conn = dataSource.getConnection()) {
                dbConnected = conn.isValid(2);
                if (dbConnected) {
                    try (PreparedStatement ps = conn.prepareStatement("SELECT 1 FROM pg_extension WHERE extname = 'vector'");
                         ResultSet rs = ps.executeQuery()) {
                        pgvectorPresent = rs.next();
                    } catch (Exception ignored) {
                        // Non-PostgreSQL DB (e.g. H2 in unit tests) won't have pg_extension
                    }

                    try (PreparedStatement ps = conn.prepareStatement("SELECT COUNT(*) FROM documents");
                         ResultSet rs = ps.executeQuery()) {
                        if (rs.next()) {
                            totalDocs = rs.getLong(1);
                            schemaReady = true;
                        }
                    } catch (Exception ex) {
                        dbError = "documents schema unavailable";
                    }

                    if (schemaReady && documentRepository != null && pgvectorPresent) {
                        try {
                            embeddedDocs = documentRepository.countEmbeddedDocuments();
                        } catch (Exception ignored) {
                            embeddedDocs = 0;
                        }
                    }
                }
            } catch (Exception e) {
                dbError = "database unreachable";
            }
        } else {
            dbError = "DataSource not configured";
        }

        EmbeddingService.EmbeddingReadiness embeddingReadiness = embeddingService != null
                ? embeddingService.checkReadiness()
                : new EmbeddingService.EmbeddingReadiness(false, false, "none", "none", 384, "EmbeddingService not wired");

        boolean keywordReady = dbConnected && schemaReady;
        boolean vectorReady = keywordReady && pgvectorPresent && embeddingReadiness.isReady() && embeddedDocs > 0;
        boolean hybridReady = keywordReady && vectorReady;
        String activeSearchMode = hybridReady ? "hybrid_rrf" : (keywordReady ? "keyword_only" : "unavailable");

        String overallStatus = !keywordReady ? "DOWN" : (hybridReady ? "UP" : "DEGRADED");

        Map<String, Object> dbHealth = new LinkedHashMap<>();
        dbHealth.put("connected", dbConnected);
        dbHealth.put("schemaReady", schemaReady);
        dbHealth.put("pgvectorExtensionPresent", pgvectorPresent);
        dbHealth.put("documentCount", totalDocs);
        dbHealth.put("embeddedDocumentCount", embeddedDocs);
        if (dbError != null) {
            dbHealth.put("detail", dbError);
        }

        Map<String, Object> embeddingHealth = new LinkedHashMap<>();
        embeddingHealth.put("configured", embeddingReadiness.configured());
        embeddingHealth.put("reachable", embeddingReadiness.reachable());
        embeddingHealth.put("ready", embeddingReadiness.isReady());
        embeddingHealth.put("provider", embeddingReadiness.provider());
        embeddingHealth.put("model", embeddingReadiness.model());
        embeddingHealth.put("expectedDimensions", embeddingReadiness.expectedDimensions());
        embeddingHealth.put("detail", embeddingReadiness.statusDetail());

        Map<String, Object> searchHealth = new LinkedHashMap<>();
        searchHealth.put("keywordReady", keywordReady);
        searchHealth.put("vectorReady", vectorReady);
        searchHealth.put("hybridReady", hybridReady);
        searchHealth.put("activeSearchMode", activeSearchMode);
        searchHealth.put("aiSynthesisReady", false);

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("status", overallStatus);
        body.put("service", "Muthu Search Backend");
        body.put("database", dbHealth);
        body.put("embeddings", embeddingHealth);
        body.put("search", searchHealth);
        body.put("ssrfProtection", "active");

        HttpStatus httpStatus = keywordReady ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE;
        return ResponseEntity.status(httpStatus).body(body);
    }
}
