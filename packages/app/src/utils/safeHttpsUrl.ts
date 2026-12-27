/**
 * Validates that a URL is an HTTPS link without embedded credentials, so a
 * compromised or misconfigured response cannot invoke `javascript:`, `data:`,
 * `file:`, or credentialed URLs during external navigation.
 */
export function isSafeHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}
