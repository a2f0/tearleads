import type { ErrorEvent, Event } from "@sentry/core";
import {
  sanitizeBreadcrumb,
  sanitizeBrowserSentryEvent,
} from "../client/browserPrivacy";
import type { SentryPrivacyConfig } from "../core/privacyCore";
import { sanitizeServerSentryEvent } from "../server/serverPrivacy";

export type { SentryPrivacyConfig };
export { sanitizeBreadcrumb };

// Reconstruct from an allowlist, rather than trying to redact known secrets.
// Error messages are untrusted: clients can contain decrypted content and API
// drivers can include credentials, SQL values, and request data.
export function sanitizeSentryEvent(
  event: Event,
  config: SentryPrivacyConfig,
): ErrorEvent | null {
  return config.runtime
    ? sanitizeServerSentryEvent(event, config)
    : sanitizeBrowserSentryEvent(event, config);
}
