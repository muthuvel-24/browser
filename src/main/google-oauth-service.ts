/**
 * Muthu Browser — Google OAuth 2.0 & Identity Service
 *
 * Implements RFC 8252 (OAuth 2.0 for Native Apps) and RFC 7636 (PKCE).
 *
 * Architectural & Security Principles:
 * 1. RFC 8252 §4.1: Native apps MUST use the system default browser (via shell.openExternal)
 *    rather than embedded webviews for Google authentication.
 * 2. RFC 7636: Mandatory Authorization Code Flow with PKCE (Proof Key for Code Exchange)
 *    using code_challenge_method=S256.
 * 3. RFC 8252 §7.3: Loopback interface redirection on 127.0.0.1 with ephemeral port assignment.
 * 4. CSRF Protection: Cryptographically secure random `state` parameter validated on callback.
 * 5. Public Client Architecture (RFC 8252 §8.5): Desktop apps cannot protect client secrets.
 *    No client secrets are embedded or required.
 * 6. Zero-Leakage Logging: Authorization codes, tokens, and verifiers are strictly scrubbed
 *    from application logs.
 * 7. Distinction of Use Cases: Application OAuth provides tokens for Muthu Browser features;
 *    it does NOT inject website session cookies into Electron tabs.
 */

import http from 'node:http';
import crypto from 'node:crypto';
import { shell } from 'electron';
import { isGoogleSignInRejectionUrl, isApprovedGoogleAuthUrl } from '../shared/auth-utils';

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
}

export interface GoogleOAuthOptions {
  clientId?: string;
  scopes?: string[];
  timeoutMs?: number;
}

export interface OAuthTokens {
  accessToken: string;
  idToken?: string;
  refreshToken?: string;
  expiresIn?: number;
  tokenType?: string;
  scope?: string;
}

export interface AuthFlowResult {
  success: boolean;
  code?: string;
  error?: string;
  redirectUrl?: string;
}

export class GoogleOAuthService {
  private activeServer: http.Server | null = null;
  private currentVerifier: string | null = null;
  private currentState: string | null = null;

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
      const path = parsed.pathname.toLowerCase();

      return (
        host === 'accounts.google.com' ||
        host.endsWith('.accounts.google.com') ||
        (host.includes('google.') && (path.startsWith('/servicelogin') || path.startsWith('/signin')))
      );
    } catch {
      return false;
    }
  }

  /**
   * Detects whether Google's security check rejected embedded browser sign-in.
   */
  isGoogleSignInRejectionUrl(url: string): boolean {
    return isGoogleSignInRejectionUrl(url);
  }

  /**
   * Safely delegates a Google sign-in or web page to the system default browser.
   * Only allows valid https: URLs on exact approved Google hostnames.
   */
  async openInSystemBrowser(targetUrl: string): Promise<boolean> {
    if (!targetUrl || typeof targetUrl !== 'string') return false;
    if (!isApprovedGoogleAuthUrl(targetUrl)) {
      return false;
    }
    await shell.openExternal(targetUrl);
    return true;
  }

  /**
   * Validates an incoming OAuth callback request for state integrity and code presence.
   */
  validateCallback(callbackUrl: string, expectedState: string): { code?: string; error?: string } {
    try {
      const url = new URL(callbackUrl, 'http://127.0.0.1');
      const receivedState = url.searchParams.get('state');
      const error = url.searchParams.get('error');
      const code = url.searchParams.get('code');

      if (error) {
        return { error: `OAuth provider error: ${error}` };
      }

      if (!receivedState || receivedState !== expectedState) {
        return { error: 'State mismatch: Possible CSRF attack detected in OAuth callback.' };
      }

      if (!code) {
        return { error: 'Authorization code missing in OAuth callback.' };
      }

      return { code };
    } catch (e) {
      return { error: 'Malformed callback URL: ' + (e instanceof Error ? e.message : String(e)) };
    }
  }

  /**
   * Initiates the RFC 8252 Authorization Code Flow with PKCE using the system default browser.
   */
  async startAuthFlow(options: GoogleOAuthOptions = {}): Promise<AuthFlowResult> {
    const clientId = options.clientId || process.env.GOOGLE_OAUTH_CLIENT_ID || '';
    if (!clientId) {
      return {
        success: false,
        error: 'Google OAuth Client ID is not configured. Set GOOGLE_OAUTH_CLIENT_ID to enable desktop application sign-in.',
      };
    }

    const scopes = options.scopes || ['openid', 'email', 'profile'];
    const timeoutMs = options.timeoutMs || 120_000; // 2 minutes

    // Cancel any existing in-flight server
    this.cancelFlow();

    const pkce = this.generatePkcePair();
    const state = this.generateState();
    this.currentVerifier = pkce.codeVerifier;
    this.currentState = state;

    return new Promise((resolve) => {
      let resolved = false;

      // 1. Create loopback HTTP server on 127.0.0.1 with ephemeral port (port 0)
      const server = http.createServer((req, res) => {
        if (!req.url?.startsWith('/oauth2callback')) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not Found');
          return;
        }

        const validation = this.validateCallback(req.url, state);

        if (validation.error) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`
            <!DOCTYPE html>
            <html>
              <head><title>Authentication Failed - Muthu Browser</title></head>
              <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #202124; color: #f28b82; text-align: center; padding: 60px 20px;">
                <h2>Authentication Error</h2>
                <p style="color: #e8eaed;">${escapeHtml(validation.error)}</p>
                <p style="color: #9aa0a6; font-size: 14px;">You can close this tab and return to Muthu Browser.</p>
              </body>
            </html>
          `);

          if (!resolved) {
            resolved = true;
            this.cancelFlow();
            resolve({ success: false, error: validation.error });
          }
          return;
        }

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!DOCTYPE html>
          <html>
            <head><title>Sign-In Successful - Muthu Browser</title></head>
            <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #202124; color: #e8eaed; text-align: center; padding: 60px 20px;">
              <h2 style="color: #8ab4f8;">Authentication Successful</h2>
              <p>Muthu Browser has received your authorization.</p>
              <p style="color: #9aa0a6; font-size: 14px;">You can now close this tab and return to Muthu Browser.</p>
            </body>
          </html>
        `);

        if (!resolved) {
          resolved = true;
          const authCode = validation.code;
          this.cancelFlow();
          // Never log authCode!
          resolve({ success: true, code: authCode });
        }
      });

      this.activeServer = server;

      // Ephemeral loopback port assignment
      server.listen(0, '127.0.0.1', async () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          resolved = true;
          this.cancelFlow();
          resolve({ success: false, error: 'Failed to bind loopback HTTP server' });
          return;
        }

        const port = address.port;
        const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;

        // Build standard Google OAuth 2.0 authorization URL
        const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
        authUrl.searchParams.set('client_id', clientId);
        authUrl.searchParams.set('redirect_uri', redirectUri);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('scope', scopes.join(' '));
        authUrl.searchParams.set('code_challenge', pkce.codeChallenge);
        authUrl.searchParams.set('code_challenge_method', 'S256');
        authUrl.searchParams.set('state', state);
        authUrl.searchParams.set('access_type', 'offline');
        authUrl.searchParams.set('prompt', 'select_account');

        console.log(`[OAuth] Opening system default browser for Google authentication (redirect: http://127.0.0.1:${port}/oauth2callback)`);

        try {
          await shell.openExternal(authUrl.toString());
        } catch (err) {
          if (!resolved) {
            resolved = true;
            this.cancelFlow();
            resolve({ success: false, error: 'Failed to open system browser: ' + (err instanceof Error ? err.message : String(err)) });
          }
        }
      });

      server.on('error', (err) => {
        if (!resolved) {
          resolved = true;
          this.cancelFlow();
          resolve({ success: false, error: 'Loopback server error: ' + err.message });
        }
      });

      // Flow timeout handler
      setTimeout(() => {
        if (!resolved) {
          resolved = true;
          this.cancelFlow();
          resolve({ success: false, error: 'Authentication timed out. No callback received within 2 minutes.' });
        }
      }, timeoutMs);
    });
  }

  /**
   * Safely terminates any active loopback server and purges ephemeral state.
   */
  cancelFlow(): void {
    if (this.activeServer) {
      try {
        this.activeServer.close();
      } catch { /* ignore */ }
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

