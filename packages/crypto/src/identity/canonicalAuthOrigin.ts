/**
 * The canonical `scheme://host[:port]` a login challenge is signed for. Both
 * sides derive it themselves: the client from the API it means to reach, the
 * API from its own public origin, so a challenge relayed from another API was
 * signed for the wrong origin and never verifies (#2365 finding 25).
 */
export function canonicalAuthOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Authentication origin must be an absolute URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Authentication origin must use http or https");
  }
  return url.origin;
}
