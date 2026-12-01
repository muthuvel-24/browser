package com.muthu.browser.search.security;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

import java.net.*;
import java.util.Arrays;
import java.util.Set;

/**
 * Validates URLs and destination IP addresses against Server-Side Request Forgery (SSRF),
 * DNS rebinding, cloud metadata exfiltration, and internal intranet reconnaissance.
 */
@Component
public class SafeUrlValidator {

    private static final Logger log = LoggerFactory.getLogger(SafeUrlValidator.class);

    private static final Set<String> FORBIDDEN_HOSTNAMES = Set.of(
            "localhost",
            "localhost.localdomain",
            "metadata.google.internal",
            "instance-data"
    );

    private static final Set<String> CLOUD_METADATA_IPS = Set.of(
            "169.254.169.254",
            "169.254.169.253",
            "100.100.100.200"
    );

    /**
     * Validate URL syntax, scheme, port, userinfo, and resolved IP addresses.
     * Throws SecurityException if the target is unsafe.
     */
    public URI validateAndResolve(String urlString) {
        URI uri = parseAndValidateSyntax(urlString);
        String hostLower = uri.getHost().toLowerCase().trim();
        InetAddress[] addresses = resolveHost(hostLower);
        validateAllAddresses(addresses, hostLower);
        return uri;
    }

    public static class SafeTarget {
        private final URI uri;
        private final InetAddress address;
        private final String originalHost;
        private final int port;

        public SafeTarget(URI uri, InetAddress address, String originalHost, int port) {
            this.uri = uri;
            this.address = address;
            this.originalHost = originalHost;
            this.port = port;
        }

        public URI getUri() { return uri; }
        public InetAddress getAddress() { return address; }
        public String getOriginalHost() { return originalHost; }
        public int getPort() { return port; }
    }

    /**
     * Validates that all addresses returned by a DNS resolution are safe, public, and routable.
     * If ANY address in the DNS response is private, loopback, or metadata, throws SecurityException.
     */
    public void validateAllAddresses(InetAddress[] addresses, String host) {
        if (addresses == null || addresses.length == 0) {
            throw new SecurityException("Host resolved to no IP addresses: " + host);
        }
        for (InetAddress addr : addresses) {
            validateAddress(addr, host);
        }
    }

    /**
     * Validates URL and returns a pinned IP address target for DNS-rebinding safe HTTP connections.
     * Performs a single atomic DNS resolution and validates all returned addresses to prevent TOCTOU.
     */
    public SafeTarget validateAndPin(String urlString) {
        URI uri = parseAndValidateSyntax(urlString);
        String hostLower = uri.getHost().toLowerCase().trim();
        InetAddress[] addresses = resolveHost(hostLower);
        validateAllAddresses(addresses, hostLower);
        return new SafeTarget(uri, addresses[0], hostLower, uri.getPort());
    }

    private URI parseAndValidateSyntax(String urlString) {
        if (urlString == null || urlString.isBlank()) {
            throw new SecurityException("Target URL cannot be empty");
        }

        if (urlString.length() > 2048) {
            throw new SecurityException("Target URL exceeds maximum length of 2048 characters");
        }

        URI uri;
        try {
            uri = new URI(urlString.trim());
        } catch (URISyntaxException e) {
            throw new SecurityException("Invalid URL syntax: " + e.getMessage());
        }

        // 1. Strict scheme check (only HTTP and HTTPS)
        String scheme = uri.getScheme();
        if (scheme == null || (!scheme.equalsIgnoreCase("http") && !scheme.equalsIgnoreCase("https"))) {
            throw new SecurityException("Unsupported scheme: " + scheme + ". Only http and https are allowed.");
        }

        // 2. Reject user information in URL (e.g., http://user:pass@host)
        if (uri.getUserInfo() != null) {
            throw new SecurityException("URLs with userinfo credentials are not permitted.");
        }

        // 3. Port restrictions (only standard 80, 443, or default allowed)
        int port = uri.getPort();
        if (port != -1 && port != 80 && port != 443) {
            throw new SecurityException("Non-standard port " + port + " is not permitted.");
        }

        // 4. Hostname validation
        String host = uri.getHost();
        if (host == null || host.isBlank()) {
            throw new SecurityException("URL must contain a valid hostname");
        }

        String hostLower = host.toLowerCase().trim();
        if (FORBIDDEN_HOSTNAMES.contains(hostLower) ||
            hostLower.endsWith(".local") ||
            hostLower.endsWith(".internal") ||
            hostLower.endsWith(".arpa") ||
            hostLower.endsWith(".localhost")) {
            throw new SecurityException("Forbidden host destination: " + hostLower);
        }

        return uri;
    }

    private InetAddress[] resolveHost(String hostLower) {
        try {
            return InetAddress.getAllByName(hostLower);
        } catch (UnknownHostException e) {
            throw new SecurityException("Unable to resolve hostname: " + hostLower);
        }
    }

    /**
     * Inspect an IP address against loopback, private, link-local, multicast, metadata,
     * carrier-grade NAT, benchmark, reserved Class E, and IPv6 ranges (including IPv4-mapped IPv6).
     */
    public void validateAddress(InetAddress addr, String host) {
        if (addr == null) {
            throw new SecurityException("SSRF Blocked: Address is null for " + host);
        }

        byte[] bytes = addr.getAddress();
        String ipString = addr.getHostAddress();

        // 1. Check IPv6 structures & unwrap IPv4-mapped / IPv4-compatible / NAT64 addresses
        if (bytes.length == 16) {
            // IPv4-mapped IPv6 (::ffff:0:0/96)
            boolean isMappedV4 = true;
            for (int i = 0; i < 10; i++) {
                if (bytes[i] != 0) { isMappedV4 = false; break; }
            }
            if (isMappedV4 && bytes[10] == (byte) 0xFF && bytes[11] == (byte) 0xFF) {
                try {
                    InetAddress unwrapped = InetAddress.getByAddress(Arrays.copyOfRange(bytes, 12, 16));
                    validateAddress(unwrapped, host + " (IPv4-mapped " + ipString + ")");
                    return;
                } catch (UnknownHostException e) {
                    throw new SecurityException("SSRF Blocked: Malformed IPv4-mapped IPv6 address: " + ipString);
                }
            }

            // IPv4-compatible IPv6 (::/96)
            boolean isCompatV4 = true;
            for (int i = 0; i < 12; i++) {
                if (bytes[i] != 0) { isCompatV4 = false; break; }
            }
            if (isCompatV4) {
                if (bytes[12] == 0 && bytes[13] == 0 && bytes[14] == 0 && (bytes[15] == 0 || bytes[15] == 1)) {
                    throw new SecurityException("SSRF Blocked: IPv6 loopback or unspecified address " + ipString);
                }
                try {
                    InetAddress unwrapped = InetAddress.getByAddress(Arrays.copyOfRange(bytes, 12, 16));
                    validateAddress(unwrapped, host + " (IPv4-compatible " + ipString + ")");
                    return;
                } catch (UnknownHostException e) {
                    throw new SecurityException("SSRF Blocked: Malformed IPv4-compatible IPv6 address: " + ipString);
                }
            }

            // NAT64 Well-Known Prefix (64:ff9b::/96)
            if (bytes[0] == 0x00 && bytes[1] == 0x64 && bytes[2] == (byte) 0xFF && bytes[3] == (byte) 0x9B) {
                boolean allZeros = true;
                for (int i = 4; i < 12; i++) {
                    if (bytes[i] != 0) { allZeros = false; break; }
                }
                if (allZeros) {
                    try {
                        InetAddress unwrapped = InetAddress.getByAddress(Arrays.copyOfRange(bytes, 12, 16));
                        validateAddress(unwrapped, host + " (NAT64 " + ipString + ")");
                        return;
                    } catch (UnknownHostException e) {
                        throw new SecurityException("SSRF Blocked: Malformed NAT64 IPv6 address: " + ipString);
                    }
                }
            }

            // Standard Java IPv6 checks
            if (addr.isLoopbackAddress()) {
                throw new SecurityException("SSRF Blocked: Destination " + host + " resolved to IPv6 loopback " + ipString);
            }
            if (addr.isAnyLocalAddress()) {
                throw new SecurityException("SSRF Blocked: Destination " + host + " resolved to IPv6 wildcard " + ipString);
            }
            if (addr.isLinkLocalAddress()) {
                throw new SecurityException("SSRF Blocked: Destination " + host + " resolved to IPv6 link-local " + ipString);
            }
            if (addr.isSiteLocalAddress()) {
                throw new SecurityException("SSRF Blocked: Destination " + host + " resolved to IPv6 site-local " + ipString);
            }
            if (addr.isMulticastAddress()) {
                throw new SecurityException("SSRF Blocked: Destination " + host + " resolved to IPv6 multicast " + ipString);
            }

            // IPv6 Unique Local Address (fc00::/7)
            int firstByte = bytes[0] & 0xFF;
            if ((firstByte & 0xFE) == 0xFC) {
                throw new SecurityException("SSRF Blocked: IPv6 Unique Local Address " + ipString + " is prohibited.");
            }

            // IPv6 documentation prefix (2001:db8::/32)
            if (bytes[0] == 0x20 && (bytes[1] & 0xFF) == 0x01 && (bytes[2] & 0xFF) == 0x0D && (bytes[3] & 0xFF) == 0xB8) {
                throw new SecurityException("SSRF Blocked: IPv6 documentation prefix " + ipString + " is prohibited.");
            }

            // Discard prefix (100::/64)
            if (bytes[0] == 0x01 && bytes[1] == 0x00) {
                boolean allZeros = true;
                for (int i = 2; i < 8; i++) {
                    if (bytes[i] != 0) { allZeros = false; break; }
                }
                if (allZeros) {
                    throw new SecurityException("SSRF Blocked: IPv6 discard prefix " + ipString + " is prohibited.");
                }
            }
        }

        // 2. Standard Java checks
        if (addr.isLoopbackAddress()) {
            throw new SecurityException("SSRF Blocked: Destination " + host + " resolved to loopback IP " + ipString);
        }
        if (addr.isAnyLocalAddress()) {
            throw new SecurityException("SSRF Blocked: Destination " + host + " resolved to wildcard IP " + ipString);
        }
        if (addr.isLinkLocalAddress()) {
            throw new SecurityException("SSRF Blocked: Destination " + host + " resolved to link-local IP " + ipString);
        }
        if (addr.isSiteLocalAddress()) {
            throw new SecurityException("SSRF Blocked: Destination " + host + " resolved to private IP " + ipString);
        }
        if (addr.isMulticastAddress()) {
            throw new SecurityException("SSRF Blocked: Destination " + host + " resolved to multicast IP " + ipString);
        }

        // 3. Explicit IPv4 subnet boundaries & cloud metadata inspection
        if (bytes.length == 4) {
            int b0 = bytes[0] & 0xFF;
            int b1 = bytes[1] & 0xFF;
            int b2 = bytes[2] & 0xFF;

            // 0.0.0.0/8 (Current network)
            if (b0 == 0) {
                throw new SecurityException("SSRF Blocked: 0.0.0.0/8 destination " + ipString + " is prohibited.");
            }
            // 10.0.0.0/8 (Private network)
            if (b0 == 10) {
                throw new SecurityException("SSRF Blocked: Private IP range 10.0.0.0/8 " + ipString + " is prohibited.");
            }
            // 100.64.0.0/10 (Carrier-Grade NAT RFC 6598: 100.64.0.0 - 100.127.255.255)
            if (b0 == 100 && (b1 >= 64 && b1 <= 127)) {
                throw new SecurityException("SSRF Blocked: Carrier-Grade NAT IP 100.64.0.0/10 " + ipString + " is prohibited.");
            }
            // 127.0.0.0/8 (Loopback)
            if (b0 == 127) {
                throw new SecurityException("SSRF Blocked: Loopback IP " + ipString + " is prohibited.");
            }
            // 169.254.0.0/16 (Link-local / Cloud metadata)
            if (b0 == 169 && b1 == 254) {
                throw new SecurityException("SSRF Blocked: Link-local / Cloud metadata IP " + ipString + " is prohibited.");
            }
            // 172.16.0.0/12 (Private network: 172.16.0.0 - 172.31.255.255)
            if (b0 == 172 && (b1 >= 16 && b1 <= 31)) {
                throw new SecurityException("SSRF Blocked: Private IP range 172.16.0.0/12 " + ipString + " is prohibited.");
            }
            // 192.0.0.0/24 (IETF Protocol Assignments)
            if (b0 == 192 && b1 == 0 && b2 == 0) {
                throw new SecurityException("SSRF Blocked: IETF Protocol Assignment IP " + ipString + " is prohibited.");
            }
            // 192.0.2.0/24 (TEST-NET-1)
            if (b0 == 192 && b1 == 0 && b2 == 2) {
                throw new SecurityException("SSRF Blocked: Documentation IP TEST-NET-1 " + ipString + " is prohibited.");
            }
            // 192.168.0.0/16 (Private network)
            if (b0 == 192 && b1 == 168) {
                throw new SecurityException("SSRF Blocked: Private IP range 192.168.0.0/16 " + ipString + " is prohibited.");
            }
            // 198.18.0.0/15 (Network Benchmark Tests RFC 2544: 198.18.0.0 - 198.19.255.255)
            if (b0 == 198 && (b1 == 18 || b1 == 19)) {
                throw new SecurityException("SSRF Blocked: Benchmark network IP 198.18.0.0/15 " + ipString + " is prohibited.");
            }
            // 198.51.100.0/24 (TEST-NET-2)
            if (b0 == 198 && b1 == 51 && b2 == 100) {
                throw new SecurityException("SSRF Blocked: Documentation IP TEST-NET-2 " + ipString + " is prohibited.");
            }
            // 203.0.113.0/24 (TEST-NET-3)
            if (b0 == 203 && b1 == 0 && b2 == 113) {
                throw new SecurityException("SSRF Blocked: Documentation IP TEST-NET-3 " + ipString + " is prohibited.");
            }
            // 224.0.0.0/4 (Multicast: 224.0.0.0 - 239.255.255.255)
            if (b0 >= 224 && b0 <= 239) {
                throw new SecurityException("SSRF Blocked: Multicast IP range " + ipString + " is prohibited.");
            }
            // 240.0.0.0/4 (Reserved / Class E / Broadcast: 240.0.0.0 - 255.255.255.255)
            if (b0 >= 240) {
                throw new SecurityException("SSRF Blocked: Reserved / Class E IP " + ipString + " is prohibited.");
            }
        }

        // 4. Specific cloud metadata IP list
        if (CLOUD_METADATA_IPS.contains(ipString)) {
            throw new SecurityException("SSRF Blocked: Cloud metadata IP " + ipString + " is strictly prohibited.");
        }
    }
}
