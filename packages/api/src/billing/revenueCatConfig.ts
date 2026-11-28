/**
 * Shared RevenueCat REST configuration. The management-URL lookup
 * (revenueCatApi.ts) and the Stripe association (revenueCatStripeAssociation.ts)
 * deliberately consume the SAME v2 credentials — a contract the billing docs
 * state explicitly — so the env key names and API origin live here rather than
 * being duplicated per module, where a rename could silently drift apart.
 */

/** RevenueCat REST API v2 secret key (`sk_…`). */
const REVENUECAT_V2_SECRET_KEY_ENV = "REVENUECAT_V2_SECRET_KEY";
/** RevenueCat project id (`proj…`); v2 paths are project-scoped. */
const REVENUECAT_PROJECT_ID_ENV = "REVENUECAT_PROJECT_ID";

/**
 * Opts a tier into applying RevenueCat's SANDBOX-environment webhook events.
 * Absent or anything other than `true` keeps the tier production-only.
 */
const REVENUECAT_ALLOW_SANDBOX_EVENTS_ENV = "REVENUECAT_ALLOW_SANDBOX_EVENTS";

/** RevenueCat serves relative `next_page` paths (e.g. `/v2/…`) off this origin. */
export const REVENUECAT_API_ORIGIN = "https://api.revenuecat.com";

/**
 * Whether this tier grants sync from RevenueCat events marked `SANDBOX`.
 *
 * A StoreKit-sandbox, TestFlight, or Play internal-testing purchase costs the
 * tester nothing but produces a webhook event otherwise identical to a paid
 * one — same type, same entitlement, same subscriber attributes. A tier that
 * applies them hands out real sync and provisions real seats for free, so this
 * fails closed: only a tier that explicitly sets the flag (staging, where
 * native purchases are exercised) accepts them.
 */
export function allowsRevenueCatSandboxEvents(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env[REVENUECAT_ALLOW_SANDBOX_EVENTS_ENV]?.trim() === "true";
}

/**
 * Reads the v2 credential pair, or null when either half is absent — callers
 * treat an incomplete pair as "integration not configured" rather than
 * attempting a request that would certainly fail.
 */
export function readRevenueCatV2Credentials(
  env: NodeJS.ProcessEnv = process.env,
): { secretKey: string; projectId: string } | null {
  const secretKey = env[REVENUECAT_V2_SECRET_KEY_ENV]?.trim();
  const projectId = env[REVENUECAT_PROJECT_ID_ENV]?.trim();
  return secretKey && projectId ? { secretKey, projectId } : null;
}

function hasUnsafeUrlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/.test(value);
}

/** Validates an outbound management URL (HTTPS, no credentials or control chars). */
export function isSafeRevenueCatManagementUrl(raw: string): boolean {
  if (hasUnsafeUrlChar(raw)) return false;
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export type RevenueCatNextPageCursor =
  | { readonly kind: "done" }
  | { readonly kind: "invalid" }
  | { readonly kind: "next"; readonly path: string };

/** Validates a RevenueCat v2 relative `next_page` cursor against API origin and `/v2/`. */
export function parseSafeRevenueCatNextPageCursor(
  raw: string | undefined,
): RevenueCatNextPageCursor {
  if (!raw) return { kind: "done" };
  if (!raw.startsWith("/v2/") || hasUnsafeUrlChar(raw)) {
    return { kind: "invalid" };
  }
  try {
    const parsed = new URL(raw, REVENUECAT_API_ORIGIN);
    return parsed.origin === REVENUECAT_API_ORIGIN &&
      parsed.pathname.startsWith("/v2/") &&
      !/%(?:2e|2f|5c)/i.test(parsed.pathname)
      ? { kind: "next", path: `${parsed.pathname}${parsed.search}` }
      : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}
