/**
 * Validates and dispatches renderer `new-window-open` requests (such as
 * `window.open(..., "_blank")` for external billing portals and Stripe
 * Checkout) to the OS default browser. Only `https:` URLs without embedded
 * credentials are allowed.
 */

function extractUrlProperty(value: unknown): string | null {
  if (
    typeof value === "object" &&
    value !== null &&
    "url" in value &&
    typeof value.url === "string"
  ) {
    return value.url.trim() || null;
  }
  return null;
}

export function extractNewWindowOpenUrl(detail: unknown): string | null {
  if (typeof detail !== "string") {
    return extractUrlProperty(detail);
  }
  const trimmed = detail.trim();
  if (!trimmed) {
    return null;
  }
  if (!trimmed.startsWith("{")) {
    return trimmed;
  }
  try {
    return extractUrlProperty(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

export function isSafeExternalUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function handleNewWindowOpen(
  event: unknown,
  openExternal: (url: string) => boolean,
): boolean {
  const detail =
    typeof event === "object" &&
    event !== null &&
    "data" in event &&
    typeof event.data === "object" &&
    event.data !== null &&
    "detail" in event.data
      ? event.data.detail
      : undefined;
  const url = extractNewWindowOpenUrl(detail);
  if (!url || !isSafeExternalUrl(url)) {
    return false;
  }
  return openExternal(url);
}
