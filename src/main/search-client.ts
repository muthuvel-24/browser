/**
 * Muthu Browser — Search Engine Client & Query Understanding
 *
 * Connects to the Spring Boot search backend (`backend/search-service`) using
 * runtime configuration from env (`MUTHU_SEARCH_API_URL`) or packaged `resources/backend-config.json`.
 *
 * Integrity Guarantees:
 * - Never fabricates search results from a local offline demo corpus when the backend is unavailable.
 * - Reports explicit `backendStatus: 'offline'` + actionable diagnostics on HTTP/network/parse errors.
 * - Never claims vector search or AI synthesis occurred unless reported by the live backend response.
 */

import fs from 'node:fs';
import path from 'node:path';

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
  httpStatus?: number;
}

export interface SearchRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_SEARCH_API_URL = 'http://localhost:8080/api/v1/search';

function isValidHttpUrl(candidate: string): boolean {
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Resolve search backend endpoint from:
 * 1) Explicit argument
 * 2) `MUTHU_SEARCH_API_URL` environment variable
 * 3) Packaged/dev `resources/backend-config.json`
 * 4) Default `http://localhost:8080/api/v1/search`
 */
export function resolveConfiguredSearchApiUrl(explicitUrl?: string): string {
  if (explicitUrl && explicitUrl.trim() && isValidHttpUrl(explicitUrl.trim())) {
    return explicitUrl.trim();
  }

  const envUrl = process.env.MUTHU_SEARCH_API_URL?.trim();
  if (envUrl && isValidHttpUrl(envUrl)) {
    return envUrl;
  }

  const configCandidates: string[] = [];
  if (typeof process.resourcesPath === 'string' && process.resourcesPath.trim()) {
    configCandidates.push(path.join(process.resourcesPath, 'backend-config.json'));
  }
  configCandidates.push(path.resolve(process.cwd(), 'resources', 'backend-config.json'));

  for (const configPath of configCandidates) {
    try {
      if (!fs.existsSync(configPath)) continue;
      const raw = fs.readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(raw) as { searchApiUrl?: unknown };
      if (typeof parsed.searchApiUrl === 'string' && isValidHttpUrl(parsed.searchApiUrl.trim())) {
        return parsed.searchApiUrl.trim();
      }
    } catch {
      // Ignore malformed/unreadable config candidate and continue fallback chain
    }
  }

  return DEFAULT_SEARCH_API_URL;
}

export class SearchClient {
  private readonly backendUrl: string;

  constructor(backendUrl?: string) {
    this.backendUrl = resolveConfiguredSearchApiUrl(backendUrl);
  }

  public getBackendUrl(): string {
    return this.backendUrl;
  }

  /**
   * Determine whether an input is a navigational URL or a search query.
   */
  public static isSearchQuery(input: string): boolean {
    const trimmed = input.trim();
    if (!trimmed) return false;

    // Direct schemes or localhost
    if (/^(https?|file|ftp|about|chrome|mailto|muthu):/i.test(trimmed)) return false;
    if (/^localhost(:\d+)?(\/.*)?$/i.test(trimmed)) return false;
    if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(:\d+)?(\/.*)?$/.test(trimmed)) return false;

    // If it contains spaces or question marks, it is a search query
    if (/\s|\?/.test(trimmed)) return true;

    // Standard domain pattern check (e.g. 'github.com', 'site.co.uk/path')
    const hasTld = /^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+(\/.*)?$/.test(trimmed);
    return !hasTld;
  }

  private buildUnavailableResult(query: string, detail: string, httpStatus?: number): AiSearchResult {
    return {
      query,
      aiAnswer: {
        text: '',
        citations: [],
        hasSufficientEvidence: false,
        synthesized: false,
      },
      sources: [],
      webResults: [],
      relatedQueries: [],
      searchMode: 'backend_unavailable',
      rankingStrategy: 'none (search backend unavailable)',
      keywordSearchUsed: false,
      vectorSearchUsed: false,
      isOfflineFallback: true,
      backendStatus: 'offline',
      backendMessage: detail,
      httpStatus,
    };
  }

  /**
   * Execute live search against the Spring Boot search backend.
   * Never returns hardcoded demo results on backend outage.
   */
  async search(query: string, options: SearchRequestOptions = {}): Promise<AiSearchResult> {
    const trimmed = query.trim();
    if (!trimmed) {
      return this.buildUnavailableResult('', 'Enter a search query to search.');
    }

    const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 5000);
    const combinedSignal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    try {
      const requestUrl = `${this.backendUrl}?q=${encodeURIComponent(trimmed)}`;
      const res = await fetch(requestUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: combinedSignal,
      });

      if (!res.ok) {
        return this.buildUnavailableResult(
          trimmed,
          `Muthu Search Backend (${this.backendUrl}) returned HTTP ${res.status}.`,
          res.status
        );
      }

      const raw = (await res.json()) as Partial<AiSearchResult> | null;
      if (!raw || typeof raw !== 'object') {
        return this.buildUnavailableResult(
          trimmed,
          `Muthu Search Backend (${this.backendUrl}) returned an invalid JSON payload.`
        );
      }

      const sources = Array.isArray(raw.sources) ? raw.sources : [];
      const webResults = Array.isArray(raw.webResults) ? raw.webResults : [];
      const relatedQueries = Array.isArray(raw.relatedQueries) ? raw.relatedQueries : [];
      const aiAnswer = raw.aiAnswer && typeof raw.aiAnswer === 'object'
        ? {
            text: typeof raw.aiAnswer.text === 'string' ? raw.aiAnswer.text : '',
            citations: Array.isArray(raw.aiAnswer.citations) ? raw.aiAnswer.citations : [],
            hasSufficientEvidence: Boolean(raw.aiAnswer.hasSufficientEvidence),
            synthesized: Boolean(raw.aiAnswer.synthesized),
          }
        : {
            text: '',
            citations: [],
            hasSufficientEvidence: false,
            synthesized: false,
          };

      return {
        query: typeof raw.query === 'string' && raw.query.trim() ? raw.query : trimmed,
        aiAnswer,
        sources,
        webResults,
        relatedQueries,
        searchMode: typeof raw.searchMode === 'string' ? raw.searchMode : 'backend_search',
        rankingStrategy: typeof raw.rankingStrategy === 'string' ? raw.rankingStrategy : undefined,
        keywordSearchUsed: Boolean(raw.keywordSearchUsed),
        vectorSearchUsed: Boolean(raw.vectorSearchUsed),
        isOfflineFallback: false,
        backendStatus: 'online',
        backendMessage: typeof raw.backendMessage === 'string' ? raw.backendMessage : undefined,
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'connection refused';
      return this.buildUnavailableResult(
        trimmed,
        `Muthu Search Backend (${this.backendUrl}) is unreachable: ${detail}`
      );
    }
  }
}
