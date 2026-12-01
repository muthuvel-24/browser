package com.muthu.browser.search.security;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.net.InetAddress;

import static org.junit.jupiter.api.Assertions.*;

class SafeUrlValidatorTest {

    private SafeUrlValidator validator;

    @BeforeEach
    void setUp() {
        validator = new SafeUrlValidator();
    }

    @Test
    void testValidPublicUrls() {
        assertDoesNotThrow(() -> validator.validateAndResolve("https://example.com/test"));
        assertDoesNotThrow(() -> validator.validateAndResolve("http://example.org:80/path?arg=1"));
    }

    @Test
    void testRejectsLoopbackAndPrivateHostnames() {
        assertThrows(SecurityException.class, () -> validator.validateAndResolve("http://localhost:8080/admin"));
        assertThrows(SecurityException.class, () -> validator.validateAndResolve("http://127.0.0.1/"));
        assertThrows(SecurityException.class, () -> validator.validateAndResolve("http://127.0.0.1:8080/"));
        assertThrows(SecurityException.class, () -> validator.validateAndResolve("http://internal.service.local/"));
    }

    @Test
    void testRejectsCloudMetadataAndLinkLocal() {
        assertThrows(SecurityException.class, () -> validator.validateAndResolve("http://169.254.169.254/latest/meta-data"));
        assertThrows(SecurityException.class, () -> validator.validateAndResolve("http://169.254.169.253/"));
        assertThrows(SecurityException.class, () -> validator.validateAndResolve("http://100.100.100.200/"));
    }

    @Test
    void testRejectsUserInfoAndNonStandardPorts() {
        assertThrows(SecurityException.class, () -> validator.validateAndResolve("http://admin:secret@example.com/"));
        assertThrows(SecurityException.class, () -> validator.validateAndResolve("http://example.com:22/"));
        assertThrows(SecurityException.class, () -> validator.validateAndResolve("http://example.com:3306/"));
    }

    @Test
    void testRejectsNonHttpSchemes() {
        assertThrows(SecurityException.class, () -> validator.validateAndResolve("file:///etc/passwd"));
        assertThrows(SecurityException.class, () -> validator.validateAndResolve("gopher://example.com/"));
        assertThrows(SecurityException.class, () -> validator.validateAndResolve("ftp://example.com/"));
    }

    @Test
    void testPrivateAddressRanges() throws Exception {
        InetAddress privateV4 = InetAddress.getByName("10.0.0.1");
        assertThrows(SecurityException.class, () -> validator.validateAddress(privateV4, "10.0.0.1"));

        InetAddress loopbackV4 = InetAddress.getByName("127.0.0.1");
        assertThrows(SecurityException.class, () -> validator.validateAddress(loopbackV4, "127.0.0.1"));
    }

    @Test
    void testValidateAndPin() {
        SafeUrlValidator.SafeTarget target = validator.validateAndPin("https://example.com/index.html");
        assertNotNull(target);
        assertNotNull(target.getAddress());
        assertEquals("example.com", target.getOriginalHost());
        assertEquals("https", target.getUri().getScheme());
    }

    @Test
    void testIpv6UniqueLocalAndMapped() throws Exception {
        InetAddress ula = InetAddress.getByName("fc00::1");
        assertThrows(SecurityException.class, () -> validator.validateAddress(ula, "fc00::1"));

        InetAddress ulaFd = InetAddress.getByName("fd00::1");
        assertThrows(SecurityException.class, () -> validator.validateAddress(ulaFd, "fd00::1"));

        // IPv4-mapped IPv6
        InetAddress mappedLoopback = InetAddress.getByName("::ffff:127.0.0.1");
        assertThrows(SecurityException.class, () -> validator.validateAddress(mappedLoopback, "::ffff:127.0.0.1"));

        InetAddress mappedMetadata = InetAddress.getByName("::ffff:169.254.169.254");
        assertThrows(SecurityException.class, () -> validator.validateAddress(mappedMetadata, "::ffff:169.254.169.254"));

        InetAddress mappedPrivate = InetAddress.getByName("::ffff:192.168.1.50");
        assertThrows(SecurityException.class, () -> validator.validateAddress(mappedPrivate, "::ffff:192.168.1.50"));
    }

    @Test
    void testReservedAndCgnatRanges() throws Exception {
        // CGNAT (100.64.0.0/10)
        InetAddress cgnat = InetAddress.getByName("100.64.0.1");
        assertThrows(SecurityException.class, () -> validator.validateAddress(cgnat, "100.64.0.1"));

        // Benchmark (198.18.0.0/15)
        InetAddress benchmark = InetAddress.getByName("198.18.1.1");
        assertThrows(SecurityException.class, () -> validator.validateAddress(benchmark, "198.18.1.1"));

        // Class E (240.0.0.0/4)
        InetAddress classE = InetAddress.getByName("240.0.0.1");
        assertThrows(SecurityException.class, () -> validator.validateAddress(classE, "240.0.0.1"));

        // Documentation TEST-NET-1 (192.0.2.1)
        InetAddress doc1 = InetAddress.getByName("192.0.2.1");
        assertThrows(SecurityException.class, () -> validator.validateAddress(doc1, "192.0.2.1"));
    }

    @Test
    void testDnsAnswersWithMixedPublicAndPrivateAddresses() throws Exception {
        InetAddress publicIp = InetAddress.getByName("93.184.216.34");
        InetAddress privateIp = InetAddress.getByName("10.0.0.1");
        InetAddress loopbackIp = InetAddress.getByName("127.0.0.1");
        InetAddress metadataIp = InetAddress.getByName("169.254.169.254");

        // Public + Private in DNS response must be blocked
        InetAddress[] mixedPrivate = new InetAddress[] { publicIp, privateIp };
        assertThrows(SecurityException.class, () -> validator.validateAllAddresses(mixedPrivate, "mixed.example.com"));

        // Public + Loopback in DNS response must be blocked
        InetAddress[] mixedLoopback = new InetAddress[] { publicIp, loopbackIp };
        assertThrows(SecurityException.class, () -> validator.validateAllAddresses(mixedLoopback, "rebind.example.com"));

        // Public + Metadata in DNS response must be blocked
        InetAddress[] mixedMetadata = new InetAddress[] { publicIp, metadataIp };
        assertThrows(SecurityException.class, () -> validator.validateAllAddresses(mixedMetadata, "metadata.example.com"));

        // Purely public addresses must pass
        InetAddress publicIp2 = InetAddress.getByName("93.184.216.35");
        InetAddress[] allPublic = new InetAddress[] { publicIp, publicIp2 };
        assertDoesNotThrow(() -> validator.validateAllAddresses(allPublic, "pure.example.com"));
    }

    @Test
    void testNat64PrefixAddresses() throws Exception {
        // NAT64 well-known prefix 64:ff9b::/96 with embedded private / loopback IPv4
        InetAddress nat64Loopback = InetAddress.getByName("64:ff9b::127.0.0.1");
        assertThrows(SecurityException.class, () -> validator.validateAddress(nat64Loopback, "64:ff9b::127.0.0.1"));

        InetAddress nat64Private = InetAddress.getByName("64:ff9b::192.168.1.1");
        assertThrows(SecurityException.class, () -> validator.validateAddress(nat64Private, "64:ff9b::192.168.1.1"));

        InetAddress nat64Metadata = InetAddress.getByName("64:ff9b::169.254.169.254");
        assertThrows(SecurityException.class, () -> validator.validateAddress(nat64Metadata, "64:ff9b::169.254.169.254"));
    }
}
