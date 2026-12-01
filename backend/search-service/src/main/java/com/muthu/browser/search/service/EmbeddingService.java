package com.muthu.browser.search.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Map;
import java.util.Optional;

/**
 * Generates dense vector embeddings via an explicit configured embedding provider (e.g. Ollama)
 * and enforces strict vector dimensionality alignment against PostgreSQL pgvector schema.
 * Never fabricates synthetic or hash-based embeddings when the embedding provider is offline.
 */
@Service
public class EmbeddingService {

    private static final Logger log = LoggerFactory.getLogger(EmbeddingService.class);
    private static final int MAX_EMBED_CHARS = 4000;

    private final ObjectMapper objectMapper;
    private final HttpClient httpClient;
    private final String provider;
    private final String endpoint;
    private final String model;
    private final int expectedDimensions;
    private final boolean enabled;

    @Autowired
    public EmbeddingService(
            @Value("${ai.llm.provider:ollama}") String provider,
            @Value("${ai.llm.endpoint:http://127.0.0.1:11434}") String endpoint,
            @Value("${ai.embedding.model:all-minilm}") String model,
            @Value("${ai.embedding.dimensions:384}") int expectedDimensions,
            @Value("${ai.embedding.enabled:true}") boolean enabled) {
        this(provider, endpoint, model, expectedDimensions, enabled,
                HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build(),
                new ObjectMapper());
    }

    public EmbeddingService(
            String provider,
            String endpoint,
            String model,
            int expectedDimensions,
            boolean enabled,
            HttpClient httpClient,
            ObjectMapper objectMapper) {
        this.provider = provider != null ? provider : "ollama";
        this.endpoint = endpoint != null ? endpoint.replaceAll("/+$", "") : "";
        this.model = model != null ? model : "";
        this.expectedDimensions = expectedDimensions > 0 ? expectedDimensions : 384;
        this.enabled = enabled;
        this.httpClient = httpClient;
        this.objectMapper = objectMapper;
    }

    /**
     * Generates an embedding vector for input text when an embedding provider is enabled and reachable.
     * Returns Optional.empty() when offline, misconfigured, or dimensionally incompatible.
     */
    public Optional<float[]> generateEmbedding(String text) {
        if (!enabled || endpoint.isBlank() || model.isBlank() || text == null || text.isBlank()) {
            return Optional.empty();
        }

        String truncated = text.length() > MAX_EMBED_CHARS ? text.substring(0, MAX_EMBED_CHARS) : text;

        try {
            String requestBody = objectMapper.writeValueAsString(Map.of(
                    "model", model,
                    "prompt", truncated
            ));

            HttpRequest request = HttpRequest.newBuilder()
                    .uri(URI.create(endpoint + "/api/embeddings"))
                    .timeout(Duration.ofSeconds(3))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(requestBody, StandardCharsets.UTF_8))
                    .build();

            HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            if (response.statusCode() < 200 || response.statusCode() >= 300 || response.body() == null) {
                log.debug("Embedding service returned non-2xx HTTP status {}", response.statusCode());
                return Optional.empty();
            }

            JsonNode root = objectMapper.readTree(response.body());
            JsonNode vectorNode = root.get("embedding");
            if ((vectorNode == null || !vectorNode.isArray()) && root.has("embeddings") && root.get("embeddings").isArray()) {
                JsonNode outer = root.get("embeddings");
                if (!outer.isEmpty() && outer.get(0).isArray()) {
                    vectorNode = outer.get(0);
                }
            }

            if (vectorNode == null || !vectorNode.isArray()) {
                log.warn("Embedding response missing vector array from {}", endpoint);
                return Optional.empty();
            }

            if (vectorNode.size() != expectedDimensions) {
                log.warn("Embedding dimension mismatch: expected {} to match pgvector schema, received {}",
                        expectedDimensions, vectorNode.size());
                return Optional.empty();
            }

            float[] vector = new float[expectedDimensions];
            for (int i = 0; i < expectedDimensions; i++) {
                double v = vectorNode.get(i).asDouble(Double.NaN);
                if (!Double.isFinite(v)) {
                    log.warn("Non-finite coordinate in embedding vector at index {}", i);
                    return Optional.empty();
                }
                vector[i] = (float) v;
            }
            return Optional.of(vector);
        } catch (Exception e) {
            log.debug("Embedding generation unavailable ({}): {}", endpoint, e.getMessage());
            return Optional.empty();
        }
    }

    /**
     * Evaluates live readiness of the configured embedding provider.
     */
    public EmbeddingReadiness checkReadiness() {
        if (!enabled || endpoint.isBlank() || model.isBlank()) {
            return new EmbeddingReadiness(false, false, provider, model, expectedDimensions,
                    "Embedding generation disabled or endpoint/model unconfigured");
        }

        try {
            HttpRequest probe = HttpRequest.newBuilder()
                    .uri(URI.create(endpoint + "/api/tags"))
                    .timeout(Duration.ofMillis(1200))
                    .GET()
                    .build();
            HttpResponse<String> response = httpClient.send(probe, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            if (response.statusCode() >= 200 && response.statusCode() < 300) {
                return new EmbeddingReadiness(true, true, provider, model, expectedDimensions,
                        "Embedding provider reachable");
            }
            return new EmbeddingReadiness(true, false, provider, model, expectedDimensions,
                    "Embedding provider responded with HTTP " + response.statusCode());
        } catch (Exception e) {
            return new EmbeddingReadiness(true, false, provider, model, expectedDimensions,
                    "Embedding provider unreachable at " + endpoint);
        }
    }

    /**
     * Converts a validated finite vector into PostgreSQL pgvector string syntax: `[0.1,0.2,...]`.
     */
    public static String toPgVectorLiteral(float[] vector) {
        if (vector == null || vector.length == 0) {
            throw new IllegalArgumentException("Embedding vector cannot be null or empty");
        }
        StringBuilder sb = new StringBuilder(vector.length * 10 + 2);
        sb.append('[');
        for (int i = 0; i < vector.length; i++) {
            float val = vector[i];
            if (!Float.isFinite(val)) {
                throw new IllegalArgumentException("Embedding vector contains non-finite component");
            }
            if (i > 0) sb.append(',');
            sb.append(val);
        }
        sb.append(']');
        return sb.toString();
    }

    public int getExpectedDimensions() {
        return expectedDimensions;
    }

    public record EmbeddingReadiness(
            boolean configured,
            boolean reachable,
            String provider,
            String model,
            int expectedDimensions,
            String statusDetail
    ) {
        public boolean isReady() {
            return configured && reachable;
        }
    }
}
