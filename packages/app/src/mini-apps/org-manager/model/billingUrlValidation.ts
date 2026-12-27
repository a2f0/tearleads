import { isSafeHttpsUrl } from "../../../utils/safeHttpsUrl";

/**
 * Client-side URL validation for billing redirects and external links so a
 * compromised or misconfigured response cannot invoke `javascript:`, `data:`,
 * `file:`, credentialed URLs, or non-Stripe hosts during checkout navigation.
 */

export function isValidStripeCheckoutUrl(value: string): boolean {
  if (!isSafeHttpsUrl(value)) return false;
  return new URL(value).hostname.toLowerCase() === "checkout.stripe.com";
}

export function isValidBillingManagementUrl(value: string): boolean {
  return isSafeHttpsUrl(value);
}
