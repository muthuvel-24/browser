/**
 * Muthu Browser — URL Utilities
 *
 * Handles URL normalization (bare domains, search queries, brand shortcuts)
 * and tracking parameter stripping for privacy.
 */

import { SEARCH_ENGINE_URLS, type SearchEngine } from './settings-types';

export const INTERNAL_SEARCH_URL_PREFIX = 'muthu://search?q=';

// ─── Tracking Parameters ────────────────────────────────────────

/** Set of known tracking query parameter prefixes/names */
const TRACKING_PARAMS = new Set([
  // Google Analytics / Ads
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'utm_id', 'utm_source_platform', 'utm_creative_format', 'utm_marketing_tactic',
  'gclid', 'gclsrc', 'dclid', 'gbraid', 'wbraid',
  '_ga', '_gl', '_gac',

  // Facebook / Meta
  'fbclid', 'fb_action_ids', 'fb_action_types', 'fb_ref', 'fb_source',

  // Microsoft / Bing
  'msclkid',

  // Twitter / X
  'twclid',

  // Instagram
  'igshid', 'ig_mid', 'ig_rid',

  // Mailchimp / Email
  'mc_cid', 'mc_eid',

  // HubSpot
  'hsa_cam', 'hsa_grp', 'hsa_mt', 'hsa_src', 'hsa_ad', 'hsa_acc',
  'hsa_net', 'hsa_ver', 'hsa_la', 'hsa_ol', 'hsa_kw',
  '_hsenc', '_hsmi', '__hssc', '__hstc', '__hsfp',

  // Adobe / Marketo / Misc
  'mkt_tok', 'trk', 'trkCampaign', 'trkInfo',
  'epik',       // Pinterest
  'si',         // Spotify
  'igsh',       // Instagram stories
  'ref',        // Generic referrer tracking
  's_kwcid',    // Adobe Advertising Cloud
  'ef_id',      // Adobe
]);

/**
 * Strips known tracking query parameters from a URL.
 * Preserves the rest of the URL intact.
 *
 * @param urlString - The full URL to sanitize
 * @returns The URL with tracking params removed
 */
export function stripTrackingParams(urlString: string): string {
  try {
    const url = new URL(urlString);

    // Never strip parameters on authentication, OAuth, or sign-in endpoints
    const host = url.hostname.toLowerCase();
    const pathname = url.pathname.toLowerCase();
    if (
      host.includes('accounts.google.com') ||
      host.includes('auth0.com') ||
      host.includes('clerk.dev') ||
      host.includes('claude.ai') ||
      pathname.includes('/oauth') ||
      pathname.includes('/auth') ||
      pathname.includes('/login') ||
      pathname.includes('/signin') ||
      pathname.includes('/gsi/')
    ) {
      return urlString;
    }

    // Collect params to delete (can't mutate while iterating)
    const paramsToRemove: string[] = [];
    for (const key of url.searchParams.keys()) {
      const lowerKey = key.toLowerCase();
      if (TRACKING_PARAMS.has(lowerKey) || lowerKey.startsWith('utm_')) {
        paramsToRemove.push(key);
      }
    }

    for (const key of paramsToRemove) {
      url.searchParams.delete(key);
    }

    return url.toString();
  } catch {
    // If URL is malformed, return as-is
    return urlString;
  }
}

/**
 * Detects if a requested new window URL is an OAuth, Single Sign-On (SSO),
 * or popup authentication flow that requires preserving window.opener.
 */
export function isAuthOrPopup(url: string, features?: string): boolean {
  if (!url) return false;
  const lowerUrl = url.toLowerCase();

  // 1. Explicit window features (e.g. width=500, height=600) indicate a popup dialog
  if (features && (features.includes('width=') || features.includes('height='))) {
    return true;
  }

  // 2. Known Auth, OAuth, and Identity Providers
  if (
    lowerUrl.includes('accounts.google.com') ||
    lowerUrl.includes('appleid.apple.com') ||
    lowerUrl.includes('login.microsoftonline.com') ||
    lowerUrl.includes('github.com/login') ||
    lowerUrl.includes('auth0.com') ||
    lowerUrl.includes('clerk.dev') ||
    lowerUrl.includes('facebook.com/v') ||
    lowerUrl.includes('twitter.com/i/oauth2') ||
    lowerUrl.includes('x.com/i/oauth2') ||
    lowerUrl.includes('/oauth') ||
    lowerUrl.includes('/auth') ||
    lowerUrl.includes('/signin') ||
    lowerUrl.includes('/login') ||
    lowerUrl.includes('/gsi/')
  ) {
    return true;
  }

  return false;
}

// ─── URL Normalization & Brand Shortcuts ────────────────────────

/** Pattern to detect if input looks like a URL with domain extension */
const URL_PATTERN = /^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/;

/** Default search engine key */
export const DEFAULT_SEARCH_ENGINE: SearchEngine = 'muthu';

/**
 * Parse internal `muthu://search?q=...` URLs cleanly.
 */
export function parseMuthuSearchUrl(rawUrl: string): { isSearch: boolean; query: string } {
  if (typeof rawUrl !== 'string' || !rawUrl.trim().toLowerCase().startsWith('muthu://search')) {
    return { isSearch: false, query: '' };
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'muthu:' || parsed.hostname.toLowerCase() !== 'search') {
      return { isSearch: false, query: '' };
    }
    const query = (parsed.searchParams.get('q') ?? '').trim();
    return { isSearch: true, query };
  } catch {
    return { isSearch: false, query: '' };
  }
}

/**
 * Build the destination URL for a search query according to the active SearchEngine setting.
 */
export function buildSearchTargetUrl(query: string, searchEngine: SearchEngine = DEFAULT_SEARCH_ENGINE): string {
  const safeEngine: SearchEngine = Object.prototype.hasOwnProperty.call(SEARCH_ENGINE_URLS, searchEngine)
    ? searchEngine
    : DEFAULT_SEARCH_ENGINE;
  const template = SEARCH_ENGINE_URLS[safeEngine] || INTERNAL_SEARCH_URL_PREFIX;
  return `${template}${encodeURIComponent(query)}`;
}

/** Explicit domain mappings for popular keywords */
const KEYWORD_DOMAINS: Record<string, string> = {
  'amazon': 'https://www.amazon.com',
  'amazon.in': 'https://www.amazon.in',
  'flipkart': 'https://www.flipkart.com',
  'claude': 'https://claude.ai',
  'claude.ai': 'https://claude.ai',
  'chatgpt': 'https://chatgpt.com',
  'youtube': 'https://www.youtube.com',
  'google': 'https://www.google.com',
  'github': 'https://github.com',
  'wikipedia': 'https://www.wikipedia.org',
  'reddit': 'https://www.reddit.com',
  'facebook': 'https://www.facebook.com',
  'instagram': 'https://www.instagram.com',
  'twitter': 'https://twitter.com',
  'x': 'https://x.com',
  'linkedin': 'https://www.linkedin.com',
  'netflix': 'https://www.netflix.com',
  'spotify': 'https://open.spotify.com',
  'whatsapp': 'https://web.whatsapp.com',
  'gmail': 'https://mail.google.com',
  'yahoo': 'https://www.yahoo.com',
  'bing': 'https://www.bing.com',
  'duckduckgo': 'https://duckduckgo.com',
  'ebay': 'https://www.ebay.com',
};

/** Allowed safe schemes for navigation */
const ALLOWED_SCHEMES = new Set(['http:', 'https:', 'about:', 'data:']);

/**
 * Validates if a URL uses an allowed safe scheme.
 * Disallows dangerous schemes like javascript:, vbscript:, file: (unless explicitly approved).
 */
export function isAllowedScheme(urlString: string): boolean {
  try {
    const parsed = new URL(urlString);
    const proto = parsed.protocol.toLowerCase();
    if (proto === 'muthu:') {
      return parsed.hostname.toLowerCase() === 'search';
    }
    return ALLOWED_SCHEMES.has(proto);
  } catch {
    // If not a valid URL structure yet, check raw prefix
    const lower = urlString.trim().toLowerCase();
    if (lower.startsWith('javascript:') || lower.startsWith('vbscript:') || lower.startsWith('file:')) {
      return false;
    }
    return true;
  }
}

/**
 * Normalizes user input from the address bar into a valid destination URL or internal `muthu://search` route.
 *
 * - Enforces strict URI scheme safety (blocks javascript:, vbscript:)
 * - Handles explicit protocols (https://, http://, approved muthu://search)
 * - Resolves direct brand keywords (e.g., "amazon" → "https://www.amazon.com")
 * - Handles bare domains (e.g., "amazon.in", "github.com") and localhost
 * - Routes search queries to the configured search engine (`muthu` backend search by default)
 */
export function resolveNavigationTarget(
  input: string,
  searchEngine: SearchEngine = DEFAULT_SEARCH_ENGINE
): string {
  const trimmed = input.trim();
  if (!trimmed) return 'about:blank';

  const lower = trimmed.toLowerCase();

  // Block dangerous schemes (e.g., javascript:alert(1), vbscript:, file:)
  if (lower.startsWith('javascript:') || lower.startsWith('vbscript:') || lower.startsWith('file:')) {
    console.warn(`[Security] Blocked execution of dangerous scheme: ${trimmed}`);
    return buildSearchTargetUrl(trimmed, searchEngine);
  }

  // 0. Internal Muthu Search route (`muthu://search?q=...`)
  if (lower.startsWith('muthu://')) {
    const parsedSearch = parseMuthuSearchUrl(trimmed);
    if (parsedSearch.isSearch) {
      return `${INTERNAL_SEARCH_URL_PREFIX}${encodeURIComponent(parsedSearch.query)}`;
    }
    return 'about:blank';
  }

  // 1. Explicit keyword match (e.g., "amazon", "claude")
  if (KEYWORD_DOMAINS[lower]) {
    return KEYWORD_DOMAINS[lower];
  }

  // 2. Already has a protocol (http://, https://)
  if (/^https?:\/\//i.test(trimmed)) {
    return stripTrackingParams(trimmed);
  }

  // 3. Domain with TLD extension (e.g. "amazon.in", "github.com", "sub.domain.co.uk")
  if (URL_PATTERN.test(trimmed) || /^[\w-]+\.(ai|com|org|net|io|co|in|dev|tech|app|edu|gov)$/i.test(trimmed)) {
    return `https://${trimmed}`;
  }

  // 4. Localhost or explicit IPv4 host with optional port
  if (/^localhost(:\d+)?(\/\S*)?$/i.test(trimmed) || /^\d{1,3}(?:\.\d{1,3}){3}(:\d+)?(\/\S*)?$/.test(trimmed)) {
    return `http://${trimmed}`;
  }

  // 5. Treat search terms & multi-word queries via configured search provider (`muthu` by default)
  return buildSearchTargetUrl(trimmed, searchEngine);
}

export function normalizeUrl(
  input: string,
  searchEngine: SearchEngine = DEFAULT_SEARCH_ENGINE
): string {
  return resolveNavigationTarget(input, searchEngine);
}
