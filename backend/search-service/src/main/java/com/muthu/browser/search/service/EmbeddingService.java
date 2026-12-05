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
 * Generates dense vector embeddings via an explicit configured embedding provider (e.g. Ollama),
 * verifies both model installation (`/api/tags`) and actual output vector dimensionality at runtime,
 * and enforces strict dimensional alignment against PostgreSQL `pgvector(768)` schema.
 * Never fabricates synthetic vectors or assumes configuration properties alter a model's output size.
 */
@Service
public class EmbeddingService {

    private static final Logger log = LoggerFactory.getLogger(EmbeddingService.class);
    private static final int MAX_EMBED_CHARS = 4000;
    public static final int CANONICAL_EMBEDDING_DIMENSIONS = 768;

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
            @Value("${ai.embedding.model:nomic-embed-text}") String model,
            @Value("${ai.embedding.dimensions:768}") int expectedDimensions,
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
        this.model = model != null ? model.trim() : "";
        this.expectedDimensions = expectedDimensions > 0 ? expectedDimensions : CANONICAL_EMBEDDING_DIMENSIONS;
        this.enabled = enabled;
        this.httpClient = httpClient;
        this.objectMapper = objectMapper;
    }

    public record EmbeddingProbeOutcome(
            Optional<float[]> vector,
            Integer observedDimensions,
            boolean dimensionMismatch,
            String errorDetail
    ) {}

    /**
     * Generates an embedding vector for input text when provider, model, and actual output dimension match.
     * Returns Optional.empty() when offline, misconfigured, or dimensionally incompatible.
     */
    public Optional<float[]> generateEmbedding(String text) {
        return probeEmbedding(text).vector();
    }

    public EmbeddingProbeOutcome probeEmbedding(String text) {
        if (!enabled || endpoint.isBlank() || model.isBlank() || text == null || text.isBlank()) {
            return new EmbeddingProbeOutcome(Optional.empty(), null, false,
                    "Embedding generation disabled or missing endpoint/model/text");
        }

        String truncated = text.length() > MAX_EMBED_CHARS ? text.substring(0, MAX_EMBED_CHARS) : text;

        try {
            String requestBody = objectMapper.writeValueAsString(Map.of(
                    "model", model,
                    "prompt", truncated
            ));

            HttpRequest request = HttpRequest.newBuilder()
                    .uri(URI.create(endpoint + "/api/embeddings"))
                    .timeout(Duration.ofSeconds(5))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(requestBody, StandardCharsets.UTF_8))
                    .build();

            HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            if (response.statusCode() < 200 || response.statusCode() >= 300 || response.body() == null) {
                log.debug("Embedding service returned non-2xx HTTP status {}", response.statusCode());
                return new EmbeddingProbeOutcome(Optional.empty(), null, false,
                        "Embedding HTTP " + response.statusCode());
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
                return new EmbeddingProbeOutcome(Optional.empty(), null, false,
                        "Embedding response missing vector array");
            }

            int actualDims = vectorNode.size();
            if (actualDims != expectedDimensions) {
                log.warn("Embedding dimension mismatch: model '{}' produced {} dimensions, expected {} to match pgvector schema",
                        model, actualDims, expectedDimensions);
                return new EmbeddingProbeOutcome(Optional.empty(), actualDims, true,
                        "Model '" + model + "' produced " + actualDims + " dimensions, expected " + expectedDimensions);
            }

            float[] vector = new float[expectedDimensions];
            for (int i = 0; i < expectedDimensions; i++) {
                double v = vectorNode.get(i).asDouble(Double.NaN);
                if (!Double.isFinite(v)) {
                    log.warn("Non-finite coordinate in embedding vector at index {}", i);
                    return new EmbeddingProbeOutcome(Optional.empty(), actualDims, false,
                            "Embedding response contained non-finite coordinate");
                }
                vector[i] = (float) v;
            }
            return new EmbeddingProbeOutcome(Optional.of(vector), actualDims, false, null);
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            log.debug("Embedding generation interrupted ({}): {}", endpoint, ie.getMessage());
            return new EmbeddingProbeOutcome(Optional.empty(), null, false,
                    "Embedding request interrupted");
        } catch (Exception e) {
            log.debug("Embedding generation unavailable ({}): {}", endpoint, e.getMessage());
            return new EmbeddingProbeOutcome(Optional.empty(), null, false,
                    "Embedding request failed: " + e.getMessage());
        }
    }

    /**
     * Checks live Ollama reachability, presence of configured embedding model in `/api/tags`,
     * and actual output dimensionality matching `expectedDimensions`.
     */
    public EmbeddingReadiness checkReadiness() {
        if (!enabled || endpoint.isBlank() || model.isBlank()) {
            return new EmbeddingReadiness(false, false, false, expectedDimensions, null, false,
                    provider, model, "Embedding generation disabled or endpoint/model unconfigured");
        }

        boolean reachable = false;
        boolean modelPresent = false;
        try {
            HttpRequest probe = HttpRequest.newBuilder()
                    .uri(URI.create(endpoint + "/api/tags"))
                    .timeout(Duration.ofMillis(1500))
                    .GET()
                    .build();
            HttpResponse<String> response = httpClient.send(probe, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            if (response.statusCode() < 200 || response.statusCode() >= 300 || response.body() == null) {
                return new EmbeddingReadiness(true, false, false, expectedDimensions, null, false,
                        provider, model, "Embedding provider responded with HTTP " + response.statusCode());
            }
            reachable = true;
            JsonNode tagsRoot = objectMapper.readTree(response.body());
            JsonNode modelsNode = tagsRoot.get("models");
            if (modelsNode != null && modelsNode.isArray()) {
                for (JsonNode entry : modelsNode) {
                    String name = entry.hasNonNull("name") ? entry.get("name").asText("") : "";
                    String modelField = entry.hasNonNull("model") ? entry.get("model").asText("") : "";
                    if (matchesConfiguredModel(name) || matchesConfiguredModel(modelField)) {
                        modelPresent = true;
                        break;
                    }
                }
            }
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            return new EmbeddingReadiness(true, false, false, expectedDimensions, null, false,
                    provider, model, "Embedding readiness check interrupted");
        } catch (Exception e) {
            return new EmbeddingReadiness(true, false, false, expectedDimensions, null, false,
                    provider, model, "Embedding provider unreachable at " + endpoint);
        }

        if (!modelPresent) {
            return new EmbeddingReadiness(true, reachable, false, expectedDimensions, null, false,
                    provider, model, "Model '" + model + "' not installed in Ollama (/api/tags)");
        }

        EmbeddingProbeOutcome dimCheck = probeEmbedding("readiness dimension check");
        boolean dimMatch = dimCheck.vector().isPresent()
                && dimCheck.observedDimensions() != null
                && dimCheck.observedDimensions() == expectedDimensions;
        String detail = dimMatch
                ? "Embedding provider reachable, model present, dimensions match (" + expectedDimensions + ")"
                : (dimCheck.errorDetail() != null ? dimCheck.errorDetail() : "Embedding dimension probe failed");

        return new EmbeddingReadiness(
                true,
                reachable,
                modelPresent,
                expectedDimensions,
                dimCheck.observedDimensions(),
                dimMatch,
                provider,
                model,
                detail
        );
    }

    private boolean matchesConfiguredModel(String candidate) {
        if (candidate == null || candidate.isBlank() || model.isBlank()) {
            return false;
        }
        String normCandidate = candidate.trim().toLowerCase();
        String normModel = model.trim().toLowerCase();
        if (normCandidate.equals(normModel)) {
            return true;
        }
        // Handle Ollama tag suffix `:latest` cleanly when model omits explicit tag
        return !normModel.contains(":") && normCandidate.equals(normModel + ":latest");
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

    public String getModel() {
        return model;
    }

    public int getExpectedDimensions() {
        return expectedDimensions;
    }

    public record EmbeddingReadiness(
            boolean configured,
            boolean reachable,
            boolean modelPresent,
            int expectedDimensions,
            Integer observedDimensions,
            boolean dimensionMatch,
            String provider,
            String model,
            String statusDetail
    ) {
        public boolean isReady() {
            return configured && reachable && modelPresent && dimensionMatch;
        }
    }
}
