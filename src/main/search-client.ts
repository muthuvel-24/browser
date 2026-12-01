/**
 * Muthu Browser — Search Engine Client & Query Understanding
 *
 * Connects to the Spring Boot search backend (`backend/search-service`) when running.
 * If the backend is offline, executes transparent local TF-IDF keyword matching over
 * bundled documentation entries — explicitly flagged as offline local matching:
 * - Never claims hybrid vector search when vector embeddings did not execute.
 * - Never fabricates AI-generated answers or synthetic citations when no LLM ran.
 */

export interface SearchSource {
  id: string;
  title: string;
  url: string;
  domain: string;
  snippet: string;
  publishedDate?: string;
  score: number;
}

export interface AiSearchResult {
  query: string;
  aiAnswer: {
    text: string;
    citations: Array<{ sourceId: string; citationIndex: number; quote: string }>;
    hasSufficientEvidence: boolean;
    synthesized?: boolean;
  };
  sources: SearchSource[];
  webResults: Array<{
    title: string;
    url: string;
    snippet: string;
    domain: string;
    bm25Score: number | null;
    vectorScore: number | null;
    relevanceScore?: number;
    finalRank: number;
  }>;
  relatedQueries: string[];
  searchMode?: string;
  rankingStrategy?: string;
  keywordSearchUsed?: boolean;
  vectorSearchUsed?: boolean;
  isOfflineFallback?: boolean;
  backendStatus?: 'online' | 'offline';
  backendMessage?: string;
}

export class SearchClient {
  private backendUrl: string;

  constructor(backendUrl = process.env.MUTHU_SEARCH_API_URL || 'http://localhost:8080/api/v1/search') {
    this.backendUrl = backendUrl;
  }

  /**
   * Determine whether an input is a navigational URL or a search query.
   */
  public static isSearchQuery(input: string): boolean {
    const trimmed = input.trim();
    if (!trimmed) return false;

    // Direct schemes or localhost
    if (/^(https?|file|ftp|about|chrome|mailto):/i.test(trimmed)) return false;
    if (/^localhost(:\d+)?(\/.*)?$/i.test(trimmed)) return false;
    if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(:\d+)?(\/.*)?$/.test(trimmed)) return false;

    // If it contains spaces or question marks, it is a search query
    if (/\s|\?/.test(trimmed)) return true;

    // Standard domain pattern check (e.g. 'github.com', 'site.co.uk/path')
    const hasTld = /^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+(\/.*)?$/.test(trimmed);
    return !hasTld;
  }

  /**
   * Execute search against the Spring Boot backend, or fall back honestly to local TF-IDF.
   */
  async search(query: string): Promise<AiSearchResult> {
    const trimmed = query.trim();

    try {
      const res = await fetch(`${this.backendUrl}?q=${encodeURIComponent(trimmed)}`, {
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) {
        const data = (await res.json()) as AiSearchResult;
        data.backendStatus = 'online';
        data.isOfflineFallback = false;
        return data;
      }
    } catch {
      // Backend is offline or unreachable
    }

    return this.executeLocalKeywordFallback(trimmed);
  }

  /**
   * Local TF-IDF keyword fallback over bundled reference documents.
   * Explicitly sets vectorScore = null, synthesized = false, and citations = [].
   */
  private executeLocalKeywordFallback(query: string): AiSearchResult {
    const qLower = query.toLowerCase();
    const queryTerms = qLower.split(/\s+/).filter((t) => t.length > 1);

    const CORPUS = [
      {
        id: 'doc-w3c-privacy',
        title: 'W3C Privacy-Preserving Web Standards & Architecture',
        domain: 'w3.org',
        url: 'https://www.w3.org/standards/webdesign/privacy',
        snippet: 'Web privacy standards mandate state partitioning, third-party cookie restrictions, DNS-over-HTTPS (DoH) encrypted resolution, and anti-fingerprinting client normalization.',
        fullText: 'Web privacy standards mandate state partitioning, third-party cookie restrictions, DNS-over-HTTPS (DoH) encrypted resolution, and anti-fingerprinting client normalization.',
      },
      {
        id: 'doc-wireguard',
        title: 'WireGuard Kernel Network Tunnel Protocol & Cryptography',
        domain: 'wireguard.com',
        url: 'https://www.wireguard.com/protocol/',
        snippet: 'WireGuard provides next-generation VPN tunnel encryption utilizing ChaCha20-Poly1305 AEAD, Curve25519 ECDH key exchange, and Blake2s hashing.',
        fullText: 'WireGuard provides next-generation VPN tunnel encryption utilizing ChaCha20-Poly1305 AEAD, Curve25519 ECDH key exchange, and Blake2s hashing.',
      },
      {
        id: 'doc-pgvector',
        title: 'PostgreSQL pgvector: Open-Source Vector Similarity Search',
        domain: 'github.com/pgvector/pgvector',
        url: 'https://github.com/pgvector/pgvector',
        snippet: 'pgvector adds exact and approximate nearest neighbor search to PostgreSQL, supporting L2 distance, cosine similarity distance, and inner product indexing with HNSW and IVFFlat.',
        fullText: 'pgvector adds exact and approximate nearest neighbor search to PostgreSQL, supporting L2 distance, cosine similarity distance, and inner product indexing with HNSW and IVFFlat.',
      },
      {
        id: 'doc-hybrid-search',
        title: 'Hybrid Search: Merging Sparse BM25 Keyword Search with Dense Vector Retrieval',
        domain: 'elastic.co',
        url: 'https://www.elastic.co/what-is/hybrid-search',
        snippet: 'Hybrid search combines lexical keyword matching (BM25) with vector embeddings to achieve higher retrieval recall, reranking top-k results using reciprocal rank fusion.',
        fullText: 'Hybrid search combines lexical keyword matching (BM25) with vector embeddings to achieve higher retrieval recall, reranking top-k results using reciprocal rank fusion.',
      },
    ];

    const docCount = CORPUS.length;
    const scoredDocs = CORPUS.map((doc) => {
      const docLower = (doc.title + ' ' + doc.fullText).toLowerCase();
      const docWords = docLower.split(/\W+/).filter(Boolean);
      const totalWords = docWords.length || 1;

      let matchedTerms = 0;
      let tfIdfScore = 0;

      for (const term of queryTerms) {
        const termFreq = docWords.filter((w) => w === term || w.includes(term)).length;
        if (termFreq > 0) {
          matchedTerms++;
          const tf = termFreq / totalWords;
          const docsWithTerm = CORPUS.filter((d) => (d.title + ' ' + d.fullText).toLowerCase().includes(term)).length;
          const idf = Math.log(1 + docCount / (1 + docsWithTerm));
          tfIdfScore += tf * idf * 10;
        }
      }

      const keywordScore = Number(Math.min(1.0, (matchedTerms * 0.25) + (tfIdfScore * 0.5)).toFixed(3));
      return {
        ...doc,
        keywordScore,
        matchedTerms,
      };
    })
      .filter((d) => d.matchedTerms > 0)
      .sort((a, b) => b.keywordScore - a.keywordScore);

    const sources: SearchSource[] = scoredDocs.map((d) => ({
      id: d.id,
      title: d.title,
      url: d.url,
      domain: d.domain,
      snippet: d.snippet,
      score: d.keywordScore,
    }));

    const webResults = scoredDocs.map((d, index) => ({
      title: d.title,
      url: d.url,
      snippet: d.snippet,
      domain: d.domain,
      bm25Score: d.keywordScore,
      vectorScore: null,
      relevanceScore: d.keywordScore,
      finalRank: index + 1,
    }));

    const answerText = sources.length > 0
      ? `[Offline Keyword Fallback] Search backend (${this.backendUrl}) is unreachable. Matched ${sources.length} local reference document(s) using TF-IDF keyword matching only (no vector embeddings or AI answer synthesis ran).`
      : `No local reference documents matched "${query}". Search backend (${this.backendUrl}) is offline and no AI answer was generated.`;

    return {
      query,
      aiAnswer: {
        text: answerText,
        citations: [],
        hasSufficientEvidence: false,
        synthesized: false,
      },
      sources,
      webResults,
      relatedQueries: [],
      searchMode: 'offline_local_tfidf_only',
      rankingStrategy: 'Local TF-IDF keyword scoring only (backend & vector search offline)',
      keywordSearchUsed: true,
      vectorSearchUsed: false,
      isOfflineFallback: true,
      backendStatus: 'offline',
      backendMessage: `Search backend (${this.backendUrl}) is offline. Showing local keyword matches only.`,
    };
  }
}
