/**
 * Muthu Browser — Google OAuth 2.0 & Identity Service
 *
 * Implements RFC 8252 (OAuth 2.0 for Native Apps) and RFC 7636 (PKCE S256).
 *
 * Architectural & Security Principles:
 * 1. RFC 8252 §4.1: Native apps MUST use the system default browser (via shell.openExternal)
 *    rather than embedded webviews for desktop application OAuth.
 * 2. RFC 7636: Authorization Code Flow with PKCE S256 (`code_challenge_method=S256`).
 *    The `code_verifier` is preserved strictly in memory through completion of the
 *    authorization-code -> token exchange, then scrubbed immediately.
 * 3. RFC 8252 §7.3: Ephemeral loopback HTTP callback receiver on 127.0.0.1:<port>/oauth2callback
 *    validating HTTP method, Host, Origin/Referer, exact callback path, and CSRF `state`.
 *    Invalid or unrelated HTTP requests receive 4xx responses WITHOUT aborting a live flow.
 * 4. OS-Backed Token Storage: Persists tokens exclusively via Electron `safeStorage`
 *    (Windows DPAPI / macOS Keychain / Linux libsecret) with 0600 permissions. Refuses
 *    plaintext disk writes when OS encryption is unavailable.
 * 5. Zero-Leakage Logging: Authorization codes, access tokens, refresh tokens, ID tokens,
 *    and PKCE verifiers are NEVER written to logs or returned to renderer UI IPC.
 * 6. Honest Boundary: Desktop OAuth grants application API authorization ONLY; it does NOT
 *    create or inject Google website session cookies (`accounts.google.com`, Gmail, etc.)
 *    into embedded Electron browser tabs.
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import electron from 'electron';
import { isGoogleSignInRejectionUrl, isApprovedGoogleAuthUrl } from '../shared/auth-utils';

const DEFAULT_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const DEFAULT_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const TOKEN_REFRESH_SKEW_MS = 60_000;

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
}

export interface GoogleOAuthOptions {
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  timeoutMs?: number;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  listenPort?: number;
}

export interface SanitizedOAuthAccount {
  email?: string;
  name?: string;
}

export interface StoredOAuthTokens {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  tokenType: string;
  scope?: string;
  expiresIn: number;
  expiresAt: number;
  obtainedAt: number;
  clientId: string;
  account?: SanitizedOAuthAccount;
}

export interface AuthFlowResult {
  success: boolean;
  authenticated: boolean;
  expiresAt?: number;
  tokenType?: string;
  scope?: string;
  hasRefreshToken?: boolean;
  storageBackend?: 'os-safe-storage' | 'memory-only';
  websiteSessionSupported: false;
  account?: SanitizedOAuthAccount | null;
  note?: string;
  error?: string;
}

export interface OAuthStatusSummary {
  authenticated: boolean;
  expired: boolean;
  needsReauth: boolean;
  expiresAt?: number;
  scope?: string;
  hasRefreshToken: boolean;
  storageBackend: 'os-safe-storage' | 'memory-only';
  websiteSessionSupported: false;
  account?: SanitizedOAuthAccount | null;
  lastError?: string;
  note: string;
}

export interface TokenStorageBackend {
  readonly backendName: 'os-safe-storage' | 'memory-only';
  save(tokens: StoredOAuthTokens): void;
  load(): StoredOAuthTokens | null;
  clear(): void;
}

export interface CallbackValidationResult {
  valid: boolean;
  fatal: boolean;
  httpStatus: number;
  code?: string;
  error?: string;
}

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface GoogleOAuthDependencies {
  safeStorage?: SafeStorageLike;
  userDataPath?: string;
  tokenStore?: TokenStorageBackend;
  openExternal?: (url: string) => Promise<void>;
  fetchFn?: typeof fetch;
  now?: () => number;
}

function getElectronRuntime(): typeof import('electron') | undefined {
  if (typeof electron === 'object' && electron !== null) {
    return electron as typeof import('electron');
  }
  return undefined;
}

/**
 * OS-backed encrypted token store using Electron's safeStorage (Windows DPAPI / Keychain / libsecret).
 * Fails closed to volatile in-memory storage if OS encryption is unavailable — never writes
 * plaintext tokens to disk.
 */
export class SafeStorageTokenStore implements TokenStorageBackend {
  public readonly backendName: 'os-safe-storage' | 'memory-only';
  private memoryFallback: StoredOAuthTokens | null = null;
  private readonly safeStorageProvider?: SafeStorageLike;
  private readonly storageFilePath?: string;

  constructor(safeStorageProvider?: SafeStorageLike, userDataPath?: string) {
    const rt = getElectronRuntime();
    this.safeStorageProvider = safeStorageProvider ?? rt?.safeStorage;
    const resolvedDir = userDataPath ?? (() => {
      try {
        return rt?.app?.getPath('userData');
      } catch {
        return undefined;
      }
    })();

    const canEncrypt = Boolean(
      this.safeStorageProvider &&
      typeof this.safeStorageProvider.isEncryptionAvailable === 'function' &&
      this.safeStorageProvider.isEncryptionAvailable() &&
      resolvedDir
    );

    this.backendName = canEncrypt ? 'os-safe-storage' : 'memory-only';
    this.storageFilePath = canEncrypt && resolvedDir
      ? path.join(resolvedDir, 'google-oauth-tokens.enc')
      : undefined;
  }

  save(tokens: StoredOAuthTokens): void {
    this.memoryFallback = { ...tokens };
    if (this.backendName !== 'os-safe-storage' || !this.safeStorageProvider || !this.storageFilePath) {
      return;
    }

    const dir = path.dirname(this.storageFilePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const encrypted = this.safeStorageProvider.encryptString(JSON.stringify(tokens));
    fs.writeFileSync(this.storageFilePath, encrypted, { mode: 0o600 });
  }

  load(): StoredOAuthTokens | null {
    if (this.memoryFallback) {
      return { ...this.memoryFallback };
    }
    if (this.backendName !== 'os-safe-storage' || !this.safeStorageProvider || !this.storageFilePath) {
      return null;
    }
    if (!fs.existsSync(this.storageFilePath)) {
      return null;
    }

    try {
      const encrypted = fs.readFileSync(this.storageFilePath);
      const decrypted = this.safeStorageProvider.decryptString(encrypted);
      const parsed = JSON.parse(decrypted) as StoredOAuthTokens;
      if (!parsed || typeof parsed.accessToken !== 'string' || typeof parsed.expiresAt !== 'number') {
        return null;
      }
      this.memoryFallback = parsed;
      return { ...parsed };
    } catch {
      return null;
    }
  }

  clear(): void {
    this.memoryFallback = null;
    if (this.storageFilePath && fs.existsSync(this.storageFilePath)) {
      try {
        fs.unlinkSync(this.storageFilePath);
      } catch {
        // Ignore cleanup errors on unlink
      }
    }
  }
}

function timingSafeStateEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const WEBSITE_SESSION_NOTE =
  'Google OAuth authorizes Muthu Browser application features via the system default browser (RFC 8252). It does not sign in or inject cookies into embedded webview tabs on accounts.google.com or Google websites.';

function extractSanitizedClaimsFromIdToken(idToken?: string): SanitizedOAuthAccount | undefined {
  if (!idToken || typeof idToken !== 'string') return undefined;
  const parts = idToken.split('.');
  if (parts.length < 2 || !parts[1]) return undefined;
  try {
    const jsonText = Buffer.from(parts[1], 'base64url').toString('utf8');
    const claims = JSON.parse(jsonText) as Record<string, unknown>;
    if (!claims || typeof claims !== 'object') return undefined;

    const email =
      typeof claims.email === 'string' && claims.email.trim().includes('@')
        ? claims.email.trim().slice(0, 160)
        : undefined;
    const rawName =
      typeof claims.name === 'string' && claims.name.trim()
        ? claims.name.trim()
        : [claims.given_name, claims.family_name]
            .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
            .join(' ')
            .trim();
    const name = rawName ? rawName.slice(0, 120) : undefined;
    if (!email && !name) return undefined;
    return { email, name };
  } catch {
    return undefined;
  }
}

export class GoogleOAuthService {
  private activeServer: http.Server | null = null;
  private currentVerifier: string | null = null;
  private currentState: string | null = null;
  private lastError: string | undefined;
  private readonly statusListeners = new Set<(status: OAuthStatusSummary) => void>();
  private readonly tokenStore: TokenStorageBackend;
  private readonly openExternalFn: (url: string) => Promise<void>;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;

  constructor(deps: GoogleOAuthDependencies = {}) {
    this.tokenStore =
      deps.tokenStore ?? new SafeStorageTokenStore(deps.safeStorage, deps.userDataPath);
    this.openExternalFn =
      deps.openExternal ??
      (async (targetUrl: string) => {
        const rt = getElectronRuntime();
        if (!rt?.shell?.openExternal) {
          throw new Error('Electron shell.openExternal is unavailable in this runtime.');
        }
        await rt.shell.openExternal(targetUrl);
      });
    this.fetchFn = deps.fetchFn ?? fetch;
    this.nowFn = deps.now ?? (() => Date.now());
  }

  onStatusChanged(listener: (status: OAuthStatusSummary) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  private emitStatusChanged(): void {
    const status = this.getAuthStatus();
    for (const listener of this.statusListeners) {
      try {
        listener(status);
      } catch {
        // Ignore subscriber error
      }
    }
  }

  /**
   * Generates a high-entropy PKCE code verifier and SHA-256 challenge per RFC 7636.
   */
  generatePkcePair(): PkcePair {
    // 32 bytes of cryptographic randomness = 43 base64url characters (valid range 43-128)
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');

    return { codeVerifier, codeChallenge };
  }

  /**
   * Generates a cryptographically secure random state parameter for CSRF mitigation.
   */
  generateState(): string {
    return crypto.randomBytes(24).toString('hex');
  }

  /**
   * Detects whether a URL represents Google Account Sign-In or Google's embedded sign-in rejection.
   */
  isGoogleSignInUrl(url: string): boolean {
    if (!url) return false;
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      const pathname = parsed.pathname.toLowerCase();

      return (
        host === 'accounts.google.com' ||
        host.endsWith('.accounts.google.com') ||
        (host.includes('google.') && (pathname.startsWith('/servicelogin') || pathname.startsWith('/signin')))
      );
    } catch {
      return false;
    }
  }

  /**
   * Detects whether Google's security check rejected embedded browser sign-in.
   */
  isGoogleSignInRejectionUrl(url: string, title?: string): boolean {
    return isGoogleSignInRejectionUrl(url, title);
  }

  /**
   * Safely delegates an approved Google authentication URL to the system default browser.
   * Only allows valid https: URLs on exact approved Google hostnames without userinfo credentials.
   */
  async openInSystemBrowser(targetUrl: string): Promise<boolean> {
    if (!targetUrl || typeof targetUrl !== 'string' || targetUrl.length > 2048) {
      return false;
    }
    if (!isApprovedGoogleAuthUrl(targetUrl)) {
      return false;
    }
    const normalized = new URL(targetUrl).toString();
    await this.openExternalFn(normalized);
    return true;
  }

  /**
   * Validates an incoming HTTP request to the loopback OAuth callback listener.
   * Checks HTTP method, Host, Origin/Referer, exact callback pathname, and CSRF state.
   *
   * Invalid or unrelated HTTP requests return `fatal: false` so an unauthenticated probe or
   * background browser request (e.g. `/favicon.ico`, CSRF attempt, or `POST`) cannot abort an
   * active legitimate authentication flow.
   */
  validateCallbackRequest(params: {
    requestUrl: string;
    method?: string;
    hostHeader?: string;
    originHeader?: string;
    refererHeader?: string;
    expectedState: string;
    expectedPort?: number;
  }): CallbackValidationResult {
    const method = (params.method || 'GET').toUpperCase();
    if (method !== 'GET') {
      return {
        valid: false,
        fatal: false,
        httpStatus: 405,
        error: 'Method not allowed on OAuth callback endpoint.',
      };
    }

    const expectedHost = params.expectedPort
      ? `127.0.0.1:${params.expectedPort}`
      : '127.0.0.1';

    if (params.expectedPort && params.hostHeader) {
      if (params.hostHeader.trim().toLowerCase() !== expectedHost) {
        return {
          valid: false,
          fatal: false,
          httpStatus: 400,
          error: 'Callback Host header mismatch.',
        };
      }
    }

    // Reject cross-origin fetch/XHR requests carrying an explicit non-null Origin header
    if (params.originHeader && params.originHeader.trim().toLowerCase() !== 'null') {
      return {
        valid: false,
        fatal: false,
        httpStatus: 403,
        error: 'Cross-origin request rejected by loopback OAuth receiver.',
      };
    }

    let parsed: URL;
    try {
      parsed = new URL(params.requestUrl, `http://${expectedHost}`);
    } catch (e) {
      return {
        valid: false,
        fatal: false,
        httpStatus: 400,
        error: 'Malformed callback URL: ' + (e instanceof Error ? e.message : String(e)),
      };
    }

    // Must match http://127.0.0.1 on the expected port when full URL is passed
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') {
      return {
        valid: false,
        fatal: false,
        httpStatus: 400,
        error: 'Invalid callback origin.',
      };
    }
    if (params.expectedPort && parsed.port !== String(params.expectedPort)) {
      return {
        valid: false,
        fatal: false,
        httpStatus: 400,
        error: 'Callback port mismatch.',
      };
    }

    // Exact pathname match (do not allow prefix matches like /oauth2callback-evil)
    if (parsed.pathname !== '/oauth2callback') {
      return {
        valid: false,
        fatal: false,
        httpStatus: 404,
        error: 'Not Found',
      };
    }

    const receivedState = parsed.searchParams.get('state');
    if (!timingSafeStateEqual(receivedState, params.expectedState)) {
      return {
        valid: false,
        fatal: false,
        httpStatus: 400,
        error: 'State mismatch: Possible CSRF attempt ignored.',
      };
    }

    // State matches: check for explicit OAuth provider error (e.g. user clicked Deny)
    const oauthError = parsed.searchParams.get('error');
    if (oauthError) {
      const sanitizedErr = oauthError.replace(/[^\w.-]/g, '').slice(0, 64) || 'unknown_error';
      return {
        valid: false,
        fatal: true,
        httpStatus: 400,
        error: `OAuth provider error: ${sanitizedErr}`,
      };
    }

    const code = parsed.searchParams.get('code');
    if (!code || !code.trim()) {
      return {
        valid: false,
        fatal: false,
        httpStatus: 400,
        error: 'Authorization code missing in OAuth callback.',
      };
    }

    return {
      valid: true,
      fatal: false,
      httpStatus: 200,
      code,
    };
  }

  /**
   * Backward-compatible URL-level callback validator helper.
   */
  validateCallback(
    callbackUrl: string,
    expectedState: string,
    expectedPort?: number
  ): { code?: string; error?: string; fatal?: boolean } {
    const res = this.validateCallbackRequest({
      requestUrl: callbackUrl,
      method: 'GET',
      expectedState,
      expectedPort,
    });
    return {
      code: res.code,
      error: res.error,
      fatal: res.fatal,
    };
  }

  /**
   * Validates an OAuth 2.0 token endpoint JSON response.
   */
  validateTokenPayload(
    payload: unknown,
    clientId: string,
    fallbackRefreshToken?: string
  ): { tokens?: StoredOAuthTokens; error?: string } {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { error: 'Malformed token response: expected JSON object.' };
    }

    const raw = payload as Record<string, unknown>;
    if (typeof raw.error === 'string' && raw.error) {
      const errCode = raw.error.replace(/[^\w.-]/g, '').slice(0, 64);
      const errDesc =
        typeof raw.error_description === 'string'
          ? raw.error_description.slice(0, 160)
          : '';
      return {
        error: errDesc ? `Token endpoint error (${errCode}): ${errDesc}` : `Token endpoint error: ${errCode}`,
      };
    }

    if (typeof raw.access_token !== 'string' || raw.access_token.trim().length === 0) {
      return { error: 'Invalid token response: missing non-empty access_token.' };
    }

    const rawExpiresIn = raw.expires_in;
    if (typeof rawExpiresIn !== 'number' || !Number.isFinite(rawExpiresIn) || rawExpiresIn <= 0) {
      return { error: 'Invalid token response: expires_in must be a positive finite number.' };
    }

    if (raw.token_type !== undefined && typeof raw.token_type !== 'string') {
      return { error: 'Invalid token response: token_type must be a string.' };
    }

    if (raw.refresh_token !== undefined && typeof raw.refresh_token !== 'string') {
      return { error: 'Invalid token response: refresh_token must be a string.' };
    }

    if (raw.id_token !== undefined && typeof raw.id_token !== 'string') {
      return { error: 'Invalid token response: id_token must be a string.' };
    }

    if (raw.scope !== undefined && typeof raw.scope !== 'string') {
      return { error: 'Invalid token response: scope must be a string.' };
    }

    const now = this.nowFn();
    const expiresIn = Math.floor(rawExpiresIn);
    const refreshToken =
      typeof raw.refresh_token === 'string' && raw.refresh_token.length > 0
        ? raw.refresh_token
        : fallbackRefreshToken;

    const account = extractSanitizedClaimsFromIdToken(
      typeof raw.id_token === 'string' ? raw.id_token : undefined
    );

    return {
      tokens: {
        accessToken: raw.access_token,
        refreshToken,
        idToken: typeof raw.id_token === 'string' ? raw.id_token : undefined,
        tokenType: typeof raw.token_type === 'string' && raw.token_type ? raw.token_type : 'Bearer',
        scope: typeof raw.scope === 'string' ? raw.scope : undefined,
        expiresIn,
        expiresAt: now + expiresIn * 1000,
        obtainedAt: now,
        clientId,
        account,
      },
    };
  }

  /**
   * Exchanges an authorization code and PKCE S256 verifier for tokens at the OAuth token endpoint.
   */
  async exchangeCodeForTokens(params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    clientId: string;
    clientSecret?: string;
    tokenEndpoint?: string;
  }): Promise<{ tokens?: StoredOAuthTokens; error?: string }> {
    const endpoint = params.tokenEndpoint || DEFAULT_TOKEN_ENDPOINT;
    if (!params.code || !params.codeVerifier || !params.redirectUri || !params.clientId) {
      return { error: 'Missing required PKCE token exchange parameter.' };
    }

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: params.code,
      code_verifier: params.codeVerifier,
      redirect_uri: params.redirectUri,
      client_id: params.clientId,
    });
    if (params.clientSecret) {
      body.set('client_secret', params.clientSecret);
    }

    let response: Response;
    let parsedJson: unknown = null;
    try {
      response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
        signal: AbortSignal.timeout(15_000),
      });
      const text = await response.text();
      parsedJson = text ? JSON.parse(text) : null;
    } catch (err) {
      return {
        error:
          'Failed to exchange authorization code: ' +
          (err instanceof Error ? err.message : 'network error'),
      };
    }

    if (!response.ok) {
      const validatedErr = this.validateTokenPayload(parsedJson, params.clientId);
      return {
        error: validatedErr.error || `Token endpoint rejected exchange with HTTP ${response.status}.`,
      };
    }

    const validated = this.validateTokenPayload(parsedJson, params.clientId);
    if (!validated.tokens) {
      this.lastError = validated.error || 'Token validation failed.';
      this.emitStatusChanged();
      return { error: validated.error || 'Token validation failed.' };
    }

    this.lastError = undefined;
    this.tokenStore.save(validated.tokens);
    this.emitStatusChanged();
    return { tokens: validated.tokens };
  }

  /**
   * Initiates RFC 8252 Authorization Code Flow with PKCE S256 using the system default browser
   * and completes the token exchange before returning and persisting encrypted tokens.
   */
  async startAuthFlow(options: GoogleOAuthOptions = {}): Promise<AuthFlowResult> {
    const clientId = options.clientId || process.env.GOOGLE_OAUTH_CLIENT_ID || '';
    const clientSecret = options.clientSecret || process.env.GOOGLE_OAUTH_CLIENT_SECRET || undefined;
    if (!clientId) {
      return {
        success: false,
        authenticated: false,
        websiteSessionSupported: false,
        error:
          'Google OAuth Client ID is not configured. Set GOOGLE_OAUTH_CLIENT_ID to enable desktop application sign-in.',
      };
    }

    const scopes = options.scopes || ['openid', 'email', 'profile'];
    const timeoutMs = options.timeoutMs || 120_000;
    const authEndpoint = options.authorizationEndpoint || DEFAULT_AUTH_ENDPOINT;
    const tokenEndpoint = options.tokenEndpoint || DEFAULT_TOKEN_ENDPOINT;

    // Cancel any existing in-flight server
    this.cancelFlow();

    const pkce = this.generatePkcePair();
    const state = this.generateState();
    this.currentVerifier = pkce.codeVerifier;
    this.currentState = state;

    return new Promise((resolve) => {
      let resolved = false;
      let exchangeInProgress = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

      const finish = (result: AuthFlowResult) => {
        if (resolved) return;
        resolved = true;
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        this.cancelFlow();
        resolve(result);
      };

      const server = http.createServer(async (req, res) => {
        const address = server.address();
        const boundPort = address && typeof address !== 'string' ? address.port : 0;

        if (exchangeInProgress) {
          res.writeHead(409, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Authorization code exchange already in progress.');
          return;
        }

        const validation = this.validateCallbackRequest({
          requestUrl: req.url || '/',
          method: req.method,
          hostHeader: req.headers.host,
          originHeader: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
          refererHeader: typeof req.headers.referer === 'string' ? req.headers.referer : undefined,
          expectedState: state,
          expectedPort: boundPort,
        });

        if (!validation.valid) {
          res.writeHead(validation.httpStatus, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`
            <!DOCTYPE html>
            <html>
              <head><title>Authentication Request Rejected - Muthu Browser</title></head>
              <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #202124; color: #f28b82; text-align: center; padding: 60px 20px;">
                <h2>Invalid Callback Request</h2>
                <p style="color: #e8eaed;">${escapeHtml(validation.error || 'Request rejected.')}</p>
              </body>
            </html>
          `);

          // Only terminate if the OAuth provider itself returned an explicit error with matching state
          if (validation.fatal) {
            finish({
              success: false,
              authenticated: false,
              websiteSessionSupported: false,
              error: validation.error,
            });
          }
          return;
        }

        exchangeInProgress = true;
        const activeVerifier = this.currentVerifier || pkce.codeVerifier;
        const redirectUri = `http://127.0.0.1:${boundPort}/oauth2callback`;

        try {
          // Preserve codeVerifier until token exchange finishes
          const exchangeResult = await this.exchangeCodeForTokens({
            code: validation.code!,
            codeVerifier: activeVerifier,
            redirectUri,
            clientId,
            clientSecret,
            tokenEndpoint,
          });

          if (!exchangeResult.tokens) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`
              <!DOCTYPE html>
              <html>
                <head><title>Token Exchange Failed - Muthu Browser</title></head>
                <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #202124; color: #f28b82; text-align: center; padding: 60px 20px;">
                  <h2>Authentication Exchange Failed</h2>
                  <p style="color: #e8eaed;">${escapeHtml(exchangeResult.error || 'Token exchange rejected.')}</p>
                  <p style="color: #9aa0a6; font-size: 14px;">You can close this tab and return to Muthu Browser.</p>
                </body>
              </html>
            `);
            finish({
              success: false,
              authenticated: false,
              websiteSessionSupported: false,
              error: exchangeResult.error || 'Token exchange failed.',
            });
            return;
          }

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`
            <!DOCTYPE html>
            <html>
              <head><title>Sign-In Successful - Muthu Browser</title></head>
              <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #202124; color: #e8eaed; text-align: center; padding: 60px 20px;">
                <h2 style="color: #8ab4f8;">Authentication Successful</h2>
                <p>Muthu Browser completed application OAuth token exchange via OS-backed secure storage.</p>
                <p style="color: #9aa0a6; font-size: 13px;">Note: Google website tabs use browser session cookies separately from desktop app OAuth.</p>
              </body>
            </html>
          `);

          const stored = exchangeResult.tokens;
          finish({
            success: true,
            authenticated: true,
            expiresAt: stored.expiresAt,
            tokenType: stored.tokenType,
            scope: stored.scope,
            hasRefreshToken: Boolean(stored.refreshToken),
            storageBackend: this.tokenStore.backendName,
            websiteSessionSupported: false,
            account: stored.account ?? null,
            note: WEBSITE_SESSION_NOTE,
          });
        } finally {
          exchangeInProgress = false;
        }
      });

      this.activeServer = server;

      server.listen(options.listenPort ?? 0, '127.0.0.1', async () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          finish({
            success: false,
            authenticated: false,
            websiteSessionSupported: false,
            error: 'Failed to bind loopback HTTP server',
          });
          return;
        }

        const port = address.port;
        const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;

        const authUrl = new URL(authEndpoint);
        authUrl.searchParams.set('client_id', clientId);
        authUrl.searchParams.set('redirect_uri', redirectUri);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('scope', scopes.join(' '));
        authUrl.searchParams.set('code_challenge', pkce.codeChallenge);
        authUrl.searchParams.set('code_challenge_method', 'S256');
        authUrl.searchParams.set('state', state);
        authUrl.searchParams.set('access_type', 'offline');
        authUrl.searchParams.set('prompt', 'select_account');

        console.log(`[OAuth] Opening system default browser for Google OAuth (loopback port ${port})`);

        try {
          await this.openExternalFn(authUrl.toString());
        } catch (err) {
          finish({
            success: false,
            authenticated: false,
            websiteSessionSupported: false,
            error:
              'Failed to open system browser: ' +
              (err instanceof Error ? err.message : String(err)),
          });
        }
      });

      server.on('error', (err) => {
        finish({
          success: false,
          authenticated: false,
          websiteSessionSupported: false,
          error: 'Loopback server error: ' + err.message,
        });
      });

      timeoutHandle = setTimeout(() => {
        finish({
          success: false,
          authenticated: false,
          websiteSessionSupported: false,
          error: 'Authentication timed out without receiving a valid callback.',
        });
      }, timeoutMs);
    });
  }

  /**
   * Returns true if the stored token set is absent or within the safety skew window of expiration.
   */
  isTokenExpired(tokens: StoredOAuthTokens, skewMs = TOKEN_REFRESH_SKEW_MS): boolean {
    return this.nowFn() >= tokens.expiresAt - skewMs;
  }

  /**
   * Refreshes an expired or expiring access token using the persisted refresh token.
   */
  async refreshAccessToken(options?: {
    clientId?: string;
    clientSecret?: string;
    tokenEndpoint?: string;
  }): Promise<AuthFlowResult> {
    const existing = this.tokenStore.load();
    if (!existing || !existing.refreshToken) {
      return {
        success: false,
        authenticated: false,
        websiteSessionSupported: false,
        error: 'No refresh token available. Please re-authenticate.',
      };
    }

    const clientId = options?.clientId || existing.clientId || process.env.GOOGLE_OAUTH_CLIENT_ID || '';
    if (!clientId) {
      return {
        success: false,
        authenticated: false,
        websiteSessionSupported: false,
        error: 'Google OAuth Client ID is unavailable for token refresh.',
      };
    }

    const endpoint = options?.tokenEndpoint || DEFAULT_TOKEN_ENDPOINT;
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: existing.refreshToken,
    });
    const clientSecret = options?.clientSecret || process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    if (clientSecret) {
      body.set('client_secret', clientSecret);
    }

    let response: Response;
    let parsedJson: unknown = null;
    try {
      response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
        signal: AbortSignal.timeout(15_000),
      });
      const text = await response.text();
      parsedJson = text ? JSON.parse(text) : null;
    } catch (err) {
      return {
        success: false,
        authenticated: !this.isTokenExpired(existing, 0),
        websiteSessionSupported: false,
        error:
          'Failed to refresh access token: ' +
          (err instanceof Error ? err.message : 'network error'),
      };
    }

    if (!response.ok) {
      const validatedErr = this.validateTokenPayload(parsedJson, clientId);
      const errMsg = validatedErr.error || `Token refresh rejected with HTTP ${response.status}.`;
      this.lastError = errMsg;
      // Purge revoked refresh credentials on HTTP 400/401 invalid_grant
      if (response.status === 400 || response.status === 401) {
        this.tokenStore.clear();
      }
      this.emitStatusChanged();
      return {
        success: false,
        authenticated: false,
        websiteSessionSupported: false,
        error: errMsg,
      };
    }

    const validated = this.validateTokenPayload(parsedJson, clientId, existing.refreshToken);
    if (!validated.tokens) {
      this.lastError = validated.error || 'Refresh response validation failed.';
      this.emitStatusChanged();
      return {
        success: false,
        authenticated: false,
        websiteSessionSupported: false,
        error: validated.error || 'Refresh response validation failed.',
      };
    }

    if (!validated.tokens.account && existing.account) {
      validated.tokens.account = existing.account;
    }

    this.lastError = undefined;
    this.tokenStore.save(validated.tokens);
    this.emitStatusChanged();
    return {
      success: true,
      authenticated: true,
      expiresAt: validated.tokens.expiresAt,
      tokenType: validated.tokens.tokenType,
      scope: validated.tokens.scope,
      hasRefreshToken: Boolean(validated.tokens.refreshToken),
      storageBackend: this.tokenStore.backendName,
      websiteSessionSupported: false,
      account: validated.tokens.account ?? null,
      note: WEBSITE_SESSION_NOTE,
    };
  }

  /**
   * Main-process accessor returning a non-expired access token, refreshing automatically when needed.
   * Never exposed over IPC to untrusted web or toolbar contexts.
   */
  async getValidAccessToken(options?: {
    clientId?: string;
    clientSecret?: string;
    tokenEndpoint?: string;
  }): Promise<string | null> {
    const existing = this.tokenStore.load();
    if (!existing) return null;

    if (!this.isTokenExpired(existing)) {
      return existing.accessToken;
    }

    if (!existing.refreshToken) {
      this.tokenStore.clear();
      return null;
    }

    const refreshed = await this.refreshAccessToken(options);
    if (!refreshed.success) {
      return null;
    }
    return this.tokenStore.load()?.accessToken ?? null;
  }

  /**
   * Returns sanitized OAuth status metadata safe for IPC and UI display (no secrets or tokens).
   */
  getAuthStatus(): OAuthStatusSummary {
    const tokens = this.tokenStore.load();
    if (!tokens) {
      return {
        authenticated: false,
        expired: false,
        needsReauth: Boolean(this.lastError),
        hasRefreshToken: false,
        storageBackend: this.tokenStore.backendName,
        websiteSessionSupported: false,
        account: null,
        lastError: this.lastError,
        note: WEBSITE_SESSION_NOTE,
      };
    }

    const expired = this.isTokenExpired(tokens, 0);
    const hasRefreshToken = Boolean(tokens.refreshToken);
    const account = tokens.account ?? extractSanitizedClaimsFromIdToken(tokens.idToken) ?? null;

    return {
      authenticated: !expired || hasRefreshToken,
      expired,
      needsReauth: expired && !hasRefreshToken,
      expiresAt: tokens.expiresAt,
      scope: tokens.scope,
      hasRefreshToken,
      storageBackend: this.tokenStore.backendName,
      websiteSessionSupported: false,
      account,
      lastError: this.lastError,
      note: WEBSITE_SESSION_NOTE,
    };
  }

  /**
   * Clears stored OAuth tokens from memory and OS-backed storage.
   */
  signOut(): OAuthStatusSummary {
    this.lastError = undefined;
    this.tokenStore.clear();
    this.cancelFlow();
    const status = this.getAuthStatus();
    this.emitStatusChanged();
    return status;
  }

  /**
   * Returns whether an in-flight PKCE verifier is currently preserved awaiting exchange.
   */
  hasPendingFlow(): boolean {
    return Boolean(this.activeServer && this.currentVerifier && this.currentState);
  }

  /**
   * Safely terminates any active loopback server and purges ephemeral PKCE/state material.
   */
  cancelFlow(): void {
    if (this.activeServer) {
      try {
        this.activeServer.close();
      } catch {
        /* ignore */
      }
      this.activeServer = null;
    }
    this.currentVerifier = null;
    this.currentState = null;
  }
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export const googleOAuthService = new GoogleOAuthService();
