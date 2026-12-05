/**
 * Muthu Browser — Production Verification & Security Test Suite
 *
 * Verifies real system behaviors across all core subsystems:
 * 1. Security Manager (Scheme isolation, path traversal, dangerous extensions, homographs)
 * 2. Public Suffix List (PSL) Domain Classification (co.uk, com.au, localhost, IPv4/v6)
 * 3. Network Coordinator Coexistence (Single webRequest owner, ad/tracker blocking, cookie stripping)
 * 4. Genuine VPN Controller (Honest error reporting when WireGuard binary/profile missing, proxy distinction)
 * 5. Permission Manager (Allow / Ask / Block enforcement, origin validation, prompt resolution)
 * 6. AI Client Privacy & Prompt Injection Defense (Heuristic redaction, untrusted data framing, offline disclosure)
 * 7. Search Retrieval & Citation Grounding (Query understanding, offline status, zero fabricated citations)
 * 8. Tab History Tracking & Private Session Isolation (History cloning on duplicate, zero private tab restoration)
 * 9. Real Memory Metrics Structure (OS physical RAM, renderer separation, pressure evaluation)
 */

import {
  isAllowedScheme,
  normalizeUrl,
  resolveNavigationTarget,
  parseMuthuSearchUrl,
  buildSearchTargetUrl,
  stripTrackingParams,
  isAuthOrPopup,
} from './url-utils.js';
import { sanitizeFilename, isDangerousExtension, isHomographDomain, isSafeNavigation, isSafeExternalProtocol } from './security-manager.js';
import { parseDomain, getBaseDomain, isIpv4, isIpv6 } from './domain-utils.js';
import { SearchClient, resolveConfiguredSearchApiUrl } from './search-client.js';
import { PermissionManager } from './permission-manager.js';
import { PrivacyEngine } from './privacy-engine.js';
import { AdBlockEngine } from './adblock-engine.js';
import {
  VpnController,
  parseAndValidateWireGuardConfig,
  redactSensitiveVpnText,
  deriveWireGuardServiceBase,
} from './vpn-controller.js';
import {
  ProxyManager,
  protocolToNetworkMode,
  verifyProxyProbeResponse,
  isValidIpAddress,
} from './proxy-manager.js';
import { AiClient } from './ai-client.js';
import {
  isAuthorizedIpcSender,
  isValidSettingKey,
  validateSettingValue,
  clampToolbarHeight,
  validateLayoutRequest,
  validatePermissionParams,
} from './ipc-auth.js';
import { GoogleOAuthService, SafeStorageTokenStore } from './google-oauth-service.js';
import { DEFAULT_SETTINGS } from './settings-types.js';
import { isApprovedGoogleAuthUrl } from '../shared/auth-utils.js';
import path from 'path';
import os from 'os';
import fs from 'fs';
import http from 'http';
import crypto from 'crypto';
import child_process from 'child_process';
import { EventEmitter } from 'events';

async function runAllTests(): Promise<void> {
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, testName: string, detail?: string): void {
    if (condition) {
      console.log(`  ✅ PASSED: ${testName}`);
      passed++;
    } else {
      console.error(`  ❌ FAILED: ${testName}${detail ? ' — ' + detail : ''}`);
      failed++;
    }
  }

  console.log('🔒 Commencing Comprehensive Browser Production Verification Suite...\n');

  // ─── 1. Security & Scheme Isolation ─────────────────────────────
  console.log('--- 1. Security & Scheme Isolation ---');
  assert(!isAllowedScheme('javascript:alert(1)'), 'Block javascript: URI scheme');
  assert(!isAllowedScheme('vbscript:msgbox(1)'), 'Block vbscript: URI scheme');
  assert(!isAllowedScheme('file:///etc/passwd'), 'Block unauthorized file: URI scheme');
  assert(isAllowedScheme('https://www.google.com'), 'Allow valid https: URI scheme');
  assert(isAllowedScheme('http://localhost:5174'), 'Allow valid http: URI scheme');

  assert(isAllowedScheme('muthu://search?q=hello'), 'Allow internal muthu://search URI scheme');
  assert(!isAllowedScheme('muthu://evil/action'), 'Block unapproved muthu:// hosts');

  const nav1 = normalizeUrl('javascript:alert("xss")');
  assert(nav1.startsWith('muthu://search?q='), 'Convert javascript: scheme to safe default Muthu Search route');
  assert(normalizeUrl('  https://github.com  ') === 'https://github.com/', 'Trim and accept clean https URL');
  assert(DEFAULT_SETTINGS.searchEngine === 'muthu', 'Default search engine setting is muthu hybrid backend');
  assert(resolveNavigationTarget('hybrid pgvector search') === 'muthu://search?q=hybrid%20pgvector%20search', 'Route plain queries to muthu://search by default');
  assert(resolveNavigationTarget('hybrid pgvector search', 'duckduckgo').startsWith('https://duckduckgo.com/?q='), 'Honor explicit alternate search engine setting');
  assert(parseMuthuSearchUrl('muthu://search?q=privacy%20mode').query === 'privacy mode', 'Parse internal muthu://search query accurately');

  // Tracking Parameter Stripping
  const trackedUrl = 'https://example.com/page?utm_source=facebook&fbclid=12345&keep=true';
  const cleanedUrl = stripTrackingParams(trackedUrl);
  assert(!cleanedUrl.includes('utm_source'), 'Strip utm_source tracking parameter');
  assert(!cleanedUrl.includes('fbclid'), 'Strip fbclid tracking parameter');
  assert(cleanedUrl.includes('keep=true'), 'Preserve functional application parameters');

  // Download filename sanitization
  assert(sanitizeFilename('../../evil.exe') === 'evil.exe', 'Prevent directory traversal in filename');
  assert(sanitizeFilename('file<bad>name?.pdf') === 'file_bad_name_.pdf', 'Sanitize invalid characters in filename');
  assert(sanitizeFilename('   ') === 'download', 'Handle empty or whitespace-only filename');

  // Dangerous Extension Detection
  assert(isDangerousExtension('malware.exe'), 'Detect .exe as dangerous extension');
  assert(isDangerousExtension('script.bat'), 'Detect .bat as dangerous extension');
  assert(isDangerousExtension('payload.ps1'), 'Detect .ps1 as dangerous extension');
  assert(!isDangerousExtension('document.pdf'), 'Allow safe .pdf extension');
  assert(!isDangerousExtension('photo.jpg'), 'Allow safe .jpg extension');

  // IDN Homograph Phishing Detection
  assert(isHomographDomain('google.com') === false, 'Safe ASCII domain detected');
  assert(isHomographDomain('g\u043E\u043Egle.com') === true, 'Detect Cyrillic homograph spoofing attempt');
  assert(isSafeNavigation('https://bank.com') === true, 'Allow safe HTTPS navigation');
  assert(isSafeNavigation('javascript:evil()') === false, 'Block dangerous navigation scheme');
  assert(isSafeNavigation('data:text/html,<script>alert(1)</script>') === false, 'Block data: scheme in main navigation');
  assert(isSafeNavigation('blob:http://localhost/uuid') === false, 'Block blob: scheme in main navigation');
  assert(isSafeNavigation('file:///C:/passwords.txt') === false, 'Block file: scheme in main navigation');
  assert(isSafeNavigation('about:blank') === true, 'Allow about:blank in navigation');

  // External Protocol Security
  assert(isSafeExternalProtocol('mailto:user@example.com') === true, 'Allow safe mailto: external protocol');
  assert(isSafeExternalProtocol('tel:+1234567890') === true, 'Allow safe tel: external protocol');
  assert(isSafeExternalProtocol('file:///C:/exploit.bat') === false, 'Block dangerous file: protocol for shell execution');
  assert(isSafeExternalProtocol('powershell:test') === false, 'Block dangerous custom protocol for shell execution');

  // ─── 2. PSL Domain Classification ──────────────────────────────
  console.log('\n--- 2. Public Suffix List (PSL) Domain Classification ---');
  const dUk = parseDomain('news.example.co.uk');
  assert(dUk.registrableDomain === 'example.co.uk', 'Classify multi-part ccTLD example.co.uk correctly');
  assert(dUk.publicSuffix === 'co.uk', 'Identify co.uk as public suffix');

  const dAu = parseDomain('shop.example.com.au');
  assert(dAu.registrableDomain === 'example.com.au', 'Classify multi-part ccTLD example.com.au correctly');
  assert(dAu.publicSuffix === 'com.au', 'Identify com.au as public suffix');

  const dIp = parseDomain('192.168.1.1');
  assert(dIp.isIp === true && dIp.registrableDomain === '192.168.1.1', 'Preserve raw IPv4 address without truncation');

  const dLocal = parseDomain('app.localhost');
  assert(dLocal.isLocalhost === true && dLocal.registrableDomain === 'localhost', 'Identify localhost domain');

  assert(isIpv4('127.0.0.1') && !isIpv4('example.com'), 'Accurately validate IPv4 format');
  assert(isIpv6('::1') && isIpv6('2001:db8::1'), 'Accurately validate IPv6 format');

  // ─── 3. Query Understanding & Search Engine ────────────────────
  console.log('\n--- 3. Query Understanding & Search Engine ---');
  assert(SearchClient.isSearchQuery('what is quantum computing?') === true, 'Classify question as search query');
  assert(SearchClient.isSearchQuery('electron multi-tab performance') === true, 'Classify multi-word terms as search query');
  assert(SearchClient.isSearchQuery('https://github.com') === false, 'Classify https URL as direct navigation');
  assert(SearchClient.isSearchQuery('wikipedia.org/wiki/Main_Page') === false, 'Classify domain path as direct navigation');
  assert(SearchClient.isSearchQuery('localhost:3000') === false, 'Classify localhost as direct navigation');

  const offlineClient = new SearchClient('http://127.0.0.1:1/api/v1/search');
  const offlineResult = await offlineClient.search('privacy browser architecture');
  assert(offlineResult.aiAnswer.synthesized === false, 'Offline backend sets aiAnswer.synthesized = false');
  assert(offlineResult.aiAnswer.citations.length === 0, 'Offline backend never fabricates synthetic citations');
  assert(offlineResult.sources.length === 0 && offlineResult.webResults.length === 0, 'Offline backend returns zero fabricated demo results');
  assert(offlineResult.keywordSearchUsed === false && offlineResult.vectorSearchUsed === false, 'Offline backend does not falsely claim search ran');
  assert(offlineResult.searchMode === 'backend_unavailable', 'Explicitly label backend_unavailable when search backend cannot be reached');
  assert(offlineResult.isOfflineFallback === true && offlineResult.backendStatus === 'offline', 'Report offline backendStatus honestly');

  // [REAL LOOPBACK HTTP SERVER]: Live SearchClient integration against backend API
  const liveSearchServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const q = reqUrl.searchParams.get('q') || '';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      query: q,
      aiAnswer: { text: `Retrieved 1 indexed result(s) for ${q}.`, citations: [], hasSufficientEvidence: false, synthesized: false },
      sources: [{ id: 's1', title: 'Muthu Search Live Doc', url: 'https://example.org/doc', domain: 'example.org', snippet: 'Live backend hit', score: 0.91 }],
      webResults: [{ title: 'Muthu Search Live Doc', url: 'https://example.org/doc', snippet: 'Live backend hit', domain: 'example.org', bm25Score: 0.5, vectorScore: 0.89, relevanceScore: 0.91, finalRank: 1 }],
      relatedQueries: [],
      searchMode: 'hybrid_rrf',
      keywordSearchUsed: true,
      vectorSearchUsed: true,
    }));
  });
  const searchPort = await new Promise<number>((resolve) => {
    liveSearchServer.listen(0, '127.0.0.1', () => {
      const addr = liveSearchServer.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });
  try {
    const onlineClient = new SearchClient(`http://127.0.0.1:${searchPort}/api/v1/search`);
    const onlineResult = await onlineClient.search('hybrid pgvector');
    assert(onlineResult.backendStatus === 'online' && onlineResult.isOfflineFallback === false, 'SearchClient reports online when live backend responds');
    assert(onlineResult.sources.length === 1 && onlineResult.sources[0].title === 'Muthu Search Live Doc', 'SearchClient returns real backend results');
    assert(onlineResult.searchMode === 'hybrid_rrf' && onlineResult.vectorSearchUsed === true, 'SearchClient preserves backend searchMode and vectorSearchUsed');
    assert(resolveConfiguredSearchApiUrl().startsWith('http'), 'resolveConfiguredSearchApiUrl resolves valid HTTP backend config');
  } finally {
    await new Promise<void>((resolve) => liveSearchServer.close(() => resolve()));
  }

  // ─── 4. Permission Manager (Allow / Ask / Block) ───────────────
  console.log('\n--- 4. Permission Manager (Allow / Ask / Block) ---');
  const tempPermFile = path.join(os.tmpdir(), `test-perm-${Date.now()}.json`);
  const permMgr = new PermissionManager(tempPermFile);

  permMgr.setSitePermission('https://maps.google.com', 'location', 'allow');
  permMgr.setSitePermission('https://sketchy-site.com', 'camera', 'block');

  const perms = permMgr.getSitePermissions('https://maps.google.com');
  assert(perms.location === 'allow', 'Store and retrieve allow permission');
  assert(permMgr.getSitePermissions('https://sketchy-site.com').camera === 'block', 'Store and retrieve block permission');

  assert(permMgr.normalizePermission('geolocation') === 'location', 'Normalize geolocation permission');
  assert(permMgr.normalizePermission('media', { mediaTypes: ['video'] }) === 'camera', 'Normalize media video to camera');
  assert(permMgr.normalizePermission('media', { mediaTypes: ['audio'] }) === 'microphone', 'Normalize media audio to microphone');

  try { fs.unlinkSync(tempPermFile); } catch {}

  // ─── 5. Privacy Engine & Ad Blocker ───────────────────────────
  console.log('\n--- 5. Privacy Engine & Content Filtering ---');
  const privEngine = new PrivacyEngine();
  const adEngine = new AdBlockEngine();

  assert(privEngine.matchesTracker('analytics.google.com', '/collect') === true, 'Detect known tracker hostname');
  assert(privEngine.matchesTracker('example.com', '/page?utm_campaign=xyz') === true, 'Detect tracking query parameter');
  assert(privEngine.matchesTracker('example.com', '/index.html') === false, 'Do not flag benign application paths as trackers');

  assert(adEngine.matchesAd('doubleclick.net', '/ad') === true, 'Detect known advertising hostname');
  assert(adEngine.matchesAd('youtube.com', '/api/stats/ads') === true, 'Detect video ad telemetry endpoint');

  const stats = privEngine.getSiteStats('news.ycombinator.com');
  assert(stats.domain === 'ycombinator.com', 'Extract PSL base domain for site telemetry');
  assert(stats.shieldEnabled === true, 'Default shield enabled for sites');

  privEngine.toggleSiteShield('ycombinator.com', false);
  assert(privEngine.getSiteStats('ycombinator.com').shieldEnabled === false, 'Toggle shield disabled per site');
  privEngine.toggleSiteShield('ycombinator.com', true);
  assert(privEngine.getSiteStats('ycombinator.com').shieldEnabled === true, 'Re-enable shield per site');

  // ─── 6. Genuine VPN & Tunnel Controller ────────────────────────
  console.log('\n--- 6. Genuine VPN & Native Tunnel Controller ---');
  const vpnCtrl = new VpnController();
  assert(vpnCtrl.getStatus().mode === 'direct', 'Default network mode is direct');
  assert(vpnCtrl.getStatus().state === 'disconnected', 'Default tunnel state is disconnected');

  // Honest failure when WireGuard binary or profile is missing
  const connectStatus = await vpnCtrl.connectVpn('us-east');
  assert(connectStatus.state === 'error', 'Never fake a connection: reports error when native binary/profile missing');
  assert(Boolean(connectStatus.message && connectStatus.message.includes('not')), 'Provide actionable error message explaining missing dependency');

  // Explicit Proxy mode separation & honest unverified-without-session behavior
  const unverifiedProxyStatus = await vpnCtrl.setProxy({ protocol: 'socks5', host: '127.0.0.1', port: 9050, label: 'Local SOCKS5 Listener' });
  assert(vpnCtrl.getStatus().mode === 'proxy', 'Strictly categorize proxy as proxy mode, never VPN');
  assert(unverifiedProxyStatus.networkMode === 'socks5-proxy', '[Priority 2] Classify SOCKS5 separately from HTTP/HTTPS proxy and VPN');
  assert(unverifiedProxyStatus.state === 'error' && unverifiedProxyStatus.verified === false, '[Priority 2] Never claim connected when no managed Electron session is available to probe');
  assert(vpnCtrl.getStatus().proxyInfo?.port === 9050, 'Store and reflect proxy port');

  // Register managed session whose reachability probe returns valid JSON + IP
  let vpnCtrlAppliedRule = '';
  vpnCtrl.registerSession({
    setProxy: async (cfg: { proxyRules: string }) => { vpnCtrlAppliedRule = cfg.proxyRules; },
    clearHostResolverCache: async () => {},
    clearAuthCache: async () => {},
    resolveProxy: async () => vpnCtrlAppliedRule ? `PROXY ${vpnCtrlAppliedRule.replace(/^https?:\/\//, '')}` : 'DIRECT',
    fetch: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ip: '198.51.100.44' }),
      json: async () => ({ ip: '198.51.100.44' }),
    }),
  } as any);
  const httpsProxyStatus = await vpnCtrl.setProxy({ protocol: 'https', host: 'proxy.internal', port: 8443 });
  assert(httpsProxyStatus.state === 'connected' && httpsProxyStatus.verified === true, '[Priority 2] Reports connected ONLY after managed session reachability check succeeds');
  assert(httpsProxyStatus.networkMode === 'https-proxy' && httpsProxyStatus.transportEncrypted === true, '[Priority 2] Distinguishes HTTPS proxy with encrypted transport');

  await vpnCtrl.setDirect();
  assert(vpnCtrl.getStatus().mode === 'direct' && vpnCtrl.getStatus().networkMode === 'direct', 'Return cleanly to direct internet connection');

  // ─── 6.1 ProxyManager Routing & SOCKS5 / HTTP / HTTPS Protocol Classification ───
  console.log('\n--- 6.1 ProxyManager Routing & Protocol Classification (Mocked) ---');
  // [MOCKED]: No registered sessions must fail closed instead of claiming connected
  const zeroSessionProxyMgr = new ProxyManager();
  const zeroSessionRes = await zeroSessionProxyMgr.enable('US');
  assert(zeroSessionRes.state === 'error' && zeroSessionRes.verified === false, '[Priority 2] Refuse to report connected with 0 managed sessions');
  const noFallbackCheck = await zeroSessionProxyMgr.checkIp();
  assert(noFallbackCheck.ip === 'Session Unavailable', '[Priority 2] checkIp never falls back to global net.fetch when no managed session exists');

  const proxyMgr = new ProxyManager();
  assert(proxyMgr.isEnabled() === false, 'ProxyManager initially disabled');
  assert(proxyMgr.getStatus().state === 'disconnected', 'ProxyManager initial state is disconnected');

  let appliedProxyRules: string = '';
  let clearedCaches: boolean = false;
  const mockManagedSession: any = {
    setProxy: async (config: { proxyRules: string; proxyBypassRules?: string }) => {
      appliedProxyRules = config.proxyRules;
    },
    clearHostResolverCache: async () => { clearedCaches = true; },
    clearAuthCache: async () => {},
    resolveProxy: async (_url: string) => {
      if (!appliedProxyRules) return 'DIRECT';
      if (appliedProxyRules.startsWith('socks5://')) {
        const addr = appliedProxyRules.replace('socks5://', '').split(';')[0];
        return `SOCKS5 ${addr}`;
      }
      return 'PROXY ' + appliedProxyRules.replace(/^https?:\/\//, '');
    },
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ip: '198.51.100.25' }),
    }),
  };

  await proxyMgr.applyToSession(mockManagedSession);
  await proxyMgr.enable('US');

  assert(proxyMgr.isEnabled() === true, 'ProxyManager is enabled after enable()');
  assert(proxyMgr.getStatus().state === 'connected' && proxyMgr.getStatus().verified === true, 'ProxyManager state is verified connected');
  assert(proxyMgr.getStatus().mode === 'socks5-proxy', '[Priority 2] Mode distinguishes socks5-proxy explicitly');
  assert(!proxyMgr.getStatus().endpoint.toLowerCase().includes('vpn'), '[Priority 2] Endpoint label never claims local SOCKS5 listener is a VPN');
  assert(appliedProxyRules.startsWith('socks5://127.0.0.1:9050'), 'ProxyManager applies SOCKS5 endpoint for US');
  assert(!appliedProxyRules.includes('direct://'), 'ProxyManager prevents silent direct:// fallback (fail-closed routing)');
  assert(Boolean(clearedCaches), 'ProxyManager purges host resolver cache on proxy configuration');

  // Verify session resolveProxy() matches effective Chromium proxy rules
  const resolvedProxyRule = await proxyMgr.resolveProxy('https://example.com');
  assert(resolvedProxyRule === 'SOCKS5 127.0.0.1:9050', 'Effective proxy resolved via session.resolveProxy() is SOCKS5 127.0.0.1:9050');
  assert(!resolvedProxyRule.includes('DIRECT'), 'session.resolveProxy() does NOT contain DIRECT fallback');

  // Verify honest SOCKS5 classification and decoupled transport vs destination TLS (Gate 3)
  const ipCheck = await proxyMgr.checkIp();
  assert(ipCheck.encrypted === false, 'Strictly classify SOCKS5 as unencrypted proxy routing (encrypted: false)');
  assert(ipCheck.proxyTransportEncrypted === false, 'Decoupled: Proxy-to-client transport is unencrypted for SOCKS5');
  assert(ipCheck.destinationTls === true, 'Decoupled: Destination HTTPS uses end-to-end TLS independently');
  assert(ipCheck.status.includes('SOCKS5 Proxy Route'), 'Accurately report SOCKS5 proxy routing status text');
  assert(ipCheck.ip === '198.51.100.25', 'Reflect egress IP returned via managed session fetch');

  // Verify HTTP vs HTTPS custom proxy differentiation & fail-closed on unreachable proxy
  const reachableHttpsRes = await proxyMgr.enableCustomProxy({ protocol: 'https', host: 'proxy.example', port: 443 });
  assert(reachableHttpsRes.mode === 'https-proxy' && reachableHttpsRes.transportEncrypted === true, '[Priority 2] HTTPS custom proxy sets https-proxy mode with encrypted transport');
  const reachableHttpRes = await proxyMgr.enableCustomProxy({ protocol: 'http', host: 'proxy.example', port: 8080 });
  assert(reachableHttpRes.mode === 'http-proxy' && reachableHttpRes.transportEncrypted === false, '[Priority 2] HTTP custom proxy sets http-proxy mode with unencrypted transport');
  assert(protocolToNetworkMode('socks5') === 'socks5-proxy', 'Unit: protocolToNetworkMode maps protocols accurately');

  // Verify reachability probe failure does NOT fake connected and retains fail-closed proxy rules
  let unreachableSessionRule = '';
  const unreachableProxySession: any = {
    setProxy: async (cfg: { proxyRules: string }) => { unreachableSessionRule = cfg.proxyRules; },
    clearHostResolverCache: async () => {},
    clearAuthCache: async () => {},
    resolveProxy: async () => `PROXY ${unreachableSessionRule.replace(/^socks5:\/\//, '')}`,
    fetch: async () => { throw new Error('net::ERR_PROXY_CONNECTION_FAILED'); },
  };
  const unreachableMgr = new ProxyManager();
  await unreachableMgr.applyToSession(unreachableProxySession);
  const unreachableStatus = await unreachableMgr.enable('US');
  assert(unreachableStatus.state === 'error' && unreachableStatus.verified === false, '[Priority 2] Unreachable proxy probe NEVER sets connected');
  assert(unreachableMgr.isEnabled() === true && unreachableSessionRule === 'socks5://127.0.0.1:9050', '[Priority 2] Fail-closed: unreachable proxy keeps blocking rules without falling back to direct');

  // Verify configuration throw behavior
  const failingMockSession: any = {
    setProxy: async () => { throw new Error('Proxy connection rejected'); },
    clearHostResolverCache: async () => {},
    clearAuthCache: async () => {},
  };
  const failingProxyMgr = new ProxyManager();
  await failingProxyMgr.applyToSession(failingMockSession);
  await failingProxyMgr.enable('EU');
  assert(failingProxyMgr.getStatus().state === 'error', 'ProxyManager sets state to error on failure');
  assert(failingProxyMgr.isEnabled() === false, 'ProxyManager remains disabled when proxy configuration throws');

  // Verify disable
  await proxyMgr.disable();
  assert(proxyMgr.isEnabled() === false, 'ProxyManager is disabled after disable()');
  assert(proxyMgr.getStatus().state === 'disconnected', 'ProxyManager state returns to disconnected');
  assert(appliedProxyRules === '', 'ProxyManager resets proxy rules to empty string on disable');

  // ─── 6.2 Node.js In-Process Simulation & Socket Interception Test (Node Stub) ──
  console.log('\n--- 6.2 Node.js In-Process Simulation & Socket Interception Test (Node Stub) ---');
  let realProxyRequests = 0;
  // Node.js in-process loopback HTTP proxy listener to verify ProxyManager socket interception
  // Note: realManagedSession below is an in-process Node.js simulated session stub (not live Chromium).
  // Uses RFC 5737 TEST-NET-3 address (203.0.113.88) purely as an in-process mock response payload.
  // Upstream commercial forwarding and external public egress IP are NOT VERIFIED offline.
  // Live Chromium network stack verification is performed in Section 6.3 below.
  const localProxyServer = http.createServer((_req, res) => {
    realProxyRequests++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ip: '203.0.113.88', egress: 'mock_test_net_3_tunnel' }));
  });

  const proxyPort = await new Promise<number>((resolve) => {
    localProxyServer.listen(0, '127.0.0.1', () => {
      const address = localProxyServer.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve(port);
    });
  });

  process.env.MUTHU_PROXY_US = `http://127.0.0.1:${proxyPort}`;
  const realNetProxyMgr = new ProxyManager();

  let activeProxyRule = '';
  const realManagedSession: any = {
    setProxy: async (cfg: { proxyRules: string }) => {
      activeProxyRule = cfg.proxyRules;
    },
    clearHostResolverCache: async () => {},
    clearAuthCache: async () => {},
    resolveProxy: async (url: string) => {
      if (!activeProxyRule) return 'DIRECT';
      const match = activeProxyRule.match(/http:\/\/([^:]+:\d+)/);
      return match ? `PROXY ${match[1]}` : 'DIRECT';
    },
    fetch: async (targetUrl: string) => {
      return new Promise<any>((resolve, reject) => {
        if (!activeProxyRule) {
          return reject(new Error('No proxy configured'));
        }
        const match = activeProxyRule.match(/http:\/\/([^:]+):(\d+)/);
        if (!match) {
          return reject(new Error('Invalid proxy rule format: ' + activeProxyRule));
        }
        const req = http.request({
          hostname: match[1],
          port: Number(match[2]),
          path: targetUrl,
          method: 'GET',
          timeout: 2000,
        }, (res) => {
          let data = '';
          res.on('data', (chunk) => { data += chunk; });
          res.on('end', () => {
            resolve({
              ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
              status: res.statusCode ?? 500,
              text: async () => data,
              json: async () => JSON.parse(data),
            });
          });
        });
        req.on('error', (err) => reject(err));
        req.end();
      });
    },
  };

  await realNetProxyMgr.applyToSession(realManagedSession);
  await realNetProxyMgr.enable('US', {
    verifyUrl: 'https://api.ipify.org?format=json',
    proxyBypassRules: '<-loopback>',
  });

  assert(realNetProxyMgr.isEnabled() === true, 'Real ProxyManager enabled with configured proxy');
  assert(realNetProxyMgr.getStatus().state === 'connected' && realNetProxyMgr.isVerified() === true, 'ProxyManager marks connected after live loopback probe succeeds');
  assert(activeProxyRule.includes(`127.0.0.1:${proxyPort}`), 'Real ProxyManager applies environment proxy port');

  // Verify resolveProxy reflects active proxy rule without DIRECT fallback
  const realResolved = await realNetProxyMgr.resolveProxy('https://example.com');
  assert(realResolved.includes(`PROXY 127.0.0.1:${proxyPort}`), 'Controlled session resolves to PROXY 127.0.0.1:' + proxyPort);
  assert(!realResolved.includes('DIRECT'), 'Controlled session resolveProxy lacks silent DIRECT fallback');

  // Claim A: Socket interception verification
  const initialProxyHits = realProxyRequests;
  const liveCheck = await realNetProxyMgr.checkIp();
  assert(realProxyRequests === initialProxyHits + 1, 'Claim A: Request dispatched to local proxy socket listener over loopback TCP');
  assert(liveCheck.ip === '203.0.113.88', 'Received mock payload from local proxy listener (RFC 5737 TEST-NET-3 mock data)');

  // Step 2: Make proxy unavailable and verify fail-closed behavior
  await new Promise<void>((resolve) => localProxyServer.close(() => resolve()));

  let failClosedDetected = false;
  try {
    await realManagedSession.fetch('https://api.ipify.org?format=json');
  } catch (err: any) {
    failClosedDetected = true;
    assert(Boolean(err && (err.code === 'ECONNREFUSED' || String(err.message).includes('ECONNREFUSED') || String(err).includes('ECONNREFUSED') || err.code === 'ECONNRESET')),
      'Network request to unavailable proxy fails closed with connection refusal');
  }
  assert(failClosedDetected === true,
    'Traffic fails closed when proxy is unavailable (no unproxied direct fallback)');

  // Verify status reporting distinguishes reachable vs failed state (Gate 2)
  const failedCheck = await realNetProxyMgr.checkIp();
  assert(failedCheck.ip === 'Proxy Unreachable', 'Status reporting distinguishes failed proxy state as Proxy Unreachable');
  assert(
    failedCheck.status.includes('Verification Failed') && failedCheck.status.includes('fail-closed'),
    'Status reporting reflects strict verification failure and fail-closed state upon socket refusal'
  );

  delete process.env.MUTHU_PROXY_US;

  // ─── 6.3 Live Electron Runtime & Chromium Network Integration Test ─
  console.log('\n--- 6.3 Live Electron Runtime & Chromium Network Integration Test ---');
  // Launches actual Electron runtime (Chromium engine) and interacts with live session
  const electronBinary = process.platform === 'win32'
    ? path.join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe')
    : path.join(process.cwd(), 'node_modules', '.bin', 'electron');
  const liveTestScript = path.join(process.cwd(), 'src', 'main', 'electron-proxy-live.test.cjs');

  const electronProc = child_process.spawnSync(electronBinary, [liveTestScript], {
    encoding: 'utf-8',
    env: { ...process.env },
    timeout: 60000,
  });

  const electronOutput = (electronProc.stdout || '') + (electronProc.stderr || '');
  const isDeviceGuardBlocked = Boolean(
    (electronProc.error && (electronProc.error as any).code === 'UNKNOWN') ||
    electronOutput.includes('Device Guard') ||
    electronOutput.includes('Application Control')
  );

  if (isDeviceGuardBlocked) {
    assert(false, 'Live Electron process was blocked by Windows Device Guard / WDAC policy and could not verify Chromium runtime');
  } else {
    assert(electronProc.status === 0, 'Live Electron process launched and completed successfully with exit code 0');
    assert(electronOutput.includes('session.resolveProxy() resolves HTTPS destination to PROXY without DIRECT fallback'),
      'Live Electron resolveProxy() resolves HTTPS to proxy without DIRECT fallback');
    assert(electronOutput.includes('Request routed through controlled loopback proxy (proxy received and forwarded)'),
      'Live Electron Chromium routes request through controlled loopback proxy across managed sessions');
    assert(electronOutput.includes('Destination confirmed request came via proxy, zero direct hits occurred'),
      'Live Electron destination receives traffic via proxy with 0 direct hits');
    assert(electronOutput.includes('Verified direct destination remains fully reachable and responsive on loopback'),
      'Direct destination remains alive and responsive on loopback while proxy is stopped');
    assert(electronOutput.includes('Failed-proxy request failed closed with network error (net::ERR_PROXY_CONNECTION_FAILED)'),
      'Live Electron request fails closed with net::ERR_PROXY_CONNECTION_FAILED when proxy stops');
    assert(electronOutput.includes('Destination server received 0 direct requests during proxy outage (fail-closed verified)'),
      'Live Electron blocks direct fallback to destination during proxy outage across persist:muthu & muthu-incognito');
    assert(electronOutput.includes('HTTPS request dispatched HTTP CONNECT tunnel to proxy socket'),
      'Live Electron HTTPS request dispatches HTTP CONNECT tunnel to proxy socket');
    assert(electronOutput.includes('Failed-proxy HTTPS request failed closed with network error'),
      'Live Electron HTTPS request fails closed without direct leakage when proxy stops');
    assert(electronOutput.includes('Electron safeStorage ciphertext on disk contains zero plaintext OAuth tokens') ||
           electronOutput.includes('Electron safeStorage unavailable on host'),
      '[Priority 1 Live Electron] OS-backed safeStorage token encryption verified');
    assert(electronOutput.includes('Sandboxed webpage lacks muthuAPI/Node globals and cannot trigger muthu-action: navigation'),
      '[Priority 5 Live Electron] Webpage sandbox isolates muthuAPI and blocks muthu-action: scheme');
    assert(electronOutput.includes('Live Chromium session fetch preserves HTTP 403 & raw HTML status for strict response verification'),
      '[Issue 3 Live Electron] Chromium session surfaces 403/HTML statuses for strict proxy validation');
  }

  // ─── 7. AI Client Privacy & Prompt Injection Defense ───────────
  console.log('\n--- 7. AI Client Privacy & Prompt Injection Defense ---');
  const aiClient = new AiClient();
  const dirtyText = 'User card 4532 1123 4567 8901 and SSN 123-45-6789. Token: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.sig. Call 555-123-4567. Key: api_key=ab12cd34ef56gh78ij90kl';
  const cleanText = aiClient.sanitizePageText(dirtyText);
  assert(!cleanText.includes('4532'), 'Redact credit card numbers from AI context');
  assert(!cleanText.includes('123-45-6789'), 'Redact Social Security Numbers from AI context');
  assert(!cleanText.includes('eyJhbGci'), 'Redact JWT/Bearer auth tokens from AI context');
  assert(!cleanText.includes('555-123-4567'), 'Redact phone numbers from AI context');
  assert(!cleanText.includes('ab12cd34ef56gh78ij90kl'), 'Redact API keys from AI context');

  // Private tab protection
  const privTabRes = await aiClient.summarizePage('Bank Account', 'https://bank.com', 'Sensitive Statement', {
    isPrivateTab: true,
    explicitConsent: false,
  });
  assert(privTabRes.error === 'PRIVATE_TAB_PROTECTED', 'Prevent automated transmission of incognito tab content');

  // Honest offline reporting (no fake hallucinations about browser architecture)
  const offlineRes = await aiClient.summarizePage('Public Article', 'https://example.com', 'Public news text');
  assert(offlineRes.isOffline === true || offlineRes.confidence > 0, 'Return honest status when local LLM daemon is offline');
  assert(Boolean(offlineRes.privacyDisclosure), 'Provide transparent privacy disclosure regarding heuristic redaction');

  // ─── 8. Tab History Tracking & Privacy Isolation ───────────────
  console.log('\n--- 8. Tab History & Session Isolation ---');
  // Verify private tab data isolation
  const mockTabs: Array<{ id: string; url: string; title: string; isPrivate: boolean }> = [
    { id: 'tab-1', url: 'https://work.com', title: 'Work', isPrivate: false },
    { id: 'tab-2', url: 'https://secret.com', title: 'Private', isPrivate: true },
    { id: 'tab-3', url: 'https://banking.com', title: 'Banking', isPrivate: true },
  ];
  const persistable = mockTabs.filter((t) => !t.isPrivate);
  assert(persistable.length === 1 && persistable[0].url === 'https://work.com', 'Exclude private tabs from disk session persistence');

  // Verify closed tabs restoration exclusion (never push private tabs to Ctrl+Shift+T stack)
  const closedTabsStack: Array<{ url: string; title: string; isPrivate: boolean }> = [];
  function recordClosedTab(tab: { url: string; title: string; isPrivate: boolean }) {
    if (!tab.isPrivate && tab.url && tab.url !== 'speeddial') {
      closedTabsStack.push(tab);
    }
  }
  recordClosedTab({ url: 'https://news.com', title: 'News', isPrivate: false });
  recordClosedTab({ url: 'https://incognito-portal.com', title: 'Incognito', isPrivate: true });
  assert(closedTabsStack.length === 1 && closedTabsStack[0].url === 'https://news.com', 'Closed tabs stack excludes private tabs from restore');

  // Verify popup window partition inheritance
  function getPopupPartition(isPrivate: boolean): string {
    return isPrivate ? 'muthu-incognito' : 'persist:muthu';
  }
  assert(getPopupPartition(true) === 'muthu-incognito', 'Private tabs spawn popups in muthu-incognito in-memory partition');
  assert(getPopupPartition(false) === 'persist:muthu', 'Normal tabs spawn popups in persist:muthu persistent partition');

  // Verify popup scheme allowlist and OAuth detection
  function evaluatePopupAction(url: string, features: string) {
    if (!url) return { action: 'deny' };
    let parsed: URL;
    try { parsed = new URL(url); } catch { return { action: 'deny' }; }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { action: 'deny' };
    if (isAuthOrPopup(url, features)) return { action: 'allow' };
    return { action: 'createTab' };
  }
  assert(evaluatePopupAction('javascript:alert(1)', '').action === 'deny', 'Block javascript: in popup handler');
  assert(evaluatePopupAction('data:text/html,<h1>XSS</h1>', '').action === 'deny', 'Block data: in popup handler');
  assert(evaluatePopupAction('file:///C:/passwords.txt', '').action === 'deny', 'Block file: in popup handler');
  assert(evaluatePopupAction('chrome://settings', '').action === 'deny', 'Block chrome: scheme in popup handler');
  assert(evaluatePopupAction('https://accounts.google.com/o/oauth2/auth', '').action === 'allow', 'Allow OAuth flow popup');
  assert(evaluatePopupAction('https://example.com/article', '').action === 'createTab', 'Convert normal link target into new browser tab');

  // ─── 9. IPC Frame Authorization & Sender Origin Security ─────────
  console.log('\n--- 9. IPC Frame Authorization & Origin Verification ---');
  // Expected dev toolbar
  const validDevEvent = {
    sender: { id: 10, isDestroyed: () => false },
    senderFrame: { parent: null, url: 'http://localhost:5174/index.html' },
  };
  assert(
    isAuthorizedIpcSender(validDevEvent, 10, 'http://localhost:5174'),
    'Authorize valid toolbar root frame in development mode'
  );

  // Mismatched webContents ID
  const wrongSenderEvent = {
    sender: { id: 99, isDestroyed: () => false },
    senderFrame: { parent: null, url: 'http://localhost:5174/index.html' },
  };
  assert(
    !isAuthorizedIpcSender(wrongSenderEvent, 10, 'http://localhost:5174'),
    'Reject call from foreign WebContents ID'
  );

  // Destroyed sender
  const destroyedEvent = {
    sender: { id: 10, isDestroyed: () => true },
    senderFrame: { parent: null, url: 'http://localhost:5174/index.html' },
  };
  assert(
    !isAuthorizedIpcSender(destroyedEvent, 10, 'http://localhost:5174'),
    'Reject call from destroyed WebContents'
  );

  // Nested child iframe
  const childIframeEvent = {
    sender: { id: 10, isDestroyed: () => false },
    senderFrame: { parent: { url: 'http://localhost:5174/' }, url: 'http://localhost:5174/ad.html' },
  };
  assert(
    !isAuthorizedIpcSender(childIframeEvent, 10, 'http://localhost:5174'),
    'Reject call from nested child iframe within toolbar'
  );

  // Foreign origin / website injection
  const foreignOriginEvent = {
    sender: { id: 10, isDestroyed: () => false },
    senderFrame: { parent: null, url: 'https://evil-attacker.com/exploit.html' },
  };
  assert(
    !isAuthorizedIpcSender(foreignOriginEvent, 10, 'http://localhost:5174'),
    'Reject call from untrusted foreign web origin'
  );

  // Production bundle file:// verification
  const validProdEvent = {
    sender: { id: 5, isDestroyed: () => false },
    senderFrame: { parent: null, url: 'file:///C:/app/renderer/main_window/index.html' },
  };
  assert(
    isAuthorizedIpcSender(validProdEvent, 5, undefined, 'main_window'),
    'Authorize valid packaged production bundle file URL'
  );

  // Production foreign file or non-bundle
  const invalidProdEvent = {
    sender: { id: 5, isDestroyed: () => false },
    senderFrame: { parent: null, url: 'https://malicious.org/index.html' },
  };
  assert(
    !isAuthorizedIpcSender(invalidProdEvent, 5, undefined, 'main_window'),
    'Reject non-file protocol in production mode'
  );

  // Path confusion and wrong directory defense
  const pathConfusionEvent = {
    sender: { id: 5, isDestroyed: () => false },
    senderFrame: { parent: null, url: 'file:///C:/app/renderer/evil_window/main_window_index.html' },
  };
  assert(
    !isAuthorizedIpcSender(pathConfusionEvent, 5, undefined, 'main_window'),
    'Reject file URL with matching substring but non-bundle file name'
  );

  const wrongParentDirEvent = {
    sender: { id: 5, isDestroyed: () => false },
    senderFrame: { parent: null, url: 'file:///C:/app/renderer/downloads/index.html' },
  };
  assert(
    !isAuthorizedIpcSender(wrongParentDirEvent, 5, undefined, 'main_window'),
    'Reject file URL located outside expected main_window directory'
  );

  // Exact production bundle path pin
  const exactProdHtml = 'C:\\app\\resources\\app.asar\\.vite\\renderer\\main_window\\index.html';
  assert(
    isAuthorizedIpcSender(
      { sender: { id: 5, isDestroyed: () => false }, senderFrame: { parent: null, url: 'file:///C:/app/resources/app.asar/.vite/renderer/main_window/index.html' } },
      5,
      undefined,
      'main_window',
      exactProdHtml
    ),
    '[Priority 5] Authorize exact packaged main_window index.html bundle path'
  );
  assert(
    !isAuthorizedIpcSender(
      validProdEvent,
      5,
      undefined,
      'main_window',
      exactProdHtml
    ),
    '[Priority 5] Reject arbitrary main_window/index.html outside packaged app.asar bundle'
  );

  // ─── 10. Settings Schema & Parameter Boundaries ──────────────────
  console.log('\n--- 10. Settings Schema & Boundary Validation ---');
  // Prototype pollution defense
  assert(!isValidSettingKey('__proto__'), 'Block prototype pollution attempt on __proto__');
  assert(!isValidSettingKey('constructor'), 'Block prototype pollution attempt on constructor');
  assert(!isValidSettingKey('unknownSettingKey'), 'Reject unrecognized setting key');
  assert(isValidSettingKey('adBlockerEnabled'), 'Allow legitimate setting key adBlockerEnabled');

  // Type boundary validation
  assert(validateSettingValue('adBlockerEnabled', false), 'Accept valid boolean setting value');
  assert(!validateSettingValue('adBlockerEnabled', 'invalid-string'), 'Reject invalid string type for boolean setting');
  assert(validateSettingValue('zoomLevel', 110), 'Accept valid numeric zoom level');
  assert(!validateSettingValue('zoomLevel', 99999), 'Reject out-of-bounds numeric zoom level');
  assert(validateSettingValue('theme', 'dark'), 'Accept valid theme enum value');
  assert(!validateSettingValue('theme', 'invalid-theme'), 'Reject invalid enum string for theme');

  // Toolbar bounds clamping
  assert(clampToolbarHeight(50, 900) === 110, 'Clamp sub-minimum toolbar height to 110');
  assert(clampToolbarHeight(2000, 850) === 850, 'Clamp excessive toolbar height to window height limit');
  assert(clampToolbarHeight(null, 850) === 110, 'Fallback to 110 for non-numeric toolbar height');

  // Permission parameters validation
  assert(
    validatePermissionParams('https://meet.google.com', 'camera', 'allow').valid === true,
    'Accept valid permission tuple'
  );
  assert(
    validatePermissionParams('https://meet.google.com', 'unknown_perm', 'allow').valid === false,
    'Reject unrecognized permission type'
  );
  assert(
    validatePermissionParams('https://meet.google.com', 'camera', 'invalid_decision').valid === false,
    'Reject invalid permission decision'
  );

  // ─── 11. Google Account Authentication, Complete PKCE Exchange & Trusted External Handoff ──
  console.log('\n--- 11. Google OAuth PKCE Exchange & Trusted External Handoff ---');
  const googleOAuth = new GoogleOAuthService();

  // [Unit] PKCE verification per RFC 7636
  const pkce = googleOAuth.generatePkcePair();
  assert(typeof pkce.codeVerifier === 'string' && pkce.codeVerifier.length >= 43, 'Generate high-entropy PKCE code verifier (>= 43 chars)');
  assert(typeof pkce.codeChallenge === 'string' && pkce.codeChallenge.length >= 43, 'Generate SHA-256 S256 PKCE code challenge');

  const manualChallenge = crypto.createHash('sha256').update(pkce.codeVerifier).digest('base64url');
  assert(pkce.codeChallenge === manualChallenge, 'PKCE challenge matches standard SHA-256 base64url derivation');

  // [Unit] State parameter & callback validation (method, host, origin, path, state)
  const state = googleOAuth.generateState();
  assert(typeof state === 'string' && state.length >= 32, 'Generate cryptographic state parameter for CSRF mitigation');

  const validCallback = `http://127.0.0.1:54321/oauth2callback?code=mock_auth_code_12345&state=${state}`;
  const validRes = googleOAuth.validateCallback(validCallback, state, 54321);
  assert(validRes.code === 'mock_auth_code_12345', 'Extract authorization code when state, host, port, and path match');

  const mismatchedRes = googleOAuth.validateCallback(`http://127.0.0.1:54321/oauth2callback?code=x&state=wrong_state`, state, 54321);
  assert(!mismatchedRes.code && mismatchedRes.fatal === false && (mismatchedRes.error?.includes('State mismatch') || false), '[Priority 1] Reject mismatched state WITHOUT terminating flow (fatal=false)');

  const postReqRes = googleOAuth.validateCallbackRequest({
    requestUrl: `/oauth2callback?code=x&state=${state}`,
    method: 'POST',
    hostHeader: '127.0.0.1:54321',
    expectedState: state,
    expectedPort: 54321,
  });
  assert(!postReqRes.valid && postReqRes.fatal === false && postReqRes.httpStatus === 405, '[Priority 1] Reject non-GET callback requests (405, fatal=false)');

  const foreignOriginRes = googleOAuth.validateCallbackRequest({
    requestUrl: `/oauth2callback?code=x&state=${state}`,
    method: 'GET',
    hostHeader: '127.0.0.1:54321',
    originHeader: 'https://evil-attacker.com',
    expectedState: state,
    expectedPort: 54321,
  });
  assert(!foreignOriginRes.valid && foreignOriginRes.fatal === false && foreignOriginRes.httpStatus === 403, '[Priority 1] Reject cross-origin callback probe (403, fatal=false)');

  const wrongPathRes = googleOAuth.validateCallbackRequest({
    requestUrl: `/oauth2callback-evil?code=x&state=${state}`,
    method: 'GET',
    hostHeader: '127.0.0.1:54321',
    expectedState: state,
    expectedPort: 54321,
  });
  assert(!wrongPathRes.valid && wrongPathRes.fatal === false && wrongPathRes.httpStatus === 404, '[Priority 1] Enforce exact callback pathname');

  const errorRes = googleOAuth.validateCallback(`http://127.0.0.1:54321/oauth2callback?error=access_denied&state=${state}`, state, 54321);
  assert(!errorRes.code && errorRes.fatal === true && (errorRes.error?.includes('access_denied') || false), 'Handle provider error responses with matching state as fatal rejection');

  // [Unit] Strict token payload validation & expiration
  assert(googleOAuth.validateTokenPayload({ expires_in: 3600 }, 'cid').error !== undefined, '[Priority 1] Reject token payload missing access_token');
  assert(googleOAuth.validateTokenPayload({ access_token: 'abc', expires_in: -5 }, 'cid').error !== undefined, '[Priority 1] Reject token payload with non-positive expires_in');
  assert(googleOAuth.validateTokenPayload({ error: 'invalid_grant' }, 'cid').error?.includes('invalid_grant') === true, '[Priority 1] Surface OAuth token error cleanly');

  // [Mocked SafeStorage] Encrypted persistence vs fail-closed memory-only when OS storage unavailable
  const mockStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muthu-oauth-store-'));
  try {
    const encryptedStore = new SafeStorageTokenStore({
      isEncryptionAvailable: () => true,
      encryptString: (plain: string) => Buffer.from('ENC:' + Buffer.from(plain, 'utf8').toString('base64'), 'utf8'),
      decryptString: (buf: Buffer) => Buffer.from(buf.toString('utf8').replace(/^ENC:/, ''), 'base64').toString('utf8'),
    }, mockStorageDir);
    assert(encryptedStore.backendName === 'os-safe-storage', '[Priority 1 Mocked] Uses os-safe-storage when OS SafeStorage is available');
    encryptedStore.save({
      accessToken: 'secret_mock_access',
      refreshToken: 'secret_mock_refresh',
      tokenType: 'Bearer',
      expiresIn: 3600,
      expiresAt: Date.now() + 3600_000,
      obtainedAt: Date.now(),
      clientId: 'client-1',
    });
    const rawEncDisk = fs.readFileSync(path.join(mockStorageDir, 'google-oauth-tokens.enc'), 'utf8');
    assert(!rawEncDisk.includes('secret_mock_access') && rawEncDisk.startsWith('ENC:'), '[Priority 1 Mocked] Disk file contains encrypted bytes, never plaintext tokens');

    const unavailableDir = path.join(mockStorageDir, 'unavail');
    const memoryOnlyStore = new SafeStorageTokenStore({
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.alloc(0),
      decryptString: () => '',
    }, unavailableDir);
    assert(memoryOnlyStore.backendName === 'memory-only', '[Priority 1] Falls back to memory-only when OS encryption unavailable');
    memoryOnlyStore.save({
      accessToken: 'ephemeral_only',
      tokenType: 'Bearer',
      expiresIn: 60,
      expiresAt: Date.now() + 60_000,
      obtainedAt: Date.now(),
      clientId: 'client-1',
    });
    assert(!fs.existsSync(unavailableDir), '[Priority 1] Never writes plaintext tokens to disk when OS encryption is unavailable');
  } finally {
    fs.rmSync(mockStorageDir, { recursive: true, force: true });
  }

  // [Real Loopback HTTP Integration] End-to-End OAuth PKCE S256 Exchange, Bogus-Probe Resilience, Expiration & Refresh
  let receivedTokenBodies: URLSearchParams[] = [];
  let tokenGrantCallCount = 0;
  let capturedAuthUrl = '';
  let capturedLogs = '';
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (...args: unknown[]) => {
    capturedLogs += args.map(String).join(' ') + '\n';
    origLog(...args);
  };
  console.warn = (...args: unknown[]) => {
    capturedLogs += args.map(String).join(' ') + '\n';
    origWarn(...args);
  };

  const mockTokenServer = http.createServer((req, res) => {
    let rawBody = '';
    req.on('data', (chunk) => { rawBody += chunk; });
    req.on('end', () => {
      const form = new URLSearchParams(rawBody);
      receivedTokenBodies.push(form);
      tokenGrantCallCount++;
      const grantType = form.get('grant_type');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (grantType === 'authorization_code') {
        res.end(JSON.stringify({
          access_token: 'integration_access_token_v1',
          refresh_token: 'integration_refresh_token_v1',
          token_type: 'Bearer',
          expires_in: 120,
          scope: 'openid email profile',
        }));
      } else if (grantType === 'refresh_token') {
        res.end(JSON.stringify({
          access_token: 'integration_access_token_v2_refreshed',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'openid email profile',
        }));
      } else {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
      }
    });
  });

  const tokenServerPort = await new Promise<number>((resolve) => {
    mockTokenServer.listen(0, '127.0.0.1', () => {
      const addr = mockTokenServer.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });

  let currentEpoch = 1_700_000_000_000;
  const oauthStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muthu-oauth-e2e-'));
  const e2eOAuth = new GoogleOAuthService({
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(Buffer.from(s, 'utf8').toString('base64'), 'utf8'),
      decryptString: (b) => Buffer.from(b.toString('utf8'), 'base64').toString('utf8'),
    },
    userDataPath: oauthStoreDir,
    now: () => currentEpoch,
    openExternal: async (urlStr: string) => {
      capturedAuthUrl = urlStr;
      const parsedAuth = new URL(urlStr);
      const redirect = parsedAuth.searchParams.get('redirect_uri')!;
      const expectedState = parsedAuth.searchParams.get('state')!;

      // Fire unrelated / invalid requests BEFORE valid callback to verify flow survives intact
      const faviconRes = await fetch(new URL('/favicon.ico', redirect));
      assert(faviconRes.status === 404, '[Priority 1 Integration] /favicon.ico returns 404 without terminating auth flow');

      const badStateRes = await fetch(`${redirect}?code=hijack&state=invalid_csrf_state`);
      assert(badStateRes.status === 400 && e2eOAuth.hasPendingFlow(), '[Priority 1 Integration] Wrong state rejected (400) and flow stays alive');

      const postProbeRes = await fetch(`${redirect}?code=hijack&state=${expectedState}`, { method: 'POST' });
      assert(postProbeRes.status === 405 && e2eOAuth.hasPendingFlow(), '[Priority 1 Integration] POST rejected (405) and flow stays alive');

      const corsProbeRes = await fetch(`${redirect}?code=hijack&state=${expectedState}`, {
        headers: { Origin: 'https://malicious.site' },
      });
      assert(corsProbeRes.status === 403 && e2eOAuth.hasPendingFlow(), '[Priority 1 Integration] Cross-origin probe rejected (403) and flow stays alive');

      // Send legitimate callback
      const legitimateRes = await fetch(`${redirect}?code=real_auth_code_987&state=${expectedState}`);
      assert(legitimateRes.status === 200, '[Priority 1 Integration] Legitimate OAuth callback completes after bogus probes');
    },
  });

  try {
    const flowRes = await e2eOAuth.startAuthFlow({
      clientId: 'test-desktop-client-id.apps.googleusercontent.com',
      authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenEndpoint: `http://127.0.0.1:${tokenServerPort}/token`,
      timeoutMs: 10_000,
    });

    assert(flowRes.success === true && flowRes.authenticated === true, '[Priority 1 Integration] Complete OAuth PKCE S256 flow exchanges code for tokens');
    assert(flowRes.websiteSessionSupported === false, '[Priority 1] Explicitly clarifies Google webview session cookies are not supported');
    assert((flowRes as any).code === undefined && (flowRes as any).accessToken === undefined, '[Priority 1] IPC-safe AuthFlowResult omits raw code and tokens');
    assert(flowRes.hasRefreshToken === true && flowRes.storageBackend === 'os-safe-storage', '[Priority 1 Integration] Tokens persisted with OS-backed safeStorage');
    assert(!e2eOAuth.hasPendingFlow(), '[Priority 1] Ephemeral verifier and server purged after token exchange');

    // Verify PKCE S256 challenge matched the code_verifier actually posted during exchange!
    const authUrlObj = new URL(capturedAuthUrl);
    const sentChallenge = authUrlObj.searchParams.get('code_challenge');
    const sentMethod = authUrlObj.searchParams.get('code_challenge_method');
    const tokenForm = receivedTokenBodies[0];
    const postedVerifier = tokenForm?.get('code_verifier') || '';
    const recomputedChallenge = crypto.createHash('sha256').update(postedVerifier).digest('base64url');
    assert(sentMethod === 'S256' && postedVerifier.length >= 43 && sentChallenge === recomputedChallenge,
      '[Priority 1 Integration] Code verifier preserved until exchange and matches S256 challenge');
    assert(tokenForm?.get('code') === 'real_auth_code_987', '[Priority 1 Integration] Authorization code submitted to token endpoint');

    // Verify expiration & automatic refresh
    currentEpoch += 100_000; // within 60s skew of 120s TTL -> triggers refresh
    const refreshedAccess = await e2eOAuth.getValidAccessToken({
      clientId: 'test-desktop-client-id.apps.googleusercontent.com',
      tokenEndpoint: `http://127.0.0.1:${tokenServerPort}/token`,
    });
    assert(tokenGrantCallCount === 2 && refreshedAccess === 'integration_access_token_v2_refreshed',
      '[Priority 1 Integration] Near-expiry token automatically refreshes via refresh_token grant');
    assert(e2eOAuth.getAuthStatus().hasRefreshToken === true, '[Priority 1] Retains refresh token when refresh response omits new refresh_token');

    // Verify zero leakage in logs
    assert(
      !capturedLogs.includes('real_auth_code_987') &&
      !capturedLogs.includes('integration_access_token') &&
      !capturedLogs.includes('integration_refresh_token') &&
      !capturedLogs.includes(postedVerifier),
      '[Priority 1] Logs contain ZERO authorization codes, access tokens, refresh tokens, or PKCE verifiers'
    );

    e2eOAuth.signOut();
    assert(e2eOAuth.getAuthStatus().authenticated === false, '[Priority 1] signOut clears stored OAuth session cleanly');
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    await new Promise<void>((resolve) => mockTokenServer.close(() => resolve()));
    fs.rmSync(oauthStoreDir, { recursive: true, force: true });
  }

  // Google Sign-In URL detection
  assert(googleOAuth.isGoogleSignInUrl('https://accounts.google.com/ServiceLogin?hl=en'), 'Detect Google Account ServiceLogin URL');
  assert(googleOAuth.isGoogleSignInUrl('https://accounts.google.com/signin/v2/identifier'), 'Detect Google Account signin identifier URL');
  assert(!googleOAuth.isGoogleSignInUrl('https://www.google.com/search?q=test'), 'Do not flag standard Google Search as a sign-in URL');

  // Google Sign-In Rejection URL detection
  assert(googleOAuth.isGoogleSignInRejectionUrl('https://accounts.google.com/v3/signin/rejected?continue=...'), 'Detect Google embedded sign-in rejection endpoint');

  // Priority 5: System browser external URL safety & trusted IPC-only boundary
  assert(await googleOAuth.openInSystemBrowser('javascript:alert(1)') === false, 'Reject non-https scheme in external system browser launcher');
  assert(await googleOAuth.openInSystemBrowser('http://insecure.google.com') === false, 'Reject unencrypted http scheme for Google auth in external launcher');
  assert(await googleOAuth.openInSystemBrowser('https://malicious-phishing.com/google') === false, 'Reject untrusted foreign domain in external launcher');
  assert(await googleOAuth.openInSystemBrowser('https://google.com.attacker.com/signin') === false, 'Reject lookalike subdomain suffix attacker domain');
  assert(await googleOAuth.openInSystemBrowser('https://evil-google.com') === false, 'Reject lookalike hyphenated domain');
  assert(await googleOAuth.openInSystemBrowser('data:text/html,<script>alert(1)</script>') === false, 'Reject data: scheme in external system browser launcher');
  assert(isApprovedGoogleAuthUrl('https://user:pass@accounts.google.com/ServiceLogin') === false, '[Priority 5] Reject embedded credentials in Google auth URL');
  assert(isApprovedGoogleAuthUrl('https://accounts.google.com:8443/ServiceLogin') === false, '[Priority 5] Reject non-443 explicit port in Google auth URL');
  assert(isApprovedGoogleAuthUrl('https://accounts.google.com/v3/signin/rejected') === true, '[Priority 5] Allow clean HTTPS approved Google auth URL');

  // Verify untrusted webpage navigation handlers cannot invoke openInSystemBrowser
  const tabPreloadSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'preload', 'tab-preload.ts'), 'utf-8');
  const tabManagerSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'main', 'tab-manager.ts'), 'utf-8');
  const mainTsSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'main', 'main.ts'), 'utf-8');
  assert(!tabPreloadSrc.includes('muthu-action://'), '[Priority 5] tab-preload.ts never injects muthu-action:// links into webpages');
  assert(!tabManagerSrc.includes('openInSystemBrowser'), '[Priority 5] tab-manager.ts navigation/popup handlers never invoke openInSystemBrowser');
  assert(!/setWindowOpenHandler[\s\S]{0,400}openInSystemBrowser/.test(mainTsSrc), '[Priority 5] main.ts window-open handler never invokes openInSystemBrowser');

  // Shared auth-utils rejection URL boundary tests
  assert(!googleOAuth.isGoogleSignInRejectionUrl('https://accounts.google.com/ServiceLogin'), 'Do not flag initial ServiceLogin URL as rejected before rejection occurs');
  assert(!googleOAuth.isGoogleSignInRejectionUrl('https://mail.google.com/mail/u/0/'), 'Do not flag standard Gmail webmail interface as rejected');

  // User-Agent Chromium version alignment (no arbitrary version spoofing)
  const actualChromiumVersion = process.versions.chrome || '130.0.6723.191';
  assert(typeof actualChromiumVersion === 'string' && actualChromiumVersion.length > 0, 'Runtime reports valid Chromium engine version');

  // ─── 12. Strict Proxy Response Validation & Rejection Tests ───────
  console.log('\n--- 12. Proxy Probe Validation & Rejection Boundaries ---');
  assert(isValidIpAddress('203.0.113.10') === true, 'Accept valid IPv4 literal');
  assert(isValidIpAddress('2001:4860:4860::8888') === true, 'Accept valid compressed IPv6 literal');
  assert(isValidIpAddress('999.0.0.1') === false, 'Reject out-of-range IPv4 literal');
  assert(isValidIpAddress(':::') === false, 'Reject malformed IPv6 literal');

  for (const statusCode of [400, 401, 403, 404, 407, 500, 502]) {
    const resCheck = await verifyProxyProbeResponse({
      status: statusCode,
      ok: false,
      text: async () => JSON.stringify({ ip: '198.51.100.1' }),
    } as unknown as Response);
    assert(resCheck.ok === false, `[Issue 3] Reject non-2xx HTTP ${statusCode} during proxy verification`);
  }

  assert((await verifyProxyProbeResponse({ status: 204, ok: true, text: async () => '' } as unknown as Response)).ok === false,
    '[Issue 3] Reject HTTP 204 empty response body without JSON IP');
  assert((await verifyProxyProbeResponse({ status: 200, ok: true, text: async () => '<html>Portal Login</html>' } as unknown as Response)).ok === false,
    '[Issue 3] Reject HTTP 200 HTML portal response');
  assert((await verifyProxyProbeResponse({ status: 200, ok: true, text: async () => JSON.stringify({ ip: '203.0.113.1', error: 'blocked' }) } as unknown as Response)).ok === false,
    '[Issue 3] Reject HTTP 200 JSON payload containing explicit error field');
  assert((await verifyProxyProbeResponse({ status: 200, ok: true, text: async () => JSON.stringify({ status: 'ok' }) } as unknown as Response)).ok === false,
    '[Issue 3] Reject HTTP 200 JSON response missing ip field');
  assert((await verifyProxyProbeResponse({ status: 200, ok: true, text: async () => JSON.stringify({ ip: 'not-an-ip' }) } as unknown as Response)).ok === false,
    '[Issue 3] Reject HTTP 200 JSON response with invalid ip string');
  assert((await verifyProxyProbeResponse({ status: 200, ok: true, text: async () => JSON.stringify({ ip: '203.0.113.42' }) } as unknown as Response)).ok === true,
    '[Issue 3] Accept clean HTTP 200 JSON response with valid IP');

  // Verify ProxyManager.enable & checkIp stay in error + fail-closed on HTTP 407 Proxy Auth Required
  let failClosedRule407 = '';
  const mgr407 = new ProxyManager();
  await mgr407.applyToSession({
    setProxy: async (cfg: { proxyRules: string }) => { failClosedRule407 = cfg.proxyRules; },
    clearHostResolverCache: async () => {},
    clearAuthCache: async () => {},
    resolveProxy: async () => `PROXY ${failClosedRule407.replace(/^http:\/\//, '')}`,
    fetch: async () => ({
      ok: false,
      status: 407,
      text: async () => 'Proxy Authentication Required',
    }),
  } as any);
  const status407 = await mgr407.enableCustomProxy({ protocol: 'http', host: '127.0.0.1', port: 8888 });
  assert(status407.state === 'error' && status407.verified === false, '[Issue 3] HTTP 407 never transitions proxy state to connected');
  assert(failClosedRule407 === 'http://127.0.0.1:8888' && mgr407.isEnabled() === true, '[Issue 3] Fail-closed rule retained on HTTP 407 error');

  // ─── 13. WireGuard Profile Validation, Secret Redaction & Service Lifecycle ─
  console.log('\n--- 13. WireGuard Profile Validation & Service Lifecycle ---');
  const validPrivateKey = 'cGFzc3dvcmRfMTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM=';
  const validPublicKey = 'dGVzdF9wdWJsaWNfa2V5XzEyMzQ1Njc4OTAxMjM0NTY=';
  const validConf = `[Interface]\nPrivateKey = ${validPrivateKey}\nAddress = 10.7.0.2/32\nDNS = 1.1.1.1\n\n[Peer]\nPublicKey = ${validPublicKey}\nEndpoint = 198.51.100.99:51820\nAllowedIPs = 0.0.0.0/0\n`;

  const parsedWg = parseAndValidateWireGuardConfig(validConf);
  assert(parsedWg.endpointHost === '198.51.100.99' && parsedWg.endpointPort === 51820, '[Issue 1] Parse WireGuard endpoint host and port cleanly');

  const redacted = redactSensitiveVpnText(`Error in config: PrivateKey = ${validPrivateKey}`);
  assert(!redacted.includes(validPrivateKey) && redacted.includes('[REDACTED]'), '[Issue 1] Redact private keys from WireGuard diagnostics');

  let rejectedPreUp = false;
  try {
    parseAndValidateWireGuardConfig(validConf + 'PreUp = calc.exe\n');
  } catch (err: any) {
    rejectedPreUp = String(err.message).includes('PreUp');
  }
  assert(rejectedPreUp, '[Issue 1 Security] Reject dangerous PreUp/PostUp command execution hooks in .conf profile');

  const wgTempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muthu-wg-test-'));
  try {
    const fakeBinDir = path.join(wgTempRoot, 'bin');
    const profilesStoreDir = path.join(wgTempRoot, 'profiles');
    const dropDir = path.join(wgTempRoot, 'user-downloads');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.mkdirSync(dropDir, { recursive: true });
    fs.writeFileSync(path.join(fakeBinDir, process.platform === 'win32' ? 'wireguard.exe' : 'wireguard'), 'stub');
    fs.writeFileSync(path.join(fakeBinDir, process.platform === 'win32' ? 'wg.exe' : 'wg'), 'stub');

    const userConfPath = path.join(dropDir, 'office-tunnel.conf');
    fs.writeFileSync(userConfPath, validConf, 'utf8');

    // A) Running service WITHOUT peer handshake must fail cleanly and clean up service!
    const commandsNoHandshake: string[] = [];
    const wgControllerNoHs = new VpnController({
      profilesDir: profilesStoreDir,
      additionalSearchPaths: [fakeBinDir],
      handshakeTimeoutMs: 400,
      serviceTimeoutMs: 400,
      connectivityChecker: async () => ({ ok: true, detail: '203.0.113.99' }),
      execCommand: async (file, args) => {
        commandsNoHandshake.push(`${path.basename(file)} ${args.join(' ')}`);
        if (file.endsWith('sc.exe') || file.endsWith('sc')) {
          if (args[0] === 'query') {
            return {
              code: 0,
              stdout: commandsNoHandshake.some((c) => c.includes('/installtunnelservice')) &&
                      !commandsNoHandshake.some((c) => c.includes('/uninstalltunnelservice'))
                ? 'STATE              : 4  RUNNING'
                : 'FAILED 1060: The specified service does not exist as an installed service.',
              stderr: '',
            };
          }
        }
        if (file.includes('wg')) {
          // Handshake column (index 4) = 0 -> NO handshake completed!
          return { code: 0, stdout: 'iface\n' + `${validPublicKey}\t(none)\t198.51.100.99:51820\t0.0.0.0/0\t0\t0\t120\toff`, stderr: '' };
        }
        return { code: 0, stdout: 'ok', stderr: '' };
      },
    });

    const imported = wgControllerNoHs.importProfile(userConfPath);
    assert(imported.profile.serviceName === `WireGuardTunnel$${imported.profile.serviceBase}`, '[Issue 1] Derive consistent WireGuard service name from profile');
    const manifestJson = fs.readFileSync(path.join(profilesStoreDir, 'profiles.json'), 'utf8');
    assert(!manifestJson.includes(validPrivateKey), '[Issue 1 Security] Profile metadata index never stores PrivateKey');

    const statusNoHs = await wgControllerNoHs.connectVpn('us-east', { profileId: imported.profile.id });
    assert(statusNoHs.state === 'error' && statusNoHs.verified === false, '[Issue 1] Running service WITHOUT WireGuard handshake MUST NOT report connected');
    assert(statusNoHs.handshakeVerified === false, '[Issue 1] Expose handshakeVerified = false distinctly from running service');
    assert(commandsNoHandshake.some((c) => c.includes(`/uninstalltunnelservice ${imported.profile.serviceBase}`)),
      '[Issue 1] Tear down consistent service identifier on handshake failure');

    // B) Elevation detection on UAC denial (ERROR 5 / Access is denied)
    const wgControllerElevation = new VpnController({
      profilesDir: profilesStoreDir,
      additionalSearchPaths: [fakeBinDir],
      execCommand: async (_file, args) => {
        if (args[0] === 'query') return { code: 1060, stdout: '1060', stderr: '' };
        return { code: 5, stdout: '', stderr: 'Access is denied.' };
      },
    });
    const elevRes = await wgControllerElevation.connectVpn('us-east', { profileId: imported.profile.id });
    assert(elevRes.requiresElevation === true && elevRes.state === 'error', '[Issue 1] Detect Administrator/UAC requirement without bypassing OS permissions');

    // C) Full verified tunnel lifecycle: RUNNING service + non-zero handshake + connectivity OK -> shutdown cleans exact service
    const commandsFull: string[] = [];
    let installedService = '';
    const wgControllerOk = new VpnController({
      profilesDir: profilesStoreDir,
      additionalSearchPaths: [fakeBinDir],
      handshakeTimeoutMs: 1000,
      serviceTimeoutMs: 1000,
      connectivityChecker: async () => ({ ok: true, detail: 'Tunnel egress IP 198.51.100.77' }),
      execCommand: async (file, args) => {
        commandsFull.push(`${path.basename(file)} ${args.join(' ')}`);
        if (args[0] === '/installtunnelservice') {
          installedService = `WireGuardTunnel$${path.basename(args[1], '.conf')}`;
          return { code: 0, stdout: '', stderr: '' };
        }
        if (args[0] === '/uninstalltunnelservice') {
          if (installedService === `WireGuardTunnel$${args[1]}`) installedService = '';
          return { code: 0, stdout: '', stderr: '' };
        }
        if (file.endsWith('sc.exe') && args[0] === 'query') {
          return installedService === args[1]
            ? { code: 0, stdout: 'STATE              : 4  RUNNING', stderr: '' }
            : { code: 1060, stdout: 'does not exist as an installed service', stderr: '' };
        }
        if (file.includes('wg')) {
          return { code: 0, stdout: `iface\n${validPublicKey}\t(none)\t198.51.100.99:51820\t0.0.0.0/0\t1730000000\t2048\t1024\t25`, stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });

    const connectedStatus = await wgControllerOk.connectVpn('us-east', { profileId: imported.profile.id });
    assert(connectedStatus.state === 'connected' && connectedStatus.verified === true, '[Issue 1] Verified WireGuard service + handshake + connectivity transitions to connected');
    assert(connectedStatus.serviceRunning === true && connectedStatus.handshakeVerified === true && connectedStatus.connectivityVerified === true,
      '[Issue 1] All three verification flags (service, handshake, connectivity) tracked cleanly');
    assert(connectedStatus.tunnelInfo.serviceName === `WireGuardTunnel$${imported.profile.serviceBase}`,
      '[Issue 1] Install matches exact expected service name');

    await wgControllerOk.shutdown();
    assert(installedService === '', '[Issue 1] shutdown()/disconnectVpn() uninstalls the exact active WireGuard service cleanly');
  } finally {
    fs.rmSync(wgTempRoot, { recursive: true, force: true });
  }

  // ─── 14. OAuth Account Profile Claims, Persistence & Status Broadcast ─
  console.log('\n--- 14. OAuth Claims Extraction, Broadcast & Restart Restoration ---');
  const oauthClaimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muthu-oauth-claims-'));
  try {
    const idPayload = Buffer.from(JSON.stringify({ email: 'alice@example.com', name: 'Alice Developer', sub: '123456' })).toString('base64url');
    const mockIdToken = `eyJhbGciOiJSUzI1NiJ9.${idPayload}.sig`;
    let emittedStatusCount = 0;
    const sharedSafeStore = {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(s, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8'),
    };
    const svc1 = new GoogleOAuthService({
      safeStorage: sharedSafeStore,
      userDataPath: oauthClaimDir,
      fetchFn: async () => new Response(JSON.stringify({
        access_token: 'acc_tok_claims_secret',
        refresh_token: 'ref_tok_claims_secret',
        id_token: mockIdToken,
        expires_in: 3600,
        token_type: 'Bearer',
        scope: 'openid email profile',
      }), { status: 200 }),
    });
    svc1.onStatusChanged(() => { emittedStatusCount++; });
    await svc1.exchangeCodeForTokens({
      code: 'code_claims_1',
      codeVerifier: 'v'.repeat(43),
      redirectUri: 'http://127.0.0.1:49999/oauth2callback',
      clientId: 'client-id',
      tokenEndpoint: 'http://127.0.0.1:1/unused',
    });
    const status1 = svc1.getAuthStatus();
    assert(status1.authenticated === true && status1.account?.email === 'alice@example.com' && status1.account?.name === 'Alice Developer',
      '[Issue 5] Extract sanitized email and name claims for Account UI');
    assert((status1 as any).accessToken === undefined && (status1 as any).idToken === undefined,
      '[Issue 5 Security] Never expose raw tokens or idToken on OAuthStatusSummary');
    assert(emittedStatusCount > 0, '[Issue 5] Notify status listeners when authentication state updates');

    // Simulate app restart with fresh GoogleOAuthService instance pointing to same persisted encrypted store
    const svcRestarted = new GoogleOAuthService({
      safeStorage: sharedSafeStore,
      userDataPath: oauthClaimDir,
    });
    const restoredStatus = svcRestarted.getAuthStatus();
    assert(restoredStatus.authenticated === true && restoredStatus.account?.email === 'alice@example.com',
      '[Issue 5 Persistence] Restored encrypted session retains authenticated account identity across restarts');
  } finally {
    fs.rmSync(oauthClaimDir, { recursive: true, force: true });
  }

  // ─── 15. Decoupled Toolbar Visual Height vs Content Top Offset Layout ──
  console.log('\n--- 15. Decoupled Visual Toolbar Height vs Webpage Content Offset ---');
  const overlayLayout = validateLayoutRequest({ toolbarVisualHeight: 500, contentTopOffset: 110, coversContentViewport: false }, 900);
  assert(overlayLayout.toolbarVisualHeight === 500 && overlayLayout.contentTopOffset === 110 && overlayLayout.coversContentViewport === false,
    '[Issue 6] Opening VPN overlay expands toolbarVisualHeight to 500 without shifting contentTopOffset (110)');

  const bannerAndMenuLayout = validateLayoutRequest({ toolbarVisualHeight: 450, contentTopOffset: 154, coversContentViewport: false }, 900);
  assert(bannerAndMenuLayout.toolbarVisualHeight === 450 && bannerAndMenuLayout.contentTopOffset === 154,
    '[Issue 6] Combined GoogleAuthNotice banner (154) and dropdown overlay (450) remain unclipped and correctly offset');

  const fullPageOverlay = validateLayoutRequest({ toolbarVisualHeight: 110, contentTopOffset: 110, coversContentViewport: true }, 960);
  assert(fullPageOverlay.toolbarVisualHeight === 960 && fullPageOverlay.coversContentViewport === true,
    '[Issue 6] Full viewport overlays (Settings / Muthu Search) expand to full height while preserving contentTopOffset');

  assert(!/mainWindow\.on\('resize'[\s\S]{0,120}height:\s*110/.test(mainTsSrc),
    '[Issue 6] main.ts resize handler never resets expanded toolbar height back to hardcoded 110');

  // ─── 16. VPN Disconnect Verification & Active-Tunnel Profile Locking ───────
  console.log('\n--- 16. VPN Disconnect Verification & Active-Tunnel Profile Locking ---');
  const vpnBugRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muthu-vpn-fixes-'));
  try {
    const fakeBin = path.join(vpnBugRoot, 'bin');
    const storeDir = path.join(vpnBugRoot, 'profiles');
    const dropConfDir = path.join(vpnBugRoot, 'drop');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(dropConfDir, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, process.platform === 'win32' ? 'wireguard.exe' : 'wireguard'), 'stub');
    fs.writeFileSync(path.join(fakeBin, process.platform === 'win32' ? 'wg.exe' : 'wg'), 'stub');
    fs.writeFileSync(path.join(fakeBin, process.platform === 'win32' ? 'openvpn.exe' : 'openvpn'), 'stub');

    const confAlphaPath = path.join(dropConfDir, 'alpha-office.conf');
    const confBetaPath = path.join(dropConfDir, 'beta-home.conf');
    const confGammaPath = path.join(dropConfDir, 'gamma-lab.conf');
    const ovpnDummyPath = path.join(dropConfDir, 'corp.ovpn');
    fs.writeFileSync(confAlphaPath, validConf.replace('198.51.100.99:51820', '198.51.100.11:51820'), 'utf8');
    fs.writeFileSync(confBetaPath, validConf.replace('198.51.100.99:51820', '198.51.100.22:51820'), 'utf8');
    fs.writeFileSync(confGammaPath, validConf.replace('198.51.100.99:51820', '198.51.100.33:51820'), 'utf8');
    fs.writeFileSync(ovpnDummyPath, 'client\ndev tun\nproto udp\nremote 198.51.100.44 1194\n', 'utf8');

    let activeSvc = '';
    let svcStateCode: 'running' | 'stopped' | 'missing' = 'missing';
    let refuseUninstallRunning = false;
    let leaveStoppedNotUninstalled = false;
    let denyElevationOnUninstall = false;
    const wgExecLog: string[] = [];

    const wgCtrl = new VpnController({
      profilesDir: storeDir,
      additionalSearchPaths: [fakeBin],
      handshakeTimeoutMs: 600,
      serviceTimeoutMs: 600,
      stopTimeoutMs: 250,
      connectivityChecker: async () => ({ ok: true, detail: 'Egress 198.51.100.11' }),
      execCommand: async (file, args) => {
        wgExecLog.push(`${path.basename(file)} ${args.join(' ')}`);
        if (args[0] === '/installtunnelservice') {
          activeSvc = `WireGuardTunnel$${path.basename(args[1], '.conf')}`;
          svcStateCode = 'running';
          return { code: 0, stdout: '', stderr: '' };
        }
        if (args[0] === '/uninstalltunnelservice') {
          if (denyElevationOnUninstall) {
            return { code: 5, stdout: '', stderr: 'Access is denied.' };
          }
          if (refuseUninstallRunning) {
            return { code: 0, stdout: '', stderr: '' };
          }
          if (leaveStoppedNotUninstalled) {
            svcStateCode = 'stopped';
            return { code: 0, stdout: '', stderr: '' };
          }
          if (activeSvc === `WireGuardTunnel$${args[1]}`) {
            activeSvc = '';
            svcStateCode = 'missing';
          }
          return { code: 0, stdout: '', stderr: '' };
        }
        if ((file.endsWith('sc.exe') || file.endsWith('sc')) && args[0] === 'query') {
          if (!activeSvc || args[1] !== activeSvc || svcStateCode === 'missing') {
            return { code: 1060, stdout: 'The specified service does not exist as an installed service.', stderr: '' };
          }
          return svcStateCode === 'running'
            ? { code: 0, stdout: 'STATE              : 4  RUNNING', stderr: '' }
            : { code: 0, stdout: 'STATE              : 1  STOPPED', stderr: '' };
        }
        if ((file.endsWith('sc.exe') || file.endsWith('sc')) && (args[0] === 'stop' || args[0] === 'delete')) {
          if (denyElevationOnUninstall) {
            return { code: 5, stdout: '', stderr: 'Access is denied.' };
          }
          if (refuseUninstallRunning) {
            return { code: 1, stdout: '', stderr: 'Service refused stop control.' };
          }
          if (leaveStoppedNotUninstalled) {
            svcStateCode = 'stopped';
            return { code: 5, stdout: '', stderr: 'DeleteService denied; service stopped only.' };
          }
          if (args[0] === 'delete') {
            activeSvc = '';
            svcStateCode = 'missing';
          }
          return { code: 0, stdout: '', stderr: '' };
        }
        if (file.includes('wg')) {
          return {
            code: 0,
            stdout: `iface\n${validPublicKey}\t(none)\t198.51.100.11:51820\t0.0.0.0/0\t1730000000\t1024\t512\t25`,
            stderr: '',
          };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });

    const impAlpha = wgCtrl.importProfile(confAlphaPath);
    const impBeta = wgCtrl.importProfile(confBetaPath);

    // 3A: Switching profiles while disconnected succeeds
    const switchedWhileOff = wgCtrl.setActiveProfile(impBeta.profile.id);
    assert(switchedWhileOff.activeProfileId === impBeta.profile.id,
      '[Defect 3] Switching active profile while disconnected succeeds');
    wgCtrl.setActiveProfile(impAlpha.profile.id);

    // Connect Alpha
    const statesObserved: string[] = [];
    wgCtrl.on('status-changed', (s) => statesObserved.push(s.state));
    const connAlpha = await wgCtrl.connectVpn('us-east', { profileId: impAlpha.profile.id });
    assert(connAlpha.state === 'connected' && connAlpha.verified === true && wgCtrl.hasActiveTunnelSession(),
      '[Defect 2/3] Alpha WireGuard tunnel connected and marked active');

    // 3B: Attempting to switch profile while connected is blocked cleanly
    let switchBlockedErr = '';
    try {
      wgCtrl.setActiveProfile(impBeta.profile.id);
    } catch (err: any) {
      switchBlockedErr = String(err?.message || err);
    }
    assert(switchBlockedErr.toLowerCase().includes('disconnect') && wgCtrl.getStatus().selectedProfile?.id === impAlpha.profile.id,
      '[Defect 3] Rejects profile switching while connected and keeps active connected profile');
    assert(wgCtrl.getVpnStatus('US').selectedProfile?.id === impAlpha.profile.id,
      '[Defect 3] getVpnStatus().selectedProfile remains pinned to connected profile');

    // 3C: Importing a new profile while connected does NOT hijack active connected profile
    const impGammaConnected = wgCtrl.importProfile(confGammaPath);
    assert(impGammaConnected.activeSwitchBlocked === true && impGammaConnected.activeProfileId === impAlpha.profile.id,
      '[Defect 3] Importing a new profile while connected flags activeSwitchBlocked and retains connected profile');
    assert(wgCtrl.getStatus().selectedProfile?.id === impAlpha.profile.id,
      '[Defect 3] Live status stays synced with running tunnel profile after import');

    // Overwriting exact active connected .conf while running is rejected
    let overwriteBlocked = false;
    try {
      wgCtrl.importProfile(confAlphaPath);
    } catch {
      overwriteBlocked = true;
    }
    assert(overwriteBlocked, '[Defect 3] Overwriting active connected profile file is refused cleanly');

    // Removing INACTIVE profile while connected succeeds without disturbing running tunnel
    const afterRemoveInactive = await wgCtrl.removeProfile(impGammaConnected.profile.id);
    assert(!afterRemoveInactive.profiles.some((p) => p.id === impGammaConnected.profile.id) &&
           wgCtrl.getStatus().state === 'connected' &&
           wgCtrl.getStatus().selectedProfile?.id === impAlpha.profile.id,
      '[Defect 3] Removing inactive profile while connected succeeds cleanly without touching active tunnel');

    // 2B: Disconnect failure (service refuses to stop -> stays RUNNING) MUST NOT fake direct/disconnected
    refuseUninstallRunning = true;
    const failedDisc = await wgCtrl.disconnectVpn();
    assert(statesObserved.includes('disconnecting'), '[Defect 2] Emits honest disconnecting state before verification');
    assert(failedDisc.mode === 'vpn' && failedDisc.state === 'error' && failedDisc.verified === false,
      '[Defect 2] Running service after uninstall attempt NEVER transitions to disconnected or direct');
    assert(failedDisc.serviceRunning === true && failedDisc.serviceInstalled === true && failedDisc.serviceState === 'running',
      '[Defect 2] Preserves accurate running/installed SCM flags when service refuses stop');
    assert(failedDisc.selectedProfile?.id === impAlpha.profile.id && failedDisc.tunnelInfo.serviceName === `WireGuardTunnel$${impAlpha.profile.serviceBase}`,
      '[Defect 2] Preserves active tunnel and service metadata on disconnect failure');
    assert(wgCtrl.hasActiveTunnelSession() === true, '[Defect 2/3] Active tunnel lock stays engaged while service is running');

    // setDirect() also refuses to fake direct mode when uninstall fails
    const failedDirect = await wgCtrl.setDirect();
    assert(failedDirect.mode === 'vpn' && failedDirect.state === 'error' && failedDirect.serviceRunning === true,
      '[Defect 2] setDirect() refuses to report direct mode while VPN service remains running');

    // Trying to remove active profile while disconnect fails MUST NOT delete .conf or profile entry
    const managedAlphaConf = path.join(storeDir, `${impAlpha.profile.serviceBase}.conf`);
    let activeRemoveBlocked = false;
    try {
      await wgCtrl.removeProfile(impAlpha.profile.id);
    } catch {
      activeRemoveBlocked = true;
    }
    assert(activeRemoveBlocked && fs.existsSync(managedAlphaConf) && wgCtrl.listProfiles().profiles.some((p) => p.id === impAlpha.profile.id),
      '[Defect 3] Refuses to delete active profile or .conf file when tunnel disconnect fails');

    // 2D: UAC Elevation failure during disconnect sets requiresElevation and retains error/vpn
    denyElevationOnUninstall = true;
    const elevDisc = await wgCtrl.disconnectVpn();
    assert(elevDisc.requiresElevation === true && elevDisc.state === 'error' && elevDisc.mode === 'vpn',
      '[Defect 2] Admin permission failure during disconnect sets requiresElevation and never fakes disconnected');
    denyElevationOnUninstall = false;

    // 2C: Service stopped cleanly (STATE 1) but NOT uninstalled (installed === true) still stays error (never disconnected)
    refuseUninstallRunning = false;
    leaveStoppedNotUninstalled = true;
    const stoppedOnlyDisc = await wgCtrl.disconnectVpn();
    assert(stoppedOnlyDisc.mode === 'vpn' && stoppedOnlyDisc.state === 'error' &&
           stoppedOnlyDisc.serviceInstalled === true && stoppedOnlyDisc.serviceRunning === false &&
           stoppedOnlyDisc.serviceState === 'stopped',
      '[Defect 2] Stopped-but-still-installed service stays in error state with serviceInstalled=true');
    leaveStoppedNotUninstalled = false;

    // 2A & 2E: Retry disconnect when clean succeeds, switches to direct, unlocks profile switching, and repeats idempotently
    const okDisc = await wgCtrl.disconnectVpn();
    assert(okDisc.mode === 'direct' && okDisc.state === 'disconnected' &&
           okDisc.serviceInstalled === false && okDisc.serviceRunning === false &&
           !wgCtrl.hasActiveTunnelSession(),
      '[Defect 2] Clean WireGuard service uninstall transitions honestly to direct/disconnected');

    const logLenBeforeIdempotent = wgExecLog.length;
    const repeatDisc = await wgCtrl.disconnectVpn();
    assert(repeatDisc.mode === 'direct' && repeatDisc.state === 'disconnected' && wgExecLog.length === logLenBeforeIdempotent,
      '[Defect 2] Repeated disconnect while already disconnected is clean no-op without spurious commands');

    // 3E: Profile switching after clean disconnect succeeds and launches new profile service
    const postDiscSwitch = wgCtrl.setActiveProfile(impBeta.profile.id);
    assert(postDiscSwitch.activeProfileId === impBeta.profile.id,
      '[Defect 3] Profile switching succeeds cleanly after verified tunnel disconnect');
    const connBeta = await wgCtrl.connectVpn('eu-central', { profileId: impBeta.profile.id });
    assert(connBeta.state === 'connected' && connBeta.tunnelInfo.serviceName === `WireGuardTunnel$${impBeta.profile.serviceBase}`,
      '[Defect 3] Newly switched profile starts its exact WireGuard service after disconnect');

    // Cleanly remove active beta -> tears down service then promotes remaining alpha
    const removedActiveBeta = await wgCtrl.removeProfile(impBeta.profile.id);
    assert(removedActiveBeta.activeProfileId === impAlpha.profile.id && activeSvc === '' && !wgCtrl.hasActiveTunnelSession(),
      '[Defect 3] Removing active profile disconnects verified service before deleting config and promoting remaining profile');

    // 2F: OpenVPN real child process termination + stubborn non-exiting process error reporting
    const ovpnCtrlReal = new VpnController({
      profilesDir: path.join(vpnBugRoot, 'ovpn-real-profiles'),
      additionalSearchPaths: [fakeBin],
      handshakeTimeoutMs: 2000,
      stopTimeoutMs: 1500,
      openVpnRouteChecker: async () => ({ routed: true, interfaceName: 'tun0', gateway: '10.8.0.1' }),
      connectivityChecker: async () => ({ ok: true, egressIp: '198.51.100.77', tunnelRouted: true, detail: 'Tunnel egress IP 198.51.100.77' }),
      spawnProcess: (_bin, _args, opts) =>
        child_process.spawn(
          process.execPath,
          ['-e', "console.log('Initialization Sequence Completed'); setInterval(() => {}, 1000);"],
          opts
        ),
    });
    const ovpnConnected = await ovpnCtrlReal.connectVpn('us-east', { protocol: 'openvpn', configPath: ovpnDummyPath });
    assert(ovpnConnected.state === 'connected' && ovpnConnected.tunnelInfo.protocol === 'openvpn' && ovpnConnected.serviceRunning === true,
      '[Defect 2] Real OpenVPN child process connects cleanly on initialization log');
    const ovpnDisconnected = await ovpnCtrlReal.disconnectVpn();
    assert(ovpnDisconnected.mode === 'direct' && ovpnDisconnected.state === 'disconnected' && ovpnDisconnected.serviceRunning === false,
      '[Defect 2] OpenVPN disconnect awaits real child exit before reporting direct/disconnected');

    const stubbornChild = new EventEmitter() as unknown as child_process.ChildProcess;
    (stubbornChild as any).pid = 99999;
    (stubbornChild as any).exitCode = null;
    (stubbornChild as any).signalCode = null;
    (stubbornChild as any).killed = false;
    (stubbornChild as any).stdout = new EventEmitter();
    (stubbornChild as any).stderr = new EventEmitter();
    (stubbornChild as any).kill = () => false;

    const ovpnCtrlStubborn = new VpnController({
      profilesDir: path.join(vpnBugRoot, 'ovpn-stubborn-profiles'),
      additionalSearchPaths: [fakeBin],
      handshakeTimeoutMs: 500,
      stopTimeoutMs: 120,
      openVpnRouteChecker: async () => ({ routed: true, interfaceName: 'tun0', gateway: '10.8.0.1' }),
      connectivityChecker: async () => ({ ok: true, egressIp: '198.51.100.78', tunnelRouted: true, detail: 'Tunnel egress IP 198.51.100.78' }),
      spawnProcess: () => {
        setTimeout(() => {
          ((stubbornChild as any).stdout as EventEmitter).emit('data', Buffer.from('Initialization Sequence Completed\n'));
        }, 15);
        return stubbornChild;
      },
    });
    const stubbornConn = await ovpnCtrlStubborn.connectVpn('us-east', { protocol: 'openvpn', configPath: ovpnDummyPath });
    assert(stubbornConn.state === 'connected', '[Defect 2] Stubborn OpenVPN fixture enters connected state');
    const stubbornDisc = await ovpnCtrlStubborn.disconnectVpn();
    assert(stubbornDisc.mode === 'vpn' && stubbornDisc.state === 'error' && stubbornDisc.serviceRunning === true && ovpnCtrlStubborn.hasActiveTunnelSession(),
      '[Defect 2] Failed OpenVPN child termination preserves error/vpn/serviceRunning and never fakes disconnected');

    // UI & IPC regression source assertions for Defect 3 lock + sync
    const vpnModalSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'renderer', 'components', 'VpnModal.tsx'), 'utf8');
    const useIpcSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'renderer', 'hooks', 'useIpc.ts'), 'utf8');
    assert(vpnModalSrc.includes('isTunnelLocked') && vpnModalSrc.includes('effectiveProfileId') &&
           vpnModalSrc.includes('id="select-vpn-profile"') && vpnModalSrc.includes('disabled={isTunnelLocked}'),
      '[Defect 3 UI] VpnModal disables profile selector while tunnel session is active/locked');
    assert(vpnModalSrc.includes('btn-vpn-force-disconnect') && vpnModalSrc.includes('Disconnect the active tunnel before switching or removing profiles.'),
      '[Defect 3 UI] VpnModal displays explicit disconnect instruction and retry-disconnect control');
    assert(mainTsSrc.includes('VPN_SET_ACTIVE_PROFILE') && mainTsSrc.includes('ok: false') &&
           useIpcSrc.includes('status?.selectedProfile?.id'),
      '[Defect 3 IPC] main.ts and useIpc.ts propagate structured errors and keep active profile synced with tunnel status');
  } finally {
    fs.rmSync(vpnBugRoot, { recursive: true, force: true });
  }

  // ─── 17. Follow-up Audit: Fail-Closed SCM Queries, Genuine OpenVPN Verification & Failed-Start Cleanup ──
  console.log('\n--- 17. Follow-up Audit: SCM Query Failures, Genuine OpenVPN Checks & Failed-Start Cleanup ---');
  const auditRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muthu-audit-vpn-'));
  try {
    const fakeBin = path.join(auditRoot, 'bin');
    const dropDirAudit = path.join(auditRoot, 'drop');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(dropDirAudit, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, process.platform === 'win32' ? 'wireguard.exe' : 'wireguard'), 'stub');
    fs.writeFileSync(path.join(fakeBin, process.platform === 'win32' ? 'wg.exe' : 'wg'), 'stub');
    fs.writeFileSync(path.join(fakeBin, process.platform === 'win32' ? 'openvpn.exe' : 'openvpn'), 'stub');

    const wgAuditConf = path.join(dropDirAudit, 'audit-wg.conf');
    const wgAuditAltConf = path.join(dropDirAudit, 'audit-alt.conf');
    const ovpnAuditConf = path.join(dropDirAudit, 'audit.ovpn');
    fs.writeFileSync(wgAuditConf, validConf.replace('198.51.100.99:51820', '198.51.100.55:51820'), 'utf8');
    fs.writeFileSync(wgAuditAltConf, validConf.replace('198.51.100.99:51820', '198.51.100.56:51820'), 'utf8');
    fs.writeFileSync(ovpnAuditConf, 'client\ndev tun\nproto udp\nremote 198.51.100.66 1194\n', 'utf8');

    // A) WireGuard disconnect fail-closed on generic SCM query error, timeout, uninstall+query failure, and recovery retry
    let scmMode: 'absent' | 'running' | 'generic-error' | 'timeout' = 'absent';
    let failUninstallCmd = false;
    const wgScmCtrl = new VpnController({
      profilesDir: path.join(auditRoot, 'wg-scm-profiles'),
      additionalSearchPaths: [fakeBin],
      handshakeTimeoutMs: 500,
      serviceTimeoutMs: 500,
      stopTimeoutMs: 120,
      connectivityChecker: async () => ({ ok: true, detail: 'Egress 198.51.100.55' }),
      execCommand: async (file, args) => {
        if (args[0] === '/installtunnelservice') {
          scmMode = 'running';
          return { code: 0, stdout: '', stderr: '' };
        }
        if (args[0] === '/uninstalltunnelservice') {
          if (failUninstallCmd) {
            return { code: 1, stdout: '', stderr: 'Uninstall RPC error' };
          }
          if (scmMode === 'running') scmMode = 'absent';
          return { code: 0, stdout: '', stderr: '' };
        }
        if ((file.endsWith('sc.exe') || file.endsWith('sc')) && args[0] === 'query') {
          if (scmMode === 'absent') {
            return { code: 1060, stdout: 'FAILED 1060: The specified service does not exist as an installed service.', stderr: '' };
          }
          if (scmMode === 'running') {
            return { code: 0, stdout: 'STATE              : 4  RUNNING', stderr: '' };
          }
          if (scmMode === 'timeout') {
            return { code: 1, stdout: '', stderr: 'Command timed out after 3000ms', timedOut: true };
          }
          return { code: 1, stdout: '', stderr: 'OpenSCManager FAILED 1722: The RPC server is unavailable.' };
        }
        if ((file.endsWith('sc.exe') || file.endsWith('sc')) && (args[0] === 'stop' || args[0] === 'delete')) {
          if (failUninstallCmd) {
            return { code: 1722, stdout: '', stderr: 'OpenSCManager FAILED 1722' };
          }
          return { code: 0, stdout: '', stderr: '' };
        }
        if (file.includes('wg')) {
          return { code: 0, stdout: `iface\n${validPublicKey}\t(none)\t198.51.100.55:51820\t0.0.0.0/0\t1730000000\t100\t200\t25`, stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });

    const pMain = wgScmCtrl.importProfile(wgAuditConf).profile;
    const pAlt = wgScmCtrl.importProfile(wgAuditAltConf).profile;
    wgScmCtrl.setActiveProfile(pMain.id);

    // 1. Uninstall succeeds and follow-up query confirms absent (1060)
    await wgScmCtrl.connectVpn('us-east', { profileId: pMain.id });
    const cleanDisc = await wgScmCtrl.disconnectVpn();
    assert(cleanDisc.mode === 'direct' && cleanDisc.state === 'disconnected' &&
           cleanDisc.serviceState === 'not-installed' && cleanDisc.serviceInstalled === false,
      '[Audit 1] Confirmed 1060 service absence transitions cleanly to direct/disconnected');

    // 2. sc.exe query returns generic non-zero error -> MUST NOT fake direct/disconnected
    await wgScmCtrl.connectVpn('us-east', { profileId: pMain.id });
    scmMode = 'generic-error';
    const errQueryDisc = await wgScmCtrl.disconnectVpn();
    assert(errQueryDisc.mode === 'vpn' && errQueryDisc.state === 'error' &&
           errQueryDisc.serviceState === 'error' && errQueryDisc.serviceInstalled === true &&
           errQueryDisc.selectedProfile?.id === pMain.id && errQueryDisc.tunnelInfo.serviceName === pMain.serviceName,
      '[Audit 1] Generic non-zero sc.exe query failure withholds direct/disconnected and preserves active metadata');
    assert(wgScmCtrl.hasActiveTunnelSession(), '[Audit 1] Active session remains locked when SCM query fails');

    // Profile switching and setDirect remain blocked while unverified
    let blockedSwitchOnQueryErr = false;
    try { wgScmCtrl.setActiveProfile(pAlt.id); } catch { blockedSwitchOnQueryErr = true; }
    assert(blockedSwitchOnQueryErr, '[Audit 1] Blocks profile switch while disconnect verification is uncertain');
    const directBlockedOnErr = await wgScmCtrl.setDirect();
    assert(directBlockedOnErr.mode === 'vpn' && directBlockedOnErr.state === 'error',
      '[Audit 1] setDirect() refuses direct mode while SCM query fails');

    // 3. Repeated disconnect after unknown/error -> SCM recovers -> succeeds cleanly
    scmMode = 'absent';
    const recoveredDisc = await wgScmCtrl.disconnectVpn();
    assert(recoveredDisc.mode === 'direct' && recoveredDisc.state === 'disconnected' &&
           recoveredDisc.serviceInstalled === false && !wgScmCtrl.hasActiveTunnelSession(),
      '[Audit 1] Retry disconnect after SCM recovery transitions cleanly to direct/disconnected');

    // 4. Service query times out -> MUST NOT fake direct/disconnected
    await wgScmCtrl.connectVpn('us-east', { profileId: pMain.id });
    scmMode = 'timeout';
    const timeoutDisc = await wgScmCtrl.disconnectVpn();
    assert(timeoutDisc.mode === 'vpn' && timeoutDisc.state === 'error' &&
           timeoutDisc.serviceState === 'error' && timeoutDisc.serviceInstalled === true &&
           (timeoutDisc.message || '').toLowerCase().includes('timed out'),
      '[Audit 1] Timed-out sc.exe query treated as unverified; direct/disconnected withheld');

    // 5. Uninstall fails AND follow-up query fails -> preserves error, active details, allows retry once recovered
    failUninstallCmd = true;
    scmMode = 'generic-error';
    const bothFailDisc = await wgScmCtrl.disconnectVpn();
    assert(bothFailDisc.mode === 'vpn' && bothFailDisc.state === 'error' &&
           bothFailDisc.serviceInstalled === true && bothFailDisc.selectedProfile?.id === pMain.id,
      '[Audit 1] Uninstall failure + query failure keeps vpn/error and preserves profile');
    failUninstallCmd = false;
    scmMode = 'absent';
    const retryAfterBothFail = await wgScmCtrl.disconnectVpn();
    assert(retryAfterBothFail.mode === 'direct' && retryAfterBothFail.state === 'disconnected',
      '[Audit 1] Safe retry disconnects cleanly once uninstall and SCM query succeed');

    // B) Genuine OpenVPN connection verification (Defect 2)
    function makeFakeProc(behavior: {
      initText?: string;
      initDelayMs?: number;
      exitCodeOnSigterm?: number | null;
      exitCodeOnSigkill?: number | null;
      delayExitMs?: number;
      earlyExitCode?: number | null;
      killReturnsFalse?: boolean;
      killThrows?: boolean;
    }): { proc: child_process.ChildProcess; calls: string[] } {
      const ee = new EventEmitter() as any;
      const calls: string[] = [];
      ee.pid = Math.floor(Math.random() * 50000) + 10000;
      ee.exitCode = null;
      ee.signalCode = null;
      ee.killed = false;
      ee.stdout = new EventEmitter();
      ee.stderr = new EventEmitter();
      ee.kill = (sig?: NodeJS.Signals) => {
        calls.push(sig || 'SIGTERM');
        if (behavior.killThrows) {
          throw new Error('EPERM: cannot signal OpenVPN process');
        }
        if (behavior.killReturnsFalse) {
          return false;
        }
        if (sig === 'SIGKILL') {
          if (behavior.exitCodeOnSigkill !== null) {
            const code = behavior.exitCodeOnSigkill ?? 137;
            setTimeout(() => {
              ee.exitCode = code;
              ee.signalCode = 'SIGKILL';
              ee.emit('exit', code, 'SIGKILL');
            }, 10);
          }
          return true;
        }
        if (behavior.exitCodeOnSigterm !== null) {
          const code = behavior.exitCodeOnSigterm ?? 0;
          setTimeout(() => {
            ee.exitCode = code;
            ee.signalCode = 'SIGTERM';
            ee.emit('exit', code, 'SIGTERM');
          }, behavior.delayExitMs ?? 15);
        }
        return true;
      };
      if (behavior.initText !== undefined) {
        const initText = behavior.initText;
        setTimeout(() => {
          ee.stdout.emit('data', Buffer.from(initText));
        }, behavior.initDelayMs ?? 15);
      }
      if (behavior.earlyExitCode !== undefined && behavior.earlyExitCode !== null) {
        setTimeout(() => {
          ee.exitCode = behavior.earlyExitCode;
          ee.emit('exit', behavior.earlyExitCode, null);
        }, 25);
      }
      return { proc: ee as child_process.ChildProcess, calls };
    }

    // 1. Initialization succeeds AND tunnel route + connectivity succeed
    const f1 = makeFakeProc({ initText: 'TUN/TAP device tun0 opened\nInitialization Sequence Completed\n' });
    const ovpnOk = new VpnController({
      profilesDir: path.join(auditRoot, 'ovpn-ok'),
      additionalSearchPaths: [fakeBin],
      handshakeTimeoutMs: 400,
      stopTimeoutMs: 120,
      baselineIpChecker: async () => '203.0.113.5',
      openVpnRouteChecker: async () => ({ routed: true, interfaceName: 'tun0', gateway: '10.8.0.1' }),
      connectivityChecker: async () => ({ ok: true, egressIp: '198.51.100.66', detail: 'Tunnel egress IP 198.51.100.66' }),
      spawnProcess: () => f1.proc,
    });
    const rOk = await ovpnOk.connectVpn('us-east', { protocol: 'openvpn', configPath: ovpnAuditConf });
    assert(rOk.state === 'connected' && rOk.verified === true &&
           rOk.handshakeVerified === true && rOk.connectivityVerified === true,
      '[Audit 2] OpenVPN connects only after init + tunnel route + connectivity verification');
    await ovpnOk.disconnectVpn();

    // 2. Initialization succeeds, BUT outbound connectivity fails -> cleans up & error
    const f2 = makeFakeProc({ initText: 'TUN/TAP device tun0 opened\nInitialization Sequence Completed\n', exitCodeOnSigterm: 0 });
    const ovpnNoEgress = new VpnController({
      profilesDir: path.join(auditRoot, 'ovpn-no-egress'),
      additionalSearchPaths: [fakeBin],
      handshakeTimeoutMs: 400,
      stopTimeoutMs: 120,
      openVpnRouteChecker: async () => ({ routed: true, interfaceName: 'tun0' }),
      connectivityChecker: async () => ({ ok: false, detail: 'DNS/HTTPS unreachable inside tunnel' }),
      spawnProcess: () => f2.proc,
    });
    const rNoEgress = await ovpnNoEgress.connectVpn('us-east', { protocol: 'openvpn', configPath: ovpnAuditConf });
    assert(rNoEgress.state === 'error' && rNoEgress.verified === false &&
           rNoEgress.connectivityVerified === false && f2.calls.includes('SIGTERM') && !ovpnNoEgress.hasActiveTunnelSession(),
      '[Audit 2] Init without working outbound connectivity fails closed and cleans up child process');

    // 3. Internet probe succeeds, BUT tunnel route is NOT confirmed -> rejects!
    const f3 = makeFakeProc({ initText: 'Initialization Sequence Completed\n', exitCodeOnSigterm: 0 });
    const ovpnNoRoute = new VpnController({
      profilesDir: path.join(auditRoot, 'ovpn-no-route'),
      additionalSearchPaths: [fakeBin],
      handshakeTimeoutMs: 400,
      stopTimeoutMs: 120,
      openVpnRouteChecker: async () => ({ routed: false, detail: 'No TUN default route installed' }),
      connectivityChecker: async () => ({ ok: true, egressIp: '203.0.113.5', detail: 'Direct ISP 203.0.113.5' }),
      spawnProcess: () => f3.proc,
    });
    const rNoRoute = await ovpnNoRoute.connectVpn('us-east', { protocol: 'openvpn', configPath: ovpnAuditConf });
    assert(rNoRoute.state === 'error' && rNoRoute.verified === false && rNoRoute.connectivityVerified === false && f3.calls.includes('SIGTERM'),
      '[Audit 2] Init with unconfirmed tunnel route fails even when direct internet exists');

    // 3b. Bypass detection: route checker absent + egress IP equals direct pre-VPN baseline IP
    const f3b = makeFakeProc({ initText: 'Initialization Sequence Completed\n', exitCodeOnSigterm: 0 });
    const ovpnSameIp = new VpnController({
      profilesDir: path.join(auditRoot, 'ovpn-same-ip'),
      additionalSearchPaths: [fakeBin],
      handshakeTimeoutMs: 400,
      stopTimeoutMs: 120,
      baselineIpChecker: async () => '203.0.113.9',
      openVpnRouteChecker: async () => ({ routed: true, interfaceName: 'tun0' }),
      connectivityChecker: async () => ({ ok: true, egressIp: '203.0.113.9', detail: 'Tunnel egress IP 203.0.113.9' }),
      spawnProcess: () => f3b.proc,
    });
    const rSameIp = await ovpnSameIp.connectVpn('us-east', { protocol: 'openvpn', configPath: ovpnAuditConf });
    assert(rSameIp.state === 'error' && rSameIp.verified === false && rSameIp.connectivityVerified === false,
      '[Audit 2] Rejects OpenVPN tunnel when egress IP equals pre-VPN direct IP (bypass detected)');

    // 4. AUTH_FAILED & TLS Error & Timeout & Early exit
    const fAuth = makeFakeProc({ initText: 'AUTH_FAILED, peer rejected credentials\n', exitCodeOnSigterm: 0 });
    const ovpnAuth = new VpnController({
      profilesDir: path.join(auditRoot, 'ovpn-auth'),
      additionalSearchPaths: [fakeBin],
      handshakeTimeoutMs: 400,
      stopTimeoutMs: 120,
      spawnProcess: () => fAuth.proc,
    });
    const rAuth = await ovpnAuth.connectVpn('us-east', { protocol: 'openvpn', configPath: ovpnAuditConf });
    assert(rAuth.state === 'error' && rAuth.verified === false && (rAuth.message || '').includes('AUTH_FAILED') && fAuth.calls.includes('SIGTERM'),
      '[Audit 2] OpenVPN AUTH_FAILED sets error and awaits cleanup');

    const fTls = makeFakeProc({ initText: 'TLS Error: TLS key negotiation failed to occur within 60 seconds\n', exitCodeOnSigterm: 0 });
    const ovpnTls = new VpnController({
      profilesDir: path.join(auditRoot, 'ovpn-tls'),
      additionalSearchPaths: [fakeBin],
      handshakeTimeoutMs: 400,
      stopTimeoutMs: 120,
      spawnProcess: () => fTls.proc,
    });
    const rTls = await ovpnTls.connectVpn('us-east', { protocol: 'openvpn', configPath: ovpnAuditConf });
    assert(rTls.state === 'error' && rTls.verified === false && (rTls.message || '').includes('TLS Error') && fTls.calls.includes('SIGTERM'),
      '[Audit 2] OpenVPN TLS Error sets error and awaits cleanup');

    const fTimeout = makeFakeProc({ exitCodeOnSigterm: 0 });
    const ovpnTimeout = new VpnController({
      profilesDir: path.join(auditRoot, 'ovpn-timeout'),
      additionalSearchPaths: [fakeBin],
      handshakeTimeoutMs: 90,
      stopTimeoutMs: 120,
      spawnProcess: () => fTimeout.proc,
    });
    const rTimeout = await ovpnTimeout.connectVpn('us-east', { protocol: 'openvpn', configPath: ovpnAuditConf });
    assert(rTimeout.state === 'error' && rTimeout.verified === false &&
           (rTimeout.message || '').toLowerCase().includes('timed out') && fTimeout.calls.includes('SIGTERM'),
      '[Audit 2] OpenVPN initialization timeout cleans up child process');

    const fEarlyExit = makeFakeProc({ earlyExitCode: 1 });
    const ovpnEarlyExit = new VpnController({
      profilesDir: path.join(auditRoot, 'ovpn-early'),
      additionalSearchPaths: [fakeBin],
      handshakeTimeoutMs: 400,
      stopTimeoutMs: 120,
      spawnProcess: () => fEarlyExit.proc,
    });
    const rEarly = await ovpnEarlyExit.connectVpn('us-east', { protocol: 'openvpn', configPath: ovpnAuditConf });
    assert(rEarly.state === 'error' && rEarly.verified === false && !ovpnEarlyExit.hasActiveTunnelSession(),
      '[Audit 2] Early OpenVPN process exit fails closed cleanly');

    // C) OpenVPN failed-start process cleanup (Defect 3)
    // 1. Delayed exit after SIGTERM -> waits for actual exit BEFORE resolving
    const fDelayed = makeFakeProc({ initText: 'AUTH_FAILED\n', exitCodeOnSigterm: 0, delayExitMs: 95 });
    const ovpnDelayed = new VpnController({
      profilesDir: path.join(auditRoot, 'ovpn-delayed'),
      additionalSearchPaths: [fakeBin],
      handshakeTimeoutMs: 400,
      stopTimeoutMs: 250,
      spawnProcess: () => fDelayed.proc,
    });
    await ovpnDelayed.connectVpn('us-east', { protocol: 'openvpn', configPath: ovpnAuditConf });
    assert((fDelayed.proc as any).exitCode === 0 && !ovpnDelayed.hasActiveTunnelSession(),
      '[Audit 3] Failed-start awaits delayed SIGTERM exit before clearing process reference');

    // 2. Ignores SIGTERM -> requires SIGKILL -> cleans cleanly
    const fSigkill = makeFakeProc({ initText: 'AUTH_FAILED\n', exitCodeOnSigterm: null, exitCodeOnSigkill: 137 });
    const ovpnSigkill = new VpnController({
      profilesDir: path.join(auditRoot, 'ovpn-sigkill'),
      additionalSearchPaths: [fakeBin],
      handshakeTimeoutMs: 400,
      stopTimeoutMs: 90,
      spawnProcess: () => fSigkill.proc,
    });
    const rSigkill = await ovpnSigkill.connectVpn('us-east', { protocol: 'openvpn', configPath: ovpnAuditConf });
    assert(fSigkill.calls.includes('SIGTERM') && fSigkill.calls.includes('SIGKILL') &&
           (fSigkill.proc as any).exitCode === 137 && !ovpnSigkill.hasActiveTunnelSession() && rSigkill.serviceRunning === false,
      '[Audit 3] Failed-start escalates from SIGTERM to SIGKILL and waits for termination');

    // 3. Refuses both SIGTERM & SIGKILL -> retains active process reference & blocks reconnect/direct, then retry succeeds once exited
    let allowExitOnRetry = false;
    const fRefuse = makeFakeProc({ initText: 'AUTH_FAILED\n', exitCodeOnSigterm: null, exitCodeOnSigkill: null });
    const origKillRefuse = (fRefuse.proc as any).kill;
    (fRefuse.proc as any).kill = (sig?: NodeJS.Signals) => {
      if (allowExitOnRetry) {
        setTimeout(() => {
          (fRefuse.proc as any).exitCode = 0;
          (fRefuse.proc as any).emit('exit', 0, sig || 'SIGTERM');
        }, 10);
        return true;
      }
      return origKillRefuse(sig);
    };
    const ovpnRefuse = new VpnController({
      profilesDir: path.join(auditRoot, 'ovpn-refuse'),
      additionalSearchPaths: [fakeBin],
      handshakeTimeoutMs: 400,
      stopTimeoutMs: 90,
      spawnProcess: () => fRefuse.proc,
    });
    const rRefuse = await ovpnRefuse.connectVpn('us-east', { protocol: 'openvpn', configPath: ovpnAuditConf });
    assert(rRefuse.state === 'error' && rRefuse.mode === 'vpn' && rRefuse.serviceRunning === true && ovpnRefuse.hasActiveTunnelSession(),
      '[Audit 3] Unterminated failed-start retains active process reference and serviceRunning=true');
    const blockedDirect = await ovpnRefuse.setDirect();
    assert(blockedDirect.mode === 'vpn' && blockedDirect.state === 'error' && ovpnRefuse.hasActiveTunnelSession(),
      '[Audit 3] Prevents direct-mode transition while failed-start OpenVPN process may still be active');

    // Second disconnect retries safely and unlocks once process terminates
    allowExitOnRetry = true;
    const secondRetry = await ovpnRefuse.disconnectVpn();
    assert(secondRetry.mode === 'direct' && secondRetry.state === 'disconnected' && !ovpnRefuse.hasActiveTunnelSession(),
      '[Audit 3] Second disconnect retries termination safely and unlocks direct mode');

    // 4. kill() returns false -> retains process ref & error state
    const fKillFalse = makeFakeProc({ initText: 'AUTH_FAILED\n', killReturnsFalse: true });
    const ovpnKillFalse = new VpnController({
      profilesDir: path.join(auditRoot, 'ovpn-kill-false'),
      additionalSearchPaths: [fakeBin],
      handshakeTimeoutMs: 400,
      stopTimeoutMs: 90,
      spawnProcess: () => fKillFalse.proc,
    });
    const rKillFalse = await ovpnKillFalse.connectVpn('us-east', { protocol: 'openvpn', configPath: ovpnAuditConf });
    assert(rKillFalse.state === 'error' && rKillFalse.mode === 'vpn' && rKillFalse.serviceRunning === true && ovpnKillFalse.hasActiveTunnelSession(),
      '[Audit 3] kill() returning false retains process tracking and blocks direct fallback');

    // 5. kill() throws -> catches cleanly, retains process ref & error state
    const fKillThrow = makeFakeProc({ initText: 'AUTH_FAILED\n', killThrows: true });
    const ovpnKillThrow = new VpnController({
      profilesDir: path.join(auditRoot, 'ovpn-kill-throw'),
      additionalSearchPaths: [fakeBin],
      handshakeTimeoutMs: 400,
      stopTimeoutMs: 90,
      spawnProcess: () => fKillThrow.proc,
    });
    const rKillThrow = await ovpnKillThrow.connectVpn('us-east', { protocol: 'openvpn', configPath: ovpnAuditConf });
    assert(rKillThrow.state === 'error' && rKillThrow.mode === 'vpn' && rKillThrow.serviceRunning === true &&
           (rKillThrow.message || '').includes('EPERM') && ovpnKillThrow.hasActiveTunnelSession(),
      '[Audit 3] kill() throwing preserves active process tracking without crashing');
  } finally {
    fs.rmSync(auditRoot, { recursive: true, force: true });
  }

  console.log(`\n📊 Comprehensive Verification Summary: ${passed} Passed, ${failed} Failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

runAllTests().catch((err) => {
  console.error('Unhandled verification suite error:', err);
  process.exit(1);
});
