import { BrowserClient, defaultStackParser, Scope } from "@sentry/browser";
import { privateDataCollection } from "../core/collectionPolicy";
import type { SentryConfig } from "../core/config";
import {
  type AppDiagnostics,
  isDiagnosticAction,
  isDiagnosticArea,
} from "./activity";
import {
  apiNetworkFailureMessage,
  createApiNetworkFailureReporter,
} from "./apiNetworkFailure";
import {
  createBrowserSentryTransport,
  sanitizeBreadcrumb,
  sanitizeBrowserSentryEvent,
} from "./browserPrivacy";
import {
  createThumbnailFailureReporter,
  thumbnailFailureMessage,
} from "./thumbnailFailure";

export type { SentryPrivacyConfig } from "../core/privacyCore";
export {
  createBrowserSentryTransport,
  sanitizeBreadcrumb,
  sanitizeBrowserSentryEvent,
};

export interface WebDiagnostics extends AppDiagnostics {
  flush: () => PromiseLike<boolean>;
  dispose: () => PromiseLike<boolean>;
}

/**
 * The user's choice to share anonymous diagnostics from this device. While it
 * is off nothing is recorded or sent, and turning it off forgets the trail
 * gathered so far, so a later report carries nothing from before the choice.
 */
export interface CollectionConsent {
  readonly enabled: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
}

// The first failure of a class is an event; the rest are breadcrumbs.
function apiNetworkFailureReporter(scope: Scope, config: SentryConfig) {
  return createApiNetworkFailureReporter(
    {
      captureEvent: (tags) =>
        scope.captureEvent({
          level: "warning",
          tags: { area: "app", diagnostic_source: "api-network", ...tags },
          exception: {
            values: [
              {
                type: "ApiNetworkError",
                value: apiNetworkFailureMessage(tags.api_network_class),
              },
            ],
          },
        }),
      addBreadcrumb: (data) =>
        scope.addBreadcrumb(
          { category: "api.network", level: "warning", data },
          30,
        ),
    },
    config.origin,
    () => config.routeTemplates,
  );
}

// The first failure of each kind is an event, keeping the thrown value's
// stack (only admitted bundle frames survive the boundary); repeats are
// dropped.
function thumbnailFailureReporter(scope: Scope) {
  return createThumbnailFailureReporter({
    captureEvent: (tags, error) => {
      const captureContext = {
        level: "warning" as const,
        tags: { area: "app", diagnostic_source: "thumbnail", ...tags },
      };
      if (error instanceof Error) {
        scope.captureException(error, { captureContext });
        return;
      }
      scope.captureEvent({
        ...captureContext,
        exception: {
          values: [
            {
              type: "ThumbnailError",
              value: thumbnailFailureMessage(tags.thumbnail_stage),
            },
          ],
        },
      });
    },
  });
}

export function createBrowserDiagnostics(
  hostConfig: SentryConfig,
  consent: CollectionConsent,
): WebDiagnostics {
  // Network reports may name only the operation path templates the app
  // registers (setApiRouteTemplates); until then every route is `other`. The
  // client and transport read this copy, so both privacy passes see them.
  const config: SentryConfig = { ...hostConfig };
  const client = new BrowserClient({
    dsn: config.dsn,
    environment: config.environment,
    release: config.release,
    dist: config.dist,
    stackParser: defaultStackParser,
    transport: createBrowserSentryTransport(config),
    // A private client/scope with no SDK integrations means no automatic DOM,
    // console, network, URL, user, session, performance, or replay collection.
    integrations: [],
    traceLifecycle: "static",
    tracesSampleRate: 0,
    dataCollection: privateDataCollection(),
    sendClientReports: false,
    maxBreadcrumbs: 30,
    // Every event passes here, whichever path captured it.
    beforeSend: (event) =>
      consent.enabled() ? sanitizeBrowserSentryEvent(event, config) : null,
  });
  const scope = new Scope();
  scope.setClient(client);
  client.init();
  const network = apiNetworkFailureReporter(scope, config);
  const thumbnails = thumbnailFailureReporter(scope);
  const unsubscribe = consent.subscribe(() => {
    if (consent.enabled()) return;
    scope.clearBreadcrumbs();
    network.noteActivity();
  });
  const diagnostics: WebDiagnostics = {
    // Unconsented failures stay out of the reporter, so none uses up the
    // once-per-class event a consented failure of that class would send.
    reportApiNetworkFailure(failure) {
      if (consent.enabled()) network(failure);
    },
    // Unconsented failures stay out of the reporter too, so none uses up the
    // once-per-kind event a consented failure would send.
    reportThumbnailFailure(failure) {
      if (consent.enabled()) thumbnails(failure);
    },
    setApiRouteTemplates: (routes) => {
      config.routeTemplates = new Set(routes);
    },
    clearBreadcrumbs() {
      scope.clearBreadcrumbs();
      network.noteActivity();
    },
    addBreadcrumb({ area, action }) {
      if (!consent.enabled()) return;
      if (!isDiagnosticArea(area) || !isDiagnosticAction(action)) return;
      scope.addBreadcrumb(
        { category: "app.activity", data: { area, action } },
        30,
      );
      // Logged failures add `error` crumbs during an outage; only user
      // activity starts a new run of network crumbs.
      if (action !== "error") network.noteActivity();
    },
    captureError(error, context) {
      const tags = { area: context.area, diagnostic_source: context.source };
      if (error instanceof Error) {
        scope.captureException(error, { captureContext: { tags } });
      } else if (context.source === "boundary") {
        scope.captureEvent({
          tags,
          exception: {
            values: [
              { type: "Error", value: "Application error (message omitted)" },
            ],
          },
        });
      }
    },
    setApiVersion: (version) => scope.setTag("api_version", String(version)),
    flush: () => client.flush(2000),
    dispose() {
      unsubscribe();
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
      window.removeEventListener("pagehide", onPageHide);
      return client.close(2000);
    },
  };
  const onError = (event: ErrorEvent) =>
    diagnostics.captureError(event.error, {
      area: "app",
      source: "unhandled-error",
    });
  const onRejection = (event: PromiseRejectionEvent) =>
    diagnostics.captureError(event.reason, {
      area: "app",
      source: "unhandled-rejection",
    });
  const onPageHide = () => {
    void Promise.resolve(client.flush(2000)).catch(() => undefined);
  };
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  window.addEventListener("pagehide", onPageHide);
  return diagnostics;
}
