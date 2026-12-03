import React, { useState, useEffect } from 'react';
import type { AiSearchResult } from '../../main/search-client';
import type { TabSearchState } from '../../main/types';
import './AiSearchPage.css';

interface AiSearchPageProps {
  query: string;
  searchState?: TabSearchState | null;
  onSearchSubmit: (newQuery: string) => void;
  onRetry: () => void;
  onNavigate: (url: string) => void;
}

function getSearchModeBadge(searchData: AiSearchResult): string {
  if (searchData.backendStatus === 'offline' || searchData.isOfflineFallback) {
    return 'Search Backend Offline';
  }
  if (searchData.searchMode === 'hybrid_rrf') {
    return 'Hybrid Search (PostgreSQL FTS + pgvector RRF)';
  }
  if (searchData.searchMode === 'vector_only') {
    return 'Vector Similarity Search (pgvector)';
  }
  return 'Keyword Full-Text Search (PostgreSQL ts_rank)';
}

export const AiSearchPage: React.FC<AiSearchPageProps> = ({
  query,
  searchState,
  onSearchSubmit,
  onRetry,
  onNavigate,
}) => {
  const [draftQuery, setDraftQuery] = useState(query);

  useEffect(() => {
    setDraftQuery(query);
  }, [query]);

  const status = searchState?.status ?? 'loading';
  const searchData = searchState?.result ?? null;
  const activeQuery = searchState?.query ?? query;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = draftQuery.trim();
    if (cleaned) {
      onSearchSubmit(cleaned);
    }
  };

  return (
    <div className="ai-search-viewport" id="muthu-search-page">
      <div className="ai-search-container">
        {/* Search Input & Header */}
        <form className="ai-search-bar-form" onSubmit={handleSubmit}>
          <input
            type="text"
            className="ai-search-bar-input"
            value={draftQuery}
            onChange={(e) => setDraftQuery(e.target.value)}
            placeholder="Search indexed pages with Muthu Search..."
            aria-label="Search query"
          />
          <button type="submit" className="ai-search-bar-submit">
            Search
          </button>
        </form>

        <div className="ai-search-header">
          <h1 className="ai-search-title">
            Muthu Search: <span className="ai-search-query">"{activeQuery}"</span>
          </h1>
          {searchData && (
            <div className="ai-search-badge-row">
              <span className="search-pill-badge">{getSearchModeBadge(searchData)}</span>
              <span className="search-pill-badge">
                {searchData.aiAnswer?.synthesized
                  ? 'AI Answer Synthesized'
                  : 'No AI Synthesis (Database Results Only)'}
              </span>
            </div>
          )}
        </div>

        {/* Loading State */}
        {status === 'loading' && (
          <div className="ai-answer-card" role="status" aria-live="polite">
            <div className="ai-answer-header">
              <div className="ai-answer-label">
                <span className="ai-sparkle-icon">⏳</span>
                <strong>Searching Muthu Search Backend...</strong>
              </div>
              <span className="ai-evidence-tag">Loading</span>
            </div>
            <div className="ai-answer-body">
              <p className="ai-answer-text">Querying Spring Boot hybrid search service for "{activeQuery}"...</p>
            </div>
          </div>
        )}

        {/* Backend Unavailable / Error State */}
        {status === 'error' && (
          <div className="ai-answer-card ai-answer-card--error" role="alert">
            <div className="ai-answer-header">
              <div className="ai-answer-label">
                <span className="ai-sparkle-icon">⚠️</span>
                <strong>Search Backend Unavailable</strong>
              </div>
              <span className="ai-evidence-tag">Offline / Error</span>
            </div>
            <div className="ai-answer-body">
              <p className="ai-answer-text">
                {searchState?.errorMessage ||
                  searchData?.backendMessage ||
                  'Unable to reach the Muthu Search backend service. Verify that backend/search-service is running.'}
              </p>
              <button
                type="button"
                className="ai-search-retry-btn"
                id="btn-search-retry"
                onClick={onRetry}
              >
                ↻ Retry Search
              </button>
            </div>
          </div>
        )}

        {/* Empty State */}
        {status === 'empty' && (
          <div className="ai-answer-card">
            <div className="ai-answer-header">
              <div className="ai-answer-label">
                <span className="ai-sparkle-icon">🔍</span>
                <strong>No Results Found</strong>
              </div>
              <span className="ai-evidence-tag">0 matches</span>
            </div>
            <div className="ai-answer-body">
              <p className="ai-answer-text">
                {searchState?.errorMessage ||
                  `No indexed documents in the backend database matched "${activeQuery}".`}
              </p>
            </div>
          </div>
        )}

        {/* Success Results */}
        {status === 'success' && searchData && (
          <>
            {searchData.aiAnswer?.text && (
              <div className="ai-answer-card">
                <div className="ai-answer-header">
                  <div className="ai-answer-label">
                    <span className="ai-sparkle-icon">ℹ️</span>
                    <strong>
                      {searchData.aiAnswer.synthesized ? 'AI Synthesized Answer' : 'Retrieval Summary'}
                    </strong>
                  </div>
                  <span className="ai-evidence-tag">
                    {searchData.aiAnswer.synthesized ? 'LLM Synthesized' : 'Un-synthesized'}
                  </span>
                </div>

                <div className="ai-answer-body">
                  <p className="ai-answer-text">{searchData.aiAnswer.text}</p>
                </div>

                <div className="ai-answer-footer">
                  <small className="ai-disclaimer">
                    {searchData.rankingStrategy ||
                      'Results ranked directly from backend retrieval without fabricated summaries.'}
                  </small>
                </div>
              </div>
            )}

            {searchData.sources && searchData.sources.length > 0 && (
              <div className="ai-sources-section">
                <h3 className="section-heading">Matched Sources ({searchData.sources.length})</h3>
                <div className="ai-sources-grid">
                  {searchData.sources.map((src, idx) => (
                    <div
                      key={src.id || `${src.url}-${idx}`}
                      className="ai-source-card"
                      onClick={() => onNavigate(src.url)}
                    >
                      <div className="source-domain">
                        <span className="source-number">[{idx + 1}]</span>
                        <span className="source-host">{src.domain}</span>
                      </div>
                      <div className="source-title">{src.title}</div>
                      <div className="source-snippet">{src.snippet}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {searchData.webResults && searchData.webResults.length > 0 && (
              <div className="ai-web-results-section">
                <h3 className="section-heading">Ranked Search Results</h3>
                <div className="web-results-list">
                  {searchData.webResults.map((item, idx) => {
                    const displayScore = item.relevanceScore ?? item.bm25Score ?? 0;
                    return (
                      <div key={`${item.url}-${idx}`} className="web-result-item">
                        <div className="web-result-meta">
                          <span className="web-result-domain">{item.domain}</span>
                          <span className="web-result-score">
                            Score: {Math.round(displayScore * 100)}%
                            {item.vectorScore !== null && item.vectorScore !== undefined
                              ? ` (Vector: ${Math.round(item.vectorScore * 100)}%)`
                              : ' (Keyword Only)'}
                          </span>
                        </div>
                        <h4
                          className="web-result-title"
                          onClick={() => onNavigate(item.url)}
                        >
                          {item.title}
                        </h4>
                        <p className="web-result-snippet">{item.snippet}</p>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {searchData.relatedQueries && searchData.relatedQueries.length > 0 && (
              <div className="ai-related-section">
                <h4 className="related-heading">Related Searches</h4>
                <div className="related-pills">
                  {searchData.relatedQueries.map((rq) => (
                    <button
                      key={rq}
                      type="button"
                      className="related-pill-btn"
                      onClick={() => onSearchSubmit(rq)}
                    >
                      🔍 {rq}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};

export default AiSearchPage;
