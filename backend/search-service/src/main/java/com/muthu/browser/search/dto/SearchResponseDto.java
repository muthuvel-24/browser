package com.muthu.browser.search.dto;

import java.util.List;

public class SearchResponseDto {

    private String query;
    private AiAnswerDto aiAnswer;
    private List<SourceDto> sources;
    private List<WebResultDto> webResults;
    private List<String> relatedQueries;
    private boolean isOfflineFallback;
    private String searchMode;
    private String rankingStrategy;
    private boolean keywordSearchUsed;
    private boolean vectorSearchUsed;

    public SearchResponseDto() {}

    public SearchResponseDto(String query, AiAnswerDto aiAnswer, List<SourceDto> sources,
                             List<WebResultDto> webResults, List<String> relatedQueries) {
        this(query, aiAnswer, sources, webResults, relatedQueries, "keyword_only",
                "PostgreSQL full-text ts_rank only", !webResults.isEmpty(), false);
    }

    public SearchResponseDto(String query, AiAnswerDto aiAnswer, List<SourceDto> sources,
                             List<WebResultDto> webResults, List<String> relatedQueries,
                             String searchMode, String rankingStrategy,
                             boolean keywordSearchUsed, boolean vectorSearchUsed) {
        this.query = query;
        this.aiAnswer = aiAnswer;
        this.sources = sources;
        this.webResults = webResults;
        this.relatedQueries = relatedQueries;
        this.isOfflineFallback = false;
        this.searchMode = searchMode;
        this.rankingStrategy = rankingStrategy;
        this.keywordSearchUsed = keywordSearchUsed;
        this.vectorSearchUsed = vectorSearchUsed;
    }

    public String getQuery() { return query; }
    public void setQuery(String query) { this.query = query; }

    public AiAnswerDto getAiAnswer() { return aiAnswer; }
    public void setAiAnswer(AiAnswerDto aiAnswer) { this.aiAnswer = aiAnswer; }

    public List<SourceDto> getSources() { return sources; }
    public void setSources(List<SourceDto> sources) { this.sources = sources; }

    public List<WebResultDto> getWebResults() { return webResults; }
    public void setWebResults(List<WebResultDto> webResults) { this.webResults = webResults; }

    public List<String> getRelatedQueries() { return relatedQueries; }
    public void setRelatedQueries(List<String> relatedQueries) { this.relatedQueries = relatedQueries; }

    public boolean isOfflineFallback() { return isOfflineFallback; }
    public void setOfflineFallback(boolean offlineFallback) { isOfflineFallback = offlineFallback; }

    public String getSearchMode() { return searchMode; }
    public void setSearchMode(String searchMode) { this.searchMode = searchMode; }

    public String getRankingStrategy() { return rankingStrategy; }
    public void setRankingStrategy(String rankingStrategy) { this.rankingStrategy = rankingStrategy; }

    public boolean isKeywordSearchUsed() { return keywordSearchUsed; }
    public void setKeywordSearchUsed(boolean keywordSearchUsed) { this.keywordSearchUsed = keywordSearchUsed; }

    public boolean isVectorSearchUsed() { return vectorSearchUsed; }
    public void setVectorSearchUsed(boolean vectorSearchUsed) { this.vectorSearchUsed = vectorSearchUsed; }

    public static class AiAnswerDto {
        private String text;
        private List<CitationDto> citations;
        private boolean hasSufficientEvidence;
        private boolean synthesized;

        public AiAnswerDto() {}
        public AiAnswerDto(String text, List<CitationDto> citations, boolean hasSufficientEvidence) {
            this(text, citations, hasSufficientEvidence, false);
        }

        public AiAnswerDto(String text, List<CitationDto> citations, boolean hasSufficientEvidence, boolean synthesized) {
            this.text = text;
            this.citations = citations;
            this.hasSufficientEvidence = hasSufficientEvidence;
            this.synthesized = synthesized;
        }

        public String getText() { return text; }
        public void setText(String text) { this.text = text; }

        public List<CitationDto> getCitations() { return citations; }
        public void setCitations(List<CitationDto> citations) { this.citations = citations; }

        public boolean isHasSufficientEvidence() { return hasSufficientEvidence; }
        public void setHasSufficientEvidence(boolean hasSufficientEvidence) { this.hasSufficientEvidence = hasSufficientEvidence; }

        public boolean isSynthesized() { return synthesized; }
        public void setSynthesized(boolean synthesized) { this.synthesized = synthesized; }
    }

    public static class CitationDto {
        private String sourceId;
        private int citationIndex;
        private String quote;

        public CitationDto() {}
        public CitationDto(String sourceId, int citationIndex, String quote) {
            this.sourceId = sourceId;
            this.citationIndex = citationIndex;
            this.quote = quote;
        }

        public String getSourceId() { return sourceId; }
        public void setSourceId(String sourceId) { this.sourceId = sourceId; }

        public int getCitationIndex() { return citationIndex; }
        public void setCitationIndex(int citationIndex) { this.citationIndex = citationIndex; }

        public String getQuote() { return quote; }
        public void setQuote(String quote) { this.quote = quote; }
    }

    public static class SourceDto {
        private String id;
        private String title;
        private String url;
        private String domain;
        private String snippet;
        private double score;

        public SourceDto() {}
        public SourceDto(String id, String title, String url, String domain, String snippet, double score) {
            this.id = id;
            this.title = title;
            this.url = url;
            this.domain = domain;
            this.snippet = snippet;
            this.score = score;
        }

        public String getId() { return id; }
        public void setId(String id) { this.id = id; }

        public String getTitle() { return title; }
        public void setTitle(String title) { this.title = title; }

        public String getUrl() { return url; }
        public void setUrl(String url) { this.url = url; }

        public String getDomain() { return domain; }
        public void setDomain(String domain) { this.domain = domain; }

        public String getSnippet() { return snippet; }
        public void setSnippet(String snippet) { this.snippet = snippet; }

        public double getScore() { return score; }
        public void setScore(double score) { this.score = score; }
    }

    public static class WebResultDto {
        private String title;
        private String url;
        private String snippet;
        private String domain;
        private Double bm25Score;
        private double relevanceScore;
        private Double vectorScore; // Null unless genuine vector similarity search ran
        private int finalRank;

        public WebResultDto() {}
        public WebResultDto(String title, String url, String snippet, String domain,
                            Double bm25Score, Double vectorScore, double relevanceScore, int finalRank) {
            this.title = title;
            this.url = url;
            this.snippet = snippet;
            this.domain = domain;
            this.bm25Score = bm25Score;
            this.vectorScore = vectorScore;
            this.relevanceScore = relevanceScore;
            this.finalRank = finalRank;
        }

        public String getTitle() { return title; }
        public void setTitle(String title) { this.title = title; }

        public String getUrl() { return url; }
        public void setUrl(String url) { this.url = url; }

        public String getSnippet() { return snippet; }
        public void setSnippet(String snippet) { this.snippet = snippet; }

        public String getDomain() { return domain; }
        public void setDomain(String domain) { this.domain = domain; }

        public Double getBm25Score() { return bm25Score; }
        public void setBm25Score(Double bm25Score) { this.bm25Score = bm25Score; }

        public double getRelevanceScore() { return relevanceScore; }
        public void setRelevanceScore(double relevanceScore) { this.relevanceScore = relevanceScore; }

        public Double getVectorScore() { return vectorScore; }
        public void setVectorScore(Double vectorScore) { this.vectorScore = vectorScore; }

        public int getFinalRank() { return finalRank; }
        public void setFinalRank(int finalRank) { this.finalRank = finalRank; }
    }
}
