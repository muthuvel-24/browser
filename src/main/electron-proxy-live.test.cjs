/**
 * Muthu Browser — Live Electron Proxy & Fail-Closed Integration Test
 *
 * This test executes inside the REAL Electron runtime (Chromium network stack)
 * and verifies:
 * 1. Launches actual Electron runtime.
 * 2. Configures the intended managed session with strict proxy rules (no direct://).
 * 3. Captures session.resolveProxy() for a controlled HTTPS destination.
 * 4. Routes an HTTP request through a controlled loopback proxy and verifies that
 *    the proxy receives and forwards it.
 * 5. Stops the proxy while keeping the direct destination reachable.
 * 6. Confirms the failed-proxy request DOES NOT reach the destination directly.
 * 7. Captures the resulting application error and fail-closed state.
 */

const { app, session, net } = require('electron');
const http = require('http');

let exitCode = 0;
function logPass(msg) {
  console.log('  ✅ [Live Electron] PASSED: ' + msg);
}
function logFail(msg, err) {
  console.error('  ❌ [Live Electron] FAILED: ' + msg, err || '');
  exitCode = 1;
}

async function runLiveElectronProxyTest() {
  console.log('🌐 Starting Live Electron Proxy & Fail-Closed Integration Test...\n');
  console.log('  [Runtime] Electron Version:', process.versions.electron);
  console.log('  [Runtime] Chromium Version:', process.versions.chrome);
  console.log('  [Runtime] Node.js Version: ', process.versions.node);

  let destDirectHitCount = 0;
  let destProxyForwardCount = 0;
  let proxyReceivedCount = 0;

  // ── 1. Create Direct Destination HTTP Server ──────────────────────
  const destServer = http.createServer((req, res) => {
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
    // Forward to destination server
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
    // Respond with 502 to test tunnel socket dispatch without requiring external TLS CA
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
    // ── 3. Configure Intended Managed Session in Live Electron ───────
    const testPartition = 'persist:proxy-live-test-' + Date.now();
    const liveSession = session.fromPartition(testPartition);

    // Apply strict proxy rules: NO direct:// fallback. Bypass rules: <-loopback> ensures loopback is proxied.
    await liveSession.setProxy({
      proxyRules: `http://127.0.0.1:${proxyPort}`,
      proxyBypassRules: '<-loopback>',
    });
    await liveSession.clearHostResolverCache();
    await liveSession.clearAuthCache();

    logPass('Live Electron session configured with strict proxy rules (no direct://)');

    // ── 4. Capture session.resolveProxy() for Controlled HTTPS Target ─
    const resolvedHttps = await liveSession.resolveProxy('https://controlled-target.internal/secure');
    const resolvedDest = await liveSession.resolveProxy(`http://127.0.0.1:${destPort}/proxied-endpoint`);
    console.log(`  [ResolveProxy] HTTPS destination resolved to: "${resolvedHttps}"`);
    console.log(`  [ResolveProxy] Localhost destination resolved to: "${resolvedDest}"`);
    if (resolvedHttps === `PROXY 127.0.0.1:${proxyPort}` && !resolvedHttps.includes('DIRECT')) {
      logPass('session.resolveProxy() resolves HTTPS destination to PROXY without DIRECT fallback');
    } else {
      logFail(`session.resolveProxy() returned unexpected string: ${resolvedHttps}`);
    }

    // ── 4.1 HTTPS Proxy Tunnel Interception Test ────────────────────
    console.log('  [HTTPS Tunnel Test] Dispatching liveSession.fetch for HTTPS target...');
    let httpsCaughtErr = null;
    try {
      await liveSession.fetch('https://controlled-target.internal:443/secure');
    } catch (err) {
      httpsCaughtErr = err;
    }
    if (proxyConnectCount === 1 && lastConnectTarget.includes('controlled-target.internal:443')) {
      logPass('HTTPS request dispatched HTTP CONNECT tunnel to proxy socket (proxy received CONNECT request)');
    } else {
      logFail(`HTTPS CONNECT failed to reach proxy socket: count=${proxyConnectCount}, target=${lastConnectTarget}`);
    }

    // ── 5. Route Request Through Controlled Loopback Proxy ───────────
    const testUrl = `http://127.0.0.1:${destPort}/proxied-endpoint`;
    console.log(`  [Egress Test] Dispatching liveSession.fetch to ${testUrl}...`);

    const response = await liveSession.fetch(testUrl);

    const responseBody = await response.json();
    console.log('  [Egress Test] Response received:', responseBody);

    if (response.ok && responseBody.proxied === true && proxyReceivedCount === 1) {
      logPass('Request routed through controlled loopback proxy (proxy received and forwarded)');
    } else {
      logFail(`Proxy routing failed: ok=${response.ok}, proxied=${responseBody.proxied}, proxyCount=${proxyReceivedCount}`);
    }

    if (destProxyForwardCount === 1 && destDirectHitCount === 0) {
      logPass('Destination confirmed request came via proxy, zero direct hits occurred');
    } else {
      logFail(`Destination received unexpected direct hit during proxied test: directHits=${destDirectHitCount}`);
    }

    // ── 6. Stop Proxy While Keeping Destination Reachable ───────────
    console.log('  [Fail-Closed Test] Shutting down loopback proxy server...');
    await new Promise((resolve) => proxyServer.close(resolve));
    console.log('  [Fail-Closed Test] Loopback proxy server stopped.');

    // Prove direct destination is STILL reachable directly on loopback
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

    const directHitsBefore = destDirectHitCount; // was 1 from directProbe

    // ── 7. Confirm Failed-Proxy Request Does NOT Reach Destination ───
    console.log('  [Fail-Closed Test] Dispatching liveSession.fetch with stopped proxy...');
    let caughtError = null;
    try {
      await liveSession.fetch(testUrl);
      logFail('Request unexpectedly succeeded when proxy was offline (silent direct fallback detected!)');
    } catch (err) {
      caughtError = err;
      console.log('  [Fail-Closed Test] Captured expected application/network error:', err.message);
    }

    // Verify error indicates proxy connection failure
    const errStr = String(caughtError ? caughtError.message || caughtError : '');
    const isProxyFailure = errStr.includes('ERR_PROXY_CONNECTION_FAILED') ||
                           errStr.includes('ERR_CONNECTION_REFUSED') ||
                           errStr.includes('Failed to fetch') ||
                           errStr.includes('net::');

    if (caughtError && isProxyFailure) {
      logPass(`Failed-proxy request failed closed with network error (${errStr})`);
    } else {
      logFail(`Expected proxy connection failure error, got: ${errStr}`);
    }

    // Verify destination received NO new direct hits from Electron
    if (destDirectHitCount === directHitsBefore) {
      logPass('Destination server received 0 direct requests during proxy outage (fail-closed verified)');
    } else {
      logFail(`Destination server received direct requests during proxy outage! (before=${directHitsBefore}, after=${destDirectHitCount})`);
    }

    // ── 7.1 Confirm Failed-Proxy HTTPS Request Does NOT Leak Directly ─
    console.log('  [Fail-Closed Test] Dispatching liveSession.fetch for HTTPS target with stopped proxy...');
    let httpsStoppedErr = null;
    try {
      await liveSession.fetch('https://controlled-target.internal:443/secure');
      logFail('HTTPS request unexpectedly succeeded when proxy was offline');
    } catch (err) {
      httpsStoppedErr = err;
      console.log('  [Fail-Closed Test] Captured expected HTTPS proxy error:', err.message);
    }
    const httpsErrStr = String(httpsStoppedErr ? httpsStoppedErr.message || httpsStoppedErr : '');
    if (httpsStoppedErr && (httpsErrStr.includes('ERR_PROXY_CONNECTION_FAILED') || httpsErrStr.includes('Failed to fetch') || httpsErrStr.includes('net::'))) {
      logPass(`Failed-proxy HTTPS request failed closed with network error (${httpsErrStr})`);
    } else {
      logFail(`Expected HTTPS proxy connection failure, got: ${httpsErrStr}`);
    }

  } catch (unexpected) {
    logFail('Unexpected error during live Electron proxy integration test', unexpected);
  } finally {
    // Cleanup
    await new Promise((resolve) => destServer.close(resolve));
    console.log('\n🏁 Live Electron Proxy Integration Test complete.');
  }

  app.exit(exitCode);
}

app.whenReady().then(runLiveElectronProxyTest).catch((err) => {
  console.error('Fatal initialization error in Electron:', err);
  app.exit(1);
});
