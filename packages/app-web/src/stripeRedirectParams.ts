const STRIPE_REDIRECT_QUERY_KEYS = [
  "payment_intent",
  "payment_intent_client_secret",
  "redirect_status",
] as const;

/**
 * Removes Stripe 3-D Secure return query parameters (including the sensitive
 * `payment_intent_client_secret`) from the browser URL via `replaceState` so
 * they never persist in history, Referer headers, or telemetry breadcrumbs.
 */
export function stripStripeRedirectParams(
  loc: Pick<Location, "href"> | undefined = globalThis.location,
  hist:
    | Pick<History, "replaceState" | "state">
    | undefined = globalThis.history,
): void {
  if (!loc?.href || !hist?.replaceState) {
    return;
  }
  try {
    const url = new URL(loc.href);
    let changed = false;
    for (const key of STRIPE_REDIRECT_QUERY_KEYS) {
      if (url.searchParams.has(key)) {
        url.searchParams.delete(key);
        changed = true;
      }
    }
    if (changed) {
      hist.replaceState(
        hist.state,
        "",
        `${url.pathname}${url.search}${url.hash}`,
      );
    }
  } catch {
    // Ignore unparseable window locations outside standard browser contexts.
  }
}
