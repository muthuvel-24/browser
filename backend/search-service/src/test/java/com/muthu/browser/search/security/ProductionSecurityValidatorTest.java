package com.muthu.browser.search.security;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.Mockito;
import org.springframework.core.env.Environment;

import static org.junit.jupiter.api.Assertions.*;

class ProductionSecurityValidatorTest {

    private ProductionSecurityValidator validator;
    private Environment environment;

    @BeforeEach
    void setUp() {
        environment = Mockito.mock(Environment.class);
        validator = new ProductionSecurityValidator(environment);
    }

    @Test
    void testPassesInDevelopmentModeWithDefaults() {
        validator.setCrawlerSecretKey("muthu-local-secret-crawler-key");
        validator.setDbPassword("postgres");
        validator.setDdlAuto("update");

        // In dev mode (isProduction = false), should not throw
        assertDoesNotThrow(() -> validator.validateConfiguration(false));
    }

    @Test
    void testFailsInProductionWhenCrawlerSecretMissing() {
        validator.setCrawlerSecretKey("");
        validator.setDbPassword("StrongProductionDbPass#2026_Secure!");
        validator.setDdlAuto("validate");

        IllegalStateException ex = assertThrows(IllegalStateException.class,
                () -> validator.validateConfiguration(true));
        assertTrue(ex.getMessage().contains("CRAWLER_SECRET_KEY is missing"));
    }

    @Test
    void testFailsInProductionWhenCrawlerSecretTooShort() {
        validator.setCrawlerSecretKey("short-secret-key");
        validator.setDbPassword("StrongProductionDbPass#2026_Secure!");
        validator.setDdlAuto("validate");

        IllegalStateException ex = assertThrows(IllegalStateException.class,
                () -> validator.validateConfiguration(true));
        assertTrue(ex.getMessage().contains("must be at least 32 characters"));
    }

    @Test
    void testFailsInProductionWhenCrawlerSecretIsDefaultPlaceholder() {
        validator.setCrawlerSecretKey("muthu-local-secret-crawler-key-32-chars-long");
        validator.setDbPassword("StrongProductionDbPass#2026_Secure!");
        validator.setDdlAuto("validate");

        // Exactly the placeholder
        validator.setCrawlerSecretKey("muthu-local-secret-crawler-key");
        assertThrows(IllegalStateException.class, () -> validator.validateConfiguration(true));
    }

    @Test
    void testFailsInProductionWhenDbPasswordIsDefault() {
        validator.setCrawlerSecretKey("very-long-production-crawler-secret-key-32-bytes");
        validator.setDbPassword("postgres");
        validator.setDdlAuto("validate");

        IllegalStateException ex = assertThrows(IllegalStateException.class,
                () -> validator.validateConfiguration(true));
        assertTrue(ex.getMessage().contains("Database password cannot be empty or default"));
    }

    @Test
    void testFailsInProductionWhenDdlAutoIsUpdate() {
        validator.setCrawlerSecretKey("very-long-production-crawler-secret-key-32-bytes");
        validator.setDbPassword("StrongProductionDbPass#2026_Secure!");
        validator.setDdlAuto("update");

        IllegalStateException ex = assertThrows(IllegalStateException.class,
                () -> validator.validateConfiguration(true));
        assertTrue(ex.getMessage().contains("Hibernate ddl-auto cannot be 'update'"));
    }

    @Test
    void testPassesInProductionWithStrongConfiguration() {
        validator.setCrawlerSecretKey("super-secret-crawler-key-for-production-min-32-chars");
        validator.setDbPassword("StrongProductionDbPass#2026_Secure!");
        validator.setDdlAuto("validate");

        assertDoesNotThrow(() -> validator.validateConfiguration(true));
    }

    @Test
    void testValidateOnStartupFailsWhenProdProfileActiveAndSecretMissing() {
        Mockito.when(environment.acceptsProfiles(Mockito.any(org.springframework.core.env.Profiles.class))).thenAnswer(inv -> {
            org.springframework.core.env.Profiles p = inv.getArgument(0);
            return p != null && (p.toString().contains("prod") || p.toString().contains("production"));
        });
        validator.setCrawlerSecretKey("");
        validator.setDbPassword("StrongProductionDbPass#2026_Secure!");
        validator.setDdlAuto("validate");

        IllegalStateException ex = assertThrows(IllegalStateException.class, () -> validator.validateOnStartup());
        assertTrue(ex.getMessage().contains("CRAWLER_SECRET_KEY is missing"));
    }

    @Test
    void testValidateOnStartupFailsWhenMuthuEnvironmentProduction() {
        Mockito.when(environment.acceptsProfiles(Mockito.any(org.springframework.core.env.Profiles.class))).thenReturn(false);
        Mockito.when(environment.getProperty("muthu.environment")).thenReturn("production");
        validator.setCrawlerSecretKey("super-secret-crawler-key-for-production-min-32-chars");
        validator.setDbPassword("postgres");
        validator.setDdlAuto("validate");

        IllegalStateException ex = assertThrows(IllegalStateException.class, () -> validator.validateOnStartup());
        assertTrue(ex.getMessage().contains("Database password cannot be empty or default"));
    }

    @Test
    void testValidateOnStartupPassesInDevelopmentMode() {
        Mockito.when(environment.acceptsProfiles(Mockito.any(org.springframework.core.env.Profiles.class))).thenAnswer(inv -> {
            org.springframework.core.env.Profiles p = inv.getArgument(0);
            return p != null && (p.toString().contains("dev") || p.toString().contains("development"));
        });
        Mockito.when(environment.getProperty("muthu.environment")).thenReturn("development");
        validator.setCrawlerSecretKey("muthu-local-secret-crawler-key");
        validator.setDbPassword("postgres");
        validator.setDdlAuto("update");

        assertDoesNotThrow(() -> validator.validateOnStartup());
    }

    @Test
    void testValidateOnStartupFailsWhenAccidentalStartupWithDefaultCrawlerKeyInProduction() {
        Mockito.when(environment.acceptsProfiles(Mockito.any(org.springframework.core.env.Profiles.class))).thenAnswer(inv -> {
            org.springframework.core.env.Profiles p = inv.getArgument(0);
            return p != null && (p.toString().contains("prod") || p.toString().contains("production"));
        });
        // Accidental default key fallback from application.properties
        validator.setCrawlerSecretKey("muthu-local-secret-crawler-key");
        validator.setDbPassword("StrongProductionDbPass#2026_Secure!");
        validator.setDdlAuto("validate");

        IllegalStateException ex = assertThrows(IllegalStateException.class, () -> validator.validateOnStartup());
        assertTrue(ex.getMessage().contains("Insecure default crawler key detected"));
    }

    @Test
    void testFailsInProductionWhenDdlAutoIsCreateDrop() {
        validator.setCrawlerSecretKey("super-secret-crawler-key-for-production-min-32-chars");
        validator.setDbPassword("StrongProductionDbPass#2026_Secure!");
        validator.setDdlAuto("create-drop");

        IllegalStateException ex = assertThrows(IllegalStateException.class,
                () -> validator.validateConfiguration(true));
        assertTrue(ex.getMessage().contains("Hibernate ddl-auto cannot be 'update' or 'create-drop'"));
    }

    // ── Gate 1: Fail-Closed Profile Configuration Tests ──

    @Test
    void testGate1Case1NoActiveProfileFailsClosedWhenSecretsAbsent() {
        // Case 1: No active Spring profile, crawler and database secrets absent
        Mockito.when(environment.acceptsProfiles(Mockito.any(org.springframework.core.env.Profiles.class))).thenReturn(false);
        Mockito.when(environment.getProperty("muthu.environment")).thenReturn(null);

        validator.setCrawlerSecretKey("");
        validator.setDbPassword("");
        validator.setDdlAuto("validate");

        IllegalStateException ex = assertThrows(IllegalStateException.class, () -> validator.validateOnStartup());
        assertTrue(ex.getMessage().contains("CRAWLER_SECRET_KEY is missing"), "Must fail-closed on default profile with missing secrets");
    }

    @Test
    void testGate1Case2ExplicitDevProfilePassesWithDevDefaults() {
        // Case 2: Explicit development profile
        Mockito.when(environment.acceptsProfiles(Mockito.any(org.springframework.core.env.Profiles.class))).thenAnswer(inv -> {
            org.springframework.core.env.Profiles p = inv.getArgument(0);
            return p != null && (p.toString().contains("dev") || p.toString().contains("development"));
        });
        Mockito.when(environment.getProperty("muthu.environment")).thenReturn("dev");

        validator.setCrawlerSecretKey("muthu-local-secret-crawler-key");
        validator.setDbPassword("postgres");
        validator.setDdlAuto("update");

        assertDoesNotThrow(() -> validator.validateOnStartup());
    }

    @Test
    void testGate1Case3ExplicitProdProfileFailsWhenSecretsAbsent() {
        // Case 3: Explicit prod profile, with secrets absent
        Mockito.when(environment.acceptsProfiles(Mockito.any(org.springframework.core.env.Profiles.class))).thenAnswer(inv -> {
            org.springframework.core.env.Profiles p = inv.getArgument(0);
            return p != null && p.toString().contains("prod");
        });
        Mockito.when(environment.getProperty("muthu.environment")).thenReturn("production");

        validator.setCrawlerSecretKey("");
        validator.setDbPassword("");
        validator.setDdlAuto("validate");

        assertThrows(IllegalStateException.class, () -> validator.validateOnStartup());
    }

    @Test
    void testGate1Case4ExplicitProdProfilePassesWithValidSecrets() {
        // Case 4: Explicit prod profile, with valid secrets
        Mockito.when(environment.acceptsProfiles(Mockito.any(org.springframework.core.env.Profiles.class))).thenAnswer(inv -> {
            org.springframework.core.env.Profiles p = inv.getArgument(0);
            return p != null && p.toString().contains("prod");
        });
        Mockito.when(environment.getProperty("muthu.environment")).thenReturn("production");

        validator.setCrawlerSecretKey("production-grade-crawler-secret-key-32-chars-long");
        validator.setDbPassword("VeryStrongDbPassword#2026_Prod!");
        validator.setDdlAuto("validate");

        assertDoesNotThrow(() -> validator.validateOnStartup());
    }

    @Test
    void testGate1Case5MistypedOrUnknownProfileFailsClosed() {
        // Case 5: Mistyped profile (e.g. "prd", "staging")
        Mockito.when(environment.acceptsProfiles(Mockito.any(org.springframework.core.env.Profiles.class))).thenReturn(false);
        Mockito.when(environment.getProperty("muthu.environment")).thenReturn("prd");

        validator.setCrawlerSecretKey("");
        validator.setDbPassword("");
        validator.setDdlAuto("validate");

        IllegalStateException ex = assertThrows(IllegalStateException.class, () -> validator.validateOnStartup());
        assertTrue(ex.getMessage().contains("CRAWLER_SECRET_KEY is missing"), "Mistyped profile must fail-closed");
    }

    @Test
    void testConfigurationFilenamesExistMatchingProfiles() {
        // Verify application.properties, application-dev.properties, application-prod.properties exist on classpath
        assertNotNull(getClass().getResource("/application.properties"), "application.properties must exist");
        assertNotNull(getClass().getResource("/application-dev.properties"), "application-dev.properties must exist");
        assertNotNull(getClass().getResource("/application-prod.properties"), "application-prod.properties must exist");
    }

    // ── Finding 1 Regression Tests: No Bypass for 'test' Profile & Conflicting Indicators ──

    @Test
    void testFinding1TestProfileWithSecretsMissingFailsClosed() {
        // Finding 1 regression: "test" profile must NOT bypass production validation
        Mockito.when(environment.acceptsProfiles(Mockito.any(org.springframework.core.env.Profiles.class))).thenAnswer(inv -> {
            org.springframework.core.env.Profiles p = inv.getArgument(0);
            return p != null && p.toString().contains("test");
        });
        Mockito.when(environment.getProperty("muthu.environment")).thenReturn("test");

        validator.setCrawlerSecretKey("");
        validator.setDbPassword("");
        validator.setDdlAuto("validate");

        IllegalStateException ex = assertThrows(IllegalStateException.class, () -> validator.validateOnStartup());
        assertTrue(ex.getMessage().contains("CRAWLER_SECRET_KEY is missing"),
                "A profile named 'test' must NOT bypass production validation when secrets are missing");
    }

    @Test
    void testFinding1ConflictingIndicatorsProductionOverridesDevelopment() {
        // Both dev profile and production environment indicator present
        Mockito.when(environment.acceptsProfiles(Mockito.any(org.springframework.core.env.Profiles.class))).thenAnswer(inv -> {
            org.springframework.core.env.Profiles p = inv.getArgument(0);
            return p != null && (p.toString().contains("dev") || p.toString().contains("prod"));
        });
        Mockito.when(environment.getProperty("muthu.environment")).thenReturn("production");

        // Dev placeholder key should fail because production indicator is active
        validator.setCrawlerSecretKey("muthu-local-secret-crawler-key");
        validator.setDbPassword("postgres");
        validator.setDdlAuto("update");

        IllegalStateException ex = assertThrows(IllegalStateException.class, () -> validator.validateOnStartup());
        assertTrue(ex.getMessage().contains("Conflicting configuration detected") ||
                   ex.getMessage().contains("Insecure default crawler key detected") ||
                   ex.getMessage().contains("Database password cannot be empty or default"),
                "Production indicator must override development defaults and fail closed");
    }

    @Test
    void testNoActiveProfileWithEnvironmentDevelopmentFailsClosedWhenSecretsMissing() {
        // No active Spring profile, but muthu.environment=development is set
        Mockito.when(environment.acceptsProfiles(Mockito.any(org.springframework.core.env.Profiles.class))).thenReturn(false);
        Mockito.when(environment.getProperty("muthu.environment")).thenReturn("development");

        validator.setCrawlerSecretKey("");
        validator.setDbPassword("");
        validator.setDdlAuto("validate");

        IllegalStateException ex = assertThrows(IllegalStateException.class, () -> validator.validateOnStartup());
        assertTrue(ex.getMessage().contains("CRAWLER_SECRET_KEY is missing"),
                "muthu.environment=development without an active dev profile must NOT bypass production validation");
    }

    @Test
    void testUnknownActiveProfileWithEnvironmentDevelopmentFailsClosedWhenSecretsMissing() {
        // Unknown profile (e.g. 'custom' or 'staging'), with muthu.environment=development
        Mockito.when(environment.acceptsProfiles(Mockito.any(org.springframework.core.env.Profiles.class))).thenReturn(false);
        Mockito.when(environment.getProperty("muthu.environment")).thenReturn("development");

        validator.setCrawlerSecretKey("");
        validator.setDbPassword("");
        validator.setDdlAuto("validate");

        IllegalStateException ex = assertThrows(IllegalStateException.class, () -> validator.validateOnStartup());
        assertTrue(ex.getMessage().contains("CRAWLER_SECRET_KEY is missing"),
                "Unknown profile with muthu.environment=development must NOT bypass validation");
    }

    @Test
    void testExplicitDevelopmentProfilePassesWithDevDefaults() {
        // Explicit 'development' profile name with separate development opt-in
        Mockito.when(environment.acceptsProfiles(Mockito.any(org.springframework.core.env.Profiles.class))).thenAnswer(inv -> {
            org.springframework.core.env.Profiles p = inv.getArgument(0);
            return p != null && p.toString().contains("development");
        });
        Mockito.when(environment.getProperty("muthu.environment")).thenReturn("development");

        validator.setCrawlerSecretKey("muthu-local-secret-crawler-key");
        validator.setDbPassword("postgres");
        validator.setDdlAuto("update");

        assertDoesNotThrow(() -> validator.validateOnStartup());
    }

    @Test
    void testDevProfileWithoutDevOptInFailsClosedWhenSecretsMissing() {
        // 'dev' profile is active, but NO separate development opt-in property is present
        Mockito.when(environment.acceptsProfiles(Mockito.any(org.springframework.core.env.Profiles.class))).thenAnswer(inv -> {
            org.springframework.core.env.Profiles p = inv.getArgument(0);
            return p != null && p.toString().contains("dev");
        });
        Mockito.when(environment.getProperty("muthu.environment")).thenReturn(null);
        Mockito.when(environment.getProperty("muthu.development.allow-insecure-defaults")).thenReturn(null);

        validator.setCrawlerSecretKey("");
        validator.setDbPassword("");
        validator.setDdlAuto("validate");

        IllegalStateException ex = assertThrows(IllegalStateException.class, () -> validator.validateOnStartup());
        assertTrue(ex.getMessage().contains("CRAWLER_SECRET_KEY is missing"),
                "Dev profile without separate development opt-in must NOT bypass production validation");
    }

    @Test
    void testProductionDeploymentWithAccidentalDevProfileFailsImmediatelyWithConflict() {
        // Production environment variable set (e.g. ENVIRONMENT=production), but someone activated dev profile
        Mockito.when(environment.acceptsProfiles(Mockito.any(org.springframework.core.env.Profiles.class))).thenAnswer(inv -> {
            org.springframework.core.env.Profiles p = inv.getArgument(0);
            return p != null && p.toString().contains("dev");
        });
        Mockito.when(environment.getProperty("ENVIRONMENT")).thenReturn("production");

        validator.setCrawlerSecretKey("muthu-local-secret-crawler-key");
        validator.setDbPassword("postgres");
        validator.setDdlAuto("update");

        IllegalStateException ex = assertThrows(IllegalStateException.class, () -> validator.validateOnStartup());
        assertTrue(ex.getMessage().contains("Conflicting configuration detected"),
                "Active production indicator with dev profile must abort immediately with conflict error");
    }

    @Test
    void testActualSpringBootContextRunnerFailsWhenProdProfileMissingSecrets() {
        new org.springframework.boot.test.context.runner.ApplicationContextRunner()
                .withUserConfiguration(ProductionSecurityValidator.class)
                .withPropertyValues(
                        "spring.profiles.active=prod",
                        "spring.datasource.url=jdbc:postgresql://127.0.0.1:5432/muthu_search",
                        "spring.datasource.username=muthu_app"
                )
                .run(context -> {
                    org.assertj.core.api.Assertions.assertThat(context).hasFailed();
                    org.assertj.core.api.Assertions.assertThat(context.getStartupFailure())
                            .hasRootCauseInstanceOf(IllegalStateException.class);
                    org.assertj.core.api.Assertions.assertThat(context.getStartupFailure().getCause())
                            .hasMessageContaining("CRAWLER_SECRET_KEY is missing");
                });
    }

    @Test
    void testActualSpringBootContextRunnerSucceedsWithDevProfileAndDevOptIn() {
        new org.springframework.boot.test.context.runner.ApplicationContextRunner()
                .withUserConfiguration(ProductionSecurityValidator.class)
                .withPropertyValues(
                        "spring.profiles.active=dev",
                        "muthu.environment=development",
                        "crawler.api.secret-key=muthu-local-secret-crawler-key",
                        "spring.datasource.password=postgres",
                        "spring.jpa.hibernate.ddl-auto=update"
                )
                .run(context -> {
                    org.assertj.core.api.Assertions.assertThat(context).hasNotFailed();
                    org.assertj.core.api.Assertions.assertThat(context).hasSingleBean(ProductionSecurityValidator.class);
                });
    }

    @Test
    void testActualSpringBootContextRunnerFailsWhenDevProfileActivatedWithoutOptInAndMissingSecrets() {
        new org.springframework.boot.test.context.runner.ApplicationContextRunner()
                .withUserConfiguration(ProductionSecurityValidator.class)
                .withPropertyValues(
                        "spring.profiles.active=dev",
                        "spring.datasource.url=jdbc:postgresql://127.0.0.1:5432/muthu_search",
                        "spring.datasource.username=muthu_app"
                )
                .run(context -> {
                    org.assertj.core.api.Assertions.assertThat(context).hasFailed();
                    org.assertj.core.api.Assertions.assertThat(context.getStartupFailure())
                            .hasRootCauseInstanceOf(IllegalStateException.class);
                    org.assertj.core.api.Assertions.assertThat(context.getStartupFailure().getCause())
                            .hasMessageContaining("CRAWLER_SECRET_KEY is missing");
                });
    }

    @Test
    void testActualSpringBootContextRunnerFailsWhenNoProfileAndEnvDevWithMissingSecrets() {
        new org.springframework.boot.test.context.runner.ApplicationContextRunner()
                .withUserConfiguration(ProductionSecurityValidator.class)
                .withPropertyValues(
                        "muthu.environment=development",
                        "spring.datasource.url=jdbc:postgresql://127.0.0.1:5432/muthu_search",
                        "spring.datasource.username=muthu_app"
                )
                .run(context -> {
                    org.assertj.core.api.Assertions.assertThat(context).hasFailed();
                    org.assertj.core.api.Assertions.assertThat(context.getStartupFailure())
                            .hasRootCauseInstanceOf(IllegalStateException.class);
                    org.assertj.core.api.Assertions.assertThat(context.getStartupFailure().getCause())
                            .hasMessageContaining("CRAWLER_SECRET_KEY is missing");
                });
    }

    @Test
    void testActualSpringBootContextRunnerFailsWhenProdIndicatorConflictsWithDevProfile() {
        new org.springframework.boot.test.context.runner.ApplicationContextRunner()
                .withUserConfiguration(ProductionSecurityValidator.class)
                .withPropertyValues(
                        "spring.profiles.active=dev",
                        "muthu.environment=production",
                        "crawler.api.secret-key=super-secret-crawler-key-for-production-min-32-chars",
                        "spring.datasource.password=StrongProductionDbPass#2026_Secure!",
                        "spring.jpa.hibernate.ddl-auto=validate"
                )
                .run(context -> {
                    org.assertj.core.api.Assertions.assertThat(context).hasFailed();
                    org.assertj.core.api.Assertions.assertThat(context.getStartupFailure())
                            .hasRootCauseInstanceOf(IllegalStateException.class);
                    org.assertj.core.api.Assertions.assertThat(context.getStartupFailure().getCause())
                            .hasMessageContaining("Conflicting configuration detected");
                });
    }
}
