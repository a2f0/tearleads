import type { ClientOptions } from "@sentry/core";
import { createBrowserSentryTransport } from "./browserPrivacy";
import type { SentryPrivacyConfig } from "./privacyCore";
import { createServerSentryTransport } from "./serverPrivacy";

export function createPrivateSentryTransport(
  config: SentryPrivacyConfig,
): ClientOptions["transport"] {
  return config.runtime
    ? createServerSentryTransport(config)
    : createBrowserSentryTransport(config);
}
