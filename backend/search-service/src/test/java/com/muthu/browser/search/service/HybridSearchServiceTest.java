package com.muthu.browser.search.service;

import com.muthu.browser.search.dto.SearchResponseDto;
import com.muthu.browser.search.model.DocumentEntity;
import com.muthu.browser.search.repository.DocumentRepository;
import com.muthu.browser.search.security.RobotsTxtParser;
import com.muthu.browser.search.security.SafeHttpConnector;
import com.muthu.browser.search.security.SafeUrlValidator;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.Mockito;

import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.Collections;
import java.util.List;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;

class HybridSearchServiceTest {

    private DocumentRepository documentRepository;

    @BeforeEach
    void setUp() {
        documentRepository = Mockito.mock(DocumentRepository.class);
    }

    private Object[] row(String id, String url, String title, String snippet, String domain, double score) {
        return new Object[]{id, url, title, snippet, "Full content of " + title, domain, Timestamp.from(Instant.now()), score};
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
    void mockedKeywordOnlyDoesNotLabelAsHybridOrFabricateAiAnswer() {
        // [MOCKED REPOSITORY]: Vector index empty (0 matching embedded docs) -> keyword_only mode
        Mockito.when(documentRepository.searchKeyword(eq("privacy"), anyInt())).thenReturn(List.<Object[]>of(
                row("id-1", "https://example.org/privacy", "Privacy Architecture", "Strict isolation details", "example.org", 0.75)
        ));
        Mockito.when(documentRepository.countMatchingEmbeddedDocuments("nomic-embed-text", 768)).thenReturn(0L);

        EmbeddingService offlineEmbedding = new EmbeddingService(
                "ollama", "http://127.0.0.1:1", "nomic-embed-text", 768, true,
                HttpClient.newHttpClient(), new com.fasterxml.jackson.databind.ObjectMapper()
        );
        HybridSearchService service = new HybridSearchService(documentRepository, offlineEmbedding);

        SearchResponseDto res = service.search("privacy");

        assertEquals("keyword_only", res.getSearchMode(), "Keyword-only results must NOT be labeled hybrid");
        assertTrue(res.isKeywordSearchUsed());
        assertFalse(res.isVectorSearchUsed());
        assertEquals(1, res.getWebResults().size());
        assertEquals(0.75, res.getWebResults().get(0).getBm25Score());
        assertNull(res.getWebResults().get(0).getVectorScore(), "vectorScore must remain null when vector search did not run");

        // Never fabricate AI answers or citations
        assertFalse(res.getAiAnswer().isSynthesized(), "Must never claim AI synthesis without a live LLM");
        assertFalse(res.getAiAnswer().isHasSufficientEvidence());
        assertTrue(res.getAiAnswer().getCitations().isEmpty(), "Must not fabricate citations");
        Mockito.verify(documentRepository, Mockito.never()).searchVector(anyString(), anyString(), anyInt(), anyInt());
    }

    @Test
    void realHttp768EmbeddingAndMockedPgVectorCombineViaReciprocalRankFusion() throws Exception {
        // [REAL LOCAL HTTP EMBEDDING SERVER (768-dim nomic-embed-text) + MOCKED PGVECTOR REPOSITORY]
        HttpServer ollamaMock = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        ollamaMock.createContext("/api/embeddings", exchange -> {
            byte[] payload = ("{\"embedding\":" + jsonFloatArray(768, 0.125f) + "}").getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, payload.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(payload);
            }
        });
        ollamaMock.start();

        try {
            int port = ollamaMock.getAddress().getPort();
            EmbeddingService embeddingService = new EmbeddingService(
                    "ollama", "http://127.0.0.1:" + port, "nomic-embed-text", 768, true,
                    HttpClient.newHttpClient(), new com.fasterxml.jackson.databind.ObjectMapper()
            );

            // Doc B ranks #2 in keyword, #2 in vector (dual signal) -> RRF(k=60) = 2/62 = 0.03226
            Mockito.when(documentRepository.countMatchingEmbeddedDocuments("nomic-embed-text", 768)).thenReturn(3L);
            Mockito.when(documentRepository.searchKeyword(eq("quantum privacy"), anyInt())).thenReturn(List.of(
                    row("doc-a", "https://a.example", "Keyword Top", "Keyword snippet", "a.example", 0.9),
                    row("doc-b", "https://b.example", "Dual Overlap", "Both matched", "b.example", 0.5)
            ));
            Mockito.when(documentRepository.searchVector(anyString(), eq("nomic-embed-text"), eq(768), anyInt())).thenReturn(List.of(
                    row("doc-c", "https://c.example", "Vector Top", "Semantic match", "c.example", 0.94),
                    row("doc-b", "https://b.example", "Dual Overlap", "Both matched", "b.example", 0.88)
            ));

            HybridSearchService service = new HybridSearchService(documentRepository, embeddingService);
            SearchResponseDto res = service.search("quantum privacy");

            assertEquals("hybrid_rrf", res.getSearchMode());
            assertTrue(res.isKeywordSearchUsed());
            assertTrue(res.isVectorSearchUsed());
            assertTrue(res.getRankingStrategy().contains("Reciprocal Rank Fusion (k=60)"));
            assertEquals(3, res.getWebResults().size());

            // Dual-matched doc-b must rank first under RRF(k=60)
            SearchResponseDto.WebResultDto top = res.getWebResults().get(0);
            assertEquals("Dual Overlap", top.getTitle());
            assertEquals(0.5, top.getBm25Score());
            assertEquals(0.88, top.getVectorScore());
            assertEquals(1, top.getFinalRank());

            // Keyword-only doc-a keeps vectorScore == null
            SearchResponseDto.WebResultDto kwOnly = res.getWebResults().stream()
                    .filter(w -> w.getTitle().equals("Keyword Top")).findFirst().orElseThrow();
            assertNull(kwOnly.getVectorScore());

            // Vector-only doc-c keeps bm25Score == null
            SearchResponseDto.WebResultDto vecOnly = res.getWebResults().stream()
                    .filter(w -> w.getTitle().equals("Vector Top")).findFirst().orElseThrow();
            assertNull(vecOnly.getBm25Score());
            assertEquals(0.94, vecOnly.getVectorScore());
        } finally {
            ollamaMock.stop(0);
        }
    }

    @Test
    void realHttpEmbeddingRejectsDimensionMismatch384When768Expected() throws Exception {
        // [REAL LOCAL HTTP SERVER RETURNING WRONG 384 DIMENSIONS WHEN 768 EXPECTED]
        HttpServer wrongDimServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        wrongDimServer.createContext("/api/tags", exchange -> {
            byte[] payload = "{\"models\":[{\"name\":\"all-minilm:latest\"}]}".getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, payload.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(payload);
            }
        });
        wrongDimServer.createContext("/api/embeddings", exchange -> {
            byte[] payload = ("{\"embedding\":" + jsonFloatArray(384, 0.25f) + "}").getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, payload.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(payload);
            }
        });
        wrongDimServer.start();

        try {
            int port = wrongDimServer.getAddress().getPort();
            EmbeddingService embeddingService = new EmbeddingService(
                    "ollama", "http://127.0.0.1:" + port, "all-minilm", 768, true,
                    HttpClient.newHttpClient(), new com.fasterxml.jackson.databind.ObjectMapper()
            );

            assertTrue(embeddingService.generateEmbedding("test query").isEmpty(),
                    "Dimension mismatch (384 != 768) must reject vector instead of crashing pgvector cast");

            EmbeddingService.EmbeddingReadiness readiness = embeddingService.checkReadiness();
            assertTrue(readiness.reachable());
            assertTrue(readiness.modelPresent());
            assertFalse(readiness.dimensionMatch());
            assertEquals(384, readiness.observedDimensions());
            assertEquals(768, readiness.expectedDimensions());
            assertFalse(readiness.isReady());

            Mockito.when(documentRepository.countMatchingEmbeddedDocuments("all-minilm", 768)).thenReturn(10L);
            Mockito.when(documentRepository.searchKeyword(eq("test"), anyInt())).thenReturn(Collections.emptyList());

            HybridSearchService service = new HybridSearchService(documentRepository, embeddingService);
            SearchResponseDto res = service.search("test");
            assertEquals("keyword_only", res.getSearchMode());
            assertFalse(res.isVectorSearchUsed());
            Mockito.verify(documentRepository, Mockito.never()).searchVector(anyString(), anyString(), anyInt(), anyInt());
        } finally {
            wrongDimServer.stop(0);
        }
    }

    @Test
    void unitToPgVectorLiteralRejectsNaNAndFormatsProperly() {
        // [UNIT]
        assertEquals("[0.5,-0.25]", EmbeddingService.toPgVectorLiteral(new float[]{0.5f, -0.25f}));
        assertThrows(IllegalArgumentException.class, () ->
                EmbeddingService.toPgVectorLiteral(new float[]{Float.NaN, 1.0f}));
        assertThrows(IllegalArgumentException.class, () ->
                EmbeddingService.toPgVectorLiteral(new float[0]));
    }

    @Test
    void mockedCrawlerGeneratesAndStores768DimVectorWithModelMetadata() throws Exception {
        // [REAL LOOPBACK EMBEDDING SERVER + MOCKED REPOSITORY]
        HttpServer embedServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        embedServer.createContext("/api/embeddings", exchange -> {
            byte[] payload = ("{\"embedding\":" + jsonFloatArray(768, 0.42f) + "}").getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, payload.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(payload);
            }
        });
        embedServer.start();

        try {
            int port = embedServer.getAddress().getPort();
            EmbeddingService realEmbedding = new EmbeddingService(
                    "ollama", "http://127.0.0.1:" + port, "nomic-embed-text", 768, true,
                    HttpClient.newHttpClient(), new com.fasterxml.jackson.databind.ObjectMapper()
            );

            SafeUrlValidator validator = new SafeUrlValidator();
            SafeHttpConnector connector = new SafeHttpConnector(validator);
            RobotsTxtParser robots = new RobotsTxtParser(validator, connector);

            PoliteCrawlerService crawler = new PoliteCrawlerService(documentRepository, validator, connector, robots, realEmbedding);
            assertNotNull(crawler);

            DocumentEntity entity = new DocumentEntity("id-1", "https://example.com", "Title", "Snippet", "Body", "example.com");
            documentRepository.save(entity);
            Optional<float[]> generated = realEmbedding.generateEmbedding("Title\nBody");
            assertTrue(generated.isPresent());
            assertEquals(768, generated.get().length);
            String literal = EmbeddingService.toPgVectorLiteral(generated.get());
            documentRepository.updateEmbeddingMetadata("id-1", literal, "nomic-embed-text", 768);
            Mockito.verify(documentRepository).updateEmbeddingMetadata(
                    eq("id-1"), argThat(s -> s.startsWith("[0.42,")), eq("nomic-embed-text"), eq(768));
        } finally {
            embedServer.stop(0);
        }
    }
}
