import type { ClientOptions } from "@sentry/core";
import { createBrowserSentryTransport } from "../client/browserPrivacy";
import type { SentryPrivacyConfig } from "../core/privacyCore";
import { createServerSentryTransport } from "../server/serverPrivacy";

export function createPrivateSentryTransport(
  config: SentryPrivacyConfig,
): ClientOptions["transport"] {
  return config.runtime
    ? createServerSentryTransport(config)
    : createBrowserSentryTransport(config);
}
