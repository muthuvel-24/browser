/**
 * Muthu Browser — Authentication & Google Identity Utilities
 *
 * Provides shared URL detection and domain validation for Google authentication
 * and embedded sign-in rejection flows (RFC 8252).
 */

/**
 * Detects whether a URL is on Google Accounts authentication (accounts.google.com).
 * Excludes standard Google Search (www.google.com).
 */
export function isGoogleAuthUrl(url?: string | null): boolean {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return host === 'accounts.google.com' || host.endsWith('.accounts.google.com');
  } catch {
    return false;
  }
}

/**
 * Detects whether a URL or page state represents Google's embedded sign-in rejection.
 */
export function isGoogleSignInRejectionUrl(url?: string | null, title?: string | null): boolean {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const full = url.toLowerCase();

    const isAccounts = host === 'accounts.google.com' || host.endsWith('.accounts.google.com');
    if (!isAccounts) return false;

    // Check URL path or search parameters for rejection markers
    if (full.includes('/rejected') || full.includes('signin/rejected') || full.includes('rejected?')) {
      return true;
    }

    // Check page title for Google's rejection phrasing
    if (title && typeof title === 'string') {
      const lowerTitle = title.toLowerCase();
      if (lowerTitle.includes("couldn't sign you in") || lowerTitle.includes('may not be secure')) {
        return true;
      }
    }

    return false;
  } catch {
    return false;
  }
}

/**
 * Strict allowlist of approved Google hostnames permitted for system browser delegation.
 * Defends against lookalike domains (e.g. evil-google.com, accounts.google.com.attacker.com).
 */
export const APPROVED_GOOGLE_AUTH_HOSTS = new Set([
  'accounts.google.com',
  'myaccount.google.com',
  'mail.google.com',
  'google.com',
  'www.google.com',
]);

/**
 * Validates that an authentication URL has an HTTPS scheme and targets an approved Google domain.
 */
export function isApprovedGoogleAuthUrl(url?: string | null): boolean {
  if (!url || typeof url !== 'string' || url.length > 2048) return false;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    if (parsed.port && parsed.port !== '443') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return APPROVED_GOOGLE_AUTH_HOSTS.has(host);
  } catch {
    return false;
  }
}
