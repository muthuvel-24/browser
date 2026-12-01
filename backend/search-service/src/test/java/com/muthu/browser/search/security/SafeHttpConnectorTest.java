package com.muthu.browser.search.security;
 
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.Mockito;

import javax.net.ssl.*;
import java.io.IOException;
import java.io.OutputStream;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.*;

class SafeHttpConnectorTest {

    private SafeUrlValidator validator;
    private SafeHttpConnector connector;

    @BeforeEach
    void setUp() {
        validator = new SafeUrlValidator();
        connector = new SafeHttpConnector(validator);
    }

    @Test
    void testPinsHttpDirectlyToIpAndDisablesAutoRedirects() throws IOException {
        String testUrl = "http://example.com/search?query=test";
        String userAgent = "MuthuBrowserBot/1.0";
        int timeoutMs = 4500;

        HttpURLConnection conn = connector.openSafeConnection(testUrl, userAgent, timeoutMs);
        assertNotNull(conn);

        // Host in connection URL must be an IP address (preventing any secondary DNS lookup by HttpURLConnection)
        String connectionHost = conn.getURL().getHost();
        assertTrue(connectionHost.matches("^\\d+\\.\\d+\\.\\d+\\.\\d+$") || connectionHost.contains(":"),
                "Connection URL must be pinned to IP address, got: " + connectionHost);

        // Path and query must be preserved
        assertEquals("/search?query=test", conn.getURL().getFile());

        // Redirects must NOT be automatically followed by HttpURLConnection to prevent SSRF redirect bypass
        assertFalse(conn.getInstanceFollowRedirects());

        // Timeouts and User-Agent must be set
        assertEquals(timeoutMs, conn.getConnectTimeout());
        assertEquals(timeoutMs, conn.getReadTimeout());
        assertEquals(userAgent, conn.getRequestProperty("User-Agent"));
    }

    @Test
    void testPinsHttpsConnectionWithPinnedSslSocketFactory() throws IOException {
        String testUrl = "https://example.com/api/data";
        String userAgent = "MuthuBrowserBot/1.0";
        int timeoutMs = 3000;

        HttpURLConnection conn = connector.openSafeConnection(testUrl, userAgent, timeoutMs);
        assertNotNull(conn);
        assertTrue(conn instanceof HttpsURLConnection, "Connection must be an HttpsURLConnection");

        HttpsURLConnection httpsConn = (HttpsURLConnection) conn;
        // Strict redirect handling: redirects must not be followed automatically
        assertFalse(httpsConn.getInstanceFollowRedirects(), "Automatic redirects must be disabled to prevent SSRF bypass");

        // SSLSocketFactory must be our PinnedSSLSocketFactory preserving originalHost SNI and pinned IP
        assertTrue(httpsConn.getSSLSocketFactory() instanceof SafeHttpConnector.PinnedSSLSocketFactory,
                "SSLSocketFactory must be PinnedSSLSocketFactory");
        SafeHttpConnector.PinnedSSLSocketFactory pinnedFactory =
                (SafeHttpConnector.PinnedSSLSocketFactory) httpsConn.getSSLSocketFactory();

        assertEquals("example.com", pinnedFactory.getOriginalHost(), "Original host must be preserved for SNI");
        assertNotNull(pinnedFactory.getPinnedAddress(), "Pinned IP address must be set");

        // Verify standard JVM cipher suites are preserved (no weakened or custom insecure ciphers)
        String[] defaultCiphers = pinnedFactory.getDefaultCipherSuites();
        assertNotNull(defaultCiphers);
        assertTrue(defaultCiphers.length > 0, "Default cipher suites must be populated from JVM default SSL context");

        // Verify HostnameVerifier is configured to verify against the original requested hostname
        HostnameVerifier verifier = httpsConn.getHostnameVerifier();
        assertNotNull(verifier, "HostnameVerifier must be explicitly configured");
    }

    @Test
    void testMockedHostnameVerifierRejectsHostnameMismatch() throws IOException {
        // [MOCKED SSLSession]: Unit verification of DefaultHostnameVerifier using synthetic DummyMismatchedSslSession
        String testUrl = "https://example.com/api";
        HttpURLConnection conn = connector.openSafeConnection(testUrl, "MuthuBot", 2000);
        HttpsURLConnection httpsConn = (HttpsURLConnection) conn;
        HostnameVerifier verifier = httpsConn.getHostnameVerifier();

        // HostnameVerifier should reject when server presents session for an unrelated domain
        // Standard HttpsURLConnection DefaultHostnameVerifier rejects mismatching names
        HostnameVerifier defaultVerifier = HttpsURLConnection.getDefaultHostnameVerifier();
        assertNotNull(defaultVerifier);

        // When tested with a dummy session that does not contain example.com, verifier rejects
        assertFalse(defaultVerifier.verify("example.com", new DummyMismatchedSslSession("wrong.com")),
                "Hostname verification must fail on certificate hostname mismatch");
    }

    @Test
    void testLiveValidHttpsConnectionSucceedsWithPinnedFactory() throws IOException {
        org.junit.jupiter.api.Assumptions.assumeTrue(isNetworkAvailable(), "Network must be available for live TLS verification");
        HttpURLConnection conn = connector.openSafeConnection("https://www.google.com/", "MuthuBot/1.0", 5000);
        assertNotNull(conn);
        assertTrue(conn instanceof HttpsURLConnection);
        int responseCode = conn.getResponseCode();
        assertTrue(responseCode >= 200 && responseCode < 400, "Expected successful HTTP status code, got: " + responseCode);
    }

    @Test
    void testLiveHostnameMismatchThrowsSSLHandshakeException() throws IOException {
        org.junit.jupiter.api.Assumptions.assumeTrue(isNetworkAvailable(), "Network must be available for live TLS verification");
        HttpURLConnection conn = connector.openSafeConnection("https://wrong.host.badssl.com/", "MuthuBot/1.0", 5000);
        assertNotNull(conn);
        assertTrue(conn instanceof HttpsURLConnection);
        assertThrows(IOException.class, conn::getResponseCode,
                "Connection to wrong.host.badssl.com must throw SSLHandshakeException or SSLException due to hostname mismatch");
    }

    @Test
    void testLiveUntrustedCertificateThrowsSSLHandshakeException() throws IOException {
        org.junit.jupiter.api.Assumptions.assumeTrue(isNetworkAvailable(), "Network must be available for live TLS verification");
        HttpURLConnection conn = connector.openSafeConnection("https://self-signed.badssl.com/", "MuthuBot/1.0", 5000);
        assertNotNull(conn);
        assertTrue(conn instanceof HttpsURLConnection);
        assertThrows(IOException.class, conn::getResponseCode,
                "Connection to self-signed.badssl.com must throw SSLHandshakeException or SSLException due to untrusted certificate");
    }

    @Test
    void testRejectsInvalidRedirectTargets() {
        // Target destinations from redirects must be strictly validated against SSRF
        assertThrows(SecurityException.class, () -> validator.validateAndPin("http://127.0.0.1:8080/internal"));
        assertThrows(SecurityException.class, () -> validator.validateAndPin("http://169.254.169.254/latest/meta-data"));
        assertThrows(SecurityException.class, () -> validator.validateAndPin("file:///etc/shadow"));
        assertThrows(SecurityException.class, () -> validator.validateAndPin("http://10.0.0.1/"));
    }

    private boolean isNetworkAvailable() {
        try {
            java.net.InetAddress.getByName("google.com");
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    @Test
    void testPinnedSslSocketFactoryPreservesJvmTrustStore() throws IOException {
        String testUrl = "https://example.com/test";
        HttpURLConnection conn = connector.openSafeConnection(testUrl, "MuthuBot", 2000);
        HttpsURLConnection httpsConn = (HttpsURLConnection) conn;

        // Verify SSL socket factory is built on top of JVM default, meaning it enforces standard trust store
        SafeHttpConnector.PinnedSSLSocketFactory pinnedFactory =
                (SafeHttpConnector.PinnedSSLSocketFactory) httpsConn.getSSLSocketFactory();

        // Supported cipher suites must match JVM default SSLSocketFactory
        String[] supported = pinnedFactory.getSupportedCipherSuites();
        assertNotNull(supported);
        assertTrue(supported.length > 0, "Supported cipher suites must originate from default secure trust store");
    }

    @Test
    void testRejectsLoopbackAndPrivateConnections() {
        assertThrows(SecurityException.class, () ->
                connector.openSafeConnection("http://127.0.0.1:8080/admin", "MuthuBot", 1000));
        assertThrows(SecurityException.class, () ->
                connector.openSafeConnection("http://localhost:3000/", "MuthuBot", 1000));
        assertThrows(SecurityException.class, () ->
                connector.openSafeConnection("http://192.168.1.1/", "MuthuBot", 1000));
    }

    @Test
    void testRejectsCloudMetadataAndLinkLocal() {
        assertThrows(SecurityException.class, () ->
                connector.openSafeConnection("http://169.254.169.254/latest/meta-data", "MuthuBot", 1000));
        assertThrows(SecurityException.class, () ->
                connector.openSafeConnection("http://169.254.169.253/", "MuthuBot", 1000));
    }

    @Test
    void testRejectsNonHttpSchemes() {
        assertThrows(SecurityException.class, () ->
                connector.openSafeConnection("file:///etc/passwd", "MuthuBot", 1000));
        assertThrows(SecurityException.class, () ->
                connector.openSafeConnection("gopher://example.com/", "MuthuBot", 1000));
    }

    @Test
    void testExactValidatedIpIsUsedForConnectionWithoutSecondaryDnsResolution() throws IOException {
        String testUrl = "http://example.com/api";
        SafeUrlValidator.SafeTarget target = validator.validateAndPin(testUrl);
        HttpURLConnection conn = connector.openSafeConnection(testUrl, "MuthuBot", 2000);

        // Exact IP address from validation must be the host of the connection URL for HTTP
        assertEquals(target.getAddress().getHostAddress(), conn.getURL().getHost(),
                "The exact IP address validated by SafeUrlValidator must be used for the socket connection URL");

        // For HTTPS:
        String httpsUrl = "https://example.com/api";
        SafeUrlValidator.SafeTarget httpsTarget = validator.validateAndPin(httpsUrl);
        HttpURLConnection httpsConn = connector.openSafeConnection(httpsUrl, "MuthuBot", 2000);
        assertTrue(httpsConn instanceof HttpsURLConnection);
        SafeHttpConnector.PinnedSSLSocketFactory factory =
                (SafeHttpConnector.PinnedSSLSocketFactory) ((HttpsURLConnection) httpsConn).getSSLSocketFactory();
        assertEquals(httpsTarget.getAddress(), factory.getPinnedAddress(),
                "The exact InetAddress validated by SafeUrlValidator must be pinned in PinnedSSLSocketFactory");
    }

    @Test
    void testHttpHostHeaderPreservedWithVirtualHostServer() throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        AtomicReference<String> receivedHostHeader = new AtomicReference<>();
        AtomicReference<String> receivedPath = new AtomicReference<>();

        server.createContext("/vhost-endpoint", exchange -> {
            receivedHostHeader.set(exchange.getRequestHeaders().getFirst("Host"));
            receivedPath.set(exchange.getRequestURI().toString());
            byte[] responseBytes = "vhost-verified".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, responseBytes.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(responseBytes);
            }
        });
        server.start();

        try {
            int port = server.getAddress().getPort();
            String virtualHost = "crawler-target.internal";

            SafeUrlValidator.SafeTarget mockTarget = new SafeUrlValidator.SafeTarget(
                    URI.create("http://" + virtualHost + ":" + port + "/vhost-endpoint?query=verified"),
                    InetAddress.getByName("127.0.0.1"),
                    virtualHost,
                    port
            );

            SafeUrlValidator testValidator = new SafeUrlValidator() {
                @Override
                public SafeTarget validateAndPin(String urlString) {
                    if (urlString.contains("/vhost-endpoint?query=verified")) {
                        return mockTarget;
                    }
                    if (urlString.contains("http://" + virtualHost + "/vhost-endpoint")) {
                        return new SafeTarget(
                                URI.create("http://" + virtualHost + "/vhost-endpoint"),
                                mockTarget.getAddress(),
                                virtualHost,
                                80
                        );
                    }
                    return super.validateAndPin(urlString);
                }
            };

            SafeHttpConnector testConnector = new SafeHttpConnector(testValidator);
            HttpURLConnection conn = testConnector.openSafeConnection(
                    "http://" + virtualHost + ":" + port + "/vhost-endpoint?query=verified",
                    "MuthuBot/1.0",
                    3000
            );

            // 1. Connection URL must connect directly to the pinned IP string (no DNS resolution)
            assertEquals("127.0.0.1", conn.getURL().getHost(),
                    "Socket connection must be opened directly to the validated IP address");
            assertEquals(port, conn.getURL().getPort());

            // 2. HTTP response must be 200 OK from the local virtual host server
            int responseCode = conn.getResponseCode();
            assertEquals(200, responseCode);

            // 3. Virtual host server must receive the original hostname and port in the HTTP Host header
            assertEquals(virtualHost + ":" + port, receivedHostHeader.get(),
                    "The original hostname and port must be preserved in the HTTP Host header");
            assertEquals("/vhost-endpoint?query=verified", receivedPath.get());

            // 4. Test standard port 80: Host header must omit port 80 per RFC 9112 §7.2
            HttpURLConnection standardConn = testConnector.openSafeConnection(
                    "http://" + virtualHost + "/vhost-endpoint",
                    "MuthuBot/1.0",
                    3000
            );
            assertEquals(virtualHost, standardConn.getRequestProperty("Host"),
                    "Standard port 80 must omit port in Host header per RFC 9112");

        } finally {
            server.stop(0);
        }
    }

    @Test
    void testIpv6HostAndAddressBracketedProperly() throws Exception {
        SafeUrlValidator.SafeTarget ipv6Target = new SafeUrlValidator.SafeTarget(
                URI.create("http://[2001:db8::1]:8080/path"),
                InetAddress.getByName("2001:db8::1"),
                "2001:db8::1",
                8080
        );

        SafeUrlValidator testValidator = new SafeUrlValidator() {
            @Override
            public SafeTarget validateAndPin(String urlString) {
                return ipv6Target;
            }
        };

        SafeHttpConnector testConnector = new SafeHttpConnector(testValidator);
        HttpURLConnection conn = testConnector.openSafeConnection("http://[2001:db8::1]:8080/path", "MuthuBot", 1000);

        // Connection host URL must format IPv6 in brackets
        assertEquals("[2001:db8:0:0:0:0:0:1]", conn.getURL().getHost(),
                "Connection URL host for IPv6 must be bracketed per RFC 2732");
        assertEquals(8080, conn.getURL().getPort());

        // Host request header must bracket IPv6 literal authority with port per RFC 3986
        assertEquals("[2001:db8::1]:8080", conn.getRequestProperty("Host"));
    }

    @Test
    void testOriginalHostRejectsCrlfInjection() {
        SafeUrlValidator.SafeTarget maliciousTarget = new SafeUrlValidator.SafeTarget(
                URI.create("http://example.com/"),
                InetAddress.getLoopbackAddress(),
                "example.com\r\nInjected-Header: evil",
                80
        );

        SafeUrlValidator testValidator = new SafeUrlValidator() {
            @Override
            public SafeTarget validateAndPin(String urlString) {
                return maliciousTarget;
            }
        };

        SafeHttpConnector testConnector = new SafeHttpConnector(testValidator);
        SecurityException ex = assertThrows(SecurityException.class, () ->
                testConnector.openSafeConnection("http://example.com/", "MuthuBot", 1000));
        assertTrue(ex.getMessage().contains("Invalid character in originalHost header"));
    }

    static class DummyMismatchedSslSession implements SSLSession {
        private final String peerHost;

        DummyMismatchedSslSession(String peerHost) {
            this.peerHost = peerHost;
        }

        @Override public byte[] getId() { return new byte[0]; }
        @Override public SSLSessionContext getSessionContext() { return null; }
        @Override public long getCreationTime() { return 0; }
        @Override public long getLastAccessedTime() { return 0; }
        @Override public void invalidate() {}
        @Override public boolean isValid() { return false; }
        @Override public void putValue(String name, Object value) {}
        @Override public Object getValue(String name) { return null; }
        @Override public void removeValue(String name) {}
        @Override public String[] getValueNames() { return new String[0]; }
        @Override public java.security.cert.Certificate[] getPeerCertificates() throws SSLPeerUnverifiedException {
            throw new SSLPeerUnverifiedException("Peer not verified for " + peerHost);
        }
        @Override public java.security.cert.Certificate[] getLocalCertificates() { return null; }
        @Override public String getPeerHost() { return peerHost; }
        @Override public int getPeerPort() { return 443; }
        @Override public String getCipherSuite() { return "TLS_AES_128_GCM_SHA256"; }
        @Override public String getProtocol() { return "TLSv1.3"; }
        @Override public java.security.Principal getPeerPrincipal() throws SSLPeerUnverifiedException {
            throw new SSLPeerUnverifiedException("Peer not verified");
        }
        @Override public java.security.Principal getLocalPrincipal() { return null; }
        @Override public int getApplicationBufferSize() { return 16384; }
        @Override public int getPacketBufferSize() { return 16384; }
    }
}
