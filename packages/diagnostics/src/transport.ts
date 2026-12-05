import type { ClientOptions } from "@sentry/core";
import { API_VOLATILE_POOL_TAGS } from "./apiDiagnostics";
import { createDiscardReports } from "./discardReports";
import { type SentryPrivacyConfig, sanitizeSentryEvent } from "./privacy";
import { createScopedSentryTransport } from "./transportCore";

export function createPrivateSentryTransport(
  config: SentryPrivacyConfig,
): ClientOptions["transport"] {
  return createScopedSentryTransport({
    budgetResetMs: config.budgetResetMs,
    createDiscards: config.runtime === "api" ? createDiscardReports : undefined,
    sanitize: (event) => sanitizeSentryEvent(event, config),
    volatileTags: config.runtime === "api" ? API_VOLATILE_POOL_TAGS : undefined,
  });
}
