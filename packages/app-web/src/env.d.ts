declare namespace NodeJS {
  interface ProcessEnv {
    BUN_PUBLIC_API_BASE_URL?: string;
    /** Build identity, stamped by scripts/lib/withBuildInfoEnv.sh. */
    BUN_PUBLIC_APP_VERSION?: string;
    BUN_PUBLIC_APP_VARIANT?: string;
    /** The engine worker's file, set by scripts/buildApp.ts; unset in development. */
    BUN_PUBLIC_ENGINE_WORKER_URL?: string;
    BUN_PUBLIC_NAVIGATION_MODE?: string;
    BUN_PUBLIC_GIT_SHA?: string;
    /** The page core's file, set by scripts/buildApp.ts; unset in development. */
    BUN_PUBLIC_PAGE_CORE_URL?: string;
    BUN_PUBLIC_PACKAGE_VERSIONS?: string;
    /** Stripe publishable key for the direct checkout Payment Element. */
    BUN_PUBLIC_STRIPE_PUBLISHABLE_KEY?: string;
    BUN_PUBLIC_SENTRY_DSN?: string;
    BUN_PUBLIC_SENTRY_ENVIRONMENT?: string;
    BUN_PUBLIC_SENTRY_COMMIT?: string;
    BUN_PUBLIC_SHOW_TEST_SYSTEM_WARNING?: string;
    /** Optional Gate 3 transparency trust manifest JSON for this deployment tier. */
    BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON?: string;
    BUN_PUBLIC_WS_URL?: string;
  }
}
