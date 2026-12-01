package com.muthu.browser.search.security;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

class RobotsTxtParserTest {

    private SafeUrlValidator validator;
    private MockHttpConnector connector;
    private RobotsTxtParser parser;

    @BeforeEach
    void setUp() {
        validator = new SafeUrlValidator();
        connector = new MockHttpConnector(validator);
        parser = new RobotsTxtParser(validator, connector);
        parser.clearCache();
    }

    // --- Static Pattern Matching Tests (RFC 9309 section 2.2.2) ---

    @Test
    void testPrefixMatching() {
        assertTrue(RobotsTxtParser.pathMatches("/admin/users", "/admin"));
        assertTrue(RobotsTxtParser.pathMatches("/admin", "/admin"));
        assertFalse(RobotsTxtParser.pathMatches("/public/page", "/admin"));
    }

    @Test
    void testWildcardPatternMatching() {
        assertTrue(RobotsTxtParser.pathMatches("/fish/salmon/index.html", "/fish*"));
        assertTrue(RobotsTxtParser.pathMatches("/fish.php", "/fish*.php"));
        assertTrue(RobotsTxtParser.pathMatches("/fish_dinner.php", "/fish*.php"));
        assertFalse(RobotsTxtParser.pathMatches("/fish_dinner.html", "/fish*.php"));

        assertTrue(RobotsTxtParser.pathMatches("/articles/2026/print", "/articles/*/print"));
        assertFalse(RobotsTxtParser.pathMatches("/articles/2026/view", "/articles/*/print"));
    }

    @Test
    void testEndAnchorMatching() {
        assertTrue(RobotsTxtParser.pathMatches("/image.gif", "/*.gif$"));
        assertTrue(RobotsTxtParser.pathMatches("/assets/logo.gif", "/*.gif$"));
        assertFalse(RobotsTxtParser.pathMatches("/image.gif.bak", "/*.gif$"));
        assertFalse(RobotsTxtParser.pathMatches("/image.gif?v=2", "/*.gif$"));

        assertTrue(RobotsTxtParser.pathMatches("/exact", "/exact$"));
        assertFalse(RobotsTxtParser.pathMatches("/exact/child", "/exact$"));
    }

    @Test
    void testEmptyAndRootPatterns() {
        assertFalse(RobotsTxtParser.pathMatches("/anything", ""));
        assertFalse(RobotsTxtParser.pathMatches("/anything", null));
        assertTrue(RobotsTxtParser.pathMatches("/anything", "/"));
    }

    @Test
    void testPercentEncodedMatching() {
        assertTrue(RobotsTxtParser.pathMatches("/path%20with%20spaces", "/path with spaces"));
        assertTrue(RobotsTxtParser.pathMatches("/path with spaces", "/path%20with%20spaces"));
        assertTrue(RobotsTxtParser.pathMatches("/search%2Fquery", "/search/query"));
    }

    // --- HTTP Status Code Handling Tests (RFC 9309 section 2.3.1) ---

    @Test
    void testAllowsAllWhenRobotsTxtReturns404NotFound() throws Exception {
        String targetUrl = "https://example.com/sensitive/data";
        String userAgent = "MuthuBrowserBot/1.0";

        connector.mockResponse("https://example.com/robots.txt",
                new MockHttpURLConnection("https://example.com/robots.txt", 404, null, "Not Found"));

        // Per RFC 9309 section 2.3.1.3: 4xx indicates robots.txt doesn't exist; all paths are allowed
        assertTrue(parser.isAllowed(targetUrl, userAgent));
    }

    @Test
    void testDisallowsAllWhenRobotsTxtReturns500ServerError() throws Exception {
        String targetUrl = "https://example.com/any/page";
        String userAgent = "MuthuBrowserBot/1.0";

        connector.mockResponse("https://example.com/robots.txt",
                new MockHttpURLConnection("https://example.com/robots.txt", 500, null, "Internal Server Error"));

        // Per RFC 9309 section 2.3.1.4: 5xx server error fails closed (disallow all)
        assertFalse(parser.isAllowed(targetUrl, userAgent));
    }

    @Test
    void testDisallowsAllWhenConnectTimesOut() {
        String targetUrl = "https://example.com/page";
        String userAgent = "MuthuBrowserBot/1.0";

        connector.mockException("https://example.com/robots.txt",
                new SocketTimeoutException("Read timed out after 3000ms"));

        // Network timeouts fail closed
        assertFalse(parser.isAllowed(targetUrl, userAgent));
    }

    @Test
    void testDisallowsAllWhenConnectionRefused() {
        String targetUrl = "https://example.com/page";
        String userAgent = "MuthuBrowserBot/1.0";

        connector.mockException("https://example.com/robots.txt",
                new ConnectException("Connection refused"));

        // Connection failure fails closed
        assertFalse(parser.isAllowed(targetUrl, userAgent));
    }

    // --- Redirect Handling & SSRF Protection Tests ---

    @Test
    void testFollowsRedirectSuccessfully() throws Exception {
        String targetUrl = "https://example.com/private/document";
        String allowedUrl = "https://example.com/public/document";
        String userAgent = "MuthuBrowserBot/1.0";

        // Hop 1: 301 Redirect to /custom/robots.txt
        connector.mockResponse("https://example.com/robots.txt",
                new MockHttpURLConnection("https://example.com/robots.txt", 301, "/custom/robots.txt", null));

        // Hop 2: 200 OK with robots directives
        String robotsContent = "User-agent: *\nDisallow: /private/\n";
        connector.mockResponse("https://example.com/custom/robots.txt",
                new MockHttpURLConnection("https://example.com/custom/robots.txt", 200, null, robotsContent));

        // /private/document should be disallowed by the followed robots.txt
        assertFalse(parser.isAllowed(targetUrl, userAgent));
        // /public/document should be allowed
        assertTrue(parser.isAllowed(allowedUrl, userAgent));
    }

    @Test
    void testRejectsRedirectToPrivateIpAddress() throws Exception {
        String targetUrl = "https://example.com/page";
        String userAgent = "MuthuBrowserBot/1.0";

        // Hop 1: 302 Redirect to an internal/loopback IP address
        connector.mockResponse("https://example.com/robots.txt",
                new MockHttpURLConnection("https://example.com/robots.txt", 302, "http://127.0.0.1/robots.txt", null));

        // When parser follows redirect to http://127.0.0.1/robots.txt, SafeUrlValidator throws SecurityException,
        // resulting in fail-closed (isAllowed == false)
        assertFalse(parser.isAllowed(targetUrl, userAgent));
    }

    @Test
    void testFollowsFiveConsecutiveRedirectsSuccessfully() throws Exception {
        String targetUrl = "https://example.com/blocked/document";
        String allowedUrl = "https://example.com/open/document";
        String userAgent = "MuthuBrowserBot/1.0";

        // Hop 0 -> 1 -> 2 -> 3 -> 4 -> 5 (exactly 5 redirects to final target)
        connector.mockResponse("https://example.com/robots.txt",
                new MockHttpURLConnection("https://example.com/robots.txt", 301, "https://example.com/r1", null));
        connector.mockResponse("https://example.com/r1",
                new MockHttpURLConnection("https://example.com/r1", 301, "https://example.com/r2", null));
        connector.mockResponse("https://example.com/r2",
                new MockHttpURLConnection("https://example.com/r2", 301, "https://example.com/r3", null));
        connector.mockResponse("https://example.com/r3",
                new MockHttpURLConnection("https://example.com/r3", 301, "https://example.com/r4", null));
        connector.mockResponse("https://example.com/r4",
                new MockHttpURLConnection("https://example.com/r4", 301, "https://example.com/r5", null));
        connector.mockResponse("https://example.com/r5",
                new MockHttpURLConnection("https://example.com/r5", 200, null, "User-agent: *\nDisallow: /blocked/\n"));

        assertFalse(parser.isAllowed(targetUrl, userAgent));
        assertTrue(parser.isAllowed(allowedUrl, userAgent));
    }

    @Test
    void testRedirectLoopCycleDetectedFailsClosed() throws Exception {
        String targetUrl = "https://example.com/page";
        String userAgent = "MuthuBrowserBot/1.0";

        // Cycle: robots.txt -> r1 -> r2 -> r1 (loop)
        connector.mockResponse("https://example.com/robots.txt",
                new MockHttpURLConnection("https://example.com/robots.txt", 301, "https://example.com/r1", null));
        connector.mockResponse("https://example.com/r1",
                new MockHttpURLConnection("https://example.com/r1", 301, "https://example.com/r2", null));
        connector.mockResponse("https://example.com/r2",
                new MockHttpURLConnection("https://example.com/r2", 301, "https://example.com/r1", null));

        // Cycle detected immediately -> fails closed
        assertFalse(parser.isAllowed(targetUrl, userAgent));
    }

    @Test
    void testExcessRedirectsExceedingFiveHopsFailsClosed() throws Exception {
        String targetUrl = "https://example.com/page";
        String userAgent = "MuthuBrowserBot/1.0";

        // 6 consecutive redirects (exceeding MAX_REDIRECTS = 5)
        connector.mockResponse("https://example.com/robots.txt",
                new MockHttpURLConnection("https://example.com/robots.txt", 301, "https://example.com/r1", null));
        connector.mockResponse("https://example.com/r1",
                new MockHttpURLConnection("https://example.com/r1", 301, "https://example.com/r2", null));
        connector.mockResponse("https://example.com/r2",
                new MockHttpURLConnection("https://example.com/r2", 301, "https://example.com/r3", null));
        connector.mockResponse("https://example.com/r3",
                new MockHttpURLConnection("https://example.com/r3", 301, "https://example.com/r4", null));
        connector.mockResponse("https://example.com/r4",
                new MockHttpURLConnection("https://example.com/r4", 301, "https://example.com/r5", null));
        connector.mockResponse("https://example.com/r5",
                new MockHttpURLConnection("https://example.com/r5", 301, "https://example.com/r6", null));
        connector.mockResponse("https://example.com/r6",
                new MockHttpURLConnection("https://example.com/r6", 200, null, "User-agent: *\nDisallow: /secret/\n"));

        // Exceeding 5 redirect hops must fail-closed
        assertFalse(parser.isAllowed(targetUrl, userAgent));
    }

    // --- User-Agent Grouping and Specificity Tests ---

    @Test
    void testSpecificUserAgentOverridesWildcardGroup() throws Exception {
        String allowedUrl = "https://example.com/public/doc";
        String disallowedUrl = "https://example.com/private/doc";
        String userAgent = "Mozilla/5.0 MuthuBrowserBot/1.0";

        String robotsContent =
                "User-agent: *\n" +
                "Disallow: /\n\n" +
                "User-agent: MuthuBrowserBot\n" +
                "Allow: /public/\n" +
                "Disallow: /private/\n" +
                "Crawl-delay: 4\n";

        connector.mockResponse("https://example.com/robots.txt",
                new MockHttpURLConnection("https://example.com/robots.txt", 200, null, robotsContent));

        // For MuthuBrowserBot: /public/ is explicitly allowed
        assertTrue(parser.isAllowed(allowedUrl, userAgent));

        // For MuthuBrowserBot: /private/ is disallowed
        assertFalse(parser.isAllowed(disallowedUrl, userAgent));

        // Crawl delay is honored
        assertEquals(4, parser.getCrawlDelaySeconds(allowedUrl, userAgent));
    }

    @Test
    void testTruncatesLargeRobotsTxtOver512KB() throws Exception {
        String allowedUrl = "https://example.com/allowed/doc";
        String disallowedUrl = "https://example.com/blocked/doc";
        String userAgent = "MuthuBrowserBot/1.0";

        // Generate a response exceeding 512 KB
        StringBuilder sb = new StringBuilder();
        sb.append("User-agent: *\n");
        sb.append("Disallow: /blocked/\n");
        String paddingLine = "# " + "A".repeat(100) + "\n";
        for (int i = 0; i < 6000; i++) {
            sb.append(paddingLine);
        }
        sb.append("Disallow: /late-blocked/\n");

        connector.mockResponse("https://example.com/robots.txt",
                new MockHttpURLConnection("https://example.com/robots.txt", 200, null, sb.toString()));

        // The early directive before 512KB limit is respected
        assertFalse(parser.isAllowed(disallowedUrl, userAgent));
        assertTrue(parser.isAllowed(allowedUrl, userAgent));
    }

    // --- Test Helpers (Pure Java Subclasses - No Byte Buddy Mocking Required) ---

    static class MockHttpConnector extends SafeHttpConnector {
        private final Map<String, HttpURLConnection> responses = new HashMap<>();
        private final Map<String, IOException> exceptions = new HashMap<>();

        public MockHttpConnector(SafeUrlValidator validator) {
            super(validator);
        }

        public void mockResponse(String url, HttpURLConnection conn) {
            responses.put(url, conn);
        }

        public void mockException(String url, IOException ex) {
            exceptions.put(url, ex);
        }

        @Override
        public HttpURLConnection openSafeConnection(String targetUrl, String userAgent, int timeoutMs) throws IOException {
            if (exceptions.containsKey(targetUrl)) {
                throw exceptions.get(targetUrl);
            }
            if (responses.containsKey(targetUrl)) {
                return responses.get(targetUrl);
            }
            return super.openSafeConnection(targetUrl, userAgent, timeoutMs);
        }
    }

    static class MockHttpURLConnection extends HttpURLConnection {
        private final int responseCode;
        private final String location;
        private final byte[] body;

        MockHttpURLConnection(String url, int responseCode, String location, String body) throws Exception {
            super(new URI(url).toURL());
            this.responseCode = responseCode;
            this.location = location;
            this.body = body != null ? body.getBytes(StandardCharsets.UTF_8) : new byte[0];
        }

        @Override
        public int getResponseCode() {
            return responseCode;
        }

        @Override
        public String getHeaderField(String name) {
            if ("Location".equalsIgnoreCase(name)) {
                return location;
            }
            return null;
        }

        @Override
        public InputStream getInputStream() {
            return new ByteArrayInputStream(body);
        }

        @Override
        public void disconnect() {}

        @Override
        public boolean usingProxy() {
            return false;
        }

        @Override
        public void connect() {}
    }
}
