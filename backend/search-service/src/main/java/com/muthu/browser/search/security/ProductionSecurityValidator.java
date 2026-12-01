package com.muthu.browser.search.security;

import jakarta.annotation.PostConstruct;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.core.env.Environment;
import org.springframework.core.env.Profiles;
import org.springframework.stereotype.Component;

import java.util.Set;

/**
 * Validates backend secrets and database configuration during application startup.
 * Enforces strong production secrets and prevents startup with insecure defaults in production.
 */
@Component
public class ProductionSecurityValidator {

    private static final Logger log = LoggerFactory.getLogger(ProductionSecurityValidator.class);

    private static final Set<String> INSECURE_KEY_PLACEHOLDERS = Set.of(
            "muthu-local-secret-crawler-key",
            "muthu-dev-crawler-key-only",
            "default",
            "secret",
            "password",
            "123456"
    );

    private final Environment environment;

    @Value("${crawler.api.secret-key:}")
    private String crawlerSecretKey;

    @Value("${spring.datasource.password:}")
    private String dbPassword;

    @Value("${spring.jpa.hibernate.ddl-auto:update}")
    private String ddlAuto;

    public ProductionSecurityValidator(Environment environment) {
        this.environment = environment;
    }

    @PostConstruct
    @EventListener(ApplicationReadyEvent.class)
    public void validateOnStartup() {
        // Safe fail-closed logic:
        // 1. Detect any active production indicator
        boolean explicitProd = environment.acceptsProfiles(Profiles.of("prod", "production")) ||
                "production".equalsIgnoreCase(environment.getProperty("muthu.environment")) ||
                "prod".equalsIgnoreCase(environment.getProperty("muthu.environment")) ||
                "production".equalsIgnoreCase(environment.getProperty("ENVIRONMENT")) ||
                "prod".equalsIgnoreCase(environment.getProperty("ENVIRONMENT")) ||
                "production".equalsIgnoreCase(environment.getProperty("ENV")) ||
                "prod".equalsIgnoreCase(environment.getProperty("ENV")) ||
                "true".equalsIgnoreCase(environment.getProperty("muthu.production"));

        // 2. Detect active development Spring profile
        boolean explicitDevProfile = environment.acceptsProfiles(Profiles.of("dev", "development"));

        // 3. Detect separate explicit development opt-in
        boolean explicitDevOptIn = "development".equalsIgnoreCase(environment.getProperty("muthu.environment")) ||
                "dev".equalsIgnoreCase(environment.getProperty("muthu.environment")) ||
                "true".equalsIgnoreCase(environment.getProperty("muthu.development.allow-insecure-defaults"));

        // 4. Fail closed immediately upon conflicting indicators
        if (explicitProd && (explicitDevProfile || explicitDevOptIn)) {
            throw new IllegalStateException("Startup aborted: Conflicting configuration detected: production indicators are active while development profile/opt-in is set.");
        }

        // 5. Require BOTH explicit dev profile AND separate dev opt-in to enter development mode
        boolean isDevelopment = explicitDevProfile && explicitDevOptIn && !explicitProd;
        boolean isProduction = !isDevelopment;

        validateConfiguration(isProduction);
    }

    /**
     * Package-private validator method accessible for direct unit testing.
     * @param isProduction true if running in production mode (requires strong secrets)
     */
    void validateConfiguration(boolean isProduction) {
        if (!isProduction) {
            if (INSECURE_KEY_PLACEHOLDERS.contains(crawlerSecretKey)) {
                log.warn("[SECURITY NOTICE] Running with local development crawler API key. A strong CRAWLER_SECRET_KEY is required in production.");
            }
            return;
        }

        // Production / Non-Dev Fail-Closed Validation 1: Crawler API Secret
        if (crawlerSecretKey == null || crawlerSecretKey.isBlank()) {
            throw new IllegalStateException("Startup aborted: Required environment variable CRAWLER_SECRET_KEY is missing. In non-dev profiles, a strong secret is mandatory.");
        }

        if (INSECURE_KEY_PLACEHOLDERS.contains(crawlerSecretKey.toLowerCase())) {
            throw new IllegalStateException("Startup aborted: Insecure default crawler key detected. Please configure a unique secret.");
        }

        if (crawlerSecretKey.length() < 32) {
            throw new IllegalStateException("Startup aborted: CRAWLER_SECRET_KEY must be at least 32 characters long for production security.");
        }

        // Production / Non-Dev Fail-Closed Validation 2: Database Password
        if (dbPassword == null || dbPassword.isBlank() || "postgres".equalsIgnoreCase(dbPassword)) {
            throw new IllegalStateException("Startup aborted: Database password cannot be empty or default 'postgres' in non-dev environments.");
        }

        // Production / Non-Dev Fail-Closed Validation 3: Safe DDL Strategy
        if ("update".equalsIgnoreCase(ddlAuto) || "create-drop".equalsIgnoreCase(ddlAuto)) {
            throw new IllegalStateException("Startup aborted: Hibernate ddl-auto cannot be 'update' or 'create-drop' in non-dev profiles. Use 'validate' or managed migrations.");
        }

        log.info("[Security] Production secrets and configuration validated successfully.");
    }

    public void setCrawlerSecretKey(String key) {
        this.crawlerSecretKey = key;
    }

    public void setDbPassword(String password) {
        this.dbPassword = password;
    }

    public void setDdlAuto(String ddlAuto) {
        this.ddlAuto = ddlAuto;
    }
}
