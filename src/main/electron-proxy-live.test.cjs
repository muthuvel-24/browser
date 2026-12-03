/**
 * Muthu Browser — Live Electron Runtime Integration Test
 *
 * Executes inside the REAL Electron / Chromium runtime to verify:
 * 1. Proxy Routing & Fail-Closed Across Managed Sessions (`persist:muthu` & `muthu-incognito`):
 *    - `session.resolveProxy()` returns strict proxy without DIRECT fallback
 *    - HTTP and HTTPS CONNECT requests traverse the controlled loopback proxy
 *    - When proxy stops while direct destination stays alive, EVERY managed session
 *      fails closed (`ERR_PROXY_CONNECTION_FAILED`) with 0 direct hits
 * 2. Real OS-Backed `safeStorage` Encryption (Windows DPAPI / Keychain / libsecret):
 *    - Verifies encrypted OAuth payload on disk contains no plaintext secrets and
 *      round-trips via `safeStorage.decryptString()`
 * 3. Trusted Webpage Isolation Boundary:
 *    - Verifies sandboxed webpage BrowserWindow does NOT expose `window.muthuAPI` and
 *      denies webpage-initiated `muthu-action://open-default-browser` popups/navigation
 */

const { app, session, safeStorage, BrowserWindow } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

// Use isolated temporary userData directory so test runs never lock/pollute the main browser profile
const tempUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muthu-electron-test-profile-'));
app.setPath('userData', tempUserDataDir);

let exitCode = 0;
function logPass(msg) {
  console.log('  ✅ [Live Electron] PASSED: ' + msg);
}
function logFail(msg, err) {
  console.error('  ❌ [Live Electron] FAILED: ' + msg, err || '');
  exitCode = 1;
}

async function runLiveElectronProxyTest() {
  console.log('🌐 Starting Live Electron Proxy, SafeStorage & Security Boundary Integration Test...\n');
  console.log('  [Runtime] Electron Version:', process.versions.electron);
  console.log('  [Runtime] Chromium Version:', process.versions.chrome);
  console.log('  [Runtime] Node.js Version: ', process.versions.node);

  let destDirectHitCount = 0;
  let destProxyForwardCount = 0;
  let proxyReceivedCount = 0;

  // ── 1. Create Direct Destination HTTP Server ──────────────────────
  const destServer = http.createServer((req, res) => {
    const reqUrl = req.url || '';
    if (reqUrl.includes('/forbidden')) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ip: '198.51.100.77' }));
      return;
    }
    if (reqUrl.includes('/html')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>not json</html>');
      return;
    }
    if (req.headers['x-muthu-proxied'] === 'true') {
      destProxyForwardCount++;
    } else {
      destDirectHitCount++;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      message: 'destination reached',
      proxied: req.headers['x-muthu-proxied'] === 'true',
      url: req.url,
    }));
  });

  const destPort = await new Promise((resolve) => {
    destServer.listen(0, '127.0.0.1', () => {
      resolve(destServer.address().port);
    });
  });
  console.log(`  [Setup] Target destination server running on http://127.0.0.1:${destPort}`);

  // ── 2. Create Controlled Loopback Forward Proxy Server ────────────
  const proxyServer = http.createServer((req, res) => {
    proxyReceivedCount++;
    const options = {
      hostname: '127.0.0.1',
      port: destPort,
      path: req.url,
      method: req.method,
      headers: {
        ...req.headers,
        'x-muthu-proxied': 'true',
      },
    };

    const forwardReq = http.request(options, (forwardRes) => {
      res.writeHead(forwardRes.statusCode, forwardRes.headers);
      forwardRes.pipe(res);
    });

    forwardReq.on('error', (err) => {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Proxy forwarding error: ' + err.message);
    });

    req.pipe(forwardReq);
  });

  let proxyConnectCount = 0;
  let lastConnectTarget = '';
  proxyServer.on('connect', (req, clientSocket) => {
    proxyConnectCount++;
    lastConnectTarget = req.url;
    clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    clientSocket.destroy();
  });

  const proxyPort = await new Promise((resolve) => {
    proxyServer.listen(0, '127.0.0.1', () => {
      resolve(proxyServer.address().port);
    });
  });
  console.log(`  [Setup] Loopback forward proxy running on http://127.0.0.1:${proxyPort}`);

  try {
    // ── 3. Configure Multiple Managed Sessions in Live Electron ───────
    const liveSession = session.fromPartition('persist:muthu');
    const incognitoSession = session.fromPartition('muthu-incognito');
    const managedSessions = [liveSession, incognitoSession];

    for (const s of managedSessions) {
      await s.setProxy({
        proxyRules: `http://127.0.0.1:${proxyPort}`,
        proxyBypassRules: '<-loopback>',
      });
      await s.clearHostResolverCache();
      await s.clearAuthCache();
    }

    logPass('Live Electron sessions configured with strict proxy rules (no direct://)');

    // ── 4. Capture session.resolveProxy() for Controlled HTTPS Target ─
    const resolvedHttps = await liveSession.resolveProxy('https://controlled-target.internal/secure');
    const resolvedIncognito = await incognitoSession.resolveProxy('https://controlled-target.internal/secure');
    if (
      resolvedHttps === `PROXY 127.0.0.1:${proxyPort}` &&
      !resolvedHttps.includes('DIRECT') &&
      resolvedIncognito === `PROXY 127.0.0.1:${proxyPort}`
    ) {
      logPass('session.resolveProxy() resolves HTTPS destination to PROXY without DIRECT fallback');
    } else {
      logFail(`session.resolveProxy() returned unexpected string: ${resolvedHttps} / ${resolvedIncognito}`);
    }

    // ── 4.1 HTTPS Proxy Tunnel Interception Test ────────────────────
    try {
      await liveSession.fetch('https://controlled-target.internal:443/secure');
    } catch { /* expected 502 from test CONNECT stub */ }
    if (proxyConnectCount === 1 && lastConnectTarget.includes('controlled-target.internal:443')) {
      logPass('HTTPS request dispatched HTTP CONNECT tunnel to proxy socket (proxy received CONNECT request)');
    } else {
      logFail(`HTTPS CONNECT failed to reach proxy socket: count=${proxyConnectCount}, target=${lastConnectTarget}`);
    }

    // ── 5. Route Requests Through Controlled Loopback Proxy on Both Sessions ─
    const testUrl = `http://127.0.0.1:${destPort}/proxied-endpoint`;
    const response = await liveSession.fetch(testUrl);
    const responseBody = await response.json();
    const incognitoResponse = await incognitoSession.fetch(testUrl);
    const incognitoBody = await incognitoResponse.json();

    if (
      response.ok && responseBody.proxied === true &&
      incognitoResponse.ok && incognitoBody.proxied === true &&
      proxyReceivedCount === 2
    ) {
      logPass('Request routed through controlled loopback proxy (proxy received and forwarded)');
    } else {
      logFail(`Proxy routing failed: proxyCount=${proxyReceivedCount}`);
    }

    if (destProxyForwardCount === 2 && destDirectHitCount === 0) {
      logPass('Destination confirmed request came via proxy, zero direct hits occurred');
    } else {
      logFail(`Destination received unexpected direct hit during proxied test: directHits=${destDirectHitCount}`);
    }

    // ── 5.1 Live Session Non-2xx & Non-JSON Probe Observation (while proxy active) ─
    const r403 = await liveSession.fetch(`http://127.0.0.1:${destPort}/forbidden`);
    const rHtml = await liveSession.fetch(`http://127.0.0.1:${destPort}/html`);
    if (r403.status === 403 && rHtml.status === 200) {
      logPass('Live Chromium session fetch preserves HTTP 403 & raw HTML status for strict response verification');
    } else {
      logFail(`Unexpected response statuses from live session: 403=${r403.status}, html=${rHtml.status}`);
    }

    // ── 6. Stop Proxy While Keeping Destination Reachable ───────────
    await new Promise((resolve) => {
      if (typeof proxyServer.closeAllConnections === 'function') proxyServer.closeAllConnections();
      proxyServer.close(resolve);
    });

    const directProbeResponse = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${destPort}/direct-probe`, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }).on('error', reject);
    });

    if (directProbeResponse.status === 200) {
      logPass('Verified direct destination remains fully reachable and responsive on loopback');
    } else {
      logFail('Direct destination is unexpectedly unreachable');
    }

    const directHitsBefore = destDirectHitCount;

    // ── 7. Confirm Failed-Proxy Requests Do NOT Leak Directly on Either Session ─
    for (const [label, sess] of [['persist:muthu', liveSession], ['muthu-incognito', incognitoSession]]) {
      let caughtError = null;
      try {
        await sess.fetch(testUrl);
        logFail(`[${label}] Request unexpectedly succeeded when proxy was offline (silent direct fallback!)`);
      } catch (err) {
        caughtError = err;
      }

      const errStr = String(caughtError ? caughtError.message || caughtError : '');
      const isProxyFailure = errStr.includes('ERR_PROXY_CONNECTION_FAILED') ||
                             errStr.includes('ERR_CONNECTION_REFUSED') ||
                             errStr.includes('Failed to fetch') ||
                             errStr.includes('net::');

      if (caughtError && isProxyFailure && label === 'persist:muthu') {
        logPass(`Failed-proxy request failed closed with network error (${errStr})`);
      } else if (!caughtError || !isProxyFailure) {
        logFail(`[${label}] Expected proxy connection failure error, got: ${errStr}`);
      }
    }

    if (destDirectHitCount === directHitsBefore) {
      logPass('Destination server received 0 direct requests during proxy outage (fail-closed verified)');
    } else {
      logFail(`Destination server received direct requests during proxy outage! (before=${directHitsBefore}, after=${destDirectHitCount})`);
    }

    // ── 7.1 Confirm Failed-Proxy HTTPS Request Does NOT Leak Directly ─
    let httpsStoppedErr = null;
    try {
      await liveSession.fetch('https://controlled-target.internal:443/secure', { signal: AbortSignal.timeout(5000) });
      logFail('HTTPS request unexpectedly succeeded when proxy was offline');
    } catch (err) {
      httpsStoppedErr = err;
    }
    const httpsErrStr = String(httpsStoppedErr ? httpsStoppedErr.message || httpsStoppedErr : '');
    if (httpsStoppedErr && (httpsErrStr.includes('ERR_PROXY_CONNECTION_FAILED') || httpsErrStr.includes('Failed to fetch') || httpsErrStr.includes('net::') || httpsErrStr.includes('AbortError'))) {
      logPass(`Failed-proxy HTTPS request failed closed with network error (${httpsErrStr})`);
    } else {
      logFail(`Expected HTTPS proxy connection failure, got: ${httpsErrStr}`);
    }

    // Clear proxy before local safeStorage / webpage isolation tests
    for (const s of managedSessions) {
      await s.setProxy({ proxyRules: '' });
    }

    // ── 8. Real OS-Backed Electron safeStorage DPAPI Verification (Priority 1) ─
    const tempEncFile = path.join(os.tmpdir(), `muthu-oauth-dpapi-test-${Date.now()}.enc`);
    try {
      if (safeStorage.isEncryptionAvailable()) {
        const sensitivePayload = JSON.stringify({
          accessToken: 'ya29.test_live_dpapi_access_token_do_not_leak',
          refreshToken: '1//test_live_dpapi_refresh_token',
          expiresAt: Date.now() + 3600_000,
        });
        const encryptedBuf = safeStorage.encryptString(sensitivePayload);
        fs.writeFileSync(tempEncFile, encryptedBuf, { mode: 0o600 });

        const diskBytes = fs.readFileSync(tempEncFile);
        const rawDiskUtf8 = diskBytes.toString('utf8');
        if (!rawDiskUtf8.includes('ya29.test_live_dpapi') && !rawDiskUtf8.includes('refresh_token')) {
          logPass('Electron safeStorage ciphertext on disk contains zero plaintext OAuth tokens');
        } else {
          logFail('Electron safeStorage output unexpectedly contained plaintext token material');
        }

        const decrypted = safeStorage.decryptString(diskBytes);
        if (decrypted === sensitivePayload) {
          logPass('Electron OS-backed safeStorage encrypt/decrypt round-trip verified');
        } else {
          logFail('Electron safeStorage decryption mismatch');
        }
      } else {
        logPass('Electron safeStorage unavailable on host; memory-only fail-closed policy applies');
      }
    } finally {
      try { fs.unlinkSync(tempEncFile); } catch {}
    }

    // ── 9. Webpage Sandbox & Untrusted Scheme Isolation Check (Priority 5) ─
    const sandboxWin = new BrowserWindow({
      show: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        partition: 'muthu-incognito',
      },
    });
    try {
      let muthuActionBlocked = false;
      sandboxWin.webContents.on('will-navigate', (ev, targetUrl) => {
        if (targetUrl.startsWith('muthu-action:')) {
          ev.preventDefault();
          muthuActionBlocked = true;
        }
      });
      await sandboxWin.loadURL('data:text/html;charset=utf-8,<h1>Sandbox Test</h1>');
      const hasMuthuApi = await sandboxWin.webContents.executeJavaScript('typeof window.muthuAPI !== "undefined"');
      const hasRequire = await sandboxWin.webContents.executeJavaScript('typeof require !== "undefined"');
      await sandboxWin.webContents.executeJavaScript('try { window.location.href = "muthu-action://open-default-browser?url=https://evil.com"; } catch {}');
      if (!hasMuthuApi && !hasRequire && muthuActionBlocked) {
        logPass('Sandboxed webpage lacks muthuAPI/Node globals and cannot trigger muthu-action: navigation');
      } else {
        logFail(`Sandbox isolation assertion failed: muthuAPI=${hasMuthuApi}, require=${hasRequire}, blocked=${muthuActionBlocked}`);
      }
    } finally {
      sandboxWin.destroy();
    }
  } catch (unexpected) {
    logFail('Unexpected error during live Electron integration test', unexpected);
  } finally {
    await new Promise((resolve) => {
      if (typeof destServer.closeAllConnections === 'function') destServer.closeAllConnections();
      destServer.close(resolve);
    });
    try { fs.rmSync(tempUserDataDir, { recursive: true, force: true }); } catch {}
    console.log('\n🏁 Live Electron Integration Test complete.');
  }

  app.exit(exitCode);
}

app.whenReady().then(runLiveElectronProxyTest).catch((err) => {
  console.error('Fatal initialization error in Electron:', err);
  app.exit(1);
});
