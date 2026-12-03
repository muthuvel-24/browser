package com.muthu.browser.search.service;

import com.muthu.browser.search.dto.SearchResponseDto;
import com.muthu.browser.search.repository.DocumentRepository;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

import java.util.*;

/**
 * Search orchestrator combining PostgreSQL full-text keyword search (`ts_rank`) and
 * PostgreSQL pgvector dense cosine similarity search (`<=>`) via Reciprocal Rank Fusion (RRF, k = 60).
 *
 * Honesty & Integrity Rules:
 * 1. Never labels keyword-only results as hybrid search (`searchMode` is `"hybrid_rrf"` ONLY when
 *    real pgvector query execution occurred; otherwise `"keyword_only"` with `vectorScore = null`).
 * 2. Never fabricates AI-generated answers or citations: no LLM synthesis model is invoked here,
 *    so `aiAnswer.synthesized` is explicitly `false` and `citations` is empty.
 */
@Service
public class HybridSearchService {

    public static final int RRF_K = 60;
    private static final int CANDIDATE_LIMIT = 20;
    private static final int RESULT_LIMIT = 10;

    private final DocumentRepository documentRepository;
    private final EmbeddingService embeddingService;

    @Autowired
    public HybridSearchService(DocumentRepository documentRepository, EmbeddingService embeddingService) {
        this.documentRepository = documentRepository;
        this.embeddingService = embeddingService;
    }

    public HybridSearchService(DocumentRepository documentRepository) {
        this(documentRepository, null);
    }

    /**
     * Execute truthful keyword or hybrid RRF search. Never fabricates vector scores or AI answers.
     */
    public SearchResponseDto search(String query) {
        if (query == null || query.isBlank()) {
            return new SearchResponseDto(
                    query,
                    new SearchResponseDto.AiAnswerDto("Please provide a search query.", List.of(), false, false),
                    List.of(),
                    List.of(),
                    List.of(),
                    "empty",
                    "none",
                    false,
                    false
            );
        }

        // 1. Keyword full-text retrieval via PostgreSQL ts_rank
        List<Object[]> keywordRows = documentRepository.searchKeyword(query, CANDIDATE_LIMIT);
        Map<String, CandidateDoc> candidates = new LinkedHashMap<>();

        int kwRank = 0;
        for (Object[] r : keywordRows) {
            if (r == null || r.length < 8) continue;
            double tsRank = r[7] != null ? ((Number) r[7]).doubleValue() : 0.0;
            if (tsRank <= 0.0) continue;

            kwRank++;
            String id = (String) r[0];
            CandidateDoc doc = candidates.computeIfAbsent(id, k -> CandidateDoc.fromRow(r));
            doc.bm25Score = tsRank;
            doc.keywordRank = kwRank;
        }

        // 2. Vector retrieval ONLY when embeddings matching active model & dimension exist
        boolean vectorExecuted = false;
        if (embeddingService != null) {
            String activeModel = embeddingService.getModel();
            int expectedDims = embeddingService.getExpectedDimensions();
            long embeddedCount = documentRepository.countMatchingEmbeddedDocuments(activeModel, expectedDims);
            if (embeddedCount > 0) {
                Optional<float[]> queryVecOpt = embeddingService.generateEmbedding(query);
                if (queryVecOpt.isPresent()) {
                    String vectorLiteral = EmbeddingService.toPgVectorLiteral(queryVecOpt.get());
                    List<Object[]> vectorRows = documentRepository.searchVector(
                            vectorLiteral, activeModel, expectedDims, CANDIDATE_LIMIT);
                    vectorExecuted = true;

                    int vecRank = 0;
                    for (Object[] r : vectorRows) {
                        if (r == null || r.length < 8) continue;
                        double cosineSim = r[7] != null ? ((Number) r[7]).doubleValue() : 0.0;
                        vecRank++;
                        String id = (String) r[0];
                        CandidateDoc doc = candidates.computeIfAbsent(id, k -> CandidateDoc.fromRow(r));
                        doc.vectorScore = cosineSim;
                        doc.vectorRank = vecRank;
                    }
                }
            }
        }

        // 3. Score and rank candidates
        String searchMode;
        String rankingStrategy;
        if (vectorExecuted) {
            searchMode = candidates.values().stream().anyMatch(d -> d.keywordRank > 0)
                    ? "hybrid_rrf"
                    : "vector_only";
            rankingStrategy = searchMode.equals("hybrid_rrf")
                    ? "Reciprocal Rank Fusion (k=60): 1/(60+keyword_rank) + 1/(60+vector_rank)"
                    : "pgvector HNSW cosine similarity (1 - cosine_distance)";

            // Normalized RRF max score with dual rank-1 = 2 / (60 + 1)
            double maxRrf = 2.0 / (RRF_K + 1.0);
            for (CandidateDoc doc : candidates.values()) {
                double rrf = 0.0;
                if (doc.keywordRank > 0) {
                    rrf += 1.0 / (RRF_K + doc.keywordRank);
                }
                if (doc.vectorRank > 0) {
                    rrf += 1.0 / (RRF_K + doc.vectorRank);
                }
                doc.combinedScore = Math.min(1.0, rrf / maxRrf);
            }
        } else {
            searchMode = "keyword_only";
            rankingStrategy = "PostgreSQL full-text ts_rank only (vector embeddings unavailable or unindexed)";
            for (CandidateDoc doc : candidates.values()) {
                double ts = doc.bm25Score != null ? doc.bm25Score : 0.0;
                doc.combinedScore = ts / (1.0 + ts);
                doc.vectorScore = null;
            }
        }

        List<CandidateDoc> sorted = new ArrayList<>(candidates.values());
        sorted.sort(Comparator.comparingDouble((CandidateDoc d) -> d.combinedScore).reversed());
        if (sorted.size() > RESULT_LIMIT) {
            sorted = sorted.subList(0, RESULT_LIMIT);
        }

        List<SearchResponseDto.SourceDto> sources = new ArrayList<>();
        List<SearchResponseDto.WebResultDto> webResults = new ArrayList<>();
        int rank = 1;
        for (CandidateDoc doc : sorted) {
            sources.add(new SearchResponseDto.SourceDto(
                    doc.id,
                    doc.title,
                    doc.url,
                    doc.domain,
                    doc.snippet,
                    doc.combinedScore
            ));
            webResults.add(new SearchResponseDto.WebResultDto(
                    doc.title,
                    doc.url,
                    doc.snippet,
                    doc.domain,
                    doc.bm25Score,
                    vectorExecuted ? doc.vectorScore : null,
                    doc.combinedScore,
                    rank++
            ));
        }

        // Never fabricate AI answers or citations: synthesis is explicitly disabled/unconfigured
        String honestNotice = sources.isEmpty()
                ? "No indexed documents matched \"" + query + "\". AI answer synthesis is unavailable."
                : "Retrieved " + sources.size() + " indexed result(s) via " + searchMode
                  + ". No LLM synthesized an AI answer or citations.";

        SearchResponseDto.AiAnswerDto aiAnswer = new SearchResponseDto.AiAnswerDto(
                honestNotice,
                List.of(),
                false,
                false
        );

        return new SearchResponseDto(
                query,
                aiAnswer,
                sources,
                webResults,
                List.of(),
                searchMode,
                rankingStrategy,
                !keywordRows.isEmpty(),
                vectorExecuted
        );
    }

    private static final class CandidateDoc {
        final String id;
        final String url;
        final String title;
        final String snippet;
        final String domain;
        Double bm25Score;
        Double vectorScore;
        int keywordRank = 0;
        int vectorRank = 0;
        double combinedScore = 0.0;

        private CandidateDoc(String id, String url, String title, String snippet, String domain) {
            this.id = id;
            this.url = url;
            this.title = title;
            this.snippet = snippet;
            this.domain = domain;
        }

        static CandidateDoc fromRow(Object[] r) {
            return new CandidateDoc(
                    (String) r[0],
                    (String) r[1],
                    (String) r[2],
                    (String) r[3],
                    (String) r[5]
            );
        }
    }
}
