/**
 * Muthu Browser — Managed Session Proxy Manager
 *
 * Manages fail-closed HTTP, HTTPS, and SOCKS5 proxy routing across ALL managed
 * Electron browsing sessions (`persist:muthu`, `muthu-incognito`, default session).
 *
 * Security & Honesty Principles:
 * 1. Proxy != VPN: Explicitly distinguishes HTTP Proxy (unencrypted hop), HTTPS Proxy
 *    (TLS-encrypted hop), and Local SOCKS5 Listener (no proxy-link encryption) from
 *    genuine OS-level VPN tunnels. Never describes a local SOCKS5 listener as a commercial VPN.
 * 2. Verified Reachability Only: Never reports `connected` merely because `setProxy()`
 *    resolved. Verifies proxy reachability through the actual managed Electron session
 *    (`session.resolveProxy()` + `session.fetch()`) before marking state as `'connected'`.
 * 3. Fail-Closed Enforcement: Never includes `direct://` fallback in proxy rules and
 *    never falls back to global `net.fetch` when proxy mode is enabled. If reachability
 *    fails, retains blocking proxy rules on all sessions until explicitly disabled.
 */

import type { Session } from 'electron';
import type {
  VpnRegion,
  VpnStatus,
  VpnConnectionState,
  ProxyEndpoint,
  ProxyProtocol,
  NetworkMode,
} from './types';

const REGIONS: VpnRegion[] = ['US', 'EU', 'Asia'];

/**
 * Local SOCKS5 preset ports (for user-operated Tor / local SOCKS5 listeners).
 * Explicitly labeled as local listeners — NOT commercial multi-country VPN nodes.
 */
const CURATED_ENDPOINTS: Record<VpnRegion, ProxyEndpoint[]> = {
  US: [
    { region: 'US', protocol: 'socks5', host: '127.0.0.1', port: 9050, label: 'Local SOCKS5 Listener (127.0.0.1:9050)' },
  ],
  EU: [
    { region: 'EU', protocol: 'socks5', host: '127.0.0.1', port: 9052, label: 'Local SOCKS5 Listener (127.0.0.1:9052)' },
  ],
  Asia: [
    { region: 'Asia', protocol: 'socks5', host: '127.0.0.1', port: 9054, label: 'Local SOCKS5 Listener (127.0.0.1:9054)' },
  ],
};

export interface EnableProxyOptions {
  /** Override verification probe URL (must still execute through the managed Electron session). */
  verifyUrl?: string;
  /** Override proxy bypass rules (defaults to '<local>', use '<-loopback>' when testing local targets). */
  proxyBypassRules?: string;
  /** Timeout in ms for managed-session reachability probe (default 5000ms). */
  probeTimeoutMs?: number;
}

export interface CustomProxyInput {
  protocol: ProxyProtocol;
  host: string;
  port: number;
  region?: VpnRegion;
  label?: string;
}

/**
 * Read optional custom proxy endpoint from environment variables (MUTHU_PROXY_US, etc.).
 */
function endpointFromEnvironment(region: VpnRegion): ProxyEndpoint | undefined {
  const raw = process.env[`MUTHU_PROXY_${region.toUpperCase()}`];
  if (!raw) return undefined;

  try {
    const url = new URL(raw);
    const protocol = url.protocol.replace(':', '');
    if (!['socks5', 'http', 'https'].includes(protocol) || !url.hostname || !url.port) return undefined;
    return {
      region,
      protocol: protocol as ProxyProtocol,
      host: url.hostname,
      port: Number(url.port),
      label: `${protocol.toUpperCase()} Proxy (${url.hostname}:${url.port})`,
    };
  } catch {
    return undefined;
  }
}

export function protocolToNetworkMode(protocol?: ProxyProtocol): NetworkMode {
  if (protocol === 'https') return 'https-proxy';
  if (protocol === 'http') return 'http-proxy';
  if (protocol === 'socks5') return 'socks5-proxy';
  return 'direct';
}

export function describeProxyProtocol(protocol?: ProxyProtocol): string {
  if (protocol === 'https') return 'HTTPS Proxy (TLS-Encrypted Proxy Hop)';
  if (protocol === 'http') return 'HTTP Proxy (Unencrypted Proxy Hop)';
  if (protocol === 'socks5') return 'Local SOCKS5 Listener (No Proxy-Hop Encryption)';
  return 'Direct Connection';
}

export function validateCustomProxyConfig(input: CustomProxyInput): {
  valid: boolean;
  endpoint?: ProxyEndpoint;
  error?: string;
} {
  if (!input || typeof input !== 'object') {
    return { valid: false, error: 'Proxy configuration is required.' };
  }
  const protocol = input.protocol;
  if (protocol !== 'http' && protocol !== 'https' && protocol !== 'socks5') {
    return { valid: false, error: 'Unsupported proxy protocol. Choose http, https, or socks5.' };
  }
  const host = typeof input.host === 'string' ? input.host.trim() : '';
  if (!host || host.length > 255 || /[\s/\\;@?#]/.test(host)) {
    return { valid: false, error: 'Invalid proxy hostname or IP address.' };
  }
  const port = Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { valid: false, error: 'Proxy port must be an integer between 1 and 65535.' };
  }

  const region: VpnRegion = input.region && REGIONS.includes(input.region) ? input.region : 'US';
  return {
    valid: true,
    endpoint: {
      region,
      protocol,
      host,
      port,
      label: input.label || `${protocol.toUpperCase()} Proxy (${host}:${port})`,
    },
  };
}

export class ProxyManager {
  private enabled = false;
  private verified = false;
  private currentRegion: VpnRegion = 'US';
  private connectionState: VpnConnectionState = 'disconnected';
  private message: string | undefined;
  private activeEndpoint: ProxyEndpoint | null = null;
  private activeProxyRules = '';
  private activeBypassRules = '<local>';
  private readonly managedSessions = new Set<Session>();
  private dynamicProxyPool: Map<VpnRegion, ProxyEndpoint[]> = new Map();

  /** Callback fired whenever proxy status changes */
  public onStatusChanged: ((status: VpnStatus) => void) | null = null;

  constructor() {
    this.initPools();
  }

  private initPools(): void {
    for (const region of REGIONS) {
      const envProxy = endpointFromEnvironment(region);
      const list = envProxy ? [envProxy, ...CURATED_ENDPOINTS[region]] : [...CURATED_ENDPOINTS[region]];
      this.dynamicProxyPool.set(region, list);
    }
  }

  public getManagedSessionCount(): number {
    return this.managedSessions.size;
  }

  /**
   * Enable proxy routing on ALL managed sessions using the configured region preset / env override.
   * Only transitions to `'connected'` AFTER verifying reachability through an actual managed session.
   */
  async enable(region: VpnRegion, options: EnableProxyOptions = {}): Promise<VpnStatus> {
    this.initPools();
    this.currentRegion = region;
    const pool = this.dynamicProxyPool.get(region) || CURATED_ENDPOINTS[region];
    const candidate = pool[0] || CURATED_ENDPOINTS[region][0];
    return this.applyAndVerifyEndpoint(candidate, options);
  }

  /**
   * Enable an explicit custom HTTP, HTTPS, or SOCKS5 proxy across all managed sessions.
   */
  async enableCustomProxy(input: CustomProxyInput, options: EnableProxyOptions = {}): Promise<VpnStatus> {
    const validated = validateCustomProxyConfig(input);
    if (!validated.valid || !validated.endpoint) {
      this.message = validated.error || 'Invalid proxy configuration.';
      this.verified = false;
      this.setConnectionState('error');
      return this.getStatus();
    }
    this.currentRegion = validated.endpoint.region;
    return this.applyAndVerifyEndpoint(validated.endpoint, options);
  }

  private async applyAndVerifyEndpoint(
    endpoint: ProxyEndpoint,
    options: EnableProxyOptions
  ): Promise<VpnStatus> {
    this.message = undefined;
    this.verified = false;
    this.activeEndpoint = endpoint;
    this.setConnectionState('connecting');

    if (this.managedSessions.size === 0) {
      this.enabled = false;
      this.activeProxyRules = '';
      this.verified = false;
      this.message = 'No managed browser sessions are registered; cannot verify proxy routing.';
      this.setConnectionState('error');
      return this.getStatus();
    }

    // Strict fail-closed proxy rule with NO direct:// fallback
    const proxyRule = `${endpoint.protocol}://${endpoint.host}:${endpoint.port}`;
    const bypassRules = options.proxyBypassRules ?? '<local>';

    try {
      await Promise.all(
        [...this.managedSessions].map(async (targetSession) => {
          await targetSession.setProxy({ proxyRules: proxyRule, proxyBypassRules: bypassRules });
          await targetSession.clearHostResolverCache();
          await targetSession.clearAuthCache();
        })
      );
    } catch (err) {
      console.error('[Proxy] Failed to configure session proxy rules:', err);
      this.enabled = false;
      this.verified = false;
      this.activeProxyRules = '';
      this.message = `Proxy configuration error: ${err instanceof Error ? err.message : 'setProxy failed'}`;
      this.setConnectionState('error');
      return this.getStatus();
    }

    // Proxy rules are now enforced fail-closed across every managed session.
    this.enabled = true;
    this.activeProxyRules = proxyRule;
    this.activeBypassRules = bypassRules;

    const probeUrl = options.verifyUrl || 'https://api.ipify.org?format=json';
    const probeTimeoutMs = options.probeTimeoutMs ?? 5000;

    // 1. Confirm resolveProxy on every managed session does NOT silently return DIRECT
    for (const targetSession of this.managedSessions) {
      if (typeof (targetSession as unknown as { resolveProxy?: (u: string) => Promise<string> }).resolveProxy === 'function') {
        try {
          const resolved = await (targetSession as unknown as { resolveProxy: (u: string) => Promise<string> }).resolveProxy(probeUrl);
          if (!resolved || resolved.trim().toUpperCase().startsWith('DIRECT')) {
            this.verified = false;
            this.message = `Fail-closed check failed: session resolved ${probeUrl} to ${resolved || 'empty'} instead of proxy.`;
            this.setConnectionState('error');
            return this.getStatus();
          }
        } catch {
          this.verified = false;
          this.message = 'Unable to resolve effective session proxy directive.';
          this.setConnectionState('error');
          return this.getStatus();
        }
      }
    }

    // 2. Verify actual proxy reachability ONLY through the managed Electron session (never net.fetch)
    const activeSession = [...this.managedSessions][0];
    if (!activeSession || typeof activeSession.fetch !== 'function') {
      this.verified = false;
      this.message = `${describeProxyProtocol(endpoint.protocol)} configured fail-closed, but managed session.fetch is unavailable to verify reachability.`;
      this.setConnectionState('error');
      return this.getStatus();
    }

    try {
      const probeRes = await activeSession.fetch(probeUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(probeTimeoutMs),
      });

      if (!probeRes || probeRes.status >= 500) {
        this.verified = false;
        this.message = `${describeProxyProtocol(endpoint.protocol)} returned HTTP ${probeRes?.status ?? 'error'} during reachability check. Traffic remains fail-closed (no direct fallback).`;
        this.setConnectionState('error');
        return this.getStatus();
      }

      this.verified = true;
      this.message = `${describeProxyProtocol(endpoint.protocol)} verified via managed session.`;
      this.setConnectionState('connected');
      console.log(`[Proxy] Verified ${endpoint.protocol.toUpperCase()} proxy via managed session: ${proxyRule}`);
      return this.getStatus();
    } catch (err) {
      // Do NOT reset proxy rules to direct:// — keep fail-closed protection active until disabled!
      this.verified = false;
      const errDetail = err instanceof Error ? err.message : 'connection failed';
      this.message = `${describeProxyProtocol(endpoint.protocol)} (${endpoint.host}:${endpoint.port}) unreachable (${errDetail}). Fail-closed active: direct traffic blocked until proxy is disabled.`;
      this.setConnectionState('error');
      console.warn(`[Proxy] Reachability verification failed (fail-closed retained): ${proxyRule} (${errDetail})`);
      return this.getStatus();
    }
  }

  /**
   * Disable proxy routing across ALL managed sessions and restore direct connection.
   */
  async disable(): Promise<VpnStatus> {
    try {
      await Promise.all(
        [...this.managedSessions].map(async (targetSession) => {
          await targetSession.setProxy({ proxyRules: '' });
          await targetSession.clearHostResolverCache();
          await targetSession.clearAuthCache();
        })
      );

      this.enabled = false;
      this.verified = false;
      this.activeEndpoint = null;
      this.activeProxyRules = '';
      this.message = undefined;
      this.setConnectionState('disconnected');
      console.log('[Proxy] Disabled — direct connection restored');
      return this.getStatus();
    } catch (err) {
      console.error('[Proxy] Failed to disable proxy:', err);
      this.verified = false;
      this.message = 'Failed to clear proxy settings cleanly.';
      this.setConnectionState('error');
      return this.getStatus();
    }
  }

  /**
   * Test outbound IP exclusively through the managed Electron session.
   * NEVER falls back to global direct `net.fetch`.
   * Decouples proxy-hop transport encryption from browser-to-destination HTTPS end-to-end TLS:
   * - proxyTransportEncrypted: true ONLY for HTTPS proxies; false for SOCKS5 and HTTP proxies.
   * - destinationTls: true when targeting an https:// destination.
   */
  async checkIp(targetUrl = 'https://api.ipify.org?format=json'): Promise<{
    ip: string;
    status: string;
    mode: NetworkMode;
    encrypted: boolean;
    proxyTransportEncrypted: boolean;
    destinationTls: boolean;
    country?: string;
    city?: string;
  }> {
    const protocol = this.activeEndpoint?.protocol;
    const mode: NetworkMode = this.enabled ? protocolToNetworkMode(protocol) : 'direct';
    const isProxyTransportEncrypted = protocol === 'https';
    const isDestinationTls = targetUrl.startsWith('https://');
    const endpointLabel = this.activeEndpoint
      ? `${this.activeEndpoint.host}:${this.activeEndpoint.port}`
      : 'unconfigured';

    const activeSession = [...this.managedSessions][0];
    if (!activeSession || typeof activeSession.fetch !== 'function') {
      return {
        ip: this.enabled ? 'Proxy Session Unavailable' : 'Session Unavailable',
        status: this.enabled
          ? 'Proxy enforced fail-closed — no managed Electron session available (direct net.fetch disabled)'
          : 'No managed Electron session available to check IP',
        mode,
        encrypted: false,
        proxyTransportEncrypted: false,
        destinationTls: isDestinationTls,
      };
    }

    try {
      const res = await activeSession.fetch(targetUrl, { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const data = (await res.json()) as { ip?: string };
        let statusText = 'Direct connection (No Proxy/VPN)';
        if (this.enabled) {
          this.verified = true;
          if (this.connectionState !== 'connected') {
            this.setConnectionState('connected');
          }
          if (protocol === 'socks5') {
            statusText = `SOCKS5 Proxy Route (${endpointLabel} — local/unencrypted proxy hop)`;
          } else if (protocol === 'https') {
            statusText = `HTTPS Proxy Route (${endpointLabel} — TLS proxy hop)`;
          } else {
            statusText = `HTTP Proxy Route (${endpointLabel} — unencrypted proxy hop)`;
          }
        }
        return {
          ip: data.ip || 'Verified',
          status: statusText,
          mode,
          encrypted: this.enabled && isProxyTransportEncrypted,
          proxyTransportEncrypted: this.enabled && isProxyTransportEncrypted,
          destinationTls: isDestinationTls,
        };
      }
    } catch {
      // Handled fail-closed below
    }

    if (this.enabled) {
      this.verified = false;
      let failedStatus: string;
      if (protocol === 'socks5') {
        failedStatus = `SOCKS5 Proxy (${endpointLabel}) — Connection Failed (fail-closed, no direct fallback)`;
      } else if (protocol === 'https') {
        failedStatus = `HTTPS Proxy (${endpointLabel}) — Connection Failed (fail-closed, no direct fallback)`;
      } else {
        failedStatus = `HTTP Proxy (${endpointLabel}) — Connection Failed (fail-closed, no direct fallback)`;
      }
      this.message = failedStatus;
      this.setConnectionState('error');

      return {
        ip: 'Proxy Unreachable',
        status: failedStatus,
        mode,
        encrypted: false,
        proxyTransportEncrypted: false,
        destinationTls: isDestinationTls,
      };
    }

    return {
      ip: 'Check Failed',
      status: 'Direct connection check failed',
      mode: 'direct',
      encrypted: false,
      proxyTransportEncrypted: false,
      destinationTls: isDestinationTls,
    };
  }

  /**
   * Resolve the effective proxy for a given URL on the primary managed session.
   */
  async resolveProxy(url = 'https://example.com'): Promise<string> {
    const activeSession = [...this.managedSessions][0];
    if (
      activeSession &&
      typeof (activeSession as unknown as { resolveProxy?: (u: string) => Promise<string> }).resolveProxy === 'function'
    ) {
      return (activeSession as unknown as { resolveProxy: (u: string) => Promise<string> }).resolveProxy(url);
    }
    if (!this.enabled || !this.activeEndpoint) {
      return 'DIRECT';
    }
    const ep = this.activeEndpoint;
    const prefix = ep.protocol === 'socks5' ? 'SOCKS5' : 'PROXY';
    return `${prefix} ${ep.host}:${ep.port}`;
  }

  /**
   * Register an Electron session and immediately enforce active proxy rules if proxy mode is enabled.
   */
  async applyToSession(targetSession: Session): Promise<void> {
    this.managedSessions.add(targetSession);
    if (!this.enabled || !this.activeProxyRules) return;

    await targetSession.setProxy({
      proxyRules: this.activeProxyRules,
      proxyBypassRules: this.activeBypassRules,
    });
    await targetSession.clearHostResolverCache();
    await targetSession.clearAuthCache();
  }

  private setConnectionState(state: VpnConnectionState): void {
    this.connectionState = state;
    this.onStatusChanged?.(this.getStatus());
  }

  getStatus(): VpnStatus {
    const endpoint = this.activeEndpoint;
    const mode: NetworkMode = this.enabled
      ? protocolToNetworkMode(endpoint?.protocol)
      : 'direct';
    return {
      enabled: this.enabled,
      region: this.currentRegion,
      state: this.connectionState,
      mode,
      protocol: this.enabled ? endpoint?.protocol : undefined,
      verified: this.enabled && this.connectionState === 'connected' && this.verified,
      transportEncrypted: this.enabled && endpoint?.protocol === 'https',
      endpoint: this.enabled && endpoint
        ? `${endpoint.protocol.toUpperCase()} ${endpoint.host}:${endpoint.port}`
        : 'Direct connection',
      message: this.message,
    };
  }

  getCurrentRegion(): VpnRegion {
    return this.currentRegion;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isVerified(): boolean {
    return this.verified;
  }

  getRegions(): VpnRegion[] {
    return REGIONS;
  }
}
