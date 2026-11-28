/**
 * Client-side URL validation for billing redirects and external links so a
 * compromised or misconfigured response cannot invoke `javascript:`, `data:`,
 * `file:`, credentialed URLs, or non-Stripe hosts during checkout navigation.
 */

export function isValidStripeCheckoutUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return false;
    if (url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    return host === "checkout.stripe.com" || host.endsWith(".stripe.com");
  } catch {
    return false;
  }
}

export function isValidBillingManagementUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}
